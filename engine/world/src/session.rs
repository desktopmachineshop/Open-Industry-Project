//! The live command queue, scheduler and recording state are common to both hosts.
//! Each platform supplies its own motion channel and packet transport.
use crate::{World, clock::Instant, keyframes::Keyframes, presentation::ReviewMotion};
use oip_recording::inputs::Log;
use oip_runtime::{Command, Host, Phase, Runtime};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
mod external;
mod rewind;
mod tags;
mod trace;

pub(crate) const CAPTURE_LIMIT: usize = 64 * 1024 * 1024;
const WATCH: Duration = Duration::from_millis(100);

pub trait Output {
    /// Desktop has a separate ring for live motion. In the browser the editor
    /// frame also supplies the renderer's samples.
    const NATIVE: bool;
    fn frame_interval(hz: u32, scale: f64) -> Duration {
        if Self::NATIVE {
            Duration::from_millis(50)
        } else if f64::from(hz) * scale > 60. {
            Duration::from_millis(16)
        } else {
            // A late timer followed by an on-time one can put consecutive
            // 60 Hz poses less than 16 ms apart. Publish each completed batch.
            Duration::ZERO
        }
    }

    fn catalog(&self) -> &[u8];
    fn send(header: &Value, poses: &[f32], arenas: &[&[u8]]) -> Result<(), String>;
    fn post(header: Value) -> Result<(), String> {
        Self::send(&header, &[], &[])
    }
    fn stop(&mut self);
    fn compact_io(&mut self) {}
    fn set_timing(&mut self, _lag_ms: f64, _cadence_ms: f64) {}
    fn track_drives(&mut self, world: &World);
    /// Belt travel at the last tracked step, to continue from it after a rewind.
    fn drives(&self) -> ReviewMotion {
        ReviewMotion::default()
    }
    /// The world went back to an earlier step. Send the next sample whole.
    fn rewind(&mut self, _drives: ReviewMotion) {}
    fn sample(&mut self, world: &World, live: bool) -> Result<u32, String>;
    fn tick(
        &mut self,
        world: &World,
        live: bool,
        ui: bool,
    ) -> Result<Option<(Value, Vec<f32>)>, String>;
}

#[derive(Default)]
struct Measurements {
    compiled: bool,
    bodies: usize,
    products: usize,
    behaviors: usize,
    rigs: usize,
    total: f64,
    longest: f64,
    frames: u64,
    publication_ms: f64,
    publications: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CommandStage {
    BeforeProgram,
    Startup,
    Live,
}

struct Run<P> {
    world: World,
    motion: P,
    edits: Option<crate::SceneEdits>,
    guided_scene: Option<Arc<Value>>,
    start: Instant,
    scheduled_ms: f64,
    cadence_ms: f64,
    frame_interval: Duration,
    last_frame: Option<Instant>,
    last_watch: Option<Instant>,
    monitor: trace::Monitor,
    tags: Option<tags::History>,
    plc_frames: Option<crate::plc::IoFrames>,
    hit: Option<Value>,
    published_hit: Option<Value>,
    breakpoint_changes: Vec<Value>,
    revision: u32,
    scene_revision: u32,
    invalid_scripts: std::collections::HashSet<String>,
    operable_dirty: bool,
    adopted: Vec<String>,
    paused: bool,
    pending: bool,
    stats: Measurements,
    recording: bool,
    frozen: Option<Value>,
    cutoff: Option<Value>,
    inputs: Vec<Value>,
    external: external::Images,
    transferring: bool,
    queued: Vec<Value>,
    history: Log,
    keys: Keyframes<rewind::Keyframe>,
    next_key: Option<Instant>,
    /// Programs attached, stopped or edited since the startup commands.
    programs: u32,
}

/// The recording's name for an input that decides which program runs.
fn input_code(op: &str) -> u32 {
    match op {
        "runProgram" => 1,
        "stopProgram" => 2,
        "applyProgram" => 3,
        "setScanPeriod" => 4,
        "rebindProgram" => 5,
        _ => 0,
    }
}

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.
}

/// The controller and world are sampled at the same completed tick.
pub(crate) fn record_checkpoint(world: &World, history: &mut Log) -> Result<bool, String> {
    if !world.steps().is_multiple_of(u64::from(world.hz())) {
        return Ok(true);
    }
    let (digest, plc) = world.hashes()?;
    Ok(history.check(
        world.steps() as f64,
        plc.map_or(f64::NAN, f64::from),
        f64::from(digest),
        CAPTURE_LIMIT,
    ))
}

