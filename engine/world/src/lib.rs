//! Headless operation of a compiled factory. The editor is not a runtime dependency.
mod breakpoints;
mod bus;
mod clock;
use clock::Instant;
mod cargo;
mod checkpoint;
mod commands;
mod contact_scene;
mod devices;
mod drives;
mod guided;
mod guided_scene;
mod instance;
mod keyframes;
pub use instance::{Checkpoint, Instance};
mod layout;
mod project;
mod publication;
mod reconfigure;
mod reload;
pub use project::{Project, ProjectPlan, compile_project};
pub mod presentation;
pub mod review;
mod rig;
mod scene;
mod sensors;
pub mod session;
mod snapshot;
pub use snapshot::WorldSnapshot;
#[cfg(test)]
mod tests;
pub mod trials;
#[cfg(target_arch = "wasm32")]
mod web;

use cargo::Cargo;
pub use cargo::loads::Dressing;
pub use checkpoint::input_bytes;
pub use contact_scene::SceneEdits;
use devices::Device;
use drives::Drive;
use layout::{Contact, Layout};
use oip_contact::bridge;
use plc::Group as Plc;
use rig::Rig;
pub use scene::compile_scene;
use sensors::{Grid, Sensors};
use serde::Deserialize;
use serde_json::{Map, Value};
mod plc;

pub type Tags = Map<String, Value>;

mod frame;
use frame::put;
pub use frame::{Fields, Frame};

fn scratch(world: usize, values: &[f32]) {
    bridge::with_buffers(world, |b| {
        b.scratch.clear();
        b.scratch.extend_from_slice(values);
    })
    .expect("active world");
}
fn read(world: usize, count: usize) -> Vec<f32> {
    bridge::with_buffers(world, |b| b.scratch[..count].to_vec()).expect("active world")
}

#[derive(Deserialize)]
struct Factory {
    version: u32,
    hz: u32,
    layout: Option<Layout>,
    #[serde(default)]
    guided: Value,
    #[serde(default)]
    transfer: Option<guided::Transfer>,
    parts: Vec<PartLayout>,
    #[serde(default)]
    cargo: Value,
    plc: Value,
    #[serde(default)]
    parents: std::collections::HashMap<String, String>,
    #[serde(default, rename = "partNames")]
    part_names: std::collections::HashMap<String, String>,
}

/// Keep large logic images out of the JSON rows a trial plan retains.
/// Physical components still need their scene-specific settings at startup.
#[derive(Deserialize)]
#[serde(try_from = "Value")]
struct PartLayout {
    row: Value,
    programs: Box<[devices::LogicTemplate]>,
}

impl TryFrom<Value> for PartLayout {
    type Error = String;

    fn try_from(mut row: Value) -> Result<Self, String> {
        let mut programs = Vec::new();
        if let Some(ops) = row.get_mut("ops").and_then(Value::as_array_mut) {
            for op in ops {
                if op["kind"] == "logic" {
                    programs.push(devices::LogicTemplate::parse(op)?);
                    *op = serde_json::json!({"kind":"logic"});
                }
            }
        }
        Ok(Self {
            row,
            programs: programs.into_boxed_slice(),
        })
    }
}

#[derive(Clone)]
enum Behavior {
    Passive,
    Device(Box<Device>),
    Feed(usize),
    Controller,
}
#[derive(Clone)]
struct Part {
    id: String,
    frame: Frame,
    rig: Option<Box<Rig>>,
    drive: Option<Box<Drive>>,
    sensors: Sensors,
    behavior: Behavior,
}

impl Part {
    fn new(cfg: Value, limit: usize) -> Result<Self, String> {
        Self::bind(&PartLayout::try_from(cfg)?, limit, None)
    }

