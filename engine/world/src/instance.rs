//! Fixed-step instances have no publication clock. A saved branch copies the
//! world and retains the input prefix. Both digests are verified on restore.
//! A recorded instance also keeps copies as it runs, so an earlier step can
//! be restored without a checkpoint saved there.
use crate::{
    Factory, Plc, World, WorldSnapshot,
    clock::Instant,
    keyframes::Keyframes,
    plc::ControllerImage,
    presentation::ReviewMotion,
    session::{CAPTURE_LIMIT, record_checkpoint, snapshot},
};
use oip_recording::inputs::{Log, Mark};
mod playback;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

/// A client can hold many runs, so each keeps less than the live session.
const KEEP_BYTES: usize = 16 * 1024 * 1024;
/// The largest share of the running time spent on copies. Fixed runs step
/// far faster than real time, so a smaller share would space them too widely.
const KEEP_SHARE: f64 = 0.02;

pub(crate) struct Prepared {
    cfg: Factory,
    images: Vec<ControllerImage>,
}

impl Prepared {
    pub(crate) fn decode(plan: &Value) -> Result<Self, String> {
        let mut cfg = Factory::deserialize(plan).map_err(|e| format!("invalid world: {e}"))?;
        crate::scene::resolve_controller(&mut cfg.plc)?;
        let images = if cfg.plc.is_null() {
            Vec::new()
        } else {
            Plc::compile(&cfg.plc)?
        };
        Ok(Self { cfg, images })
    }

    pub(crate) fn controller(&self) -> &Value {
        &self.cfg.plc
    }

    pub(crate) fn world(&self, period: Option<f64>) -> Result<World, String> {
        // A test's scan period changes the scheduler only.
        let mut overrides;
        let mut plc = self.controller();
        if let Some(seconds) = period
            && plc.is_object()
        {
            if plc["members"].is_array() {
                return Err("scanMs override requires a single controller".into());
            }
            overrides = plc.clone();
            overrides["periodSec"] = seconds.into();
            plc = &overrides;
        }
        World::instantiate(&self.cfg, plc, Some(&self.images))
    }
}

/// Only the plan and an immutable input prefix may be shared across runs.
pub struct Instance {
    plan: Arc<Prepared>,
    world: World,
    inputs: Arc<Vec<Value>>,
    history: Log,
    motion: Option<ReviewMotion>,
    failed: bool,
    /// The last step that completed. The world of a failed run can be past it.
    end: u64,
    keys: Keyframes<Keyframe>,
    next_key: Option<Instant>,
}

/// The state after a step, before the inputs given at it.
#[derive(Clone)]
struct Keyframe {
    world: Arc<WorldSnapshot>,
    motion: ReviewMotion,
    mark: Mark,
    inputs: usize,
}

pub struct Checkpoint {
    plan: Arc<Prepared>,
    inputs: Arc<Vec<Value>>,
    history: Log,
    motion: Option<ReviewMotion>,
    /// None when the world cannot be copied. The inputs then rebuild it.
    copy: Option<Arc<WorldSnapshot>>,
    step: u64,
    check: (i32, Option<i32>),
}

impl Instance {
    pub(crate) fn new(plan: Arc<Prepared>, capture: bool) -> Result<Self, String> {
        Ok(Self {
            world: plan.world(None)?,
            plan,
            inputs: Arc::default(),
            history: Log::default(),
            motion: capture.then(ReviewMotion::default),
            failed: false,
            end: 0,
            keys: Keyframes::new(KEEP_BYTES),
            next_key: None,
        })
    }

    /// Borrow motion rows or part frames without serializing the world.
    pub fn world(&self) -> &World {
        &self.world
    }

    fn ready(&self) -> Result<(), String> {
        if self.failed {
            return Err("Instance failed. Start a new run or restore an earlier state.".into());
        }
        Ok(())
    }

    pub fn step(&mut self, steps: u64) -> Result<(), String> {
        self.ready()?;
        if steps == 0 || self.world.steps().saturating_add(steps) > 9_007_199_254_740_991 {
            return Err("Expected a positive step count within range".into());
        }
        self.failed = true;
        for _ in 0..steps {
            let step = self.world.steps() + 1;
            self.world.step().map_err(|e| format!("step {step}: {e}"))?;
            if self.world.guided_exit() {
                return Err(format!(
                    "step {step} requires a transfer to general contact physics"
                ));
            }
            if let Some(motion) = &mut self.motion {
                motion.track(&self.world);
                if !record_checkpoint(&self.world, &mut self.history)? {
                    return Err("Instance recording is full".into());
                }
                if step.is_multiple_of(u64::from(self.world.hz())) {
                    self.keep();
                }
            }
            self.end = step;
        }
        self.failed = false;
        Ok(())
    }