pub(crate) fn snapshot(
    world: &World,
    history: &Log,
    inputs: &[Value],
) -> Result<(Value, Value), String> {
    let (digest, plc) = world.hashes()?;
    let checks = history
        .checks()
        .iter()
        .map(|&[step, plc, digest]| {
            let plc = plc.is_finite().then_some(plc as i32);
            json!({"step":step as u64,"plc":plc,"world":digest as i32})
        })
        .collect();
    let mut log = json!({"end":world.steps(),"inputs":inputs,"finalWorld":digest});
    log["checks"] = Value::Array(checks);
    Ok((log, plc.into()))
}

impl<P: Output> Run<P> {
    fn new(msg: &mut Value, mut motion: P) -> Result<Self, String> {
        let plc_frames = (msg["compactIo"] == true).then(|| {
            motion.compact_io();
            crate::plc::IoFrames::default()
        });
        let mut plan = msg["plan"].take();
        let edits = crate::SceneEdits::new(&mut plan, &msg["scene"]);
        let parts = plan["parts"].as_array().ok_or("missing bindings")?;
        let mut stats = Measurements {
            bodies: plan["layout"]["bodies"].as_array().map_or(0, Vec::len),
            products: plan["layout"]["stock"].as_array().map_or(0, Vec::len),
            behaviors: parts.len(),
            rigs: parts.iter().filter(|p| p["rig"].is_object()).count(),
            ..Default::default()
        };
        let mut world = World::from_plan(plan)?;
        world.collect_flow_facts();
        let guided_scene =
            (world.is_guided() && msg["scene"].is_object()).then(|| Arc::new(msg["scene"].take()));
        if world.is_guided() {
            stats.bodies = stats.behaviors;
        }
        Ok(Self {
            frame_interval: P::frame_interval(world.hz(), 1.),
            world,
            motion,
            edits,
            guided_scene,
            stats,
            start: Instant::now(),
            scheduled_ms: 0.,
            cadence_ms: 0.,
            last_frame: None,
            last_watch: None,
            monitor: Default::default(),
            tags: (msg["recordInputs"] == true).then(tags::History::default),
            plc_frames,
            hit: None,
            published_hit: None,
            breakpoint_changes: Vec::new(),
            paused: false,
            pending: false,
            revision: 0,
            scene_revision: 0,
            invalid_scripts: Default::default(),
            operable_dirty: false,
            adopted: Vec::new(),
            recording: msg["recordInputs"] == true,
            frozen: None,
            cutoff: None,
            inputs: Vec::new(),
            external: Default::default(),
            transferring: false,
            queued: Vec::new(),
            history: Default::default(),
            keys: Default::default(),
            next_key: None,
            programs: 0,
        })
    }

    fn time(&self) -> f64 {
        self.world.steps() as f64 / self.world.hz() as f64
    }

    fn snapshot(&self) -> Result<(Value, Value), String> {
        snapshot(&self.world, &self.history, &self.inputs)
    }

    fn log(&self) -> Result<Value, String> {
        let (mut log, _) = self.snapshot()?;
        external::expand(&mut log);
        Ok(log)
    }

    fn cut(&mut self, reason: &str) -> Result<(), String> {
        self.cut_with(reason, None)
    }

    fn cut_with(&mut self, reason: &str, message: Option<String>) -> Result<(), String> {
        let mut log = self.log()?;
        log["cutoff"] = reason.into();
        let mut cutoff = json!({"reason":reason,"t":self.time()});
        if let Some(message) = message {
            log["cutoffMessage"] = message.clone().into();
            cutoff["message"] = message.into();
        }
        self.frozen = Some(log);
        self.recording = false;
        self.cutoff = Some(cutoff);
        Ok(())
    }

    /// Only compiler-marked faults stop the PLC and leave the world running.
    /// Freeze before the next step or edit. A later handoff replays the stop
    /// at this boundary instead of executing the failed scan again.
    fn finish_scan<T>(
        &mut self,
        result: Result<T, crate::plc::ScanError>,
        detached: T,
    ) -> Result<T, String> {
        let fault = match result {
            Ok(value) => return Ok(value),
            Err(crate::plc::ScanError::Host(message)) => return Err(message),
            Err(crate::plc::ScanError::Fault(fault)) => fault,
        };
        self.stop_traces()?;
        if self.recording {
            self.cut_with("fault", Some(fault.to_string()))?;
        }
        self.world.stop_program();
        self.record(json!({"type": "stopProgram"}));
        self.last_watch = None;
        if let Some(io) = &mut self.plc_frames {
            *io = Default::default();
        }
        let mut reply = json!(fault);
        reply["type"] = "plcFault".into();
        P::post(reply)?;
        Ok(detached)
    }

