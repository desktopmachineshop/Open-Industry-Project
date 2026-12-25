//! Adapt the scene compiler's bound devices to the same signal and motion
//! kernels used by the editor. Outputs keep declaration order for recordings.
use crate::bus::{Bus, Input, OPEN, Physical, Signal};
use crate::frame::{Field, Fields, SinkFields};
use crate::put;
use crate::{Drive, Frame, Rig, Sensors, Tags, sensors::BeamSlot};
use oip_kernel::Stroke;
use oip_signals::devices::{
    MAGAZINE, POSITION_DRIVE, ROW_POSE, SERVO_DRIVE, TEXT_MATCH, TEXT_SOURCE, VEHICLE, ZONE_DRESS,
    ZONE_JOIN, ZONE_MARK, ZONE_PRODUCT, ZONE_SENSOR,
};
use oip_signals::{
    builtin,
    devices::{AGAIN, CARGO_MARK, CARGO_MASS, CONTACT, LOAD_CELL, Plan, cargo_flags},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

// Component opcodes and output flags in oip-signals.
const SURFACE: u8 = 0;
const PRESENCE: u8 = 1;
const DISTANCE: u8 = 2;
const INDICATOR: u8 = 3;
const JOINT: u8 = 4;
const GATE: u8 = 5;
const TRANSFER: u8 = 6;
const CURTAIN: u8 = 7;
const COLOR: u8 = 8;
const CYLINDER: u8 = 9;
const GRIPPER: u8 = 10;
const SOURCE: u8 = 11;
const SINK: u8 = 12;
const LOGIC: u8 = 13;
const LAMP_BANK: u8 = 14;
const LIT: u32 = 2;
const WRITE: u32 = 4;
const HIGH: u32 = 8;
const MUTING: u32 = 16;

fn key<'a>(v: &'a Value, name: &str) -> &'a str {
    v[name].as_str().unwrap_or_default()
}

fn number(value: &Value) -> f64 {
    value.as_f64().unwrap_or_else(|| f64::from(value == true))
}

fn signal(tags: &Fields, name: &str) -> f64 {
    tags.get(name).map_or(0., number)
}

mod logic;
pub(super) use logic::Template as LogicTemplate;
use logic::{Logic, Script};

#[derive(Clone)]
struct Component {
    op: Operation,
    code: u8,
    tag: Field,
    auxiliary_name: String,
    beam_name: String,
    beam: BeamSlot,
    command: Input,
    auxiliary: Input,
    stroke: Stroke,
    on: bool,
    position: f64,
    requires: Option<usize>,
}

// Only the bindings for the chosen operation survive scene compilation.
// Keep uncommon, multi-field devices out of the single-eye allocation.
#[derive(Clone)]
enum Operation {
    Surface {
        /// The script's own run output, when it gives one.
        run_from: Option<LocalPort>,
        /// Its place among the part's drives.
        motor: usize,
        /// The direction of travel on the drive's own deck, in degrees.
        angle: Target,
    },
    Logic(Box<Logic>),
    Light {
        lamp: Field,
        grip: Option<Box<Gripper>>,
    },
    Source {
        count: Field,
        display: Field,
        configured: bool,
        offset: [f64; 3],
        batch: bool,
        run: Target,
    },
    Sink(Box<Sink>),
    Bank(Box<Bank>),
    LoadCell(usize),
    Cargo(Box<CargoPort>),
    Beam {
        mark: String,
        lamp: Field,
        curtain: Option<Box<[Field; 2]>>,
    },
    Actuator(Box<Actuator>),
    Position(Box<PositionDrive>),
    Servo(Box<ServoDrive>),
    Magazine(Box<Stock>),
    Zone(Box<ZonePort>),
    Text(Box<TextPort>),
    Row(Box<RowPose>),
    Vehicle(Box<Vehicle>),
}

/// The script's outputs that place the items of one row.
#[derive(Clone)]
struct RowPose {
    row: String,
    index: usize,
    /// The first output and the count, for each axis it commands.
    axes: [Option<(usize, usize)>; 6],
    /// PLC units per radian.
    scale: f64,
    speed: Option<(usize, usize)>,
    grip: Option<(usize, usize)>,
    /// Reports each item that holds a load.
    holding: Vec<Field>,
}

#[derive(Clone)]
struct Gripper {
    link: String,
    index: crate::rig::GripIndex,
    holding: Field,
}

#[derive(Clone)]
struct PositionDrive {
    axis: Field,
    min: f64,
    max: f64,
    speed: f64,
    /// A two-position command. False or undriven goes to `min`.
    command: bool,
    /// PLC units per joint unit.
    scale: f64,
    target: Target,
    position: Field,
    arrived: Field,
    ends: [Field; 2],
}

/// The script's commands to one magazine of its rig.
#[derive(Clone)]
struct Stock {
    link: String,
    index: usize,
    count: Field,
    empty: Field,
}

#[derive(Clone)]
struct Bank {
    initial: f64,
    test: f64,
    mask: f64,
    value: Field,
    lamps: Vec<Field>,
}

#[derive(Clone)]
struct Actuator {
    joint: Field,
    hand: Field,
    nc: bool,
    speed: f64,
    fpm: bool,
    report: ActuatorReport,
}

#[derive(Clone)]
enum ActuatorReport {
    Position(Field),
    Ends([Field; 2]),
    Gate,
    Speed([Field; 2]),
}

mod cargo_port;
mod component;
use cargo_port::CargoPort;
mod panel;
mod servo;
mod transfer;
use panel::Panel;
pub use panel::Picture;
use servo::{ServoDrive, Target};
mod text_port;
mod vehicle;
use text_port::TextPort;
use vehicle::Vehicle;
mod zone_port;
use zone_port::ZonePort;

#[derive(Clone)]
struct Presence {
    last: Option<(i32, bool, f64)>,
}

#[derive(Clone)]
struct Sink {
    zone: String,
    only: String,
    nc: bool,
    range: f64,
    output: SinkFields,
    remove: bool,
    total: f64,
    rate: f64,
    cycle: f64,
}

/// A spawner whose items wait for room. The cargo owns the items that wait.
#[derive(Clone)]
pub(super) struct Queue {
    pub offset: [f64; 3],
    pub start: bool,
    pub made: f64,
}

