use super::{
    Frame, Tags,
    bus::{Bus, Input},
    frame::{Field, Fields},
    rig::Rig,
};
use oip_cargo_geometry::host::{self as geo, Group, Session, resolve_drive};
use oip_contact::bridge;
use oip_signals::{Travel, devices::Plan};
use serde_json::{Value, json};

fn key<'a>(cfg: &'a Value, field: &str) -> &'a str {
    cfg[field].as_str().unwrap_or("")
}
fn number(v: &Value) -> f64 {
    v.as_f64().unwrap_or_else(|| f64::from(u8::from(v == true)))
}
fn sample(session: &mut Session, mut row: [f64; 4]) -> [f64; 4] {
    session.command(Group::Geometry, &mut row, || geo::drive_samples());
    row
}

#[derive(Clone)]
struct Encoder {
    arena: Travel,
    slot: usize,
    pitch: f64,
    pulse: Field,
    distance: Field,
}

impl Encoder {
    fn restore_distance(&mut self, odo: f64, since: f64) {
        self.arena.travel_release(self.slot);
        self.slot = self.arena.travel_create(odo, since, 0., 0., false);
    }
}

#[derive(Clone)]
struct SpeedReport {
    metric: Field,
    imperial: Field,
}

impl SpeedReport {
    fn new(fpm: bool) -> Self {
        Self {
            metric: "speed".into(),
            imperial: if fpm {
                "speedFpm".into()
            } else {
                Field::default()
            },
        }
    }

    fn publish(&mut self, frame: &mut Frame, session: &mut Session, speed: f64) {
        self.metric.set(&mut frame.values, speed);
        if !self.imperial.name.is_empty() {
            self.imperial.set(
                &mut frame.values,
                sample(session, [speed, 1., 0., 0.00508])[3],
            );
        }
    }
}

#[derive(Clone)]
struct Config {
    mode: Mode,
    run: String,
    command: Field,
    release: String,
    setpoint: String,
    speed: f64,
    sign: f64,
    fpm: bool,
    cos: f64,
    sin: f64,
    radius: f64,
}

#[derive(Clone)]
enum Mode {
    Plain,
    Surface {
        shape: u32,
        rated: f64,
        unit: f64,
        accel: f64,
        decel: f64,
        speed: Field,
        imperial: Field,
        running: Field,
        velocity: Field,
    },
    Flex {
        accumulate: bool,
        gap: f64,
        full: Field,
        joints: Fields,
        report: SpeedReport,
    },
    Turntable {
        grip: crate::rig::GripIndex,
        initial: f64,
        top: f64,
        done: Field,
        angle: Field,
        roller: Field,
        rotate: Field,
        report: SpeedReport,
    },
}

impl Config {
    fn bind(cfg: &Value, plan: &mut Plan) -> Result<(Self, usize), String> {
        let field = |name| Field::from(key(cfg, name));
        let scalar = |name: &str| number(&cfg[name]);
        let fpm = cfg["fpm"] == true;
        let (mode, machine) = match key(cfg, "kind") {
            "flex" => (
                Mode::Flex {
                    accumulate: cfg["accumulate"] == true,
                    gap: scalar("gap"),
                    full: field("full"),
                    joints: cfg["joints"]
                        .as_object()
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .collect(),
                    report: SpeedReport::new(fpm),
                },
                plan.machine_create(2, 0.),
            ),
            "turntable" => {
                let initial = scalar("initial");
                (
                    Mode::Turntable {
                        grip: Default::default(),
                        initial,
                        top: scalar("top"),
                        done: field("done"),
                        angle: "deckAngleDeg".into(),
                        roller: "rollerSpeed".into(),
                        rotate: "rotate".into(),
                        report: SpeedReport::new(fpm),
                    },
                    plan.machine_create(3, initial),
                )
            }
            "surfaceDrive" => {
                let shape = match key(cfg, "surface") {
                    "linear" => 1,
                    "roller" => 2,
                    "arc" => 3,
                    other => return Err(format!("Unsupported drive surface {other}")),
                };
                (
                    Mode::Surface {
                        shape,
                        rated: scalar("rated"),
                        unit: scalar("unit"),
                        accel: scalar("accelTime"),
                        decel: scalar("decelTime"),
                        speed: if !fpm || shape == 2 {
                            field("speedParam")
                        } else {
                            Field::default()
                        },
                        imperial: if fpm {
                            field("fpmSpeedParam")
                        } else {
                            Field::default()
                        },
                        running: field("running"),
                        velocity: field("velocity"),
                    },
                    0,
                )
            }
            "" => (Mode::Plain, 0),
            other => return Err(format!("unsupported motor {other}")),
        };
        let table = matches!(mode, Mode::Turntable { .. });
        let surface = matches!(mode, Mode::Surface { .. });
        Ok((
            Self {
                mode,
                run: key(cfg, if table { "enable" } else { "run" }).into(),
                command: field("command"),
                release: key(cfg, "release").into(),
                setpoint: key(cfg, if table { "lane" } else { "setpoint" }).into(),
                speed: scalar(if surface { "authored" } else { "speed" }),
                sign: scalar("sign"),
                fpm,
                cos: scalar("cos"),
                sin: scalar("sin"),
                radius: scalar("radius"),
            },
            machine,
        ))
    }
}