    /// A controller module that did not start stops the PLC before its first scan.
    fn check_start(&mut self) -> Result<(), String> {
        let fault = self.world.plc.as_ref().and_then(|plc| plc.start_fault());
        match fault {
            Some(fault) => self.finish_scan(Err(crate::plc::ScanError::Fault(fault)), ()),
            None => Ok(()),
        }
    }

    fn settle_scans(&mut self) -> Result<(), String> {
        let result = self.world.try_scans();
        self.finish_scan(result, ())
    }

    fn publish(&mut self, force: bool) -> Result<(), String> {
        let now = Instant::now();
        let ui = force
            || self.paused
            || self
                .last_frame
                .is_none_or(|t| now.duration_since(t) >= self.frame_interval);
        if !self.pending && !ui {
            return Ok(());
        }
        self.pending = false;
        if !self.paused && self.cadence_ms > 0. {
            let lag_ms = (self.now() - self.scheduled_ms).clamp(0., 250.);
            self.motion.set_timing(lag_ms, self.cadence_ms);
        } else {
            self.motion.set_timing(0., 0.);
        }
        let result = self.motion.tick(&self.world, !self.paused, ui)?;
        self.stats.publications += 1;
        let Some((mut header, poses)) = result else {
            return Ok(());
        };
        self.last_frame = Some(now);
        self.drain_scans(false)?;
        if let Some(changes) = self.tags.as_mut().and_then(tags::History::drain) {
            header["tagChanges"] = changes;
        }
        let watch = force
            || self
                .last_watch
                .is_none_or(|t| now.duration_since(t) >= WATCH);
        if watch {
            self.last_watch = Some(now)
        }
        header["type"] = "frame".into();
        header["sceneRevision"] = self.scene_revision.into();
        if self.operable_dirty {
            self.operable_dirty = false;
            if P::NATIVE && header.get("nativeLinks").is_none() {
                self.world.publish_links(&mut header);
            }
            let operable: Vec<_> = self.world.operable().collect();
            header["operable"] = operable.into();
            header["magazines"] = json!(self.world.magazines().collect::<Vec<_>>());
        }
        header["paused"] = self.paused.into();
        let logs = self.world.drain_logged_hits();
        let (facts, overflow) = self.world.drain_events();
        if !facts.is_empty() {
            header["flowFacts"] = Value::Array(facts);
        }
        if overflow > 0 {
            header["flowOverflow"] = overflow.into();
        }
        if !logs.is_empty() {
            header["loggedHits"] = Value::Array(logs);
        }
        self.published_hit = self.hit.take();
        if let Some(hit) = &self.published_hit {
            header["breakpoint"] = hit.clone();
        }
        if let Some(cut) = self.cutoff.take() {
            header["replayCut"] = cut;
        }
        header["simTime"] = self.time().into();
        if P::NATIVE && !self.paused {
            header["nativeLive"] = self.revision.into();
        }
        let m = &mut self.stats;
        m.frames += 1;
        m.publication_ms += ms(now.elapsed());
        let steps = self.world.steps();
        let (physics, plc) = self.world.timings();
        let (inputs, outputs, bodies) = self.world.plc_batches();
        header["stepStats"] = json!({
            "steps":steps,"totalMs":m.total,"maxMs":m.longest,
            "active":self.world.active_bodies(),"bodies":m.bodies.saturating_sub(m.products)+self.world.products(),
            "rigCount":m.rigs,"behaviorCount":m.behaviors,"frames":m.frames,"frameTotalMs":m.publication_ms,
            "plcTotalMs":ms(plc),"nativeSteps":if self.world.is_guided() {self.world.guided_steps()} else {steps},
            "nativeGuidedSteps":self.world.guided_steps(),"nativePhysicsMs":ms(physics),
            "nativePublications":m.publications,"nativePlcScans":self.world.scans(),"nativeWorld":P::NATIVE,
            "nativeSceneCompiled":m.compiled,
            "nativePlcInputs":inputs,"nativePlcOutputs":outputs,"nativePlcBodies":bodies
        });
        let arenas = watch.then(|| self.world.watch_arenas()).flatten();
        let inline = watch && arenas.is_none();
        let snapshot = match &mut self.plc_frames {
            Some(io) => io.frame(&self.world, inline),
            None => self.world.plc_frame(inline),
        };
        if let Some(plc) = snapshot {
            header["plc"] = plc;
        }
        if let Some(arenas) = arenas {
            header["watchBytesLength"] = arenas.iter().map(|a| a.len()).sum::<usize>().into();
            P::send(&header, &poses, &arenas)
        } else {
            P::send(&header, &poses, &[])
        }
    }