#[derive(Clone)]
pub struct Device {
    presence: Option<Presence>,
    plan: Plan,
    components: Vec<Component>,
    io: LogicIo,
    forward: [f64; 2],
    panel: Option<Box<Panel>>,
    used: bool,
    pub velocity: [f64; 3],
    pub mark_scanned: bool,
    cargo_ports: Box<[usize]>,
    text_ports: Box<[usize]>,
    row_ports: Box<[usize]>,
    vehicle: Option<usize>,
    lens: BeamSlot,
    color: [f64; 3],
    has_source: bool,
    pub(super) spawn: Option<[f64; 3]>,
    pub(super) queue: Option<Queue>,
    sink: Option<usize>,
}

#[derive(Clone, Default)]
struct LogicIo {
    row: Option<usize>,
    pending: bool,
    #[cfg(test)]
    scans: usize,
    outputs: HashMap<String, usize>,
    previous: Vec<(usize, f64)>,
    order: Vec<usize>,
    aligned: bool,
    physical_width: usize,
    physical: Vec<(usize, Physical, usize)>,
    local: HashMap<String, usize>,
    removed: bool,
    initial: Option<Fields>,
}

// Bind a local sample once. Reading the live frame while devices publish
// would make feedback depend on declaration order.
#[derive(Clone)]
struct LocalPort {
    name: String,
    slot: usize,
}

impl LocalPort {
    fn new(name: &str) -> Self {
        Self {
            name: name.into(),
            slot: OPEN,
        }
    }

    fn bind(&mut self, io: &mut LogicIo, frame: &Frame) {
        self.slot = io.remember(&self.name, &frame.tags);
    }

    fn value(&self, io: &LogicIo) -> f64 {
        io.previous[self.slot].1
    }
}

impl LogicIo {
    fn remember(&mut self, name: &str, tags: &Fields) -> usize {
        if let Some(&index) = self.local.get(name) {
            return index;
        }
        let index = self.previous.len();
        let pin = self.outputs.get(name).copied().unwrap_or(OPEN);
        self.previous.push((pin, signal(tags, name)));
        if pin == OPEN && !name.is_empty() {
            self.local.insert(name.to_owned(), index);
        }
        index
    }

    fn order(&mut self, tags: &Fields) {
        self.order.clear();
        self.order.extend(
            tags.keys()
                .map(|name| self.outputs.get(name).copied().unwrap_or(OPEN)),
        );
    }
}

impl Device {
    // The OIP binder appends its single logic row after all physical rows.
    fn script(&self) -> Option<&Script> {
        let Operation::Logic(logic) = &self.components.last()?.op else {
            return None;
        };
        logic.script()
    }

    pub(super) fn script_id(&self) -> Option<&str> {
        self.script().map(|s| s.id.as_str())
    }

    pub(super) fn prepare_logic(
        &self,
        interface: &str,
        declaration: &Value,
        registers: &mut [f64],
        code: &[f64],
    ) -> Result<Option<oip_signals::devices::LogicImage>, String> {
        let Some(script) = self.script().filter(|s| s.interface == interface) else {
            return Ok(None);
        };
        oip_components::bind_parameters(declaration, &script.params, |slot, value| {
            *registers.get_mut(slot)? = value;
            Some(())
        })?;
        let row = self.components.len() - 1;
        self.plan
            .prepare_logic(row, registers, code)
            .map(Some)
            .ok_or_else(|| "Invalid replacement logic".into())
    }

    pub(super) fn install_logic(&mut self, edit: oip_signals::devices::LogicImage) {
        self.plan.install_logic(self.components.len() - 1, edit);
        self.io.pending = true;
    }

    pub(crate) fn retire_tags(&mut self) {
        self.io.initial = Some(Fields::new());
    }

    pub(super) fn bind_bus(&mut self, bus: &mut Bus, driven: &Tags, frame: &Frame) {
        let io = &mut self.io;
        io.physical.clear();
        io.physical_width = 0;
        if let Some(panel) = &mut self.panel {
            panel.bind_bus(bus, driven);
        }
        for component in &mut self.components {
            // Distance and color always publish a measurement. Only a
            // presence sensor or curtain can display a command instead.
            component.command = if matches!(component.code, DISTANCE | COLOR) {
                Input::default()
            } else {
                Input::bind(bus, driven, &component.tag.name)
            };
            component.auxiliary = Input::bind(bus, driven, &component.auxiliary_name);
        }
        io.outputs.clear();
        io.previous.clear();
        io.local.clear();
        io.row = self
            .components
            .iter()
            .any(|c| c.code == LOGIC)
            .then(|| bus.logic_row());
        io.pending = true;
        let replacing = io.initial.is_some();
        let reset = frame.tags.is_empty() || replacing;
        let mut initial = Fields::new();
        let pure = self.components.iter().all(|op| op.code == LOGIC) && self.panel.is_none();
        for logic in self.components.iter_mut().filter_map(|c| match &mut c.op {
            Operation::Logic(logic) => Some(logic),
            _ => None,
        }) {
            logic.bind_outputs(io, bus, (pure && reset).then_some(&mut initial));
        }
        for component in &mut self.components {
            if let Operation::Surface {
                run_from, angle, ..
            } = &mut component.op
            {
                if let Some(local) = run_from {
                    local.bind(io, frame);
                }
                if let Target::Signal(local) = angle {
                    local.bind(io, frame);
                }
            }
            let target = match &mut component.op {
                Operation::Position(axis) => Some(&mut axis.target),
                Operation::Servo(servo) => Some(&mut servo.target),
                Operation::Source { run, .. } => Some(run),
                _ => None,
            };
            if let Some(Target::Signal(local)) = target {
                local.bind(io, frame);
            }
            match &mut component.op {
                Operation::Cargo(port) => port.bind(io, frame, bus, driven),
                Operation::Zone(port) => port.bind(io, frame),
                Operation::Text(port) => {
                    for local in port.locals() {
                        local.bind(io, frame);
                    }
                }
                _ => (),
            }
            let Operation::Logic(logic) = &mut component.op else {
                continue;
            };
            logic.bind_inputs(io, bus, driven, frame);
        }
        if let Some(row) = self.vehicle
            && let Operation::Vehicle(vehicle) = &self.components[row].op
        {
            vehicle.start(io, frame);
        }
        if !io.outputs.is_empty() {
            io.initial = if !initial.is_empty() && reset {
                Some(initial)
            } else if replacing {
                Some(Fields::new())
            } else {
                None
            };
            let tags = io.initial.as_ref().unwrap_or(&frame.tags);
            io.order = tags
                .keys()
                .map(|name| io.outputs.get(name).copied().unwrap_or(OPEN))
                .collect();
            io.aligned = pure
                && self.components.len() == 1
                && matches!(&self.components[0].op, Operation::Logic(logic) if logic.aligned(&io.order));
        }
    }

