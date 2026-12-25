//! The reader and controls bind their field names once per placement.
use super::*;

#[derive(Clone)]
pub(super) enum Panel {
    Button(Button),
    Tower(Tower),
    Scanner(Scanner),
    Camera { tilt: Field, value: f64 },
}

#[derive(Clone)]
pub(super) struct Button {
    tag: Field,
    lamp_tag: String,
    command: Input,
    lamp: Input,
    cap: Field,
    light: Field,
    state: [f64; 22],
}

#[derive(Clone)]
pub(super) struct Tower {
    slot: usize,
    tag: String,
    command: Input,
    initial: f64,
    mask: u32,
    value: Field,
    lights: [Field; 8],
}

#[derive(Clone)]
pub(super) struct Scanner {
    slot: usize,
    label: String,
    mark: String,
    beam: BeamSlot,
    tags: [Field; 4],
    lights: [Field; 2],
    /// Read the printed code only while the head can see it.
    facing: bool,
    miss: Field,
}

impl Device {
    pub(crate) fn scanner_label(&self) -> Option<&str> {
        let Panel::Scanner(s) = self.panel.as_deref()? else {
            return None;
        };
        let label = s.tags[3].name.as_str();
        (!label.is_empty()).then_some(label)
    }

    pub(crate) fn reads_facing(&self) -> bool {
        matches!(self.panel.as_deref(), Some(Panel::Scanner(s)) if s.facing)
    }
}

impl Panel {
    pub(super) fn bind(cfg: &Value, plan: &mut Plan) -> Result<Option<Box<Self>>, String> {
        let reader = &cfg["reader"];
        let reader_kind = key(reader, "kind");
        let panel = match (key(cfg, "kind"), reader_kind) {
            ("button", "") => {
                let p = &cfg["params"];
                let mut d = [0.; 22];
                d[2] = number(&p["emergencyStop"]);
                d[3] = number(&p["momentary"]);
                d[4] = number(&p["startStruck"]);
                d[5] = number(&p["startPressed"]);
                d[6] = number(&p["normallyClosed"]);
                d[7] = match key(p, "lampSource") {
                    "on" => 1.,
                    "off" => 2.,
                    "tag" => 3.,
                    _ => 0.,
                };

                Self::Button(Button {
                    tag: Field::from(key(p, "tag")),
                    lamp_tag: key(p, "lampTag").into(),
                    command: Input::default(),
                    lamp: Input::default(),
                    cap: Field::from("cap"),
                    light: Field::from("cap"),
                    state: d,
                })
            }
            ("camera", "") => {
                let mut data = [number(&cfg["rig"]["params"]["tiltDeg"]), 0.];
                if !builtin::step(7, &mut data) {
                    return Err("Invalid camera tilt".into());
                }
                Self::Camera {
                    tilt: Field::from("tilt"),
                    value: data[1],
                }
            }
            ("button" | "camera", _) => return Err("Conflicting reader and control".into()),
            (_, "tower") => Self::Tower(Tower {
                slot: plan.machine_create(0, 0.),
                tag: key(reader, "tag").into(),
                command: Input::default(),
                initial: number(&reader["value"]),
                mask: number(&reader["mask"]) as u32,
                value: Field::from("value"),
                lights: std::array::from_fn(|i| Field::from(format!("seg{}", i + 1))),
            }),
            (_, "scanner") => Self::Scanner(Scanner {
                slot: plan.machine_create(1, 0.),
                label: String::new(),
                mark: key(reader, "mark").into(),
                beam: BeamSlot::None,
                tags: ["read", "count", "code", "label"].map(|k| Field::from(key(reader, k))),
                lights: ["scan", "read"].map(Field::from),
                facing: reader["facing"] == true,
                miss: Field::from(key(reader, "miss")),
            }),
            (_, "") => return Ok(None),
            (_, other) => return Err(format!("Unsupported native reader {other}")),
        };
        Ok(Some(Box::new(panel)))
    }

    pub(super) fn bind_bus(&mut self, bus: &mut Bus, driven: &Tags) {
        match self {
            Self::Button(b) => {
                b.command = Input::bind(bus, driven, &b.tag.name);
                b.lamp = Input::bind(bus, driven, &b.lamp_tag);
            }
            Self::Tower(t) => t.command = Input::bind(bus, driven, &t.tag),
            _ => {}
        }
    }

    pub(super) fn bind_sensors(&mut self, sensors: &Sensors) {
        if let Self::Scanner(s) = self {
            s.beam = sensors.slot("scanLine");
        }
    }

    pub(super) fn idle(&self, plan: &Plan) -> bool {
        match self {
            Self::Button(b) => b.state[18] == 0.,
            Self::Tower(_) => plan.physical_result()[1] == 0.,
            _ => false,
        }
    }

    pub(super) fn can_operate(&self) -> bool {
        matches!(self, Self::Tower(_) | Self::Button(_))
    }

    pub(super) fn tick(
        &mut self,
        plan: &mut Plan,
        frame: &mut Frame,
        dt: f64,
        used: bool,
        sensors: &Sensors,
        bus: &Bus,
    ) -> Result<bool, String> {
        match self {
            Self::Button(b) => b.tick(dt, used, frame, bus)?,
            Self::Camera { tilt, value } => tilt.set(&mut frame.joints, *value),
            Self::Tower(t) => {
                let manual = !t.command.driven();
                let raw = if manual {
                    t.initial
                } else {
                    t.command.value(bus)
                };
                let lit = plan.tower(t.slot, manual, used, raw as i32 as u32, t.mask, dt);
                t.value.set(&mut frame.values, plan.physical_result()[0]);
                for (i, lamp) in t.lights.iter_mut().enumerate() {
                    lamp.set(&mut frame.lamps, lit & (1 << i) != 0);
                }
            }
            Self::Scanner(s) => return Ok(s.tick(plan, frame, dt, sensors)),
        }
        Ok(false)
    }
}