#[derive(Clone)]
pub struct Drive {
    config: Config,
    pub(super) mixed: bool,
    fixed_speed: Option<f64>,
    republish: bool,
    run: Input,
    speed_input: Input,
    command: Input,
    release: Input,
    plan: Plan,
    machine: usize,
    speed: Option<f64>,
    slots: Vec<Vec<usize>>,
    bodies: Vec<u32>,
    rows: Vec<f64>,
    deck_plan: Vec<[f64; 7]>,
    samples: Box<Session>,
    encoder: Option<Box<Encoder>>,
    mounted: Option<u32>,
    forward: [f64; 3],
    origin: [f64; 3],
    belt_span: Option<[f64; 2]>,
    moving: bool,
    zoned: Vec<f64>,
    now: f64,
    /// The deck this drive was given by name, in a part with several.
    deck: String,
    /// One drive for each named deck. This drive has the remaining decks.
    others: Vec<Drive>,
    /// Each surfaceDrive in declaration order: 0 is this drive, n is others[n - 1].
    order: Vec<usize>,
    /// The drive of the part's first deck gives the part its speed.
    lead: Option<usize>,
    /// Every deck body, when others have some of them.
    all_bodies: Vec<u32>,
}

impl Drive {
    pub(super) fn bind_grip(&mut self, rig: &mut Rig) {
        if let Mode::Turntable { grip, .. } = &mut self.config.mode {
            *grip = rig.bind_grip("deck");
        }
    }

    /// A named drive carries along its own deck, wherever the deck points.
    pub fn new(part: &Value, limit: usize) -> Result<Self, String> {
        let surfaces: Vec<&Value> = part["ops"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["kind"] == "surfaceDrive")
            .collect();
        if surfaces.iter().all(|op| op.get("deck").is_none()) {
            let mut drive = Self::single(part, limit)?;
            drive.order = vec![0];
            drive.lead = Some(0);
            if drive.slots.len() > 1 && part["movingDecks"].is_array() {
                return Err(
                    "A moving deck in a part with several decks needs a surfaceDrive of its own"
                        .into(),
                );
            }
            return Ok(drive);
        }
        let decks = part["rig"]["conveyLinks"]
            .as_array()
            .ok_or("Missing deck names")?;
        // The decks of one drive, with its own instruction and no others.
        let subset = |rows: &[usize], op: Option<&Value>| {
            let mut own = json!({"pos":part["pos"], "fwd":part["fwd"], "rig":part["rig"],
                "ops":op.into_iter().collect::<Vec<_>>()});
            for field in ["slots", "bodies", "deckPlan"] {
                own[field] = rows.iter().map(|&i| part[field][i].clone()).collect();
            }
            own
        };
        let mut rest: Vec<usize> = (0..decks.len()).collect();
        let mut others = Vec::new();
        let mut order = Vec::new();
        let mut shared = None;
        let mut lead = None;
        for op in surfaces {
            let Some(name) = op.get("deck") else {
                if shared.replace(op).is_some() {
                    return Err("Multiple drives on one part".into());
                }
                order.push(0);
                continue;
            };
            let i = decks
                .iter()
                .position(|deck| deck == name)
                .ok_or_else(|| format!("Unknown deck {name}"))?;
            if !rest.contains(&i) {
                return Err(format!("Multiple drives on deck {name}"));
            }
            rest.retain(|&row| row != i);
            let mut own = subset(&[i], Some(op));
            let moving = part["movingDeck"] == true
                || part["movingDecks"]
                    .as_array()
                    .is_some_and(|list| list.contains(name));
            if op["surface"] == "arc" {
                if moving {
                    return Err("An arc drive needs a fixed deck".into());
                }
            } else {
                own["movingDeck"] = true.into();
            }
            let mut drive = Self::single(&own, limit)?;
            drive.deck = name.as_str().unwrap_or("").into();
            others.push(drive);
            order.push(others.len());
            if i == 0 {
                lead = Some(others.len());
            }
        }
        if shared.is_some()
            && rest
                .iter()
                .any(|&i| {
                    part["movingDeck"] != true
                        && part["movingDecks"]
                            .as_array()
                            .is_some_and(|list| list.contains(&decks[i]))
                })
        {
            return Err(
                "A moving deck in a part with several decks needs a surfaceDrive of its own".into(),
            );
        }
        if rest.first() == Some(&0) {
            lead = Some(0);
        }
        let mut drive = Self::single(&subset(&rest, shared), limit)?;
        drive.mixed = true;
        drive.all_bodies =
            serde_json::from_value(part["bodies"].clone()).map_err(|e| e.to_string())?;
        drive.others = others;
        drive.order = order;
        drive.lead = lead;
        Ok(drive)
    }