    fn bind(layout: &PartLayout, limit: usize, cargo: Option<&Cargo>) -> Result<Self, String> {
        let cfg = &layout.row;
        let id = cfg["id"].as_str().ok_or("missing part id")?.to_owned();
        let mut rig = if cfg["rig"].is_object() {
            Some(Box::new(Rig::new(&cfg["rig"])?))
        } else {
            None
        };
        let mut drive = if cfg["slots"].as_array().is_some_and(|s| !s.is_empty()) {
            Some(Box::new(Drive::new(cfg, limit)?))
        } else {
            None
        };
        let mut behavior = match cfg["kind"].as_str().unwrap_or("") {
            "passive" => Behavior::Passive,
            "robot" | "agv" | "dispenser" | "wrapper" | "gantry" if rig.is_some() => {
                Behavior::Controller
            }
            "" if cargo.is_some_and(|c| c.feed_row(&id).is_some()) => Behavior::Feed(bus::OPEN),
            "button" | "camera" => Behavior::Device(Box::new(Device::bind(cfg, &layout.programs)?)),
            "" if drive.is_some()
                || cfg["reader"].is_object()
                || cfg["ops"].as_array().is_some_and(|ops| !ops.is_empty()) =>
            {
                Behavior::Device(Box::new(Device::bind(cfg, &layout.programs)?))
            }
            _ => {
                return Err(format!(
                    "Unsupported native part {id} ({})",
                    cfg["packageId"]
                ));
            }
        };
        let mut sensors = Sensors::deserialize(cfg).map_err(|e| format!("{id} sensors: {e}"))?;
        if let Behavior::Device(d) = &behavior {
            sensors.sink = d.sink_zone().map(str::to_owned);
            sensors.facing = d.reads_facing();
        }
        sensors.bind(rig.as_deref());
        if let Behavior::Device(d) = &mut behavior {
            for zone in d.zones() {
                sensors.collect_zone(zone)?;
            }
            d.set_floor(cfg["pos"][1].as_f64().unwrap_or(0.));
        }
        if let Some(rig) = &mut rig {
            rig.bind_magazines(&id, &cfg["rig"], &mut sensors)?;
            if let Behavior::Device(d) = &mut behavior {
                d.bind_grips(rig)?;
            }
            if let Some(drive) = &mut drive {
                drive.bind_grip(rig);
            }
        }
        if let Behavior::Device(d) = &mut behavior {
            d.bind_sensors(&sensors);
        }
        Ok(Self {
            id,
            frame: Frame::default(),
            rig,
            drive,
            sensors,
            behavior,
        })
    }
}

/// Ordered views into the part table. Scene edits can shift a row but a
/// step never changes its components.
#[derive(Clone, Default)]
struct Components {
    wake: drives::Wake,
    scripts: std::collections::HashMap<String, Vec<usize>>,
    machines: Vec<usize>,
    rigs: Vec<usize>,
    links: Vec<usize>,
    beams: Vec<usize>,
}

impl Components {
    fn bind(parts: &[Part]) -> Self {
        let mut rows = Self::default();
        for (i, part) in parts.iter().enumerate() {
            if let Behavior::Device(device) = &part.behavior
                && let Some(id) = device.script_id()
            {
                rows.scripts.entry(id.to_owned()).or_default().push(i);
            }
            if !matches!(part.behavior, Behavior::Passive)
                || part.drive.is_some()
                || part.sensors.has_queries()
                || part.rig.as_ref().is_some_and(|r| r.has_magazines())
            {
                rows.machines.push(i);
            }
            if let Some(rig) = &part.rig {
                rows.rigs.push(i);
                if rig.can_move() {
                    rows.links.push(i);
                }
            }
            if part.sensors.has_beams() {
                rows.beams.push(i);
            }
        }
        rows
    }
}

pub struct World {
    // Contact worlds are indexed in thread-local storage.
    thread: std::marker::PhantomData<std::rc::Rc<()>>,
    contact: Option<Contact>,
    guided: Option<guided::Line>,
    bus: bus::Bus,
    cargo: Cargo,
    plc: Option<Plc>,
    monitors: breakpoints::Monitors,
    inputs: Tags,
    // setDrivenTags declares the leading rows. The PLC appends any
    // remaining outputs so an attachment can replace just those rows.
    driven: Tags,
    requested_drives: usize,
    commands: Tags,
    grid: Grid,
    components: Components,
    parts: Vec<Part>,
    reloaded_scripts: std::collections::HashSet<String>,
    parents: std::collections::HashMap<String, String>,
    facets: Vec<[f64; 16]>,
    hz: u32,
    steps: u64,
    guided_steps: u64,
    guided_frame: bool,
    recording: std::cell::RefCell<oip_recording::state::State>,
    scanned_through: u64,
    physics_time: std::time::Duration,
    plc_time: std::time::Duration,
}

impl World {
    pub fn load(data: &[u8]) -> Result<Self, String> {
        Self::with_program(data, None)
    }
    /// Replace the program at startup while retaining the scene's I/O bindings.
    pub fn with_program(data: &[u8], source: Option<&str>) -> Result<Self, String> {
        let cfg: Factory =
            serde_json::from_slice(data).map_err(|e| format!("invalid world: {e}"))?;
        Self::build(cfg, source)
    }

    /// Use the editor's compiled bindings without a second JSON conversion.
    pub fn from_plan(plan: Value) -> Result<Self, String> {
        let cfg = serde_json::from_value(plan).map_err(|e| format!("invalid world: {e}"))?;
        Self::build(cfg, None)
    }