impl Button {
    fn tick(&mut self, dt: f64, used: bool, frame: &mut Frame, bus: &Bus) -> Result<(), String> {
        let d = &mut self.state;
        d[0] = dt;
        d[1] = f64::from(used);
        d[8] = f64::from(self.lamp.value(bus) != 0.);
        d[9] = if self.command.driven() {
            self.command.value(bus)
        } else {
            f64::NAN
        };
        let pose = [d[15], d[21]];
        if !builtin::step(4, d) {
            return Err("Invalid button state".into());
        }
        if let Some(value) = self.cap.get_mut(&mut frame.sub_poses)
            && (pose[1] == 0.) == (d[21] == 0.)
        {
            if pose != [d[15], d[21]] {
                value["position"][2] = d[15].into();
                if d[21] != 0. {
                    value["position"][0] = d[19].into();
                    value["position"][1] = d[20].into();
                    value["rotation"][2] = d[21].into();
                }
            }
        } else {
            let cap = if d[21] == 0. {
                json!({"position":[0,0,d[15]]})
            } else {
                json!({"position":[d[19],d[20],d[15]],"rotation":[0,0,d[21]]})
            };
            self.cap.set(&mut frame.sub_poses, cap);
        }
        self.light.set(&mut frame.lamps, d[16] != 0.);
        self.tag.set(&mut frame.tags, d[17] != 0.);
        Ok(())
    }
}

/// The label uses the controller wire's UTF-16 budget. Parse the complete
/// mark independently so clipping a label cannot change a numeric code.
fn scanner_mark(mark: &Value, label: &mut String) -> f64 {
    label.clear();
    let Value::String(s) = mark else {
        let n = number(mark);
        if mark.is_number() {
            label.push_str(ryu_js::Buffer::new().format_finite(n));
        }
        return n;
    };
    let mut units = 0;
    for ch in s.chars() {
        units += ch.len_utf16();
        if units > 1024 {
            break;
        }
        label.push(ch);
    }
    // Match the editor's whitespace and optional minus followed by ASCII digits.
    let raw = s.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()));
    let digits = raw.strip_prefix('-').unwrap_or(raw);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return 0.;
    }
    raw.parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .unwrap_or_default()
}

impl Scanner {
    fn tick(&mut self, plan: &mut Plan, frame: &mut Frame, dt: f64, sensors: &Sensors) -> bool {
        let ray = sensors.measure(self.beam);
        let value = |name: &str| ray.marks.and_then(|m| m.get(name)).unwrap_or(&Value::Null);
        let scanned = value("scanned") == true;
        let printed = sensors
            .code
            .as_deref()
            .filter(|code| code.attribute == self.mark && !code.text.is_empty())
            .map(|code| Value::from(code.text.as_str()));
        let flags = plan.scanner(
            self.slot,
            sensors.scan_count,
            sensors.scanned,
            ray.hit && (!self.facing || printed.is_some()),
            scanned,
            dt,
        );
        let marked = flags & 1 != 0;
        if marked {
            let mark = printed.as_ref().unwrap_or_else(|| value(&self.mark));
            plan.scanner_code(self.slot, scanner_mark(mark, &mut self.label));
        }
        // A person on the line hides the item behind them.
        let clear = if ray.hit { -1. } else { 0. };
        let item = sensors.item.map_or(clear, |id| f64::from(id) + 1.);
        let missed = self.facing && plan.scanner_line(self.slot, item, marked || scanned, dt);
        let good = flags & 2 != 0;
        let [read, count, code, label] = &mut self.tags;
        read.set(&mut frame.tags, good);
        count.set(&mut frame.tags, plan.physical_result()[0]);
        code.set(&mut frame.tags, plan.physical_result()[1]);
        label.text(&mut frame.tags, &self.label);
        // The order the tags are written in is part of the recording hash.
        self.miss.set(&mut frame.tags, missed);
        self.lights[0].set(&mut frame.lamps, flags & 4 != 0);
        self.lights[1].set(&mut frame.lamps, good);
        marked
    }
}

#[test]
fn scanner_marks_keep_the_printed_label_and_a_finite_numeric_code() {
    let mut label = String::new();
    for (mark, expected, code) in [
        (json!(true), "", 1.),
        (json!(42.0), "42", 42.),
        (json!(1e-7), "1e-7", 1e-7),
        (json!(" +123 "), " +123 ", 0.),
        (json!("\u{feff}-0012 "), "\u{feff}-0012 ", -12.),
        (json!("\u{85}1"), "\u{85}1", 0.),
        (json!("-0"), "-0", -0.),
        (
            json!("9223372036854775808"),
            "9223372036854775808",
            9223372036854775808.,
        ),
    ] {
        assert_eq!(
            scanner_mark(&mark, &mut label).to_bits(),
            f64::to_bits(code)
        );
        assert_eq!(label, expected);
    }
    let full = "📦".repeat(512);
    scanner_mark(&Value::from(format!("{full}a")), &mut label);
    assert_eq!(label, full);
    scanner_mark(&Value::from(format!("a{full}")), &mut label);
    assert_eq!(label, format!("a{}", "📦".repeat(511)));
    assert_eq!(scanner_mark(&Value::from("9".repeat(512)), &mut label), 0.);
}