    fn single(part: &Value, limit: usize) -> Result<Self, String> {
        let mut plan = Plan::default();
        let mut surfaces = part["ops"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["kind"] == "surfaceDrive");
        let component = surfaces.next();
        let config = if let Some(op) = component {
            if surfaces.next().is_some() || part["drive"].is_object() || part["motor"].is_object() {
                return Err("Multiple drives on one part".into());
            }
            op
        } else if part["drive"].is_object() {
            &part["drive"]
        } else {
            &part["motor"]
        };
        let (settings, machine) = Config::bind(config, &mut plan)?;
        let slots: Vec<Vec<usize>> =
            serde_json::from_value(part["slots"].clone()).map_err(|e| e.to_string())?;
        if slots.iter().flatten().any(|s| *s >= limit) {
            return Err("invalid deck slot".into());
        }
        let mut forward = serde_json::from_value(part["fwd"].clone()).map_err(|e| e.to_string())?;
        let origin = serde_json::from_value(part["pos"].clone()).map_err(|e| e.to_string())?;
        let bodies: Vec<u32> =
            serde_json::from_value(part["bodies"].clone()).map_err(|e| e.to_string())?;
        let mounted = if part["movingDeck"] == true {
            let [id] = bodies[..] else {
                return Err("Expected one mounted conveyor body".into());
            };
            if slots.len() != 1 || !matches!(settings.mode, Mode::Surface { shape: 1 | 2, .. }) {
                return Err("A moving deck requires a linear or roller surface drive".into());
            }
            // Resolve speed and roller skew in deck coordinates first.
            forward = [1., 0., 0.];
            Some(id)
        } else {
            None
        };
        let flex = config["kind"] == "flex";
        if flex && config["accumulate"] == true && slots.len() > 16 {
            return Err("Too many flex zones".into());
        }
        let mut deck_plan = if part["deckPlan"].is_null() {
            // The first static plans contained only straight conveyors.
            let mut flat = [f64::NAN; 7];
            flat[0] = if flex { 5. } else { 0. };
            vec![flat; slots.len()]
        } else {
            let rows: Vec<[Option<f64>; 7]> =
                serde_json::from_value(part["deckPlan"].clone()).map_err(|e| e.to_string())?;
            if rows.len() != slots.len() {
                return Err("Invalid native deck plan".into());
            }
            rows.into_iter()
                .map(|row| row.map(|v| v.unwrap_or(f64::NAN)))
                .collect()
        };
        // Only a deck speed is expressed in a hinged body's local frame.
        for row in &mut deck_plan {
            if row[0] == 1. && !flex {
                row[0] = 0.;
            }
        }
        let encoder = config["encoder"].is_object().then(|| {
            let ask = &config["encoder"];
            let mut arena = Travel::default();
            let slot = arena.travel_create(0., 0., 0., 0., false);
            Box::new(Encoder {
                arena,
                slot,
                pitch: number(&ask["pitch"]),
                pulse: key(ask, "pulseKey").into(),
                distance: key(ask, "encoderKey").into(),
            })
        });
        // A fixed setpoint needs only the run input once the ramp settles.
        // Encoders still advance on every tick, even at constant speed.
        let fixed_speed = (config["kind"] == "surfaceDrive"
            && key(config, "setpoint").is_empty()
            && encoder.is_none()
            && deck_plan.iter().all(|row| row[0] == 0.)
            && part["ops"].as_array().is_none_or(Vec::is_empty)
            && part["rig"]["joints"].as_array().is_none_or(Vec::is_empty))
        .then(|| number(&config["authored"]));
        Ok(Self {
            config: settings,
            mixed: component.is_some(),
            fixed_speed,
            republish: false,
            run: Input::default(),
            command: Input::default(),
            speed_input: Input::default(),
            release: Input::default(),
            plan,
            machine,
            speed: None,
            zoned: vec![0.; slots.len()],
            rows: vec![0.; slots.len() * 14],
            deck_plan,
            samples: Box::default(),
            encoder,
            slots,
            bodies,
            mounted,
            forward,
            origin,
            belt_span: None,
            moving: false,
            now: 0.,
            deck: String::new(),
            others: Vec::new(),
            order: Vec::new(),
            lead: None,
            all_bodies: Vec::new(),
        })
    }