    pub(super) fn collect_physical(&mut self, frame: &Frame, bus: &mut Bus) -> Result<(), String> {
        let io = &mut self.io;
        if frame.tags.len() == io.outputs.len() && io.local.is_empty() {
            return Ok(());
        }
        if std::mem::take(&mut io.removed) {
            for (tag, &slot) in &io.local {
                if !frame.tags.contains_key(tag) {
                    io.pending |= io.previous[slot].1 != 0.;
                    io.previous[slot].1 = 0.;
                }
            }
        }
        if io.physical_width != frame.tags.len() {
            io.physical_width = frame.tags.len();
            io.physical.clear();
            // A single local sensor can share a frame with thousands of
            // sleeping logic outputs. Visit just the physical readers.
            for (i, name) in frame.tags.keys().enumerate() {
                if io.outputs.contains_key(name) {
                    continue;
                }
                let pin = bus.physical(name);
                let local = io.local.get(name).copied().unwrap_or(OPEN);
                if local != OPEN || !matches!(pin, Physical::Open) {
                    io.physical.push((i, pin, local));
                }
            }
        }
        // Encoder and sensor writes become visible together next tick.
        for &(i, pin, local) in &io.physical {
            let (name, value) = frame.tags.get_index(i).unwrap();
            if local != OPEN {
                let next = number(value);
                let previous = &mut io.previous[local].1;
                io.pending |= next.to_bits() != previous.to_bits();
                *previous = next;
            }
            bus.collect(pin, name, value)?;
        }
        Ok(())
    }

    pub(super) fn panel_idle(&self) -> bool {
        if let Some(panel) = self.panel.as_deref() {
            panel.idle(&self.plan)
        } else {
            matches!(self.components.as_slice(), [lamp] if lamp.code == LAMP_BANK)
                && !self.io.pending
        }
    }

    pub fn can_operate(&self) -> bool {
        self.panel.as_deref().is_some_and(Panel::can_operate)
            || self.components.iter().any(|c| {
                c.code == LAMP_BANK
                    || matches!(&c.op, Operation::Actuator(a) if !a.hand.name.is_empty())
            })
    }

    /// Take what a camera read in a picture. Another device ignores it.
    pub(super) fn see(&mut self, picture: Picture, now: f64) {
        if let Some(panel) = self.panel.as_deref_mut() {
            panel.see(picture, now);
        }
    }

    pub fn operate(&mut self) -> bool {
        self.used = self.can_operate();
        self.used
    }

    pub(crate) fn restore_sink(&mut self, count: f64, time: f64) -> Result<(), String> {
        let row = self.sink.ok_or("Expected a despawner sink")?;
        let Operation::Sink(sink) = &self.components[row].op else {
            unreachable!()
        };
        self.plan.component_bind(
            row,
            SINK,
            sink.nc,
            sink.range,
            self.components[row].stroke.stroke,
            count,
            time,
        );
        Ok(())
    }

    pub(crate) fn restore_motion(
        &mut self,
        position: f64,
        active: bool,
        used: bool,
    ) -> Result<(), String> {
        let component = self
            .components
            .iter_mut()
            .find(|c| c.code == JOINT)
            .ok_or("Expected a joint actuator")?;
        component.position = position;
        component.on = active;
        self.used = used;
        Ok(())
    }

    pub fn new(cfg: &Value) -> Result<Self, String> {
        Self::bind(cfg, &[])
    }

    pub(super) fn bind(cfg: &Value, programs: &[LogicTemplate]) -> Result<Self, String> {
        let mut programs = programs.iter();
        let mut plan = Plan::default();
        let mut components = Vec::new();
        if let Some(ops) = cfg["ops"].as_array() {
            for op in ops {
                let component =
                    Component::bind(op, &mut plan, &components, &mut programs, &cfg["loadCells"])?;
                if component.code == SURFACE && cfg["slots"].as_array().is_none_or(Vec::is_empty) {
                    return Err("Surface drive requires a conveying deck".into());
                }
                if component.code == GRIPPER && !cfg["rig"].is_object() {
                    return Err("Gripper requires a rig".into());
                }
                components.push(component);
            }
        }
        let panel = Panel::bind(cfg, &mut plan)?;
        let mut sinks = components
            .iter()
            .enumerate()
            .filter(|(_, c)| c.code == SINK);
        let sink = sinks.next().map(|(row, _)| row);
        if sinks.next().is_some() {
            return Err("Multiple despawners require the part host".into());
        }
        let mut sources = components.iter().filter(|c| c.code == SOURCE);
        let source = sources.next();
        let has_source = source.is_some();
        let queue = source.and_then(|c| match c.op {
            Operation::Source {
                offset,
                configured: true,
                batch: true,
                ..
            } => Some(Queue {
                offset,
                start: false,
                made: 0.,
            }),
            _ => None,
        });
        if sources.next().is_some() {
            return Err("Multiple spawners require the part host".into());
        }
        // A single unfiltered eye owns its frame. A compound device can
        // overwrite a lamp or tag in another component or drive.
        let presence = match components.as_slice() {
            [c] if c.code == PRESENCE
                && matches!(&c.op,Operation::Beam{mark,..} if mark.is_empty())
                && panel.is_none()
                && cfg["slots"].as_array().is_none_or(Vec::is_empty) =>
            {
                Some(Presence { last: None })
            }
            _ => None,
        };
        let ports = |wanted: fn(&Operation) -> bool| {
            let rows = components.iter().enumerate();
            rows.filter_map(|(i, c)| wanted(&c.op).then_some(i))
                .collect()
        };
        Ok(Self {
            text_ports: ports(|op| matches!(op, Operation::Text(_))),
            row_ports: ports(|op| matches!(op, Operation::Row(_))),
            vehicle: components
                .iter()
                .position(|c| matches!(c.op, Operation::Vehicle(_))),
            presence,
            plan,
            sink,
            lens: BeamSlot::None,
            color: [0.; 3],
            cargo_ports: components
                .iter()
                .enumerate()
                .filter_map(|(i, c)| {
                    matches!(c.op, Operation::Cargo(_) | Operation::Zone(_)).then_some(i)
                })
                .collect(),
            components,
            io: LogicIo::default(),
            panel,
            forward: [number(&cfg["fwd"][0]), number(&cfg["fwd"][2])],
            used: false,
            velocity: [0.; 3],
            mark_scanned: false,
            has_source,
            spawn: None,
            queue,
        })
    }