    fn record(&mut self, mut msg: Value) {
        let mut row = json!({"step": self.world.steps()});
        if msg["type"] == "setTags"
            && let Some(patch) = self.external.capture(&mut msg["tags"])
        {
            row["tagPatch"] = patch;
        }
        if matches!(input_code(msg["type"].as_str().unwrap_or("")), 1..=3) {
            self.programs += 1;
        }
        row["input"] = msg;
        self.inputs.push(row);
    }

    fn entered_contacts(&mut self) -> Result<(), String> {
        self.guided_scene = None;
        self.operable_dirty = true;
        P::post(json!({"type":"worldCapabilities","guided":false,"editable":self.edits.is_some()}))
    }

    fn transfer(&mut self) -> Result<(), String> {
        if let Some(tags) = &mut self.tags {
            tags.flush::<P>()?;
        }
        self.motion.stop();
        self.transferring = true;
        P::post(json!({"type":"requiresHost"}))
    }

    fn command(
        &mut self,
        clock: &mut Runtime,
        mut msg: Value,
        stage: CommandStage,
    ) -> Result<(), String> {
        // The host's binding hints are not recorded. Charge the same bytes
        // as the script worker, even for a reattach with a large port table.
        let ports = if matches!(msg["type"].as_str(), Some("runProgram" | "applyProgram")) {
            msg.as_object_mut().and_then(|o| o.remove("nativePorts"))
        } else {
            None
        };
        let op = msg["type"].as_str().ok_or("missing worker command")?;
        if self.transferring && !matches!(op, "handoff" | "readRun") {
            self.queued.push(msg);
            return Ok(());
        }
        let inactive = self
            .world
            .inactive_plc_input(op, stage == CommandStage::BeforeProgram);
        if inactive && matches!(op, "controlMachinePlc" | "resetScanTimes") {
            return Ok(());
        }
        if !inactive && let Some(tags) = &mut self.tags {
            tags.command(op, &msg);
        }
        let direct = matches!(
            op,
            "usePart"
                | "dispense"
                | "moveBody"
                | "freezeBody"
                | "holdBody"
                | "setHoldTarget"
                | "setPilotBody"
                | "cameraResult"
                | "grabBody"
                | "setGrabbedPose"
                | "releaseBody"
                | "adopt"
                | "setTags"
                | "setDrivenTags"
                | "rebindProgram"
        );
        if self.recording
            && (direct
                || matches!(
                    op,
                    "runProgram"
                        | "stopProgram"
                        | "updatePatch"
                        | "update"
                        | "setForces"
                        | "forceTag"
                        | "writePlcVars"
                        | "setScanPeriod"
                        | "controlMachinePlc"
                ))
        {
            let bytes = crate::input_bytes(&msg);
            if self.history.fits(bytes, CAPTURE_LIMIT) {
                self.history
                    .commit(self.world.steps() as f64, bytes, input_code(op));
            } else {
                self.cut("budget")?;
            }
        }
        if inactive {
            self.record(msg);
            return Ok(());
        }
        let number = |name: &str| msg[name].as_f64().unwrap_or(f64::NAN);
        let mut schedule = |kind: Command, a: f64, b: f64, c: f64, host: &mut Self| {
            clock.command(kind as u32, a, b, c, host)
        };
        match op {
            "setTimeScale" => {
                self.motion.stop();
                let scale = number("scale");
                if scale.is_finite() && scale > 0. {
                    self.frame_interval = P::frame_interval(self.world.hz(), scale);
                }
                schedule(Command::Scale, scale, 0., 0., self)?;
            }
            "setPaused" => {
                self.paused = msg["paused"] == true;
                self.revision = self.revision.wrapping_add(1);
                if self.paused {
                    self.motion.stop();
                }
                schedule(Command::Pause, u8::from(self.paused) as f64, 0., 0., self)?;
                schedule(Command::Dirty, 0., 0., 0., self)?;
            }
            "step" => schedule(
                Command::Step,
                msg["steps"].as_f64().unwrap_or(1.),
                number("until"),
                number("seq"),
                self,
            )?,
            "runProgram" if stage == CommandStage::Startup => self.record(msg),
            "runProgram" => {
                self.stop_traces()?;
                let guided = self.world.is_guided();
                if !self.world.attach_program_scene(
                    &msg,
                    ports.as_ref(),
                    self.guided_scene.as_deref().unwrap_or(&Value::Null),
                    self.motion.catalog(),
                    &mut self.edits,
                )? {
                    self.queued.push(msg);
                    return self.transfer();
                }
                if guided && !self.world.is_guided() {
                    self.entered_contacts()?;
                }
                if let Some(watch) = self.monitor.watch.take() {
                    self.record_watch(watch)?;
                }
                self.record(msg);
                self.last_watch = None;
                if let Some(io) = &mut self.plc_frames {
                    *io = Default::default();
                }
                P::post(json!({
                    "type": "plcCapabilities",
                    "plc": self.world.has_plc(),
                    "watchInstance": self.world.watch_instance(),
                    "writableScalars": self.world.writable_scalars(),
                    "writableArrays": self.world.writable_arrays(),
                }))?;
                self.check_start()?;
                schedule(Command::Dirty, 0., 0., 0., self)?;
            }
            "stopProgram" => {
                self.stop_traces()?;
                self.world.stop_program();
                self.record(msg);
                self.last_watch = None;
                if let Some(io) = &mut self.plc_frames {
                    *io = Default::default();
                }
                P::post(json!({
                    "type": "plcCapabilities",
                    "plc": false,
                    "watchInstance": null,
                    "writableScalars": [],
                    "writableArrays": [],
                }))?;
                schedule(Command::Dirty, 0., 0., 0., self)?;
            }
            "setDrivenTags" | "setTags" if stage != CommandStage::Live => {
                if !self.world.control(&msg)? {
                    return Err("External control requires the full scene host".into());
                }
                self.record(msg);
            }
            // Authored rows for a live body follow adopt and moveBody. A body
            // removed since the last UI frame needs full scene reconciliation.
            "updatePatch" | "update" => {
                self.motion.stop();
                let mut msg = msg;
                let full = msg["type"] == "update";
                let catalog = self.motion.catalog();
                let accepted = if let Some(edits) = &mut self.edits {
                    if let Some(prepared) = edits.prepare_apply(&self.world, &msg, catalog)? {
                        self.settle_scans()?;
                        self.edits
                            .as_mut()
                            .unwrap()
                            .commit_apply(&mut self.world, prepared)?;
                        true
                    } else {
                        false
                    }
                } else if let Some(scene) = self.guided_scene.as_deref()
                    && let Some(edit) = self.world.prepare_guided_edit(scene, &msg, catalog)?
                {
                    self.settle_scans()?;
                    self.edits = Some(edit.commit(&mut self.world)?);
                    self.entered_contacts()?;
                    true
                } else if !full {
                    msg["changes"].as_array().is_some_and(|rows| {
                        rows.iter().all(|r| {
                            r[1]["id"]
                                .as_str()
                                .is_some_and(|id| self.world.has_live_product(id))
                        })
                    })
                } else {
                    !self.adopted.is_empty()
                        && self
                            .adopted
                            .iter()
                            .all(|id| self.world.has_live_product(id))
                };
                msg.as_object_mut().unwrap().remove("nativeSignatures");
                if !accepted {
                    self.queued.push(msg);
                    return self.transfer();
                }
                if full {
                    self.adopted.clear();
                }
                self.settle_scans()?;
                self.scene_revision = self.scene_revision.wrapping_add(1);
                self.operable_dirty = true;
                self.record(msg);
                schedule(Command::Dirty, 0., 0., 0., self)?;
            }
            _ if direct => {
                if !matches!(
                    op,
                    "usePart"
                        | "dispense"
                        | "setTags"
                        | "setDrivenTags"
                        | "rebindProgram"
                        | "setHoldTarget"
                        | "setPilotBody"
                        | "cameraResult"
                ) {
                    self.motion.stop();
                }
                let guided = self.world.is_guided();
                let scene = self.guided_scene.as_deref().unwrap_or(&Value::Null);
                let handled = if op == "rebindProgram" {
                    let result = self.world.rebind_program(
                        &msg,
                        scene,
                        self.motion.catalog(),
                        &mut self.edits,
                    );
                    self.finish_scan(result, true)?
                } else {
                    self.world
                        .control_scene(&msg, scene, self.motion.catalog(), &mut self.edits)?
                };
                if guided && !self.world.is_guided() {
                    self.entered_contacts()?;
                }
                if !handled {
                    self.queued.push(msg);
                    return self.transfer();
                }
                if op == "adopt" {
                    self.adopted
                        .push(msg["partId"].as_str().ok_or("missing part ID")?.to_owned());
                }
                if op == "rebindProgram" {
                    self.last_watch = None;
                }
                self.record(msg);
                schedule(Command::Dirty, 0., 0., 0., self)?;
            }
            "reloadPackage" => {
                let pkg = &msg["pkg"];
                let id = pkg["id"].as_str().ok_or("Missing package ID")?;
                let prepared = self.world.prepare_package(pkg);
                if matches!(prepared, Ok(None)) {
                    self.queued.push(msg);
                    return self.transfer();
                }
                // The client invalidates its layout on every package command,
                // including a rejected save. The solver layout itself stays put.
                self.scene_revision = self.scene_revision.wrapping_add(1);
                self.operable_dirty = true;
                if self.invalid_scripts.remove(id) {
                    for part in self.world.script_parts(id) {
                        P::post(
                            json!({"type":"partDiagnostics","event":{"kind":"clear","partId":part}}),
                        )?;
                    }
                }
                match prepared {
                    Ok(Some(edit)) => {
                        if self.recording {
                            let bytes = crate::input_bytes(&msg);
                            if self.history.fits(bytes, CAPTURE_LIMIT) {
                                self.history.commit(self.world.steps() as f64, bytes, 0);
                            } else {
                                self.cut("budget")?;
                            }
                        }
                        self.settle_scans()?;
                        self.world.install_package(edit)?;
                        self.record(msg);
                        self.last_watch = None;
                    }
                    Err(message) => {
                        self.invalid_scripts.insert(id.to_owned());
                        for part in self.world.script_parts(id) {
                            P::post(
                                json!({"type":"partDiagnostics","event":{"kind":"report","entry":{
                                    "source":"compile","packageId":id,"partId":part,"message":message,
                                    "count":1,"firstSimTime":self.time()
                                }}}),
                            )?;
                        }
                    }
                    Ok(None) => unreachable!(),
                }
                schedule(Command::Dirty, 0., 0., 0., self)?;
            }
            "applyProgram" => {
                let source = msg["source"].as_str().ok_or("missing PLC source")?;
                let warm = msg["warm"] == true;
                let result = self
                    .world
                    .try_apply_program(source, warm, Some(ports.as_ref().unwrap_or(&Value::Null)));
                let moved = self.finish_scan(result, None)?;
                if moved.is_some() {
                    let mut entry = json!({"type":"applyProgram","source":source});
                    if warm {
                        entry["warm"] = true.into();
                    }
                    if self.recording {
                        let bytes = crate::input_bytes(&entry);
                        if self.history.fits(bytes, CAPTURE_LIMIT) {
                            self.history.commit(self.world.steps() as f64, bytes, 3);
                        } else {
                            self.cut("budget")?;
                        }
                    }
                    self.record(entry);
                    self.last_watch = None;
                    schedule(Command::Dirty, 0., 0., 0., self)?;
                }
                if let Some(seq) = msg.get("seq") {
                    let mut reply =
                        json!({"type":"programApplied","seq":seq,"accepted":moved.is_some()});
                    if moved == Some(true) {
                        // The next frame has the new layout, and new names to write.
                        reply["moved"] = true.into();
                        reply["watchInstance"] = self.world.watch_instance().into();
                        reply["writableScalars"] = json!(self.world.writable_scalars());
                        reply["writableArrays"] = json!(self.world.writable_arrays());
                    }
                    P::post(reply)?;
                }
            }
            "setForces" | "forceTag" | "writePlcVars" | "resetScanTimes" | "setScanPeriod"
            | "controlMachinePlc" => {
                if op != "resetScanTimes" {
                    self.settle_scans()?;
                }
                if self.world.has_plc() {
                    self.world.plc_command(&msg)?;
                }
                if op != "resetScanTimes" {
                    self.record(msg)
                }
                self.last_watch = None;
                schedule(Command::Dirty, 0., 0., 0., self)?;
            }
            "recordWatch" => {
                if let Some(enabled) = msg["recordTags"].as_bool() {
                    self.record_tags(enabled)?;
                }
                self.record_watch(msg)?;
            }
            "traceTags" => self.trace_tags(&msg)?,
            "flowBreakpoints" => {
                self.world.configure_breakpoints(&msg["config"])?;
                // Recreate held predicates and sensor membership when transferring.
                // Debugger settings stay out of saved recordings.
                self.breakpoint_changes.push(json!({
                    "step": self.world.steps(), "config": msg["config"]
                }));
            }
            "inspectCargo" => {
                let mut reply = self.world.cargo_detail();
                reply["type"] = "cargoDetail".into();
                reply["simTime"] = self.time().into();
                reply["seq"] = msg["seq"].clone();
                P::post(reply)?;
            }
            "readRun" | "handoff" => {
                let paused = self.paused;
                let mut final_plc = Value::Null;
                let log = if op == "handoff" {
                    self.stop_traces()?;
                    // A host-initiated edit can stop the session between frames.
                    // The receiving worker suppresses the replayed prefix.
                    self.record_tags(false)?;
                    self.paused = true;
                    self.motion.stop();
                    schedule(Command::Pause, 1., 0., 0., self)?;
                    let (log, digest) = self.snapshot()?;
                    final_plc = digest;
                    log
                } else if let Some(ref log) = self.frozen {
                    log.clone()
                } else if self.recording {
                    self.log()?
                } else {
                    Value::Null
                };
                let mut reply = json!({"type":"runLog","seq":msg["seq"],"log":log});
                if op == "handoff" {
                    reply["finalPlc"] = final_plc;
                    reply["breakpointChanges"] =
                        Value::Array(std::mem::take(&mut self.breakpoint_changes));
                    reply["frozen"] = self.frozen.take().unwrap_or(Value::Null);
                    reply["paused"] = paused.into();
                    reply["revision"] = self.revision.into();
                    let mut pending = Vec::new();
                    if let Some(watch) = self.monitor.watch.take() {
                        pending.push(watch);
                    }
                    for (steps, until, seq, done) in clock.pending_steps() {
                        let mut step = json!({"type":"step","steps":steps,"done":done});
                        if seq.is_finite() {
                            step["seq"] = (seq as i64).into()
                        }
                        if until.is_finite() {
                            step["until"] = until.into()
                        }
                        pending.push(step);
                    }
                    pending.append(&mut self.queued);
                    reply["pending"] = pending.into();
                }
                P::post(reply)?;
            }
            "endCapture" if self.recording => self.cut("disabled")?,
            "rewind" => self.rewind(clock, &msg)?,
            "forgetRun" => {
                self.keys.clear();
                self.frozen = None;
                self.recording = false;
            }
            "stop" => {
                self.stop_traces()?;
                self.record_tags(false)?;
                self.monitor.watch = None;
                self.paused = true;
                if self.world.finish_flow() {
                    self.publish(true)?;
                }
                self.motion.stop();
                schedule(Command::Pause, 1., 0., 0., self)?;
            }
            "beginStepping" | "warmup" | "endCapture" => {}
            _ => return Err(format!("unsupported native command {op}")),
        }
        Ok(())
    }
}