    pub(super) fn bind_bus(&mut self, bus: &mut Bus, driven: &Tags) {
        let cfg = &self.config;
        self.run = Input::bind(bus, driven, &cfg.run);
        self.command = Input::bind(bus, driven, &cfg.command.name);
        self.release = Input::bind(bus, driven, &cfg.release);
        self.speed_input = Input::bind(bus, driven, &cfg.setpoint);
        for drive in &mut self.others {
            drive.bind_bus(bus, driven);
        }
    }

    pub(super) fn bind_surface(&mut self, layout: &super::Layout) {
        if self.others.is_empty()
            && matches!(self.config.mode, Mode::Surface { shape: 1, .. })
            && let [body] = self.bodies[..]
        {
            self.belt_span = layout.belt_span(body);
        }
    }

    pub(super) fn outside_belt(&self, x: f64, z: f64) -> bool {
        let Some([length, half_width]) = self.belt_span else {
            return false;
        };
        let [dx, dz] = [x - self.origin[0], z - self.origin[2]];
        let [fx, _, fz] = self.forward;
        let along = dx * fx + dz * fz;
        let across = dz * fx - dx * fz;
        along < -1e-6 || along > length + 1e-6 || across.abs() > half_width + 1e-6
    }

    pub(super) fn bodies(&self) -> &[u32] {
        if self.others.is_empty() {
            &self.bodies
        } else {
            &self.all_bodies
        }
    }

    /// Flex feedback describes the entry deck. A case can be waiting on
    /// a stopped section while the entry is still taking cases. A deck with
    /// a drive of its own also has its own speed.
    pub(super) fn zone_speed(&self, zone: usize) -> Option<f64> {
        if !self.others.is_empty() {
            let body = self.all_bodies.get(zone)?;
            let owner = std::iter::once(self)
                .chain(&self.others)
                .find(|drive| drive.bodies.contains(body))?;
            return Some(owner.speed.unwrap_or(0.) * owner.config.sign);
        }
        if !matches!(self.config.mode, Mode::Flex { accumulate: true, .. }) {
            return None;
        }
        self.zoned.get(zone).map(|&running| running * self.plan.physical_result()[0])
    }

    fn orient_surface(&mut self, world: usize) -> Result<(), String> {
        if let Some(id) = self.mounted {
            // Contact normals use the current body orientation. Kinematic
            // velocity already contributes the joint's motion at the contact.
            let rotation = bridge::with_buffers(world, |b| b.factory.state(id).map(|s| s.rotation))
                .flatten()
                .ok_or("Invalid mounted conveyor body")?;
            let local = [self.rows[1], self.rows[2], self.rows[3]];
            let velocity = crate::contact_scene::conveyor::rotate(rotation.map(f64::from), local);
            self.rows[1..4].copy_from_slice(&velocity);
        }
        Ok(())
    }