    pub(super) fn bind_grips(&mut self, rig: &mut Rig) -> Result<(), String> {
        for component in &mut self.components {
            if let Operation::Magazine(stock) = &mut component.op {
                stock.index = rig
                    .magazine_index(&stock.link)
                    .ok_or_else(|| format!("Unknown magazine {}", stock.link))?;
            }
            if let Operation::Row(row) = &mut component.op {
                row.index = rig
                    .row_index(&row.row)
                    .ok_or_else(|| format!("Unknown row {}", row.row))?;
                if row.grip.is_some() {
                    rig.bind_row_grips(row.index);
                }
            }
            if let Operation::Vehicle(vehicle) = &mut component.op {
                vehicle.mount(rig);
            }
            if let Operation::Light { grip: Some(g), .. } = &mut component.op {
                g.index = rig.bind_grip(&g.link);
            }
        }
        Ok(())
    }

    pub(super) fn bind_sensors(&mut self, sensors: &Sensors) {
        let slot = sensors.slots(self.components.len());
        for component in &mut self.components {
            component.beam = slot(&component.beam_name);
            if let Operation::Zone(port) = &mut component.op {
                port.index = sensors.zone_index(&port.zone);
            }
        }
        if let Some(panel) = &mut self.panel {
            panel.bind_sensors(sensors);
        }
        self.lens = slot("lens");
    }

    /// Text travels beside the bus, which carries numbers.
    pub(super) fn receive_text(&mut self, links: &Tags, commands: &Tags) {
        for &i in &self.text_ports {
            if let Operation::Text(port) = &mut self.components[i].op {
                port.receive(links, commands);
            }
        }
    }

    /// Runs after the script, so the items stand where this step put them.
    pub(super) fn pose_rows(&mut self, rig: Option<&mut Rig>, frame: &mut Frame) {
        let Some(rig) = rig else { return };
        let last = self.components.len().saturating_sub(1);
        for &i in &self.row_ports {
            let Operation::Row(row) = &mut self.components[i].op else {
                continue;
            };
            let outputs = self.plan.logic_outputs(last).unwrap_or(&[]);
            let turned = row.axes[3..].iter().any(Option::is_some);
            rig.pose_row(
                row.index,
                turned,
                |item, axis| {
                    let (first, count) = row.axes[axis]?;
                    let value = *outputs.get(first + item).filter(|_| item < count)?;
                    Some(if axis < 3 { value } else { value / row.scale })
                },
                frame,
            );
            let read = |(first, count): (usize, usize), item: usize| {
                outputs
                    .get(first + item)
                    .filter(|_| item < count)
                    .copied()
                    .unwrap_or(0.)
            };
            if let Some(speed) = row.speed {
                rig.run_belts(row.index, |item| read(speed, item), frame);
            }
            if let Some(grip) = row.grip {
                for item in 0..grip.1.max(row.holding.len()) {
                    let held = rig.grip_item(row.index, item, read(grip, item) != 0.);
                    if let Some(tag) = row.holding.get_mut(item) {
                        tag.set(&mut frame.tags, held);
                    }
                }
            }
        }
    }

    pub(super) fn sink_zone(&self) -> Option<&str> {
        match &self.components[self.sink?].op {
            Operation::Sink(s) => Some(&s.zone),
            _ => None,
        }
    }

    pub(super) fn despawn(&self) -> bool {
        self.sink
            .is_some_and(|row| matches!(&self.components[row].op, Operation::Sink(s) if s.remove))
    }

    pub fn sense(
        &mut self,
        sensors: &crate::Sensors,
        rows: &[usize],
        cargo: &crate::Cargo,
        bus: &Bus,
        hz: u32,
    ) {
        if self.presence.is_some() {
            return;
        }
        if let BeamSlot::Index(i) = self.lens {
            self.color = sensors.color(i);
        }
        for &i in &self.cargo_ports {
            let last = self.components.len() - 1;
            let c = &mut self.components[i];
            match &mut c.op {
                Operation::Cargo(port) => {
                    port.sample(sensors.product(c.beam), cargo, bus, &self.io)
                }
                Operation::Zone(port) => port.sample(
                    sensors,
                    cargo,
                    [c.command, c.auxiliary],
                    bus,
                    &self.io,
                    self.plan.logic_outputs(last).unwrap_or(&[]),
                    hz,
                ),
                _ => (),
            }
        }
        let Some(row) = self.sink else { return };
        let component = &mut self.components[row];
        let Operation::Sink(sink) = &mut component.op else {
            unreachable!()
        };
        let only = sink.only.as_str();
        let mut count = 0.;
        let mut age = 0.;
        let hz = hz as f64;
        let now = cargo.step_count as f64 / hz;
        for &index in rows {
            let b = &cargo.boxes[index];
            if only.is_empty() || b.spec.product == only || b.load.as_deref() == Some(only) {
                count += 1.;
                age += now - b.born_step as f64 / hz;
            }
        }
        sink.remove = self.plan.component_sink(
            row,
            component.command.value(bus) != 0.,
            !rows.is_empty(),
            count,
            age,
        );
        let [total, seconds] = [
            self.plan.physical_result()[0],
            self.plan.physical_result()[1],
        ];
        sink.total = total;
        sink.rate = total / (now + 1. / hz) * 60.;
        sink.cycle = if total > 0. { seconds / total } else { 0. };
    }