    /// Copy the world now and then. The clock decides only where the copies
    /// are, and a restore gives the same state from any of them.
    fn keep(&mut self) {
        let start = Instant::now();
        if self.next_key.is_some_and(|t| start < t) {
            return;
        }
        if let Ok(world) = self.world.snapshot() {
            self.push(self.world.steps(), Arc::new(world));
        }
        self.next_key = Some(start + start.elapsed().div_f64(KEEP_SHARE));
    }

    fn push(&mut self, step: u64, world: Arc<WorldSnapshot>) {
        if let Some(motion) = &self.motion {
            let key = Keyframe {
                motion: motion.clone(),
                mark: self.history.mark(),
                inputs: self.inputs.len(),
                world,
            };
            self.keys.push(step, key.world.approx_bytes(), key);
        }
    }

    fn apply(&mut self, input: &Value) -> Result<(), String> {
        match input["type"].as_str() {
            Some("reloadPackage") => {
                if self.world.reload_package(&input["pkg"])? {
                    Ok(())
                } else {
                    Err("Package change requires a different host".into())
                }
            }
            Some("rebindProgram") => {
                // A queued editor edit can outlive a controller. A fixed run
                // must reject the same request before settling a pending scan.
                let plc = self.world.plc.as_ref().ok_or("No attached PLC")?;
                let controller = match input.get("controller") {
                    None => None,
                    Some(value) => Some(value.as_str().ok_or("Invalid controller name")?),
                };
                if !plc.can_select_ports(controller) {
                    return Err("Unknown controller or fixed machine wiring".into());
                }
                // A rejected binding leaves the pending image in place.
                // A failed scan while committing it invalidates this branch.
                self.failed = true;
                let changed = self.world.control(input)?;
                self.failed = false;
                changed
                    .then_some(())
                    .ok_or_else(|| "Incompatible PLC port selection".into())
            }
            Some("fieldInput") => self.world.input(
                input["name"].as_str().ok_or("Missing PLC input name")?,
                input["value"].clone(),
            ),
            Some(
                "setForces" | "forceTag" | "writePlcVars" | "setScanPeriod" | "controlMachinePlc",
            ) => {
                let plc = self.world.plc.as_ref().ok_or("No attached PLC")?;
                if input["type"] == "setScanPeriod" {
                    if !plc.has_project_program() {
                        return Err("No project PLC program".into());
                    }
                    if !input["periodSec"].as_f64().is_some_and(|v| v > 0.) {
                        return Err("Invalid PLC period".into());
                    }
                }
                // A rejected write can follow a completed scan or another write.
                self.failed = true;
                self.world.plc_command(input)?;
                self.failed = false;
                Ok(())
            }
            Some("applyProgram") => {
                let source = input["source"].as_str().ok_or("Missing PLC source")?;
                if self.world.plc.is_none() {
                    return Err("No attached PLC".into());
                }
                // A declined edit changes nothing. A scan that fails while
                // the edit settles it invalidates this branch.
                self.failed = true;
                let accepted = self.world.apply_program(source, input["warm"] == true)?;
                self.failed = false;
                accepted.then_some(()).ok_or_else(|| {
                    "The program does not compile or changes the running controller's I/O, tasks or existing variables".into()
                })
            }
            Some(
                "usePart" | "dispense" | "setTags" | "setDrivenTags" | "moveBody" | "freezeBody"
                | "cameraResult",
            ) if self.world.control(input)? => Ok(()),
            _ => Err("Unsupported project input".into()),
        }
    }

    fn submit(&mut self, input: &Value) -> Result<(), String> {
        self.ready()?;
        let bytes = crate::input_bytes(input);
        if !self.history.fits(bytes, CAPTURE_LIMIT) {
            return Err("Instance input history is full".into());
        }
        self.apply(input)?;
        let command = if input["type"] == "applyProgram" {
            3
        } else {
            0
        };
        self.history
            .commit(self.world.steps() as f64, bytes, command);
        Ok(())
    }

    /// Apply immediately at the current step boundary, in submission order.
    pub fn input(&mut self, input: Value) -> Result<(), String> {
        self.submit(&input)?;
        let mut entry = json!({"step":self.world.steps()});
        entry["input"] = input;
        Arc::make_mut(&mut self.inputs).push(entry);
        Ok(())
    }

