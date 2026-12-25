//! Specialized controllers use the same parameter and rig names on every placement.
//! Check those names before the simulation binds the Rust implementation.
use super::components::{array, record};
use super::lex::Tokens;
use super::physical::rig_name;
use super::{Body, Compiler, Result, Token, code};
use serde_json::{Value, json};

/// The parameters that size and draw the app's own tools on an arm.
const TOOL: &str = "tool toolSizeX toolSizeZ cupPitchX cupPitchZ cupMarginX cupMarginZ cupsEnabled";
const ARM_JOINTS: usize = 32;

struct Controller {
    name: &'static str,
    reactive: bool,
    fields: &'static [(&'static str, &'static str)],
    definition: &'static str,
}

/// Spawner settings that an older copy of the part does not have.
const ADDED_FEED: [&str; 11] = [
    "releaseFrom",
    "areaLength",
    "areaWidth",
    "arrangement",
    "orientation",
    "perRelease",
    "uniqueId",
    "idAttribute",
    "idPrefix",
    "idStart",
    "idDigits",
];

/// Scanner settings that an older copy of the part does not have.
const ADDED_SCAN: [&str; 2] = ["checkFacing", "noReadTag"];

/// Vision Camera settings that an older copy of the part does not have.
const ADDED_CAMERA: [&str; 17] = [
    "surfaceHeight",
    "readTag",
    "labelTag",
    "codeTag",
    "countTag",
    "boxTag",
    "boxCountTag",
    "boxLabelTag",
    "boxXTag",
    "boxYTag",
    "boxAngleTag",
    "boxLengthTag",
    "boxWidthTag",
    "boxHeightTag",
    "pictureTag",
    "ageTag",
    "triggerTag",
];