    /// A compatible motor continues its ramp. The new deck still needs its
    /// first speed publication even if the target did not change.
    pub(super) fn transfer_from(&mut self, old: &mut Self) -> bool {
        if self.order != old.order || self.others.len() != old.others.len() {
            return false;
        }
        for (next, prior) in self.others.iter_mut().zip(&mut old.others) {
            if next.deck != prior.deck || !next.transfer_from(prior) {
                return false;
            }
        }
        if !self.others.is_empty()
            && matches!((&self.config.mode, &old.config.mode), (Mode::Plain, Mode::Plain))
        {
            return true;
        }
        let (Mode::Surface { shape, .. }, Mode::Surface { shape: prior, .. }) =
            (&self.config.mode, &old.config.mode)
        else {
            return false;
        };
        if shape != prior || self.config.sign != old.config.sign {
            return false;
        }
        self.speed = old.speed;
        self.republish = true;
        if let (Some(next), Some(prev)) = (&mut self.encoder, &mut old.encoder)
            && next.distance.name == prev.distance.name
            && next.pulse.name == prev.pulse.name
            && next.pitch == prev.pitch
        {
            let odo = prev.arena.travel_odo(prev.slot);
            let since = prev.arena.travel_since(prev.slot);
            next.restore_distance(odo, since);
        }
        true
    }

    pub(crate) fn restore(
        &mut self,
        world: usize,
        facets: &mut [[f64; 16]],
        signed_speed: f64,
        encoder: Option<(f64, f64)>,
    ) -> Result<(), String> {
        let m = &self.config;
        let Mode::Surface { shape: kind, .. } = m.mode else {
            return Err("Expected a surface drive".into());
        };
        let sign = m.sign;
        self.speed = Some(if sign != 0. {
            signed_speed * sign
        } else {
            signed_speed
        });
        if let (Some((odo, since)), Some(e)) = (encoder, &mut self.encoder) {
            e.restore_distance(odo, since);
        }
        let [fx, _, fz] = self.forward;
        let mut h = [
            fx,
            fz,
            0.,
            0.,
            0.,
            self.origin[0],
            self.origin[2],
            f64::NAN,
            f64::NAN,
            f64::from(u8::from(self.moving)),
        ];
        for (i, row) in self.rows.as_chunks_mut::<14>().0.iter_mut().enumerate() {
            row[0] = f64::NAN;
            row[1] = self.zoned[i];
            row[2] = 0.;
            row[3] = 0.;
            row[7..].copy_from_slice(&self.deck_plan[i]);
        }
        resolve_drive(
            &mut h,
            &mut self.rows,
            kind,
            signed_speed,
            m.cos,
            m.sin,
            m.radius,
        );
        self.orient_surface(world)?;
        self.moving = h[1] != 0.;
        for (i, row) in self.rows.as_chunks::<14>().0.iter().enumerate() {
            self.zoned[i] = row[5];
            for &slot in &self.slots[i] {
                let f = &mut facets[slot];
                if row[0] == 1. {
                    f[..4].copy_from_slice(&row[..4]);
                } else if row[0] == 2. {
                    f[0] = 2.;
                    let rise = if self.deck_plan[i][0] == 3. {
                        self.deck_plan[i][4]
                    } else {
                        row[4]
                    };
                    f[1] = 0.;
                    f[2] = if rise.is_nan() { 0. } else { row[3] * rise };
                    f[3] = 0.;
                    f[4] = row[3];
                    f[5] = row[1];
                    f[6] = row[2];
                }
                bridge::with_buffers(world, |b| *b.factory.drive_mut(slot) = *f);
            }
        }
        Ok(())
    }

    /// The drive of the nth surfaceDrive the script declares.
    pub(super) fn motor(&mut self, n: usize) -> Option<&mut Self> {
        match *self.order.get(n)? {
            0 => Some(self),
            i => self.others.get_mut(i - 1),
        }
    }

    /// Turn a named drive's travel on its deck, counterclockwise from above.
    pub(super) fn steer(&mut self, degrees: f64) {
        if !self.deck.is_empty() && self.mounted.is_some() {
            let angle = if degrees.is_finite() {
                degrees.to_radians()
            } else {
                0.
            };
            self.forward = [libm::cos(angle), 0., -libm::sin(angle)];
        }
    }