    pub fn inspect(&self, tags: &[&str]) -> Result<Value, String> {
        self.ready()?;
        let (digest, plc) = self.world.hashes()?;
        Ok(json!({
            "step": self.world.steps(), "hz": self.world.hz(), "scans": self.world.scans(),
            "worldHash": digest, "plcHash": plc, "tags": self.world.read_tags(tags)
        }))
    }

    fn capture(&self) -> Result<&ReviewMotion, String> {
        self.ready()?;
        self.motion
            .as_ref()
            .ok_or_else(|| "Start a recorded instance to capture frames or export history".into())
    }

    pub fn frame(&self) -> Result<(Value, Vec<f32>), String> {
        Ok(self.capture()?.frame(&self.world))
    }

    pub fn recording(&self) -> Result<Value, String> {
        self.capture()?;
        let (mut log, plc) = snapshot(&self.world, &self.history, &self.inputs)?;
        log["hz"] = self.world.hz().into();
        log["finalPlc"] = plc;
        Ok(log)
    }

    pub fn checkpoint(&self) -> Result<Checkpoint, String> {
        self.ready()?;
        Ok(Checkpoint {
            plan: Arc::clone(&self.plan),
            inputs: Arc::clone(&self.inputs),
            history: self.history.clone(),
            motion: self.motion.clone(),
            copy: self.world.snapshot().ok().map(Arc::new),
            step: self.world.steps(),
            check: self.world.hashes()?,
        })
    }
}

/// Restoring an earlier step.
impl Instance {
    /// A new run at `step` of this one, before the inputs given at that step.
    /// This run stays as it is, and it may have failed after the step.
    pub fn restore(&self, step: u64) -> Result<Instance, String> {
        if self.motion.is_none() {
            return Err("Start a recorded instance to restore an earlier step".into());
        }
        if step > self.end {
            return Err(format!(
                "Step {step} is after step {}, the last one this run completed",
                self.end
            ));
        }
        let inputs = self
            .inputs
            .partition_point(|row| row["step"].as_u64().is_some_and(|s| s < step));
        // A restored checkpoint can hold inputs given at its own step.
        let key = [step, step.saturating_sub(1)]
            .iter()
            .filter_map(|&at| self.keys.before(at))
            .find(|key| key.inputs <= inputs);
        if let Some(key) = key
            && let Ok(run) = self.resume(key)
            && let Ok(run) = run.follow(self, inputs, step)
        {
            return Ok(run);
        }
        Instance::new(Arc::clone(&self.plan), true)?.follow(self, inputs, step)
    }

    fn resume(&self, key: &Keyframe) -> Result<Instance, String> {
        let mut history = self.history.clone();
        history.rewind(key.mark);
        let step = key.world.step();
        let mut run = Instance {
            plan: Arc::clone(&self.plan),
            world: key.world.restore()?,
            inputs: Arc::new(self.inputs[..key.inputs].to_vec()),
            history,
            motion: Some(key.motion.clone()),
            failed: false,
            end: step,
            keys: Keyframes::new(KEEP_BYTES),
            next_key: None,
        };
        run.push(step, Arc::clone(&key.world));
        Ok(run)
    }
}

impl Checkpoint {
    pub fn step(&self) -> u64 {
        self.step
    }

    /// False when every restore replays the inputs from step zero.
    pub fn copied(&self) -> bool {
        self.copy.is_some()
    }

    pub fn restore(&self) -> Result<Instance, String> {
        if let Some(copy) = &self.copy
            && let Ok(world) = copy.restore()
            && world.steps() == self.step
            && world.hashes().is_ok_and(|check| check == self.check)
        {
            let mut run = Instance {
                plan: Arc::clone(&self.plan),
                world,
                inputs: Arc::clone(&self.inputs),
                history: self.history.clone(),
                motion: self.motion.clone(),
                failed: false,
                end: self.step,
                keys: Keyframes::new(KEEP_BYTES),
                next_key: None,
            };
            run.push(self.step, Arc::clone(copy));
            return Ok(run);
        }
        self.replay()
    }

    /// Rebuild from the plan and the input prefix, without the copied world.
    pub fn replay(&self) -> Result<Instance, String> {
        let run = Instance::new(Arc::clone(&self.plan), self.motion.is_some())?;
        run.rebuild(Arc::clone(&self.inputs), &[], self.step, self.check)
    }
}