const CONTROLLERS: &[Controller] = &[
    Controller {
        name: "agv",
        reactive: true,
        fields: &[
            (
                "number",
                "driveSpeed turnSpeed liftSpeed maxLiftHeight forkSpread reverseRange",
            ),
            ("in:INT", "commandTag"),
            ("in:BOOL", "executeTag forkTag"),
            ("out:BOOL", "doneTag"),
            ("numberList:4", "waypoints"),
        ],
        definition: r#"{"joints":["lift","piston","wheelLF","wheelRF","wheelLR","wheelRR"],"grippers":["gripper"],"lamps":["beacon"]}"#,
    },
    Controller {
        name: "gantry",
        reactive: false,
        fields: &[
            ("number", "frameLength frameWidth frameHeight speed accel"),
            ("boolean", "vacuumOn"),
            ("enum", "mode"),
            ("in:BOOL", "enableTag executeTag gripperTag"),
            ("in:INT", "commandTag"),
            ("in:REAL", "targetXTag targetYTag targetZTag"),
            ("out:BOOL", "doneTag faultTag"),
            ("out:REAL", "actualXTag actualYTag actualZTag"),
            ("numberList:3", "waypoints"),
        ],
        definition: r#"{"servos":["x","y","z"],"grippers":["gripper"],"lamps":["vacuumLamp"]}"#,
    },
    Controller {
        name: "robot",
        reactive: true,
        fields: &[
            (
                "number",
                "speed accel scale toolSizeX toolSizeZ cupPitchX cupPitchZ cupMarginX cupMarginZ blendDeg lineSpeed lineBlend",
            ),
            ("numberList:6", "jointSpeeds jointAccels waypoints pose"),
            ("enum", "tool"),
            ("boolean", "cupsEnabled"),
            ("in:INT", "commandTag indexTag"),
            (
                "in:BOOL",
                "executeTag resetTag enableTag stopTag gripperTag in1Tag in2Tag in3Tag in4Tag",
            ),
            (
                "out:BOOL",
                "doneTag readyTag busyTag homeTag faultTag stoppedTag out1Tag out2Tag out3Tag out4Tag",
            ),
            ("string", "waypointNames jobNames"),
            ("numberList:1", "blendWaypoints"),
            ("numberList:5", "jobs"),
            ("numberList:7", "pattern"),
            ("numberList:3", "payload"),
        ],
        definition: r#"{"joints":["j1","j2","j3","j4","j5","j6","grip"],"grippers":["gripper"],"lamps":["vacuumLamp"],"robot":{"gripper":"gripper","lamp":"vacuumLamp","tool":"eoat","gripJoint":{"name":"grip","open":0.05,"closed":-0.05}}}"#,
    },
    Controller {
        name: "camera",
        reactive: true,
        fields: &[
            (
                "number",
                "mountHeight reach tiltDeg fovDeg resX resY fps surfaceHeight",
            ),
            ("out:BOOL", "readTag boxTag"),
            ("out:DINT", "codeTag countTag boxCountTag pictureTag"),
            ("out:STRING", "labelTag boxLabelTag"),
            (
                "out:REAL",
                "boxXTag boxYTag boxAngleTag boxLengthTag boxWidthTag boxHeightTag ageTag",
            ),
            // The editor hands its edges to the vision software (gigeCamera.ts).
            ("in:BOOL", "triggerTag"),
        ],
        definition: r#"{}"#,
    },
    Controller {
        name: "boxFeed",
        reactive: false,
        fields: &[
            (
                "number",
                "boxesPerMinute length width height mass turn turnSpread areaLength areaWidth perRelease idStart idDigits",
            ),
            (
                "boolean",
                "fixedRate randomColors randomSize disable keepSpacing uniqueId",
            ),
            (
                "string",
                "product productSettings mixAttribute mixValues idAttribute idPrefix",
            ),
            ("color", "boxColor boxColors"),
            ("enum", "release releaseFrom arrangement orientation"),
            ("partRef", "conveyorId"),
            ("in:BOOL", "runTag"),
            ("out:DINT", "countTag"),
        ],
        definition: r#"{"interactive":true}"#,
    },
    Controller {
        name: "palletFeed",
        reactive: false,
        fields: &[
            ("number", "palletsPerMinute mass"),
            ("boolean", "fixedRate disable"),
            ("string", "product"),
            ("enum", "palletSize"),
            ("color", "palletColor"),
            ("partRef", "conveyorId"),
            ("in:BOOL", "runTag"),
            ("out:DINT", "countTag"),
        ],
        definition: r#"{"interactive":true}"#,
    },
    Controller {
        name: "dispenser",
        reactive: true,
        fields: &[
            (
                "number",
                "capacity stock liftSpeed forkTime standHeight mass",
            ),
            ("boolean", "autoFeed autoRefill"),
            ("color", "frameColor guardColor palletColor"),
            ("enum", "palletSize"),
            ("in:BOOL", "dispenseTag enableTag"),
            ("out:BOOL", "busyTag bayTag"),
            ("out:DINT", "countTag"),
            ("out:INT", "levelTag"),
        ],
        definition: r#"{"interactive":true,"joints":["lift","forkW","forkE"],"lamps":["ready","low"]}"#,
    },
    Controller {
        name: "button",
        reactive: true,
        fields: &[
            (
                "boolean",
                "emergencyStop momentary startPressed startStruck normallyClosed",
            ),
            ("string", "text"),
            ("color", "buttonColor"),
            ("enum", "lampSource"),
            ("out:BOOL", "tag"),
            ("in:BOOL", "lampTag"),
        ],
        definition: r#"{"interactive":true,"lamps":["cap"]}"#,
    },
    Controller {
        name: "wrapper",
        reactive: false,
        fields: &[
            (
                "number",
                "rpm overlap liftSpeed baseTurns topTurns standHeight",
            ),
            ("boolean", "autoWrap showBeam"),
            ("color", "frameColor armColor"),
            ("in:BOOL", "startTag enableTag"),
            ("out:BOOL", "busyTag doneTag inPositionTag"),
        ],
        definition: r#"{"interactive":true,"joints":["arm","lift"],"lamps":["beacon"]}"#,
    },
    Controller {
        name: "scanner",
        reactive: false,
        fields: &[
            ("number", "width surfaceHeight clearance readDepth"),
            ("string", "codeMark"),
            ("boolean", "showBeam checkFacing"),
            ("color", "beamColor"),
            ("out:BOOL", "readTag noReadTag"),
            ("out:DINT", "countTag codeTag"),
            ("out:STRING", "labelTag"),
        ],
        definition: r#"{"lamps":["read","scan"]}"#,
    },
    Controller {
        name: "turntable",
        reactive: false,
        fields: &[
            (
                "number",
                "width standHeight speedFpm speed deckAngleDeg rotationSpeedDeg",
            ),
            ("boolean", "fpmUnits"),
            ("in:REAL", "angleTag speedTag speedFpmTag"),
            ("out:BOOL", "doneTag"),
            ("in:BOOL", "enableTag"),
        ],
        definition: r#"{"joints":["rotate"],"grippers":["deck"]}"#,
    },
    Controller {
        name: "flex",
        reactive: true,
        fields: &[
            ("numberList:2", "points"),
            ("number", "length width standHeight speedFpm speed meterGap"),
            (
                "boolean",
                "infeedBrakes dischargeBrakes sideGuides fpmUnits accumulate showBeam",
            ),
            ("in:REAL", "speedTag speedFpmTag"),
            ("in:BOOL", "runTag releaseTag"),
            ("out:BOOL", "fullTag"),
        ],
        definition: r#"{"joints":["h0","h1","h2","h3","h4","h5","h6","h7","h8","h9","h10","h11","h12","h13","h14","h15"]}"#,
    },
];