    fn build(mut cfg: Factory, source: Option<&str>) -> Result<Self, String> {
        scene::resolve_controller(&mut cfg.plc)?;
        if let Some(source) = source {
            if !cfg.plc.is_object() || cfg.plc.get("members").is_some() {
                return Err("the scene has no PLC port bindings".into());
            }
            cfg.plc["source"] = source.into();
        }
        Self::instantiate(&cfg, &cfg.plc, None)
    }

    fn instantiate(
        cfg: &Factory,
        controller: &Value,
        images: Option<&[plc::ControllerImage]>,
    ) -> Result<Self, String> {
        if cfg.version != 1 || cfg.hz == 0 {
            return Err("unsupported world format or step rate".into());
        }
        let (contact, cargo, facets) = match &cfg.layout {
            Some(layout) if cfg.guided.is_null() => {
                let contact = layout.load()?;
                let cargo = Cargo::new(contact.0, &cfg.cargo)?;
                (Some(contact), cargo, layout.facets.clone())
            }
            None if cfg.guided.is_object() && cfg.cargo.is_null() => {
                (None, Cargo::default(), Vec::new())
            }
            _ => return Err("expected one contact or guided layout".into()),
        };
        let mut parts = cfg
            .parts
            .iter()
            .map(|cfg| Part::bind(cfg, facets.len(), Some(&cargo)))
            .collect::<Result<Vec<_>, _>>()?;
        if let Some(layout) = &cfg.layout {
            layout.bind_surfaces(&mut parts);
        }
        let guided = (!cfg.guided.is_null())
            .then(|| guided::Line::new(&cfg.guided, cfg.hz, &parts, cfg.transfer.clone()))
            .transpose()?;
        let plc = if controller.is_null() {
            None
        } else {
            Plc::check_frequency(controller, cfg.hz)?;
            Some(Plc::from_images(controller, images)?)
        };
        let driven: Tags = plc
            .iter()
            .flat_map(Plc::driven)
            .map(|name| (name, Value::Bool(true)))
            .collect();
        if guided
            .as_ref()
            .is_some_and(|line| driven.keys().any(|tag| line.owns_eye(tag)))
        {
            return Err("A controller driving a presence sensor requires general contact".into());
        }
        let commands = driven
            .keys()
            .map(|k| (k.clone(), Value::Bool(false)))
            .collect();
        let mut world = Self {
            thread: std::marker::PhantomData,
            contact,
            guided,
            bus: bus::Bus::default(),
            cargo,
            plc,
            monitors: Default::default(),
            inputs: Tags::new(),
            components: Components::bind(&parts),
            parts,
            reloaded_scripts: Default::default(),
            parents: cfg.parents.clone(),
            driven,
            requested_drives: 0,
            commands,
            facets,
            grid: Grid::default(),
            hz: cfg.hz,
            steps: 0,
            guided_steps: 0,
            guided_frame: false,
            recording: Default::default(),
            scanned_through: 0,
            physics_time: std::time::Duration::ZERO,
            plc_time: std::time::Duration::ZERO,
        };
        world.event_names().clone_from(&cfg.part_names);
        world.bind_bus();
        Ok(world)
    }
    pub fn steps(&self) -> u64 {
        self.steps
    }

    pub fn hz(&self) -> u32 {
        self.hz
    }
    pub fn scans(&self) -> u64 {
        self.plc.as_ref().map_or(0, Plc::scans)
    }
    pub fn products(&self) -> usize {
        self.guided
            .as_ref()
            .map_or(self.cargo.boxes.len(), |g| g.products())
    }

    pub fn is_guided(&self) -> bool {
        self.guided.is_some()
    }

    fn contact_id(&self) -> usize {
        self.contact.as_ref().expect("a contact layout").0
    }

    pub fn active_bodies(&self) -> usize {
        self.guided
            .as_ref()
            .map_or_else(|| bridge::active_count(self.contact_id()), |g| g.active())
    }

    pub fn timings(&self) -> (std::time::Duration, std::time::Duration) {
        (self.physics_time, self.plc_time)
    }

    /// Borrow current product poses in the solver's row order until the next step.
    pub fn motion(&self) -> impl ExactSizeIterator<Item = (u32, &[f32; 7])> {
        (0..self.products()).map(|index| {
            if let Some(line) = &self.guided {
                return line.motion_row(index);
            }
            let item = &self.cargo.boxes[index];
            (item.id, &item.pose)
        })
    }

    pub fn frames(&self) -> impl ExactSizeIterator<Item = (&str, &Frame)> {
        self.parts.iter().map(|p| (p.id.as_str(), &p.frame))
    }