impl<P: Output> Host for Run<P> {
    type Error = String;
    fn now(&self) -> f64 {
        ms(self.start.elapsed())
    }
    fn publish_timing(&mut self, scheduled_ms: f64, cadence_ms: f64) {
        self.scheduled_ms = scheduled_ms;
        self.cadence_ms = cadence_ms;
    }
    fn call(&mut self, op: Phase, a: f64, b: f64) -> Result<u32, String> {
        match op {
            Phase::Begin => {
                // Track drive-speed edges across batched steps without burning
                // ring slots mid-burst. Phase::Publish emits one sample per burst.
                if self.pending {
                    self.motion.track_drives(&self.world);
                }
                // StepStats reports controller time separately on both hosts.
                let (_, previous_plc) = self.world.timings();
                let start = Instant::now();
                let step = self.world.steps();
                self.settle_scans()?;
                if self.world.is_guided() {
                    self.world.step_scene_after_scan(
                        self.guided_scene.as_deref().unwrap_or(&Value::Null),
                        self.motion.catalog(),
                        &mut self.edits,
                    )?;
                    if !self.world.is_guided() {
                        self.entered_contacts()?;
                    }
                } else {
                    self.world.step_after_scan()?;
                }
                if let Some(tags) = &mut self.tags
                    && self.world.steps() != step
                {
                    tags.sample::<P>(&self.world, self.scene_revision, step)?;
                }
                if self.world.guided_exit() {
                    self.transfer()?;
                    return Ok(2);
                }
                let (_, plc) = self.world.timings();
                let elapsed = ms(start.elapsed().saturating_sub(plc - previous_plc));
                self.stats.total += elapsed;
                self.stats.longest = self.stats.longest.max(elapsed);
                self.pending = true;
                return Ok(1);
            }
            Phase::Checkpoint => {
                if self.recording {
                    if !record_checkpoint(&self.world, &mut self.history)? {
                        self.cut("budget")?;
                    } else if self
                        .world
                        .steps()
                        .is_multiple_of(u64::from(self.world.hz()))
                    {
                        self.keep();
                    }
                }
            }
            Phase::Breakpoint => {
                self.hit = self.world.check_breakpoints();
                if self.hit.is_some() {
                    self.paused = true;
                    self.motion.stop();
                    return Ok(1);
                }
            }
            Phase::Publish => self.publish(a != 0.)?,
            Phase::HasController => return Ok(1),
            Phase::Reply | Phase::Hit | Phase::Interrupted => {
                let mut reply =
                    json!({"type":"stepped","seq":a as i64,"steps":b as u64,"simTime":self.time()});
                if op == Phase::Interrupted {
                    reply["interrupted"] = true.into();
                }
                if op == Phase::Hit {
                    reply["breakpoint"] = self.published_hit.take().unwrap_or_default();
                }
                P::post(reply)?;
            }
            _ => {}
        }
        Ok(0)
    }
    fn solve(&mut self, _world: u32, _dt: f64) -> Result<u32, String> {
        Err("duplicate physics step".into())
    }
}