    /// A mixed device publishes the ramp at its declaration and the encoder
    /// after all component writes. Contacts use that same ramp sample.
    pub(super) fn advance_surface(
        &mut self,
        frame: &mut Frame,
        dt: f64,
        bus: &Bus,
        previous: Option<f64>,
    ) {
        let m = &mut self.config;
        let Mode::Surface {
            rated,
            unit,
            accel,
            decel,
            speed,
            imperial,
            running,
            velocity,
            ..
        } = &mut m.mode
        else {
            unreachable!("only a bound surface can ramp")
        };
        let open = previous.map_or_else(|| self.run.enabled(bus), |value| value != 0.);
        let target = if !open {
            0.
        } else if m.setpoint.is_empty() {
            m.speed
        } else {
            self.speed_input.value(bus) * *unit
        };
        let initial = if previous.is_none() && m.setpoint.is_empty() && !self.run.driven() {
            target
        } else {
            0.
        };
        let value = oip_kernel::ramp(
            self.speed.unwrap_or(initial),
            target,
            *rated,
            *accel,
            *decel,
            dt,
        );
        self.speed = Some(value);
        let [signed, on, rate, fpm] = sample(&mut self.samples, [value, m.sign, *rated, *unit]);
        imperial.set(&mut frame.values, fpm);
        speed.set(&mut frame.values, signed);
        running.set(&mut frame.tags, on != 0.);
        velocity.set(&mut frame.tags, rate);
    }