    pub fn outputs(&self) -> &Tags {
        &self.commands
    }
    /// A field input stays at its last value until the caller changes it.
    pub fn input(&mut self, name: &str, value: Value) -> Result<(), String> {
        self.plc.as_ref().ok_or("the scene has no PLC")?;
        let Some(text) = self.bus.input_is_text(name) else {
            return Err(format!("unknown PLC input {name}"));
        };
        if text && !value.is_string() {
            return Err(format!("expected text input {name}"));
        }
        if !text && !value.is_number() && !value.is_boolean() {
            return Err(format!("expected boolean or numeric input {name}"));
        }
        self.bus.set_override(name, &value);
        if let Some(slot) = self.inputs.get_mut(name) {
            *slot = value;
        } else {
            self.inputs.insert(name.into(), value);
        }
        Ok(())
    }
    pub fn operable(&self) -> impl Iterator<Item = &str> {
        self.parts
            .iter()
            .filter_map(|p| match &p.behavior {
                Behavior::Device(d) if d.can_operate() => Some(p.id.as_str()),
                Behavior::Controller if p.rig.as_ref().is_some_and(|r| r.can_operate()) => {
                    Some(p.id.as_str())
                }
                Behavior::Feed(_) => Some(p.id.as_str()),
                _ => None,
            })
            .chain(self.guided.iter().flat_map(|g| g.operable()))
    }

    pub fn use_part(&mut self, id: &str) -> Result<(), String> {
        if self.guided.as_mut().is_some_and(|g| g.use_part(id)) || self.cargo.use_feed(id) {
            return Ok(());
        }
        if let Some(part) = self.parts.iter_mut().find(|p| p.id == id) {
            let operated = match &mut part.behavior {
                Behavior::Device(d) => d.operate(),
                Behavior::Controller => part.rig.as_mut().is_some_and(|r| r.operate()),
                _ => false,
            };
            if operated {
                return Ok(());
            }
        }
        Err(format!("no operable device {id}"))
    }

    /// What a camera read in one picture. An edit can remove the camera while
    /// the picture is read, so an unknown id changes nothing.
    pub fn camera_result(&mut self, id: &str, picture: devices::Picture) {
        let now = self.steps as f64 / f64::from(self.hz);
        if let Some(Behavior::Device(d)) = self
            .parts
            .iter_mut()
            .find(|p| p.id == id)
            .map(|p| &mut p.behavior)
        {
            d.see(picture, now);
        }
    }

    /// A PLC write or scene edit settles the scans due at this boundary.
    /// The next step reuses those outputs, including when paused.
    pub fn settle_scans(&mut self) -> Result<(), String> {
        self.try_scans().map_err(plc::ScanError::into_string)
    }

    fn try_scans(&mut self) -> Result<(), plc::ScanError> {
        if self.scanned_through != self.steps
            && let Some(plc) = &mut self.plc
        {
            let scan = Instant::now();
            self.bus
                .with_overrides(|bus| plc.scan_bus(self.steps, &mut self.commands, bus))?;
            self.plc_time += scan.elapsed();
            self.scanned_through = self.steps;
        }
        Ok(())
    }

    pub fn step(&mut self) -> Result<(), String> {
        self.settle_scans()?;
        self.step_after_scan()
    }