pub struct Session<P> {
    run: Run<P>,
    clock: Runtime,
    display: Option<(f64, f64)>,
    refresh_backup: Option<f64>,
    stopped: bool,
}

impl<P: Output> Session<P> {
    pub fn start(mut msg: Value, compiled: bool, motion: P) -> Result<Self, String> {
        let plc = msg["plan"]["plc"].is_object();
        if msg["type"] != "init" {
            return Err("expected world initialization".into());
        }
        let mut run = Run::new(&mut msg, motion)?;
        let mut clock = Runtime::new(run.world.hz(), run.now());
        if let Value::Array(commands) = msg["commands"].take() {
            // A plan without a runProgram marker starts with its controller attached.
            let first_program = commands
                .iter()
                .position(|msg| msg["type"] == "runProgram")
                .unwrap_or(0);
            for (i, command) in commands.into_iter().enumerate() {
                let stage = if i < first_program {
                    CommandStage::BeforeProgram
                } else {
                    CommandStage::Startup
                };
                run.command(&mut clock, command, stage)?;
            }
        }
        drop(msg);
        // The startup commands are part of the first keyframe.
        run.programs = 0;
        if run.recording {
            run.keep();
        }
        run.stats.compiled = compiled;
        let operable: Vec<_> = run.world.operable().collect();
        P::post(
            json!({"type":"ready","editable":run.edits.is_some() || run.guided_scene.is_some(),
            "operable":operable,"magazines":run.world.magazines().collect::<Vec<_>>(),
            "plc":plc, "watchInstance":run.world.watch_instance(),
            "writableScalars":run.world.writable_scalars(),"writableArrays":run.world.writable_arrays(),
            "guided":run.world.is_guided(),"compiled":compiled}),
        )?;
        run.check_start()?;
        clock.command(Command::Start as u32, 0., 0., 0., &mut run)?;
        Ok(Self {
            run,
            clock,
            display: None,
            refresh_backup: None,
            stopped: false,
        })
    }