impl Controller {
    fn signature(&self) -> impl Iterator<Item = (&'static str, &'static str)> {
        self.fields
            .iter()
            .flat_map(|(ty, fields)| fields.split_ascii_whitespace().map(move |key| (key, *ty)))
    }

    /// A project can hold a copy of the part from before these settings.
    fn optional(&self, name: &str) -> bool {
        match self.name {
            "camera" => ADDED_CAMERA.contains(&name),
            "boxFeed" | "palletFeed" => ADDED_FEED.contains(&name),
            "scanner" => ADDED_SCAN.contains(&name),
            _ => false,
        }
    }

    fn binding(&self) -> Value {
        let definition: Value = serde_json::from_str(self.definition).unwrap();
        json!({"kind": self.name, "reactive": self.reactive, "definition":definition})
    }
}

pub(super) fn capabilities() -> Value {
    let mut out = json!({});
    for c in CONTROLLERS {
        let mut binding = c.binding();
        binding["params"] = c
            .signature()
            .map(|(k, v)| (k.to_string(), Value::from(v)))
            .collect::<serde_json::Map<_, _>>()
            .into();
        let optional: Vec<_> = c.signature().filter(|(k, _)| c.optional(k)).collect();
        if !optional.is_empty() {
            binding["optional"] = optional.iter().map(|(k, _)| *k).collect();
        }
        if c.name == "robot" {
            binding["arm"] = json!({
                "syntax": "controller robot { joints: [\"base\", \"slide\"], gripper: \"tcp\", gripJoint: { name: \"finger\", open: 0.03, closed: 0 } };",
                "fields": {
                    "joints": "Rig joints in waypoint column order, from 1 to 32. Turning joints use degrees and sliding joints millimetres.",
                    "gripper": "The link whose grip holds the load. Its origin is the point a straight move follows.",
                    "gripJoint": "The joint that opens and closes with the grip, in metres or radians.",
                    "lamp": "A lamp lit while the grip is closed.",
                    "tool": "The link that carries the app's vacuum plate or clamp, along its -Y. Requires the tool parameters.",
                    "hand": "The arm's own hand on the same flange: { gripper, gripJoint }. The tool parameter then also takes hand. Requires tool."
                },
                "rules": "Give jointSpeeds, jointAccels, waypoints and pose one column per joint. scale is optional. Leave the tool parameters out when the arm has no tool link."
            });
        }
        out[c.name] = binding;
    }
    out
}

fn grip_joint(owner: Token, tokens: &mut Tokens) -> Result<Value> {
    let joint = record(tokens, |key, t| match key.text {
        "name" => Ok(json!(rig_name(t.next())?)),
        "open" | "closed" => Ok(json!(t.signed_number()?)),
        _ => Err(unknown(key)),
    })?;
    require(owner, &joint, &["name", "open", "closed"])?;
    Ok(joint)
}

fn unknown(key: Token) -> super::Error {
    key.error(
        code::UNKNOWN_NAME,
        format!("Unknown robot field '{}'", key.text),
    )
}