    #[cfg(test)]
    fn tick(
        &mut self,
        frame: &mut Frame,
        dt: f64,
        tags: &Tags,
        driven: &Tags,
        beams: &Tags,
        zones: &Tags,
    ) -> Result<(), String> {
        let mut bus = Bus::default();
        bus.bind(tags, driven);
        self.bind_bus(&mut bus, driven, frame);
        let sensors = Sensors::from_samples(beams, zones);
        self.bind_sensors(&sensors);
        self.tick_attached(frame, dt, &sensors, (None, None), &mut bus)
    }

    pub(super) fn tick_attached(
        &mut self,
        frame: &mut Frame,
        dt: f64,
        sensors: &Sensors,
        (mut drive, mut rig): (Option<&mut Drive>, Option<&mut Rig>),
        bus: &mut Bus,
    ) -> Result<(), String> {
        if let Some(tags) = self.io.initial.take() {
            frame.tags = tags;
        }
        let used = std::mem::take(&mut self.used);
        if let Some(eye) = &mut self.presence {
            let input = self.components[0].command;
            let control = if input.driven() {
                i32::from(input.value(bus) != 0.)
            } else {
                -1
            };
            let ray = sensors.measure(self.components[0].beam);
            let input = (control, ray.hit, ray.distance);
            if eye.last == Some(input) {
                return Ok(());
            }
            eye.last = Some(input);
        }
        if let Some(panel) = &mut self.panel {
            self.mark_scanned = panel.tick(&mut self.plan, frame, dt, used, sensors, bus)?;
        }
        if self.has_source {
            self.plan.advance_sources(dt);
        }
        let (read, repeat, publish) = if let Some(row) = self.io.row {
            let (read, publish) = bus.poll(row);
            (read, std::mem::take(&mut self.io.pending), publish)
        } else {
            (true, true, false)
        };
        let mut ran = false;
        let single = self.components.len() == 1;
        let last = self.components.len().saturating_sub(1);
        for row in 0..self.components.len() {
            let (prior, rest) = self.components.split_at_mut(row);
            let component = &mut rest[0];
            let tag = &mut component.tag;
            let controlled = component.command.driven();
            if let Operation::Position(axis) = &mut component.op {
                let target = if axis.command {
                    if component.command.value(bus) != 0. {
                        axis.max
                    } else {
                        axis.min
                    }
                } else {
                    let outputs = self.plan.logic_outputs(last).unwrap_or(&[]);
                    axis.target.read(component.command, bus, &self.io, outputs) / axis.scale
                };
                let speed = if component.auxiliary.bound() {
                    component.auxiliary.value(bus).abs() / axis.scale
                } else {
                    axis.speed
                };
                let at = axis.axis.get(&frame.joints).map_or(0., number);
                let (next, flags) =
                    oip_signals::devices::position_drive(at, target, axis.min, axis.max, speed, dt);
                axis.axis.set(&mut frame.joints, next);
                axis.position.set(&mut frame.tags, next * axis.scale);
                axis.arrived.set(&mut frame.tags, flags & HIGH != 0);
                axis.ends[0].set(&mut frame.tags, next <= axis.min);
                axis.ends[1].set(&mut frame.tags, next >= axis.max);
                continue;
            }
            if let Operation::Servo(servo) = &mut component.op {
                let outputs = self.plan.logic_outputs(last).unwrap_or(&[]);
                let command = servo.target.read(component.command, bus, &self.io, outputs);
                let speed = component
                    .auxiliary
                    .bound()
                    .then(|| component.auxiliary.value(bus));
                servo.tick(command, speed, dt, frame);
                continue;
            }
            if let Operation::Magazine(stock) = &mut component.op {
                let rig = rig.as_deref_mut().ok_or("Missing component magazine")?;
                let on = component.command.value(bus) != 0.;
                if on && !component.on {
                    rig.dispense(&stock.link);
                }
                component.on = on;
                let (count, empty) = rig.magazine_stock(stock.index);
                stock.count.set(&mut frame.tags, count as f64);
                stock.empty.set(&mut frame.tags, empty);
                continue;
            }
            if let Operation::Cargo(port) = &mut component.op {
                port.publish(tag, frame);
                continue;
            }
            if let Operation::Zone(port) = &mut component.op {
                port.publish(frame);
                continue;
            }
            if let Operation::Text(port) = &mut component.op {
                let outputs = self.plan.logic_outputs(last).unwrap_or(&[]);
                let beam = sensors.measure(component.beam);
                port.publish(frame, component.command, &beam, bus, &self.io, outputs);
                continue;
            }
            if let Operation::Row(_) | Operation::Vehicle(_) = &component.op {
                continue;
            }
            if let Operation::LoadCell(index) = component.op {
                if component.code == CONTACT {
                    tag.set(&mut frame.tags, sensors.contact(index));
                } else {
                    tag.set(&mut frame.tags, sensors.load_cell(index));
                }
                continue;
            }
            if let Operation::Sink(sink) = &mut component.op {
                sink.output
                    .publish(frame, sink.total, sink.rate, sink.cycle);
                continue;
            }
            if let Operation::Surface {
                run_from,
                motor,
                angle,
            } = &component.op
            {
                let outputs = self.plan.logic_outputs(last).unwrap_or(&[]);
                let turn = angle.read(component.auxiliary, bus, &self.io, outputs);
                let drive = drive
                    .as_deref_mut()
                    .and_then(|drive| drive.motor(*motor))
                    .ok_or("Missing component drive")?;
                drive.steer(turn);
                drive.advance_surface(
                    frame,
                    dt,
                    bus,
                    run_from.as_ref().map(|local| local.value(&self.io)),
                );
                continue;
            }
            if let Operation::Logic(logic) = &component.op {
                let mut run = repeat;
                if read || repeat {
                    let inputs = self.plan.logic_inputs(row).ok_or("Missing logic inputs")?;
                    run |= logic.sample(inputs, bus, &self.io);
                }
                if run {
                    let flags = self
                        .plan
                        .logic_step(row, dt)
                        .ok_or("Invalid logic command")?;
                    self.io.pending |= flags & AGAIN != 0;
                    ran = true;
                    #[cfg(test)]
                    {
                        self.io.scans += 1;
                    }
                } else if !publish {
                    continue;
                }
                let outputs = self
                    .plan
                    .logic_outputs(row)
                    .ok_or("Missing logic outputs")?;
                if self.io.aligned && !publish {
                    logic.publish_aligned(outputs, bus, &mut frame.tags);
                } else {
                    logic.publish(
                        outputs,
                        bus,
                        self.io.order.is_empty().then_some(&mut frame.tags),
                    );
                }
                continue;
            }
            if matches!(component.code, INDICATOR | GRIPPER | SOURCE) {
                let extension = component
                    .requires
                    .map_or(1., |source| prior[source].position);
                if component.code == SOURCE {
                    let Operation::Source {
                        count,
                        configured,
                        offset,
                        display,
                        run,
                        ..
                    } = &mut component.op
                    else {
                        unreachable!()
                    };
                    let on = match run {
                        Target::Command => tag.name.is_empty() || component.command.value(bus) != 0.,
                        _ => {
                            let outputs = self.plan.logic_outputs(last).unwrap_or(&[]);
                            run.read(component.command, bus, &self.io, outputs) > 0.
                        }
                    };
                    let enabled = *configured && on;
                    let release = self.plan.component_source(row, extension, enabled, dt);
                    let total = if let Some(queue) = &mut self.queue {
                        queue.start = release;
                        queue.made
                    } else {
                        self.spawn = release.then_some(*offset);
                        self.plan.physical_result()[0]
                    };
                    count.set(&mut frame.tags, total);
                    display.set(&mut frame.displays, total);
                    continue;
                }
                let lit = oip_signals::devices::component_enabled(
                    extension,
                    !tag.name.is_empty() && component.command.value(bus) != 0.,
                );
                let Operation::Light { lamp, grip } = &mut component.op else {
                    unreachable!()
                };
                if let Some(g) = grip.as_deref_mut() {
                    let held = rig
                        .as_deref_mut()
                        .ok_or("Missing component gripper")?
                        .set_grip(g.index, lit);
                    g.holding.set(&mut frame.tags, held);
                }
                lamp.set(&mut frame.lamps, lit);
                continue;
            }
            if let Operation::Bank(bank) = &mut component.op {
                let raw = if controlled {
                    component.command.value(bus)
                } else {
                    bank.initial
                };
                let test = if used && !controlled { bank.test } else { 0. };
                let mut data = [
                    row as f64,
                    1.,
                    raw.trunc().rem_euclid(4294967296.),
                    bank.mask,
                    test,
                    0.,
                    0.,
                    0.,
                    0.,
                    0.,
                ];
                if !self.plan.execute(&mut data, 1, dt) {
                    return Err("Invalid lamp command".into());
                }
                if single {
                    self.io.pending = (data[1] as u32) & AGAIN != 0;
                }
                bank.value.set(&mut frame.values, data[2]);
                for (i, name) in bank.lamps.iter_mut().enumerate() {
                    name.set(&mut frame.lamps, data[3] as u32 & (1 << i) != 0);
                }
                continue;
            }
            if let Operation::Beam {
                mark,
                lamp,
                curtain,
            } = &mut component.op
            {
                let beam = sensors.measure(component.beam);
                let control = if controlled {
                    i32::from(component.command.value(bus) != 0.)
                } else {
                    -1
                };
                let marked = mark.is_empty()
                    || beam
                        .marks
                        .and_then(|m| m.get(mark.as_str()))
                        .is_some_and(|v| number(v) != 0.);
                let flags = self.plan.component_beam(
                    row,
                    2,
                    control,
                    component.code == CURTAIN && component.auxiliary.value(bus) != 0.,
                    beam.hit,
                    beam.distance,
                    marked,
                    self.color[0],
                    self.color[1],
                    self.color[2],
                );
                let lit = flags & LIT != 0;
                lamp.set(&mut frame.lamps, lit);
                if let Some(pair) = curtain {
                    pair[0].set(&mut frame.lamps, !lit);
                    pair[1].set(&mut frame.lamps, flags & MUTING != 0);
                }
                if flags & WRITE == 0 {
                    if bus.remove_tag(&mut frame.tags, &tag.name) {
                        self.io.removed = true;
                        self.io.order.clear();
                        self.io.physical.clear();
                        self.io.physical_width = 0;
                    }
                } else if matches!(component.code, DISTANCE | COLOR) {
                    tag.set(&mut frame.tags, self.plan.physical_result()[0]);
                } else {
                    tag.set(&mut frame.tags, flags & HIGH != 0);
                }
                continue;
            }
            let Operation::Actuator(actuator) = &mut component.op else {
                unreachable!()
            };
            if used && !actuator.hand.name.is_empty() {
                component.on = !component.on;
            }
            let on = if controlled {
                let command =
                    (component.command.value(bus) != 0.) != (component.stroke.gate && actuator.nc);
                if !component.stroke.gate {
                    component.on = command;
                }
                command
            } else {
                component.on
            };
            component.position = component
                .stroke
                .advance(component.position, on, dt)
                .position;
            let speed = component.auxiliary.or(bus, actuator.speed);
            let fpm = actuator.fpm;
            let flags = self.plan.component_actuator(
                row,
                component.position,
                on,
                speed,
                fpm,
                self.forward[0],
                self.forward[1],
            );
            let result = self.plan.physical_result();
            actuator.joint.set(&mut frame.joints, result[0]);
            actuator.hand.set(&mut frame.values, on);
            match &mut actuator.report {
                ActuatorReport::Position(position) => position.set(&mut frame.tags, result[0]),
                ActuatorReport::Ends([home, away]) => {
                    home.set(&mut frame.lamps, flags & LIT != 0);
                    away.set(&mut frame.lamps, flags & LIT == 0);
                }
                ActuatorReport::Gate => tag.set(&mut frame.tags, flags & HIGH != 0),
                ActuatorReport::Speed([metric, imperial]) => {
                    self.velocity = [result[2], 0., result[3]];
                    metric.set(&mut frame.values, result[1]);
                    if fpm {
                        imperial.set(&mut frame.values, (result[1] / 0.00508 + 0.5).floor());
                    }
                }
            }
        }
        if let Some(drive) = drive {
            drive.publish_encoder(frame, dt);
        }
        if (ran || publish) && !self.io.outputs.is_empty() {
            if !self.io.aligned || publish {
                if self.io.order.len() != frame.tags.len() {
                    self.io.order(&frame.tags);
                }
                for (value, &slot) in frame.tags.values_mut().zip(&self.io.order) {
                    if slot != OPEN {
                        *value = bus.samples[slot].json();
                    }
                }
            }
            for (slot, value) in &mut self.io.previous {
                if *slot == OPEN {
                    continue;
                }
                let next = bus.samples[*slot].value;
                self.io.pending |= value.to_bits() != next.to_bits();
                *value = next;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod reactions;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logic_reads_last_scan_sensor_and_distinguishes_false_from_unbound() {
        let mut device = Device::new(&json!({"ops":[
            {"kind":"presence","beam":"lens","range":2,"tag":"Seen"},
            {"kind":"logic","fields":[],"registers":[0,0,0],
             "inputs":[{"tag":"Seen","type":"BOOL","previous":true},{"tag":"Enable","type":"BOOL"}],
             "outputs":[{"tag":"Prior","type":"BOOL"},{"tag":"Wired","type":"BOOL"},{"tag":"Seconds","type":"REAL"}],
             "code":[0,0,0,1,0, 1,1,1,0,0, 22,2,0,0,0, 21,0,0,0,0, 21,1,1,0,0, 21,2,2,0,0]}
        ]})).unwrap();
        let mut frame = Frame::default();
        let mut tags = Tags::new();
        let mut beams = Tags::new();
        let empty = Tags::new();
        for (hit, wired, prior) in [
            (true, false, false),
            (false, true, true),
            (false, true, false),
        ] {
            if wired {
                tags.insert("Enable".into(), false.into());
            }
            beams.insert("lens".into(), hit.into());
            beams.insert("lens.distance".into(), 1.0.into());
            device
                .tick(&mut frame, 0.01, &tags, &tags, &beams, &empty)
                .unwrap();
            assert_eq!(frame.tags["Seen"], hit);
            assert_eq!(frame.tags["Prior"], prior);
            assert_eq!(frame.tags["Wired"], wired);
            assert_eq!(frame.tags["Seconds"], 0.01);
        }
    }

    #[test]
    fn indicator_observes_its_cylinder_and_external_signal() {
        let mut device = Device::new(&json!({"ops":[
            {"kind":"cylinder","joint":"slide","stroke":0.5,"tag":"Extend","seconds":0.1,"retract":0.1},
            {"kind":"indicator","requires":0,"lamp":"ready","tag":"Enable"}
        ]})).unwrap();
        let mut frame = Frame::default();
        let mut tags = Tags::new();
        let empty = Tags::new();
        for (extend, enable, lit) in [
            (false, true, false),
            (true, true, true),
            (true, false, false),
        ] {
            tags.insert("Extend".into(), extend.into());
            tags.insert("Enable".into(), enable.into());
            for _ in 0..12 {
                device
                    .tick(&mut frame, 0.01, &tags, &tags, &empty, &empty)
                    .unwrap();
            }
            assert_eq!(frame.lamps["ready"], lit);
        }
    }

    #[test]
    fn rejects_invalid_logic_and_cylinder_references_at_attach() {
        for op in [
            json!({"kind":"indicator","requires":0}),
            json!({"kind":"logic","fields":[],"inputs":[],"outputs":[],"registers":[0],"code":[21,8,0,0,0]}),
            json!({"kind":"logic","fields":[],"inputs":[{"tag":"X","type":"STRING"}],"outputs":[],"registers":[0],"code":[0,0,0,0,0]}),
        ] {
            assert!(Device::new(&json!({"ops":[op]})).is_err());
        }
    }

    #[test]
    fn distance_and_color_stay_measurements_when_a_controller_drives_the_same_name() {
        let mut device = Device::new(&json!({"ops":[
            {"kind":"distance","beam":"lens","range":2,"tag":"Range"},
            {"kind":"color","beam":"lens","range":2,"tag":"Tone","colors":[0, 16711680]}
        ]}))
        .unwrap();
        let mut frame = Frame::default();
        let mut driven = Tags::new();
        driven.insert("Range".into(), 0.into());
        driven.insert("Tone".into(), 2.into());
        let mut beams = Tags::new();
        beams.insert("lens".into(), true.into());
        for (distance, range, code) in [(1.25, 1.25, 1.), (3., 2., 0.)] {
            beams.insert("lens.distance".into(), distance.into());
            device
                .tick(&mut frame, 1. / 60., &driven, &driven, &beams, &Tags::new())
                .unwrap();
            assert_eq!(frame.tags["Range"].as_f64(), Some(range));
            assert_eq!(frame.tags["Tone"].as_f64(), Some(code));
        }
    }

    #[test]
    fn stable_presence_keeps_its_outputs_and_wakes_for_range_or_control_changes() {
        let mut eye = Device::new(&json!({"ops":[{
            "kind":"presence","beam":"lens","range":2,"nc":true,"lamp":"led","tag":"Clear"
        }]}))
        .unwrap();
        let mut frame = Frame::default();
        let empty = Tags::new();
        for (distance, control, lit) in [
            (3., None, false),
            (3., None, false),
            (1., None, true),
            (1., Some(true), false),
            (1., Some(false), true),
            (1., None, true),
        ] {
            let mut beams = Tags::new();
            beams.insert("lens".into(), true.into());
            beams.insert("lens.distance".into(), distance.into());
            let mut tags = Tags::new();
            if let Some(value) = control {
                tags.insert("Clear".into(), value.into());
            }
            eye.tick(&mut frame, 1. / 60., &tags, &tags, &beams, &empty)
                .unwrap();
            assert_eq!(frame.lamps["led"], lit);
            assert_eq!(
                frame.tags.get("Clear").and_then(Value::as_bool),
                control.is_none().then_some(!lit)
            );
        }
    }

    #[test]
    fn button_drives_a_pulse_and_releases_without_a_second_use() {
        let mut button = Device::new(&json!({"kind":"button","params":{
            "tag":"Run","momentary":true,"normallyClosed":true,
            "lampTag":"Enable","lampSource":"tag"
        }}))
        .unwrap();
        let mut frame = Frame::default();
        let empty = Tags::new();
        let mut tags = Tags::new();
        tags.insert("Enable".into(), true.into());
        button.used = true;
        for i in 0..=18 {
            button
                .tick(&mut frame, 1. / 60., &tags, &empty, &empty, &empty)
                .unwrap();
            assert_eq!(frame.tags["Run"], i == 18);
            assert_eq!(frame.lamps["cap"], true);
        }
        assert_eq!(frame.sub_poses["cap"]["position"][2].as_f64(), Some(0.));
    }

    #[test]
    fn position_drive_follows_real_command_and_holds_on_disconnect() {
        let mut device = Device::new(&json!({"ops":[{
            "kind":"positionDrive", "axis":"lift", "tag":"Target",
            "min":-0.5, "max":0.5, "speed":1.0, "positionTag":"Height", "inPositionTag":"Done"
        }]}))
        .unwrap();
        let empty = Tags::new();
        let mut frame = Frame::default();
        for (target, height, done) in [
            (Some(0.375), 0.25, false),
            (Some(0.375), 0.375, true),
            (None, 0.375, false),
            (Some(2.), 0.5, false),
            (Some(-0.5), 0.25, false),
        ] {
            let mut tags = Tags::new();
            if let Some(target) = target {
                tags.insert("Target".into(), target.into());
            }
            device
                .tick(&mut frame, 0.25, &tags, &tags, &empty, &empty)
                .unwrap();
            assert_eq!(frame.tags["Height"].as_f64(), Some(height));
            assert_eq!(frame.joints["lift"], frame.tags["Height"]);
            assert_eq!(frame.tags["Done"], done);
        }
    }

    #[test]
    fn joint_feedback_tracks_the_signed_position_after_motion_and_at_rest() {
        let mut device = Device::new(&json!({"ops":[
            {"kind":"jointActuator","joint":"lift","tag":"Up",
             "stroke":-0.5,"seconds":1.0,"positionTag":"Height"},
            {"kind":"jointActuator","joint":"slide","tag":"Up","stroke":1.0,"seconds":1.0}
        ]}))
        .unwrap();
        let empty = Tags::new();
        let mut tags = Tags::new();
        for (up, height) in [
            (false, 0.),
            (true, -0.25),
            (true, -0.5),
            (true, -0.5),
            (false, -0.25),
            (false, 0.),
        ] {
            tags.insert("Up".into(), up.into());
            let mut frame = Frame::default();
            device
                .tick(&mut frame, 0.5, &tags, &tags, &empty, &empty)
                .unwrap();
            assert_eq!(frame.tags.len(), 1);
            assert_eq!(frame.tags["Height"].as_f64(), Some(height));
            assert_eq!(frame.joints["lift"], frame.tags["Height"]);
        }
    }

    #[test]
    fn transfer_moves_in_joint_units_and_changes_direction_with_the_command() {
        let mut device = Device::new(&json!({"fwd":[1,0,0],"ops":[{
            "kind":"transfer","joint":"lift","hand":"raised","tag":"Up",
            "stroke":0.1,"rate":0.25,"setpoint":"Set","speedParam":"speed"
        }]}))
        .unwrap();
        let mut frame = Frame::default();
        let empty = Tags::new();
        let mut tags = Tags::new();
        tags.insert("Up".into(), false.into());
        tags.insert("Set".into(), 2.0.into());
        device
            .tick(&mut frame, 0.1, &tags, &tags, &empty, &empty)
            .unwrap();
        assert_eq!(device.velocity, [2., 0., 0.]);
        tags.insert("Up".into(), true.into());
        device
            .tick(&mut frame, 0.1, &tags, &tags, &empty, &empty)
            .unwrap();
        assert_eq!(device.velocity, [0., 0., -2.]);
        assert_eq!(frame.joints["lift"].as_f64(), Some(0.025));
        assert_eq!(frame.values["raised"], true);
    }

    #[test]
    fn curtain_reports_obstruction_independently_of_muting_indicator() {
        let mut device = Device::new(&json!({"ops":[{
            "kind":"curtain","beam":"rays","range":1.5,"tag":"Clear",
            "clearLamp":"pass","stopLamp":"stop","mutingLamp":"muted","muting":"Mute"
        }]}))
        .unwrap();
        let mut frame = Frame::default();
        let empty = Tags::new();
        let mut tags = Tags::new();
        tags.insert("Mute".into(), true.into());
        let mut beams = Tags::new();
        beams.insert("rays".into(), true.into());
        for (distance, clear) in [(1.0, false), (1.6, true)] {
            beams.insert("rays.distance".into(), distance.into());
            device
                .tick(&mut frame, 1. / 60., &tags, &empty, &beams, &empty)
                .unwrap();
            assert_eq!(frame.tags["Clear"], clear);
            assert_eq!(frame.lamps["pass"], clear);
            assert_eq!(frame.lamps["stop"], !clear);
            assert_eq!(frame.lamps["muted"], true);
        }
    }

    #[test]
    fn scanner_marks_the_hit_once_even_if_another_product_is_in_range() {
        let mut device = Device::new(&json!({"reader":{
            "kind":"scanner","read":"Good","count":"Reads","code":"Code","mark":"id"
        }}))
        .unwrap();
        let mut frame = Frame::default();
        let empty = Tags::new();
        let mut beams = Tags::new();
        let mut zones = Tags::new();
        zones.insert("read".into(), 2.into());
        beams.insert("scanLine".into(), true.into());
        beams.insert("scanLine.marks".into(), json!({"id":"42"}));
        device
            .tick(&mut frame, 1. / 60., &empty, &empty, &beams, &zones)
            .unwrap();
        assert!(device.mark_scanned);
        assert_eq!(frame.tags["Code"].as_f64(), Some(42.));
        zones.insert("scanned".into(), 1.into());
        beams.insert("scanLine.marks".into(), json!({"scanned":true}));
        device
            .tick(&mut frame, 1. / 60., &empty, &empty, &beams, &zones)
            .unwrap();
        assert!(!device.mark_scanned);
        assert_eq!(frame.tags["Reads"].as_f64(), Some(1.));
        assert_eq!(frame.tags["Good"], true);
    }
}