    pub(super) fn publish_encoder(&mut self, frame: &mut Frame, dt: f64) {
        if let Some(e) = &mut self.encoder {
            let speed = self.speed.unwrap_or_default() * self.config.sign;
            let pulse = e.arena.travel_command(e.slot, dt, speed, e.pitch);
            e.pulse.set(&mut frame.tags, pulse);
            e.distance.set(&mut frame.tags, e.arena.travel_odo(e.slot));
        }
        for drive in &mut self.others {
            drive.publish_encoder(frame, dt);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn tick(
        &mut self,
        world: usize,
        facets: &mut [[f64; 16]],
        dt: f64,
        bus: &mut Bus,
        flex_mask: u16,
        frame: &mut Frame,
        rig: Option<&mut Rig>,
        velocity: [f64; 3],
        started: &mut Vec<u32>,
    ) -> Result<(), String> {
        self.drive_decks(
            world, facets, dt, bus, flex_mask, frame, rig, velocity, started,
        )?;
        if self.others.is_empty() {
            return Ok(());
        }
        let mut speed = (self.lead == Some(0)).then_some(frame.speed).flatten();
        for (i, drive) in self.others.iter_mut().enumerate() {
            drive.drive_decks(world, facets, dt, bus, 0, frame, None, [0.; 3], started)?;
            if self.lead == Some(i + 1) {
                speed = frame.speed;
            }
        }
        frame.speed = Some(speed.unwrap_or(0.));
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn drive_decks(
        &mut self,
        world: usize,
        facets: &mut [[f64; 16]],
        dt: f64,
        bus: &mut Bus,
        flex_mask: u16,
        frame: &mut Frame,
        rig: Option<&mut Rig>,
        [vx, vy, vz]: [f64; 3],
        started: &mut Vec<u32>,
    ) -> Result<(), String> {
        if let Some(setpoint) = self.fixed_speed {
            let target = if self.run.enabled(bus) { setpoint } else { 0. };
            if self.speed == Some(target) && !self.republish {
                return Ok(());
            }
            self.republish = false;
        }
        let [fx, _, fz] = self.forward;
        let mut h = [
            fx,
            fz,
            vx,
            vy,
            vz,
            self.origin[0],
            self.origin[2],
            f64::NAN,
            f64::NAN,
            f64::from(u8::from(self.moving)),
        ];
        let mut kind = 0;
        let mut speed = 0.;
        if !self.mixed && matches!(self.config.mode, Mode::Surface { .. }) {
            self.advance_surface(frame, dt, bus, None);
            self.publish_encoder(frame, dt);
        }
        let m = &mut self.config;
        for (i, row) in self.rows.as_chunks_mut::<14>().0.iter_mut().enumerate() {
            row[0] = f64::NAN;
            row[1] = self.zoned[i];
            row[2] = 0.;
            row[3] = 0.;
            row[7..].copy_from_slice(&self.deck_plan[i]);
            if row[7] == 1. {
                let id = *self.bodies.get(i).ok_or("Missing hinged conveyor body")?;
                let rotation =
                    bridge::with_buffers(world, |b| b.factory.state(id).map(|s| s.rotation))
                        .flatten()
                        .ok_or("Invalid hinged conveyor body")?;
                row[8..12].copy_from_slice(&rotation.map(f64::from));
            }
        }
        match &mut m.mode {
            Mode::Surface { shape, .. } => {
                speed = self.speed.ok_or("Missing surface drive sample")? * m.sign;
                kind = *shape;
            }
            Mode::Flex {
                accumulate,
                gap,
                full,
                joints,
                report,
            } => {
                let accumulate = *accumulate;
                let mask = flex_mask;
                self.now += dt;
                let moving = self.plan.flex(
                    self.machine,
                    mask,
                    accumulate,
                    self.command.or(bus, m.speed),
                    m.fpm,
                    self.run.enabled(bus),
                    accumulate && self.release.enabled(bus),
                    self.now,
                    *gap,
                );
                speed = self.plan.physical_result()[0];
                // The entry deck supplies feedback even when downstream zones run.
                h[8] = if moving & 1 != 0 { speed } else { 0. };
                report.publish(frame, &mut self.samples, speed);
                full.set(&mut frame.tags, mask & 1 != 0);
                if frame.joints.is_empty() && !joints.is_empty() {
                    frame.joints.clone_from(joints);
                }
                if accumulate {
                    for (i, row) in self.rows.as_chunks_mut::<14>().0.iter_mut().enumerate() {
                        row[0] = if moving & (1 << i) != 0 { speed } else { 0. };
                    }
                }
            }
            Mode::Turntable {
                grip,
                initial,
                top,
                done,
                angle: deck,
                roller: roll,
                rotate,
                report,
            } => {
                let initial = *initial;
                let flags = self.plan.turntable(
                    self.machine,
                    initial,
                    self.command.or(bus, initial),
                    self.run.enabled(bus),
                    *top,
                    self.speed_input.or(bus, m.speed),
                    m.fpm,
                    dt,
                );
                let [angle, target, v, roller, omega, _] = *self.plan.physical_result();
                let settled = flags & 2 != 0;
                if flags & 1 != 0 {
                    m.command.set(&mut frame.tags, initial);
                } else if !m.command.name.is_empty() {
                    bus.remove_tag(&mut frame.tags, &m.command.name);
                }
                done.set(&mut frame.tags, settled);
                report.publish(frame, &mut self.samples, v);
                deck.set(&mut frame.values, target);
                roll.set(&mut frame.values, roller);
                rotate.set(&mut frame.joints, angle);
                if let Some(rig) = rig {
                    rig.set_grip(*grip, flags & 4 != 0);
                }
                if settled {
                    let (s, c) = angle.sin_cos();
                    h[2] = (fx * c + fz * s) * v;
                    h[4] = (fz * c - fx * s) * v;
                } else {
                    h[7] = omega;
                }
            }
            Mode::Plain => {}
        }
        let start = resolve_drive(&mut h, &mut self.rows, kind, speed, m.cos, m.sin, m.radius);
        self.orient_surface(world)?;
        if start {
            started.extend(&self.bodies);
        }
        frame.speed = Some(h[0]);
        self.moving = h[1] != 0.;
        for (i, row) in self.rows.as_chunks::<14>().0.iter().enumerate() {
            self.zoned[i] = row[5];
            if !start
                && row[7] != 0.
                && let Some(body) = self.bodies.get(i)
            {
                started.push(*body);
            }
            for &slot in &self.slots[i] {
                let old = facets[slot];
                let f = &mut facets[slot];
                if row[0] == 1. {
                    f[..4].copy_from_slice(&row[..4]);
                } else if row[0] == 2. {
                    f[0] = 2.;
                    let rise = if self.deck_plan[i][0] == 3. {
                        self.deck_plan[i][4]
                    } else {
                        row[4]
                    };
                    f[1] = 0.;
                    f[2] = if rise.is_nan() { 0. } else { row[3] * rise };
                    f[3] = 0.;
                    f[4] = row[3];
                    f[5] = row[1];
                    f[6] = row[2];
                }
                if old != *f {
                    bridge::with_buffers(world, |b| *b.factory.drive_mut(slot) = *f);
                }
            }
        }
        Ok(())
    }
}

/// Moving decks can wake loads even at constant motor speed.
#[derive(Clone, Default)]
pub(super) struct Wake {
    pub started: Vec<u32>,
    table: Vec<f64>,
    ids: Vec<u32>,
    session: Box<Session>,
}

impl Wake {
    pub fn apply(&mut self, world: usize, cargo: &crate::cargo::Cargo) {
        if self.started.is_empty() || cargo.boxes.is_empty() {
            return;
        }
        let table = &mut self.table;
        let ids = &mut self.ids;
        let session = &mut self.session;
        table.clear();
        ids.clear();
        bridge::with_buffers(world, |b| {
            for &id in &self.started {
                if let Some(a) = b.factory.bounds(id) {
                    table.extend(a.mins.to_array().map(f64::from));
                    table.extend(a.maxs.to_array().map(f64::from));
                }
            }
            session.command(Group::Geometry, table, || geo::wake_bounds());
            let offset = table.len();
            for item in &cargo.boxes {
                if ids.last() == Some(&item.body) {
                    continue;
                }
                if let Some(a) = b.factory.bounds(item.body) {
                    ids.push(item.body);
                    table.push(item.body as f64);
                    table.extend(a.mins.to_array().map(f64::from));
                    table.extend(a.maxs.to_array().map(f64::from));
                }
            }
            let count = session.command(Group::Geometry, table, || geo::wake_contacts(offset / 6));
            for &row in &table[offset..offset + count] {
                b.factory.wake(ids[row as usize]);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(drive: Value, deck: Value, ticks: usize) -> (Frame, [f64; 16]) {
        let mut d = Drive::new(
            &json!({
                "drive":drive, "slots":[[0]], "bodies":[], "deckPlan":[deck],
                "pos":[3,0,4], "fwd":[1,0,0],
            }),
            1,
        )
        .unwrap();
        let world = bridge::create_world(false, 0);
        bridge::with_buffers(world, |b| {
            b.factory.reserve_drives(1);
        })
        .unwrap();
        let mut facets = [[0.; 16]];
        let mut frame = Frame::default();
        let empty = Tags::new();
        let mut bus = Bus::default();
        d.bind_bus(&mut bus, &empty);
        for _ in 0..ticks {
            d.tick(
                world,
                &mut facets,
                0.25,
                &mut bus,
                0,
                &mut frame,
                None,
                [0.; 3],
                &mut vec![],
            )
            .unwrap();
        }
        bridge::free_world(world);
        (frame, facets[0])
    }

    #[test]
    fn incline_tracks_signed_speed_and_encoder_travel() {
        let (frame, facet) = run(
            json!({
                "kind":"surfaceDrive","surface":"linear","unit":0.00508,"fpm":true,
                "speedParam":"speed","fpmSpeedParam":"fpm","sign":-1,"authored":2,"rated":4,
                "running":"Run","velocity":"Rate","encoder":{"encoderKey":"Distance","pulseKey":"Pulse","pitch":1}
            }),
            json!([0, null, null, null, null, 0.8, 0.6]),
            2,
        );
        assert_eq!(facet[..4], [1., -1.6, -1.2, 0.]);
        assert_eq!(frame.tags["Run"], true);
        assert_eq!(frame.tags["Rate"].as_f64(), Some(-15.));
        assert_eq!(frame.tags["Distance"].as_f64(), Some(-1.));
        assert_eq!(frame.tags["Pulse"], true);
        assert!(!frame.values.contains_key("speed"));
        assert_eq!(frame.values["fpm"].as_f64(), Some(-394.));
    }

    #[test]
    fn arc_turns_about_the_conveyor_origin_and_retains_rise() {
        let (_, facet) = run(
            json!({
                "kind":"surfaceDrive","surface":"arc","radius":4,"unit":1,"sign":1,"authored":2
            }),
            json!([3, 3, 4, 0.25, 0.1, null, null]),
            1,
        );
        assert_eq!(facet[..7], [2., 0., 0.05, 0., 0.5, 3., 4.]);
    }
}