fn require(owner: Token, value: &Value, fields: &[&str]) -> Result<()> {
    match fields.iter().find(|f| value.get(**f).is_none()) {
        Some(field) => Err(owner.error(
            code::INVALID_TARGET,
            format!("{} requires '{field}'", owner.text),
        )),
        None => Ok(()),
    }
}

/// Read the joints and hand of an arm other than the catalog's.
pub(super) fn arm(at: Token, tokens: &mut Tokens) -> Result<Value> {
    if at.text != "robot" {
        return Err(at.error(
            code::INVALID_TARGET,
            format!("Controller '{}' takes no settings", at.text),
        ));
    }
    let arm = record(tokens, |key, t| match key.text {
        "joints" => array(t, |t| Ok(json!(rig_name(t.next())?))),
        "gripper" | "lamp" | "tool" => Ok(json!(rig_name(t.next())?)),
        "gripJoint" => grip_joint(key, t),
        "hand" => {
            let hand = record(t, |part, t| match part.text {
                "gripper" => Ok(json!(rig_name(t.next())?)),
                "gripJoint" => grip_joint(part, t),
                _ => Err(unknown(part)),
            })?;
            require(key, &hand, &["gripper", "gripJoint"])?;
            Ok(hand)
        }
        _ => Err(unknown(key)),
    })?;
    require(at, &arm, &["joints"])?;
    if arm.get("hand").is_some() {
        require(at, &arm, &["tool"])?;
    }
    if arm.get("tool").is_some() {
        require(at, &arm, &["gripper"])?;
    }
    let mut joints: Vec<&Value> = arm["joints"].as_array().unwrap().iter().collect();
    if !(1..=ARM_JOINTS).contains(&joints.len()) {
        return Err(at.error(
            code::INVALID_VALUE,
            format!("A robot needs 1 to {ARM_JOINTS} joints"),
        ));
    }
    joints.extend(arm["gripJoint"].get("name"));
    joints.extend(arm["hand"]["gripJoint"].get("name"));
    for (i, name) in joints.iter().enumerate() {
        if joints[..i].contains(name) {
            return Err(at.error(code::DUPLICATE, format!("Robot joint {name} is used twice")));
        }
    }
    Ok(arm)
}

fn arm_definition(arm: Value) -> Value {
    let mut joints = arm["joints"].as_array().unwrap().clone();
    let grips = [&arm["gripJoint"], &arm["hand"]["gripJoint"]];
    joints.extend(grips.iter().filter_map(|j| j.get("name").cloned()));
    let grippers: Vec<_> = [arm.get("gripper"), arm["hand"].get("gripper")]
        .into_iter()
        .flatten()
        .collect();
    let mut definition = json!({"joints":joints,"grippers":grippers});
    if let Some(lamp) = arm.get("lamp") {
        definition["lamps"] = json!([lamp]);
    }
    definition["robot"] = arm;
    definition
}