    // Capture a fault at the completed tick, before even culling or releasing cargo.
    fn step_after_scan(&mut self) -> Result<(), String> {
        let dt = 1. / self.hz as f64;
        if self.contact.is_some() {
            self.cargo.step_count = self.steps;
            self.cargo.release_parcels()?;
            let lost = self.cargo.cull()?;
            if !lost.is_empty() {
                self.monitors.note_lost(lost);
            }
            self.cargo.latch_feeds(&self.parts);
            self.grid.begin();
        }
        if self.guided.is_some() {
            self.step_guided()?;
            if self.guided_exit()
                && self
                    .guided
                    .as_ref()
                    .is_some_and(|line| line.transfer.is_some())
            {
                self.transfer_guided_to_contact(&Value::Null, &[])?
                    .ok_or("Could not bind the project's contact layout")?;
            }
            return Ok(());
        }
        self.guided_frame = false;
        let world = self.contact_id();
        let bus = &mut self.bus;
        bus.begin_step();
        self.components.wake.started.clear();
        for &i in &self.components.machines {
            let p = &mut self.parts[i];
            p.sensors
                .weigh(world, &mut self.cargo, &mut self.grid, dt)?;
            let readings = p.sensors.sample(world, &self.cargo, &mut self.grid);
            let frame = &mut p.frame;
            let published = frame.tags.len();
            let part_start = self.cargo.boxes.len();
            let mut velocity = [0.; 3];
            match &mut p.behavior {
                Behavior::Feed(slot) => self.cargo.step(*slot, bus, dt, frame)?,
                Behavior::Device(d) => {
                    d.sense(readings, &readings.mouth, &self.cargo, bus, self.hz);
                    d.receive_text(bus.link_tags(), &self.commands);
                    d.tick_attached(
                        frame,
                        dt,
                        readings,
                        (
                            p.drive.as_deref_mut().filter(|d| d.mixed),
                            p.rig.as_deref_mut(),
                        ),
                        bus,
                    )?;
                    d.pose_rows(p.rig.as_deref_mut(), frame);
                    if let Some(rig) = &mut p.rig {
                        rig.drive_belts(
                            world,
                            &mut self.facets,
                            &mut self.components.wake.started,
                        )?;
                        d.drive_vehicle(rig, dt, frame);
                    }
                    d.apply_cargo(&mut self.cargo, p.rig.as_deref())?;
                    if let Some(offset) = d.spawn.take() {
                        self.cargo.dispense_at(&p.id, [offset])?;
                    }
                    if let Some(q) = &mut d.queue {
                        q.made = self.cargo.release_batch(&p.id, q.offset, q.start, dt)?;
                    }
                    velocity = d.velocity;
                    if d.mark_scanned
                        && let Some(row) = readings.read
                    {
                        self.cargo.scan(row);
                    }
                }
                _ => {}
            }
            // Magazines use the remaining spawn budget and the measured pose
            // before a controller moves its joints or drives the whole rig.
            if let Some(rig) = &mut p.rig
                && rig.has_magazines()
            {
                rig.step_magazines(&p.id, self.hz, readings, &mut self.cargo, part_start, frame)?;
            }
            match &mut p.behavior {
                Behavior::Device(d) if d.despawn() => {
                    if self.cargo.boxes.len() != part_start {
                        let rows = readings.sink_rows(world, &self.cargo, &mut self.grid);
                        self.cargo.remove_rows(rows)?;
                    } else {
                        self.cargo.remove_rows(&readings.mouth)?;
                    }
                }
                Behavior::Controller => {
                    let r = p.rig.as_mut().unwrap();
                    r.step(dt, bus, &readings.machine, &mut frame.tags)?;
                    if let Some(msg) = r.take_failure() {
                        self.monitors.note_failed(&p.id, r.root_pos(), msg);
                    }
                    r.frame(frame);
                    if !r.dispenser().is_empty() {
                        self.cargo.dispense(&p.id, r.dispenser())?;
                    }
                    let (join, film_top) = r.wrapper();
                    if join || film_top > 0. {
                        self.cargo.wrap(&p.id, join, &readings.station)?;
                        if film_top > 0. {
                            self.cargo.dress(
                                &p.id,
                                film_top,
                                r.pose("carriage"),
                                &readings.station,
                            );
                        }
                    }
                }
                _ => {}
            }
            if let Behavior::Device(d) = &mut p.behavior {
                d.change_products(&p.id, &mut self.cargo)?;
            }
            if let Some(d) = &mut p.drive {
                d.tick(
                    world,
                    &mut self.facets,
                    dt,
                    bus,
                    readings.flex,
                    frame,
                    p.rig.as_deref_mut(),
                    velocity,
                    &mut self.components.wake.started,
                )?;
            }
            if !matches!(p.behavior, Behavior::Controller)
                && let Some(r) = p.rig.as_mut()
            {
                r.sync_joints(&frame.joints);
            }
            if let Behavior::Device(d) = &mut p.behavior {
                d.collect_physical(frame, bus)?;
            }
            if published != frame.tags.len() {
                bus.tag_revision = bus.tag_revision.wrapping_add(1);
            }
        }
        self.capture_flow();
        self.components.wake.apply(world, &self.cargo);
        self.drive_controls()?;
        for &i in &self.components.rigs {
            let p = &mut self.parts[i];
            let r = p.rig.as_mut().unwrap();
            r.drive(world)?;
            r.grip(&mut self.cargo, &p.id)?;
            p.sensors.update(r);
        }
        self.integrate()
    }

    fn integrate(&mut self) -> Result<(), String> {
        let solve = Instant::now();
        let fault = bridge::step(self.contact_id(), (1. / self.hz as f64) as f32);
        self.physics_time += solve.elapsed();
        if fault != 0 {
            return Err(format!("contact fault {fault} at step {}", self.steps + 1));
        }
        self.cargo.sample()?;
        self.steps += 1;
        Ok(())
    }
}