    /// Worker refresh timestamps and the session clock have different origins.
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn refresh(&mut self, age_ms: f64, interval_ms: f64, coarse: bool) -> bool {
        let now = self.run.now();
        let frame = now - age_ms;
        self.display = Some((frame, interval_ms));
        self.refresh_backup = if coarse && !self.stopped && !self.run.transferring {
            self.clock
                .refresh_backup_ms(frame, interval_ms)
                .filter(|&at| at > now)
        } else {
            None
        };
        self.refresh_backup.is_some()
    }

    pub fn command(&mut self, msg: Value) -> Result<(), String> {
        if msg["type"] == "stop" || msg["type"] == "handoff" {
            self.stopped = true;
        }
        self.run.command(&mut self.clock, msg, CommandStage::Live)
    }

    /// Run a bounded batch, then return the delay to the next step or trace.
    pub fn pump(&mut self) -> Result<Duration, String> {
        let Self {
            run,
            clock,
            display,
            refresh_backup,
            stopped,
        } = self;
        if !*stopped && !run.transferring {
            clock.pump(run)?;
        }
        // A matching refresh can wake a worker with coarse timers first.
        // Keep a timer for a missed refresh and still honor earlier trace deadlines.
        let backup = refresh_backup.take();
        let sleep =
            if *stopped || run.transferring || (run.paused && clock.pending_steps().len() == 0) {
                500.
            } else if run.paused {
                0.
            } else {
                let deadline = match backup {
                    Some(at) => clock.next_wake_ms(None).max(at),
                    None => clock.next_wake_ms(*display),
                };
                (deadline - run.now()).clamp(0., 50.)
            };
        run.trace_wait(Duration::from_secs_f64(sleep / 1000.))
    }
}