impl Compiler<'_> {
    pub(super) fn matches_param(&self, name: &str, ty: &str) -> bool {
        self.params.get(name).is_some_and(|spec| {
            if let Some((kind, value)) = ty.split_once(':') {
                if kind == "numberList" {
                    spec["type"] == kind && spec["arity"].as_f64() == value.parse::<f64>().ok()
                } else {
                    spec["type"] == "tag" && spec["dir"] == kind && spec["stType"] == value
                }
            } else {
                spec["type"] == ty
            }
        })
    }

    pub(super) fn controller(
        &self,
        at: Token,
        arm: Option<Value>,
        script: &Body,
    ) -> Result<Value> {
        let Some(controller) = CONTROLLERS.iter().find(|c| c.name == at.text) else {
            return Err(at.error(
                code::UNKNOWN_NAME,
                format!("Unknown controller '{}'", at.text),
            ));
        };
        if script.passive.is_some()
            || script.logic.is_some()
            || !script.devices.is_empty()
            || !script.writes.is_empty()
            || !script.joints.is_empty()
            || !script.lamps.is_empty()
        {
            return Err(at.error(
                code::INVALID_TARGET,
                "A controller owns the part's behavior",
            ));
        }
        let columns = arm
            .as_ref()
            .map(|a| format!("numberList:{}", a["joints"].as_array().unwrap().len()));
        let tools = arm.as_ref().is_none_or(|a| a.get("tool").is_some());
        for (name, ty) in controller.signature() {
            if !tools && TOOL.split(' ').any(|t| t == name) {
                continue;
            }
            if controller.optional(name) && !self.params.contains_key(name) {
                continue;
            }
            let ty = match &columns {
                Some(_) if name == "scale" && !self.params.contains_key(name) => continue,
                Some(columns) if ty == "numberList:6" => columns,
                _ => ty,
            };
            if !self.matches_param(name, ty) {
                return Err(at.error(
                    code::TYPE_MISMATCH,
                    format!("Controller '{}' requires {name} ({ty})", at.text),
                ));
            }
        }
        for port in &script.ports {
            if self.params[port.text].get("length").is_some() {
                return Err(port.error(
                    code::TYPE_MISMATCH,
                    "A catalog controller expects scalar ports",
                ));
            }
            if !controller.signature().any(|(name, _)| port.text == name) {
                return Err(port.error(
                    code::INVALID_TARGET,
                    format!("Controller '{}' has no port '{}'", at.text, port.text),
                ));
            }
        }
        if matches!(at.text, "agv" | "gantry")
            && self.params["waypoints"]["default"]
                .as_array()
                .is_none_or(Vec::is_empty)
        {
            return Err(at.error(code::INVALID_VALUE, "Provide at least one default waypoint"));
        }
        let mut binding = controller.binding();
        if let Some(arm) = arm {
            if tools {
                self.tool_choices(at, arm.get("hand").is_some())?;
            }
            binding["definition"] = arm_definition(arm);
        }
        Ok(binding)
    }

    /// Only an arm with a hand of its own can choose it.
    fn tool_choices(&self, at: Token, hand: bool) -> Result<()> {
        let spec = &self.params["tool"];
        let choices = spec["options"].as_array().into_iter().flatten();
        for value in choices.map(|o| &o["value"]).chain([&spec["default"]]) {
            if !matches!(value.as_str(), Some("none" | "vacuum" | "gripper"))
                && !(hand && value == "hand")
            {
                return Err(at.error(
                    code::INVALID_VALUE,
                    format!("This robot has no tool {value}"),
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compile;

    fn script(body: &str) -> Value {
        let source = format!("oip Fixture {{ {body} }}");
        serde_json::from_str(&compile(&source)).unwrap()
    }

    #[test]
    fn a_controller_is_a_closed_interface() {
        let camera = r#"
            param mountHeight: number = 3;
            param reach: number = 1;
            param tiltDeg: number = 35;
            param fovDeg: number = 60;
            param resX: number = 800;
            param resY: number = 600;
            param fps: number = 30;
            controller camera;
        "#;
        let compiled = script(camera);
        assert_eq!(compiled["controller"]["kind"], "camera");
        assert_eq!(compiled["controller"]["reactive"], true);
        let triggered = script(&format!("{camera} input triggerTag: bool = \"\";"));
        assert_eq!(triggered["controller"]["kind"], "camera", "{triggered}");
        assert_eq!(
            script(&camera.replace("tiltDeg", "rotation"))["code"],
            code::TYPE_MISMATCH
        );
        assert_eq!(
            script(&camera.replace("number = 35", "bool = true"))["code"],
            code::TYPE_MISMATCH
        );
        // The vision settings are optional, and each has one type.
        assert_eq!(
            script(&format!("{camera} output labelTag: string = \"Label\";"))["controller"]["kind"],
            "camera"
        );
        assert_eq!(
            script(&format!("{camera} output labelTag: bool = \"Label\";"))["code"],
            code::TYPE_MISMATCH
        );
        for extra in [
            "passive;",
            "state x: number = 3;",
            "output result: bool = \"Result\";",
            "input arbitrary: bool = \"Tag\";",
        ] {
            let result = script(&format!("{camera} {extra}"));
            assert_eq!(result["code"], code::INVALID_TARGET, "{result}");
        }
        assert_eq!(script("controller other;")["code"], code::UNKNOWN_NAME);
        assert_eq!(
            script("controller camera; controller robot;")["code"],
            code::DUPLICATE
        );
        assert_eq!(
            script("output label: string = \"Label\"; write label = 0;")["code"],
            code::TYPE_MISMATCH
        );
    }

    /// Every parameter a robot reads, for an arm of `n` joints.
    fn arm_script(n: usize, tools: bool, controller: &str) -> String {
        let robot = CONTROLLERS.iter().find(|c| c.name == "robot").unwrap();
        let mut body = String::new();
        for (name, ty) in robot.signature() {
            if name == "scale" || (!tools && TOOL.split(' ').any(|t| t == name)) {
                continue;
            }
            body += &match ty.split_once(':') {
                Some(("numberList", arity)) => {
                    let arity = if arity == "6" { n } else { arity.parse().unwrap() };
                    format!("param {name}: numberList = [] {{ arity: {arity} }};")
                }
                Some((dir, st)) => format!("{dir}put {name}: {} = \"\";", st.to_lowercase()),
                None if ty == "boolean" => format!("param {name}: bool = true;"),
                None if ty == "number" => format!("param {name}: number = 1;"),
                None if ty == "enum" => format!(
                    "param {name}: enum = \"none\" {{ options: [{{ value: \"none\", label: \"None\" }}] }};"
                ),
                None => format!("param {name}: {ty} = \"\";"),
            };
        }
        body + controller
    }

    #[test]
    fn an_arm_declares_its_own_joints_and_hand() {
        let slide = r#"controller robot { joints: ["turn", "reach"], gripper: "tip",
            gripJoint: { name: "jaw", open: 0.03, closed: -0.01 } };"#;
        let compiled = script(&arm_script(2, false, slide));
        assert_eq!(
            compiled["controller"]["definition"],
            json!({"joints":["turn","reach","jaw"],"grippers":["tip"],"robot":{
                "joints":["turn","reach"],"gripper":"tip","gripJoint":{"name":"jaw","open":0.03,"closed":-0.01}}}),
            "{compiled}"
        );
        // A row holds one column per joint.
        assert_eq!(
            script(&arm_script(3, false, slide))["code"],
            code::TYPE_MISMATCH
        );
        let hand = r#"hand: { gripper: "tip", gripJoint: { name: "jaw", open: 1, closed: 0 } }"#;
        let handed = format!(
            r#"controller robot {{ joints: ["turn"], gripper: "cup", tool: "mount", {hand} }};"#
        );
        let compiled = script(&arm_script(1, true, &handed));
        assert_eq!(compiled["controller"]["definition"]["grippers"], json!(["cup", "tip"]));
        let source = arm_script(1, true, &handed).replace(r#""none""#, r#""hand""#);
        assert!(script(&source)["controller"].is_object());
        let other = arm_script(1, true, r#"controller robot { joints: ["turn"], gripper: "cup", tool: "mount" };"#);
        assert!(script(&other)["controller"].is_object());
        assert_eq!(
            script(&other.replace(r#""none""#, r#""hand""#))["code"],
            code::INVALID_VALUE
        );
        for (declaration, code) in [
            (r#"controller robot { gripper: "tip" };"#, code::INVALID_TARGET),
            (r#"controller robot { joints: [] };"#, code::INVALID_VALUE),
            (r#"controller robot { joints: ["a", "a"] };"#, code::DUPLICATE),
            (r#"controller robot { joints: ["a"], reach: 3 };"#, code::UNKNOWN_NAME),
            (r#"controller robot { joints: ["a"], tool: "mount" };"#, code::INVALID_TARGET),
            (r#"controller camera { joints: ["a"] };"#, code::INVALID_TARGET),
        ] {
            assert_eq!(script(declaration)["code"], code, "{declaration}");
        }
    }

    #[test]
    fn drawing_names_and_parameters_are_checked_at_compile_time() {
        assert_eq!(
            script("drawing laserSensor; passive;")["drawing"],
            "laserSensor"
        );
        for (declaration, code) in [
            ("drawing unknownMesh; passive;", code::UNKNOWN_NAME),
            ("drawing beltConveyor; passive;", code::TYPE_MISMATCH),
            (
                "drawing laserSensor; drawing laserSensor; passive;",
                code::DUPLICATE,
            ),
            ("drawing \"file.js\"; passive;", code::SYNTAX),
        ] {
            let error = script(declaration);
            assert_eq!(error["code"], code, "{error}");
            assert_eq!(error["line"], 1);
            assert!(error["column"].as_u64().unwrap() > 1);
        }
    }
}
