use super::*;
use crate::project::{compile_project, signature};
use crate::{World, compile_scene};

mod motion;
mod zones;

const CATALOG: &[u8] = include_bytes!("../../../web/catalog.json");

#[test]
fn a_project_can_mix_all_script_examples_and_stock_conveyors() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/oip-script");
    let mut folders = std::fs::read_dir(root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.join("manifest.json").is_file())
        .collect::<Vec<_>>();
    folders.sort();
    assert!(folders.len() >= 14);
    let mut packages = Vec::new();
    let mut parts = Vec::new();
    for folder in folders {
        let mut pkg: Value =
            serde_json::from_slice(&std::fs::read(folder.join("manifest.json")).unwrap()).unwrap();
        pkg["behavior"] = std::fs::read_to_string(folder.join("behavior.oips"))
            .unwrap()
            .into();
        let id = folder.file_name().unwrap().to_str().unwrap();
        let roller = id == "roller-conveyor";
        let pos = if roller {
            json!([2, 0.8, 0])
        } else {
            json!([0, 0.8, -6 * (parts.len() as i32 + 1)])
        };
        let params = if roller {
            json!({"length":4,"width":0.8})
        } else {
            json!({})
        };
        parts.push(json!({"id":id,"type":"part","packageId":pkg["id"],"rotationY":0,"position":pos,"params":params}));
        packages.push(pkg);
    }
    // A stock belt entering the authored roller bed splits its right guard.
    parts.push(
        json!({"id":"stock","type":"part","packageId":"oip.belt-conveyor",
        "position":[2,0.8,3.325],"rotationY":std::f64::consts::FRAC_PI_2,
        "params":{"segments":[[2.83,0]],"width":0.8}}),
    );
    let project = json!({"scene":{"version":scene()["version"],"parts":parts},"packages":packages});
    let plan = compile_project(CATALOG, &project, 60).unwrap();
    assert_eq!(
        plan["bodyMap"]["roller-conveyor"].as_array().unwrap().len(),
        6
    );
    assert_eq!(plan["bodyMap"]["stock"].as_array().unwrap().len(), 3);
    assert_eq!(plan["parts"].as_array().unwrap().len(), parts.len());
    let mut world = World::from_plan(plan).unwrap();
    for _ in 0..60 {
        world.step().unwrap();
    }
}

fn source_controller(folder: &str) -> Value {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../examples/parts")
        .join(folder);
    let mut pkg: Value =
        serde_json::from_slice(&std::fs::read(dir.join("rig.json")).unwrap()).unwrap();
    pkg["behavior"] = std::fs::read_to_string(dir.join("behavior.oips"))
        .unwrap()
        .into();
    pkg
}

#[test]
fn guided_device_requests_keep_the_guided_layout() {
    let document = oip_project::load(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/projects/jam-detect"),
    )
    .unwrap();
    let plan = compile_project(CATALOG, &document, 60).unwrap();
    let mut world = World::from_plan(plan).unwrap();
    assert!(world.is_guided());
    assert!(world.operable().any(|id| id == "infeed"));
    let mut press = json!({"type":"usePart","partId":"infeed","link":"base"});
    assert!(!world.control(&press).unwrap());
    assert!(world.is_guided());
    press.as_object_mut().unwrap().remove("link");
    assert!(world.control(&press).unwrap());
    world.step().unwrap();
    assert!(world.is_guided());
}

#[test]
fn renamed_machine_rigs_match_catalog_placements_and_live_controls() {
    let version = scene()["version"].clone();
    for (folder, kind, params) in [
        (
            "box-spawner",
            "boxFeed",
            json!({"boxesPerMinute":90,"countTag":"Total"}),
        ),
        (
            "palletSpawner",
            "palletFeed",
            json!({"palletsPerMinute":75,"countTag":"Total"}),
        ),
        (
            "six-axis-robot",
            "robot",
            json!({"scale":0.85,"speed":100,"commandTag":"Job","doneTag":"Finished"}),
        ),
        (
            "pallet-dispenser",
            "dispenser",
            json!({"capacity":6,"stock":3,"dispenseTag":"Request"}),
        ),
        (
            "stretch-wrapper",
            "wrapper",
            json!({"startTag":"Wrap","inPositionTag":"InPlace"}),
        ),
        (
            "gantry",
            "gantry",
            json!({"mode":"follow","targetXTag":"MoveX","actualXTag":"PositionX"}),
        ),
        (
            "turntable-conveyor",
            "turntable",
            json!({"width":1.2,"rotationSpeedDeg":30,"angleTag":"Angle"}),
        ),
        (
            "flex-conveyor",
            "flex",
            json!({"width":0.9,"sideGuides":true,"runTag":"Drive"}),
        ),
    ] {
        let alias = format!("local.{kind}");
        let mut pkg = source_controller(folder);
        let source = pkg["id"].clone();
        pkg["id"] = json!(alias);
        let mut project = json!({"scene":{"version":version,"parts":[
            {"type":"part","packageId":source,"id":"machine","position":[2,1.5,-1],"rotationY":0.37,"params":params}
        ]}});
        let mut reference =
            compile_project(CATALOG, &project, 60).unwrap_or_else(|e| panic!("{source}: {e}"));
        project["packages"] = json!([pkg]);
        project["scene"]["parts"][0]["packageId"] = json!(alias);
        let actual =
            compile_project(CATALOG, &project, 60).unwrap_or_else(|e| panic!("{alias}: {e}"));
        reference["parts"][0]["packageId"] = json!(alias);
        for key in ["parts", "layout", "bodyMap", "cargo", "testFields"] {
            assert_eq!(actual[key], reference[key], "{kind} {key}");
        }
        let mut world = World::from_plan(actual).unwrap();
        if matches!(kind, "wrapper" | "dispenser") {
            assert_eq!(world.operable().collect::<Vec<_>>(), ["machine"]);
            for command in [
                json!({"type":"usePart","partId":"machine","link":"pos"}),
                json!({"type":"usePart","partId":"machine","link":null}),
            ] {
                assert!(!world.control(&command).unwrap());
            }
            let invalid = json!({"type":"dispense","partId":"machine","link":"pos"});
            assert!(world.control(&invalid).unwrap_err().contains("No magazine"));
            assert!(
                world
                    .control(&json!({"type":"usePart","partId":"machine"}))
                    .unwrap()
            );
        }
        if kind.ends_with("Feed") {
            world.use_part("machine").unwrap();
            for _ in 0..60 {
                world.step().unwrap();
            }
            assert_eq!(world.products(), 0, "{kind} ignored pause");
            world.use_part("machine").unwrap();
        }
        for _ in 0..60 {
            world.step().unwrap();
        }
        if kind.ends_with("Feed") {
            assert!(world.products() > 0, "{kind} did not resume");
            assert!(
                world.frames().next().unwrap().1.tags["Total"]
                    .as_f64()
                    .unwrap()
                    >= 1.
            );
        }
    }
}

#[test]
fn replacing_a_machine_and_copying_its_original_is_order_independent() {
    let mut robot = source_controller("six-axis-robot");
    let mut button = source_controller("push-button");
    button["id"] = robot["id"].clone();
    robot["id"] = json!("cell.robot");
    let mut project = json!({"scene":scene(), "packages":[robot,button]});
    for i in 0..2 {
        project["scene"]["parts"][i]["packageId"] = project["packages"][i]["id"].clone();
        project["scene"]["parts"][i]["params"] = json!({});
    }
    for _ in 0..2 {
        let plan = compile_project(CATALOG, &project, 60).unwrap();
        for part in plan["parts"].as_array().unwrap() {
            let expected = if part["packageId"] == robot["id"] {
                "robot"
            } else {
                "button"
            };
            assert_eq!(part["kind"], expected);
        }
        let mut catalog: Value = serde_json::from_slice(CATALOG).unwrap();
        let ids = project["packages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| json!({"id":p["id"],"signature":signature(p,false).unwrap()}))
            .collect::<Vec<_>>();
        crate::project::bind_sources(
            &mut catalog,
            &json!({"sources":project["packages"],"packages":ids}),
        )
        .unwrap();
        let recipes = catalog["binding"]["catalog"]["contact"].as_array().unwrap();
        for (id, kind) in [(&robot["id"], "robot"), (&button["id"], "button")] {
            let row = recipes.iter().find(|r| r["id"] == *id).unwrap();
            let actual = row["parts"][0]["kind"]
                .as_str()
                .or_else(|| row["declaration"]["controller"]["kind"].as_str());
            assert_eq!(actual, Some(kind));
        }
        project["scene"]["parts"].as_array_mut().unwrap().reverse();
        project["packages"].as_array_mut().unwrap().reverse();
    }
}

#[test]
fn renamed_machine_requires_its_physical_targets_and_valid_coordinates() {
    let catalog = serde_json::from_slice::<Value>(CATALOG).unwrap();
    let templates = catalog["binding"]["catalog"]["contact"].as_array().unwrap();
    for (folder, list, name, expected) in [
        ("gantry", "joints", "x", "servo"),
        ("six-axis-robot", "links", "gripper", "gripper"),
        ("pallet-dispenser", "joints", "lift", "joint"),
        ("flex-conveyor", "links", "e0", "beam"),
        ("turntable-conveyor", "joints", "rotate", "joint"),
        ("stretch-wrapper", "links", "station", "zone"),
        ("box-spawner", "links", "marker", "link"),
    ] {
        let mut pkg = source_controller(folder);
        pkg["id"] = json!("copy.machine");
        pkg["geometry"][list]
            .as_array_mut()
            .unwrap()
            .retain(|l| l["name"] != name);
        let error = recipe(&pkg, "test", templates).unwrap_err();
        assert!(
            error.contains(expected) && error.contains(name),
            "{folder}: {error}"
        );
    }
    let mut changed = source_controller("six-axis-robot");
    changed["id"] = json!("copy.robot");
    changed["geometry"]["links"][0]["position"] = json!([1, 2, 3]);
    assert!(
        recipe(&changed, "test", templates)
            .unwrap_err()
            .contains("offset")
    );
    let mut changed = source_controller("box-spawner");
    changed["geometry"]["links"][0]["magazine"] = json!({});
    assert!(
        recipe(&changed, "test", templates)
            .unwrap_err()
            .contains("magazine")
    );
    let mut station = source_controller("flex-conveyor");
    station["geometry"]["links"][1]["conveys"] = false.into();
    assert!(
        recipe(&station, "test", templates)
            .unwrap_err()
            .contains("link d0")
    );
    let mut robot = source_controller("six-axis-robot");
    robot["geometry"]["joints"][3]["cosmetic"] = true.into();
    assert!(
        recipe(&robot, "test", templates)
            .unwrap_err()
            .contains("six ordered joints")
    );
}

#[test]
fn edited_machines_run_from_source_and_keep_their_defaults_separate_from_overrides() {
    for (folder, field, value, replacement, link, params) in [
        (
            "box-spawner",
            "boxesPerMinute",
            45,
            90,
            "marker",
            json!({"countTag":"Total"}),
        ),
        (
            "palletSpawner",
            "palletsPerMinute",
            12,
            24,
            "dropCone",
            json!({"countTag":"Total"}),
        ),
        (
            "stretch-wrapper",
            "rpm",
            18,
            20,
            "eye",
            json!({"startTag":"Wrap"}),
        ),
        (
            "pallet-dispenser",
            "capacity",
            10,
            7,
            "colWN",
            json!({"stock":3}),
        ),
        (
            "gantry",
            "frameLength",
            4,
            5,
            "xCarriage",
            json!({"mode":"follow"}),
        ),
        (
            "six-axis-robot",
            "speed",
            120,
            90,
            "upperArm",
            json!({"scale":0.85}),
        ),
        (
            "turntable-conveyor",
            "rotationSpeedDeg",
            20,
            25,
            "leg0",
            json!({"width":1.2}),
        ),
        ("flex-conveyor", "length", 8, 9, "d0", json!({"width":0.9})),
    ] {
        let mut pkg = source_controller(folder);
        pkg["id"] = json!("plant.machine");
        let old = format!("{field}: number = {value}");
        let new = format!("{field}: number = {replacement}");
        let text = pkg["behavior"].as_str().unwrap();
        assert!(text.contains(&old), "{folder}: {old}");
        pkg["behavior"] = text.replace(&old, &new).into();
        let target = pkg["geometry"]["links"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|l| l["name"] == link)
            .unwrap();
        target["offset"][1] = (target["offset"][1].as_f64().unwrap() + 0.013).into();
        let project = json!({"packages":[pkg],"scene":{"version":scene()["version"], "parts":[
            {"type":"part","id":"machine","packageId":"plant.machine","position":[2,1.5,-1],"rotationY":0.37,"params":params}
        ]}});
        let plan =
            compile_project(CATALOG, &project, 60).unwrap_or_else(|e| panic!("{folder}: {e}"));
        let device = &plan["parts"][0];
        assert_eq!(
            device["rig"]["params"][field].as_f64(),
            Some(replacement as f64),
            "{folder}"
        );
        match folder {
            "gantry" => assert_eq!(device["rig"]["axes"]["x"]["max"], 2.44),
            "six-axis-robot" => assert_eq!(device["rig"]["scale"], 0.85),
            "pallet-dispenser" => assert_eq!(device["rig"]["magazine"]["count"], 7),
            "turntable-conveyor" => assert_eq!(device["motor"]["top"].as_f64(), Some(25.)),
            "box-spawner" | "palletSpawner" => {
                let feed = &plan["cargo"]["feeds"][0];
                assert_eq!(feed["periodSec"], 60. / replacement as f64);
                assert_eq!(feed["count"], "Total");
            }
            _ => {}
        }
        let mut world = World::from_plan(plan).unwrap_or_else(|e| panic!("{folder}: {e}"));
        for _ in 0..120 {
            world.step().unwrap_or_else(|e| panic!("{folder}: {e}"));
        }
    }
}

fn compare_binding(actual: &Value, expected: &Value, path: &str) -> Result<(), String> {
    match (actual, expected) {
        (Value::Array(a), Value::Array(b)) if a.len() == b.len() => {
            for (i, (a, b)) in a.iter().zip(b).enumerate() {
                compare_binding(a, b, &format!("{path}/{i}"))?;
            }
        }
        (Value::Object(a), Value::Object(b)) => {
            for (k, v) in b {
                compare_binding(&actual[k], v, &format!("{path}/{k}"))?;
            }
            if a.len() != b.len() {
                return Err(format!("{path}: fields {:?} vs {:?}", a.keys(), b.keys()));
            }
        }
        (Value::Number(a), Value::Number(b)) if a.as_f64() == b.as_f64() => {}
        _ if actual == expected => {}
        _ => {
            return Err(format!(
                "{path}: {} vs {}",
                actual.to_string().chars().take(120).collect::<String>(),
                expected.to_string().chars().take(120).collect::<String>()
            ));
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires node and the editor dependencies"]
fn compare_edited_controller_bindings() {
    let output = std::process::Command::new("node")
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
        .arg("scripts/native-controller-fixtures.mjs")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let fixtures: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(fixtures.len(), 8);
    let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
    let templates = catalog["binding"]["catalog"]["contact"].as_array().unwrap();
    let mut errors = Vec::new();
    for case in fixtures {
        let pkg = &case["pkg"];
        let id = pkg["id"].as_str().unwrap();
        let reference = &case["row"];
        let result = recipe(pkg, "edited", templates).and_then(|mut row| {
            assemble(&mut row, &json!({"params":{}}))?;
            // The editor fixture has already placed the local bodies. The
            // Rust station binder defers their pose writes until placement.
            let placement =
                crate::contact_scene::Placement::new(&json!({"position":[0,0,0],"rotationY":0}))
                    .unwrap();
            for i in 1..row["poses"].as_array().unwrap().len() {
                let pose = row["poses"][i].clone();
                placement
                    .body(&mut row["layout"]["bodies"][i], &pose, true)
                    .unwrap();
            }
            for key in ["parts", "poses", "layout", "cargo", "ends"] {
                compare_binding(&row[key], &reference[key], key)?;
            }
            Ok(())
        });
        if let Err(error) = result {
            errors.push(format!("{id}: {error}"));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

fn controller_fixture() -> Value {
    let mut packages = Vec::new();
    let mut parts = Vec::new();
    for (name, kind, params) in [
        (
            "push-button",
            "button",
            json!({"tag":"%ix003.1","emergencyStop":true}),
        ),
        ("vision-camera", "camera", json!({"tiltDeg":18})),
        (
            "barcode-scanner",
            "scanner",
            json!({"codeMark":"Serial","countTag":"Quantity","labelTag":"SerialNo"}),
        ),
        ("agv", "agv", json!({"waypoints":[],"forkSpread":0.62})),
    ] {
        let mut pkg = source_controller(name);
        pkg["id"] = format!("fork.{kind}").into();
        parts.push(json!({"type":"part","id":kind,"packageId":pkg["id"],"position":[4*parts.len(),0,0],"rotationY":0,"params":params}));
        packages.push(pkg);
    }
    json!({"scene":{"version":scene()["version"],"parts":parts},"packages":packages})
}

#[test]
fn controller_forks_bind_their_own_geometry_ports_and_defaults() {
    let project = controller_fixture();
    let plan = compile_project(CATALOG, &project, 60).unwrap();
    let parts = &plan["parts"];
    assert_eq!(parts[0]["params"]["tag"], "%IX3.1");
    assert_eq!(parts[1]["rig"]["params"]["tiltDeg"], 18);
    assert_eq!(parts[2]["reader"]["mark"], "Serial");
    assert_eq!(parts[2]["reader"]["label"], "SerialNo");
    assert_eq!(
        parts[3]["rig"]["params"]["waypoints"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
    let mut world = World::from_plan(plan).unwrap();
    let named = json!({"type":"usePart","partId":"button","link":"cap"});
    assert!(!world.control(&named).unwrap());
    world.step().unwrap();
    assert_eq!(world.frames().next().unwrap().1.tags["%IX3.1"], true);
    let use_button = json!({"type":"usePart","partId":"button"});
    assert!(world.control(&use_button).unwrap());
    world.step().unwrap();
    assert_eq!(world.frames().next().unwrap().1.tags["%IX3.1"], false);
}

#[test]
fn controller_forks_require_real_rig_targets_and_typed_placements() {
    let project = controller_fixture();
    for (index, key, expected) in [
        (0, "links", "cap"),
        (1, "joints", "tilt"),
        (2, "links", "read"),
        (3, "joints", "lift"),
    ] {
        let mut bad = project.clone();
        bad["packages"][index]["geometry"][key] = json!([]);
        let err = compile_project(CATALOG, &bad, 60).unwrap_err();
        assert!(err.contains(expected), "{err}");
    }
    for (index, key, value) in [
        (0, "emergencyStop", json!(1)),
        (1, "tiltDeg", json!("up")),
        (2, "countTag", json!(42)),
        (3, "waypoints", json!([[1, 2, 3]])),
    ] {
        let mut bad = project.clone();
        bad["scene"]["parts"][index]["params"][key] = value;
        assert!(compile_project(CATALOG, &bad, 60).is_err());
    }
}

fn package() -> Value {
    json!({"id":"custom.counter","geometry":{"kind":"rig","links":[{"name":"body","shape":{"kind":"frame"}}],"joints":[]},
    "behavior":include_str!("../../../../../examples/oip-script/cycle-counter/behavior.oips")})
}

fn scene() -> Value {
    let version =
        serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"].clone();
    json!({"version":version,"parts":[
        {"type":"part","id":"first","position":[0,1,2],"rotationY":0,"packageId":"custom.counter","params":{"duration":0.75,"count":"Total","request":"%ix00.0"}},
        {"type":"part","id":"second","position":[1,0,0],"rotationY":0,"packageId":"custom.counter","params":{}}
    ]})
}

fn logic_plan(source: &str, second: Value) -> Value {
    let mut pkg = package();
    pkg["behavior"] = source.into();
    let mut scene = scene();
    scene["parts"][0]["params"] = json!({"duration":0.75,"count":"Total"});
    scene["parts"][1]["params"] = second;
    compile_project(CATALOG, &json!({"scene":scene,"packages":[pkg]}), 100).unwrap()
}

fn edit(source: &str) -> Value {
    json!({"type":"reloadPackage","pkg":{"id":"custom.counter","behavior":source}})
}

#[test]
fn logic_edit_checks_every_placement_before_changing_any() {
    let source = r#"oip Counter {
        param duration: number = 0.5;
        output count: real = "Count";
        timer done = after(1, true);
        write count = done ? 2 : 1;
    }"#;
    let mut world = World::from_plan(logic_plan(source, json!({"duration":0}))).unwrap();
    world.step().unwrap();
    let before = world.checkpoint().unwrap();
    let bad = source
        .replace("after(1", "after(duration")
        .replace("2 : 1", "4 : 3");
    let error = world.control(&edit(&bad)).unwrap_err();
    assert!(
        error.contains("second") && error.contains("positive"),
        "{error}"
    );
    assert!(
        world
            .control(&edit("oip Counter {"))
            .unwrap_err()
            .contains(" at ")
    );
    assert_eq!(world.checkpoint().unwrap(), before);
    world.step().unwrap();
    for (_, frame) in world.frames() {
        assert_eq!(frame.tags.values().next().unwrap().as_f64(), Some(1.));
    }
    assert!(
        world
            .control(&edit(&source.replace("2 : 1", "4 : 3")))
            .unwrap()
    );
    world.step().unwrap();
    for (_, frame) in world.frames() {
        assert_eq!(frame.tags.values().next().unwrap().as_f64(), Some(3.));
    }
}

#[test]
fn logic_edit_retains_feedback_timer_and_edge_history_and_declines_layout_changes() {
    let source = r#"oip Counter {
        input a: bool = "A";
        input b: bool = "B";
        output count: real = "Count";
        param duration: number = 0.5;
        state flag: bool = false;
        edge start = rising(!a);
        timer done = after(0.03, !b);
        next flag = true;
        write count = previous(count) + (start ? 10 : 0) + (done && flag ? 5 : 1);
    }"#;
    let mut world = World::from_plan(logic_plan(source, json!({}))).unwrap();
    world.step().unwrap();
    world.step().unwrap();
    let before = world.checkpoint().unwrap();
    for incompatible in [
        source
            .replace("input a: bool = \"A\";", "")
            .replace("output count", "input a: bool = \"A\"; output count"),
        source.replace("= \"B\"", "= \"Other\""),
        source.replace("count: real", "count: dint"),
        source.replace("duration: number = 0.5", "duration: number = 1"),
        source.replace("previous(count)", "0"),
        source.replace("rising", "falling"),
        source
            .replace("flag: bool = false", "flag: number = 0")
            .replace("flag = true", "flag = 1")
            .replace("&& flag", "&& flag == 1"),
        source.replace("state flag", "state extra: bool = true; state flag"),
        source.replace(
            "state flag",
            "geometry { box \"added\" (1,1,1); } state flag",
        ),
    ] {
        assert!(
            !world.control(&edit(&incompatible)).unwrap(),
            "{incompatible}"
        );
    }
    assert_eq!(world.checkpoint().unwrap(), before);
    assert!(
        world
            .control(&edit(&source.replace("5 : 1", "7 : 1")))
            .unwrap()
    );
    world.step().unwrap();
    for (_, frame) in world.frames() {
        // Two prior scans gave 11 then 12. The timer expires on this scan.
        assert_eq!(frame.tags.values().next().unwrap().as_f64(), Some(19.));
    }
}

#[test]
fn logic_edit_keeps_the_moving_joint_and_collision_bodies() {
    let mut pkg: Value = serde_json::from_str(include_str!(
        "../../../../../examples/oip-script/blade-stop/manifest.json"
    ))
    .unwrap();
    let source = include_str!("../../../../../examples/oip-script/blade-stop/behavior.oips")
        .replace(
            "  joint",
            "  output count: dint = \"Count\"; write count = 1;\n  joint",
        );
    pkg["id"] = "custom.counter".into();
    pkg["behavior"] = source.clone().into();
    let mut scene = scene();
    scene["parts"].as_array_mut().unwrap().truncate(1);
    scene["parts"][0]["params"] = json!({});
    let plan = compile_project(CATALOG, &json!({"scene":scene,"packages":[pkg]}), 100).unwrap();
    let mut world = World::from_plan(plan).unwrap();
    world
        .control(&json!({"type":"setDrivenTags","tags":["Raise"]}))
        .unwrap();
    // The first evaluation initializes a joint at its commanded position.
    world.step().unwrap();
    world
        .control(&json!({"type":"setTags","tags":{"Raise":true}}))
        .unwrap();
    for _ in 0..4 {
        world.step().unwrap();
    }
    let height = |w: &World| {
        w.frames().next().unwrap().1.joints["raise"]
            .as_f64()
            .unwrap()
    };
    let start = height(&world);
    assert!(start > 0.);
    let handle = world.contact_id();
    let revision = world.layout_revision();
    assert!(
        !world
            .control(&edit(&source.replace("0.15, active", "0.25, active")))
            .unwrap()
    );
    assert!(
        !world
            .control(&edit(
                &source.replace("0.03, raiseHeight", "0.04, raiseHeight")
            ))
            .unwrap()
    );
    assert!(
        world
            .control(&edit(&source.replace("count = 1", "count =\n2")))
            .unwrap()
    );
    assert_eq!(height(&world), start);
    assert_eq!(world.contact_id(), handle);
    assert_eq!(world.layout_revision(), revision);
    world.step().unwrap();
    assert!(height(&world) > start);
    assert_eq!(
        world.frames().next().unwrap().1.tags["Count"].as_f64(),
        Some(2.)
    );
}

#[test]
fn a_logic_edit_wakes_settled_copies_and_replays_at_the_same_step() {
    let source = r#"oip Counter {
        param duration: number = 0.5;
        output count: real = "Count";
        state saved: number = 0;
        next saved = saved == 0 ? duration : saved;
        write count = saved;
    }"#;
    let plan = crate::ProjectPlan::from_plan(logic_plan(source, json!({})));
    let mut run = plan.start_recorded().unwrap();
    run.step(8).unwrap();
    let values = |run: &crate::Instance| {
        let mut frames = run.world().frames();
        [
            frames.next().unwrap().1.tags["Total"].as_f64().unwrap(),
            frames.next().unwrap().1.tags["Count"].as_f64().unwrap(),
        ]
    };
    assert_eq!(values(&run), [0.75, 0.5]);
    let before = run.world().checkpoint().unwrap();
    let contact = run.world().contact_id();
    run.input(edit(&source.replace(
        "write count = saved",
        "write count = saved + duration * 2",
    )))
    .unwrap();
    assert_eq!(run.world().checkpoint().unwrap(), before);
    assert_eq!(run.world().contact_id(), contact);
    let checkpoint = run.checkpoint().unwrap();
    run.step(1).unwrap();
    assert_eq!(values(&run), [2.25, 1.5]);
    run.step(100).unwrap();
    let log = run.recording().unwrap();
    assert_eq!(log["inputs"][0]["step"], 8);
    let mut restored = checkpoint.restore().unwrap();
    restored.step(101).unwrap();
    let replayed = plan.replay(log).unwrap();
    for copy in [&replayed, &restored] {
        assert_eq!(
            copy.world().checkpoint().unwrap(),
            run.world().checkpoint().unwrap()
        );
        assert_eq!(values(copy), values(&run));
    }
}

#[test]
fn position_feedback_requires_the_commanded_travel_at_every_placement() {
    let mut pkg = package();
    pkg["geometry"] = json!({"kind":"rig","links":[
        {"name":"a","shape":{"kind":"frame"}},
        {"name":"b","shape":{"kind":"frame"}}
    ],"joints":[
        {"name":"slide","link":"a","type":"prismatic","axis":[1,0,0],"min":-0.75,"max":0.75},
        {"name":"rail","link":"b","type":"prismatic","axis":[1,0,0],"min":-1,"max":1}
    ]});
    pkg["behavior"] = r#"oip Axes {
        param travel: number = 0.75;
        input active: bool = "Move";
        output actual: real = "Actual";
        joint "slide" = move(active, travel, 0.5);
        write actual = position("slide");
    }"#
    .into();
    let mut project = json!({"scene":scene(),"packages":[pkg]});
    project["scene"]["parts"][0]["params"] = json!({});
    project["scene"]["parts"][1]["params"] = json!({"travel":-0.75});
    compile_project(CATALOG, &project, 100).unwrap();
    for outside in [0.76, -0.76] {
        project["scene"]["parts"][1]["params"]["travel"] = outside.into();
        let error = compile_project(CATALOG, &project, 100).unwrap_err();
        assert!(
            error.contains("slide") && error.contains("limits"),
            "{error}"
        );
    }
    project["scene"]["parts"][1]["params"] = json!({});
    project["packages"][0]["geometry"]["joints"][0]["mimic"] = json!({"joint":"rail"});
    let error = compile_project(CATALOG, &project, 100).unwrap_err();
    assert!(error.contains("independent joint"), "{error}");
}

#[test]
fn position_drive_distinguishes_plc_and_local_targets() {
    let mut pkg = package();
    pkg["geometry"] = json!({"kind":"rig","links":[
        {"name":"a","shape":{"kind":"frame"},"offset":[0,0,0]},
        {"name":"b","shape":{"kind":"frame"},"offset":[0,0,0],
         "grip":{"zone":{"size":[0.1,0.1,0.1]}}}
    ],"joints":[
        {"name":"slide","link":"a","type":"prismatic","axis":[1,0,0],"min":-1,"max":1},
        {"name":"turn","link":"b","type":"revolute","axis":[0,1,0],"min":-1,"max":1}
    ]});
    pkg["behavior"] = r#"oip Axes {
        param speed: number = 25;
        input demand: real = "Target";
        output setpoint: real = "Setpoint";
        output actual: real = "Actual";
        output arrived: bool = "Done";
        output held: bool = "Held";
        input close: bool = "Grab";
        component positionDrive { joint: "slide", min: -1, max: 1, speedParam: "speed",
            targetTagParam: "demand", inPositionTagParam: "arrived" };
        component positionDrive { joint: "turn", min: -1, max: 1, speedParam: "speed",
            targetFrom: "setpoint" };
        component gripper { gripper: "b", tagParam: "close", holdingTagParam: "held" };
        write actual = position("slide");
        write setpoint = -demand;
    }"#
    .into();
    let mut scene = scene();
    scene["parts"].as_array_mut().unwrap().truncate(1);
    scene["parts"][0]["params"] = json!({});
    let mut project = json!({"scene":scene,"packages":[pkg],"stScanMs":10,
        "stProgram":"VAR_INPUT Actual : REAL; Done, Held : BOOL; END_VAR VAR_OUTPUT Target : REAL; Grab : BOOL; END_VAR Target := 0.375; Grab := Done;"});
    let plan = compile_project(CATALOG, &project, 100).unwrap();
    let mut w = World::from_plan(plan).unwrap();
    for (slide, turn, done) in [
        (0., 0., true),
        (0.25, 0., false),
        (0.375, -0.25, true),
        (0.375, -0.375, true),
    ] {
        w.step().unwrap();
        let frame = w.frames().next().unwrap().1;
        assert_eq!(frame.joints["slide"].as_f64(), Some(slide));
        assert_eq!(frame.joints["turn"].as_f64(), Some(turn));
        assert_eq!(frame.tags["Actual"].as_f64(), Some(slide));
        assert_eq!(frame.tags["Done"], done);
        assert_eq!(frame.tags["Held"], false);
    }
    project["packages"][0]["geometry"]["joints"][0]["max"] = 0.5.into();
    assert!(
        compile_project(CATALOG, &project, 100)
            .unwrap_err()
            .contains("limits")
    );
}

#[test]
fn array_bus_latches_all_ten_thousand_ports_and_replays() {
    let mut pkg = package();
    pkg["behavior"] = r#"oip Invert {
        input eyes: [bool; 10000] = "Eye";
        output lamps: [bool; 10000] = "Lamp";
        for i in 0..len(eyes) { write lamps[i] = !eyes[i]; }
    }"#
    .into();
    let mut scene = scene();
    scene["parts"].as_array_mut().unwrap().truncate(1);
    scene["parts"][0]["params"] = json!({});
    let project = json!({"scene":scene,"packages":[pkg],"stScanMs":10,
        "stProgram":"VAR_INPUT Lamp : ARRAY[0..9999] OF BOOL; END_VAR VAR_OUTPUT Eye : ARRAY[0..9999] OF BOOL; END_VAR Eye := Lamp;"});
    let plan = compile_project(CATALOG, &project, 100).unwrap();
    let cycle = |plan| {
        let mut w = World::from_plan(plan).unwrap();
        for step in 1..=5 {
            w.step().unwrap();
            assert_eq!(w.scans(), step - 1);
            let frame = w.frames().next().unwrap().1;
            assert_eq!(frame.tags.len(), 10_000);
            assert!(frame.tags.values().all(|v| *v == (step % 2 == 1)));
            assert_eq!(frame.tags["Lamp[9999]"], step % 2 == 1);
            assert_eq!(w.outputs()["Eye[9999]"], step % 2 == 0);
        }
        w.checkpoint().unwrap()
    };
    assert_eq!(cycle(plan.clone()), cycle(plan));
}

#[test]
fn project_drawing_and_large_logic_share_placement_parameters() {
    let mut pkg = package();
    pkg["geometry"] = json!({"kind":"drawn"});
    pkg["behavior"] = r#"oip Module {
        param length: number = 1;
        input eyes: [bool; 10000] = "Eye";
        output distance: [real; 10000] = "Distance";
        draw {
            mesh block { finish: "mesh", collision: "hull" };
            mesh base { finish: "mesh", collision: "box" };
            box block(vec3(length, 1, 1), vec3(0, 0.5, 0));
            box base(vec3(length, 0.5, 1), vec3(0, -0.25, 0));
        }
        for i in 0..len(eyes) { write distance[i] = eyes[i] ? 0 : length; }
    }"#
    .into();
    let mut scene = scene();
    scene["parts"].as_array_mut().unwrap().truncate(1);
    scene["parts"][0]["params"] = json!({"length":2.5});
    let project = json!({"scene":scene, "packages":[pkg]});
    let plan = compile_project(CATALOG, &project, 100).unwrap();
    let bodies = plan["layout"]["bodies"].as_array().unwrap();
    assert_eq!(bodies.len(), 3);
    let word =
        |body: usize, i: usize| f32::from_bits(bodies[body]["words"][i].as_u64().unwrap() as u32);
    assert_eq!(word(1, 20), 3.);
    assert_eq!(word(1, 24), 8.);
    assert_eq!(word(2, 21), 1.25);
    let mut world = World::from_plan(plan).unwrap();
    world.step().unwrap();
    let frame = world.frames().next().unwrap().1;
    assert_eq!(frame.tags.len(), 10_000);
    assert_eq!(frame.tags["Distance[9999]"].as_f64(), Some(2.5));
}

#[test]
fn structured_feedback_and_implicit_ports_stay_per_placement() {
    let mut pkg = package();
    pkg["behavior"] = r#"oip Integrator {
        record Meter { count: number, active: bool }
        input events: [bool; 3] = "Event";
        output totals: [dint; 3] = "Total";
        state meters: [Meter; 3] = [Meter(0,false);3];
        for i in 0..3 {
            next meters[i].active = events[i];
            next meters[i].count = meters[i].count + (meters[i].active ? 10 : 1);
            write totals[i] = previous(totals)[i] + meters[i].count;
        }
    }"#
    .into();
    let mut scene = scene();
    scene["parts"][0]["params"] = json!({"events":"Starts","totals":"Readings"});
    let project = json!({"scene":scene,"packages":[pkg],"stScanMs":10,
        "stProgram":"VAR Readings : ARRAY[0..2] OF DINT; Starts : ARRAY[0..2] OF BOOL; END_VAR Starts[2] := Readings[2] > 0;"});
    let plan = compile_project(CATALOG, &project, 100).unwrap();
    assert_eq!(
        plan["plc"]["inputs"],
        json!(["Readings[0]", "Readings[1]", "Readings[2]"])
    );
    let mut w = World::from_plan(plan).unwrap();
    for (a, b) in [(1., 1.), (3., 3.), (15., 6.), (37., 10.)] {
        w.step().unwrap();
        let mut frames = w.frames();
        let first = &frames.next().unwrap().1.tags;
        let second = &frames.next().unwrap().1.tags;
        assert_eq!(first["Readings[2]"].as_f64(), Some(a));
        assert_eq!(first["Readings[0]"].as_f64(), Some(b));
        assert_eq!(second["Total[2]"].as_f64(), Some(b));
    }
}

#[test]
fn direct_project_binds_independent_tags_and_constants_per_placement() {
    let project = json!({"scene":scene(),"packages":[package()]});
    let plan = compile_project(CATALOG, &project, 120).unwrap();
    let first = &plan["parts"][0]["ops"][0];
    let second = &plan["parts"][1]["ops"][0];
    assert_eq!(first["inputs"][0]["tag"], "%IX0.0");
    assert_eq!(first["outputs"][1]["tag"], "Total");
    assert_eq!(first["registers"][4], 0.75);
    assert_eq!(second["outputs"][1]["tag"], "Count");
    assert_eq!(second["registers"][4], 0.5);
    assert_eq!(plan["parts"][0]["rig"]["pos"], json!([0., 1., 2.]));
    World::from_plan(plan).unwrap();
}

#[test]
fn addresses_and_indexed_ports_preserve_device_ownership() {
    let mut scene = scene();
    scene["parts"][0]["params"] =
        json!({"request":"West:: %qx007.3","count":"Cell[3].Pulses[9092]"});
    scene["parts"][1]["params"] = json!({"request":"East::%q7.3","count":"Remote::Totals[0]"});
    let project = json!({"scene":scene,"packages":[package()]});
    let plan = compile_project(CATALOG, &project, 120).unwrap();
    let first = &plan["parts"][0]["ops"][0];
    let second = &plan["parts"][1]["ops"][0];
    assert_eq!(first["inputs"][0]["tag"], "West::%QX7.3");
    assert_eq!(first["outputs"][1]["tag"], "Cell[3].Pulses[9092]");
    assert_eq!(second["inputs"][0]["tag"], "East::%QX7.3");
    assert_eq!(second["outputs"][1]["tag"], "Remote::Totals[0]");
    World::from_plan(plan).unwrap();
}

#[test]
fn a_tag_named_product_is_not_a_cargo_reference() {
    let mut pkg = package();
    pkg["behavior"] = pkg["behavior"]
        .as_str()
        .unwrap()
        .replace("busy", "product")
        .into();
    let project = json!({"scene":scene(),"packages":[pkg]});
    let plan = compile_project(CATALOG, &project, 120).unwrap();
    assert_eq!(plan["parts"][0]["ops"][0]["kind"], "logic");
}

#[test]
fn worker_rejects_an_outdated_source_and_never_evaluates_javascript() {
    let catalog = || serde_json::from_slice::<Value>(CATALOG).unwrap();
    let mut pkg = package();
    pkg["format"] = 5.into();
    let mut request = json!({"scene":scene(),"hz":60,"commands":[]});
    request["scene"]["packages"] =
        json!([{"id":pkg["id"],"signature":signature(&pkg,false).unwrap()}]);
    request["scene"]["sources"] = json!([pkg]);
    let bound = compile_scene(catalog(), &request).unwrap();
    assert_eq!(bound["parts"][1]["ops"][0]["outputs"][1]["tag"], "Count");
    request["scene"]["sources"][0]["name"] = "Custom counter".into();
    let renamed = compile_scene(catalog(), &request).unwrap();
    assert_eq!(renamed["partNames"]["second"], "Custom counter 2");
    request["scene"]["sources"][0]["behavior"] = "definePart({ step() {} })".into();
    assert!(
        compile_scene(catalog(), &request)
            .unwrap_err()
            .contains("Changed source")
    );
    request["scene"]["packages"][0]["signature"] =
        signature(&request["scene"]["sources"][0], false)
            .unwrap()
            .into();
    assert!(
        compile_scene(catalog(), &request)
            .unwrap_err()
            .contains("sandbox")
    );
}

#[test]
fn regenerates_script_links_and_checks_component_targets() {
    let pkg = json!({"id":"custom.test","geometry":{"kind":"rig","links":[
        {"name":"old","shape":{"kind":"box","size":[1,1,1]}},{"name":"body","shape":{"kind":"frame"}}],"joints":[]},
        "scriptLinks":["old"],"behavior":"oip Test { passive; }"});
    let mut copy = pkg.clone();
    copy["behavior"] = "// leading comment\noip Test { passive; }".into();
    let cat: Value = serde_json::from_slice(CATALOG).unwrap();
    let templates = cat["binding"]["catalog"]["contact"].as_array().unwrap();
    let row = recipe(&copy, "local", templates).unwrap();
    assert_eq!(row["geometry"]["links"].as_array().unwrap().len(), 1);
    assert_eq!(row["geometry"]["links"][0]["name"], "body");
    copy["behavior"] =
        include_str!("../../../../../examples/oip-script/diffuse-sensor/behavior.oips").into();
    assert!(
        recipe(&copy, "local", templates)
            .unwrap_err()
            .contains("Unknown beam")
    );
}

#[test]
fn renamed_and_customized_unit_load_compiles_without_sandbox() {
    let mut pkg = source_controller("unit-load");
    pkg["id"] = json!("local.unit-load");
    pkg["name"] = json!("Custom Load");
    let source = pkg["behavior"].as_str().unwrap().replace(
        "param courses: number = 3",
        "param courses: number = 2",
    );
    pkg["behavior"] = source.into();
    let project = json!({
        "packages": [pkg],
        "scene": {
            "version": scene()["version"],
            "parts": [
                {"id": "load", "type": "part", "packageId": "local.unit-load",
                 "position": [0, 0, 0], "rotationY": 0,
                 "params": {"wrapped": true, "loadId": "L-42"}}
            ]
        }
    });
    let plan = compile_project(CATALOG, &project, 60).unwrap();
    // 1 pallet + 2 courses * 5 cases = 11 stock items
    assert_eq!(plan["cargo"]["stock"].as_array().unwrap().len(), 11);
    assert_eq!(plan["cargo"]["units"][0]["product"], "local.unit-load");
    assert_eq!(plan["cargo"]["units"][0]["marks"]["loadId"], "L-42");
    let mut world = World::from_plan(plan).unwrap();
    for _ in 0..10 {
        world.step().unwrap();
    }
    assert_eq!(world.products(), 11);
}

#[test]
fn a_project_with_the_box_and_spawner_from_before_printed_codes_runs_as_it_did() {
    let folder =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/projects/jam-detect");
    let current = oip_project::load(&folder).unwrap();
    let mut previous = current.clone();
    for source in [
        include_str!("../../../../../test-corpus/parts/oip.box/2966-2d2dlujx1nx.json"),
        include_str!("../../../../../test-corpus/parts/oip.box-spawner/20793-tbqcde4byx.json"),
    ] {
        let old: Value = serde_json::from_str(source).unwrap();
        let packages = previous["packages"].as_array_mut().unwrap();
        let pkg = packages.iter_mut().find(|p| p["id"] == old["id"]).unwrap();
        assert_ne!(pkg["behavior"], old["behavior"]);
        *pkg = old;
    }
    let runs = [current, previous].map(|project| {
        let mut world = World::from_plan(compile_project(CATALOG, &project, 60).unwrap()).unwrap();
        world
            .plc_command(&json!({"type":"forceTag","name":"Start","value":true}))
            .unwrap();
        for _ in 0..240 {
            world.step().unwrap();
        }
        assert!(world.is_guided());
        let boxes = world.motion().count();
        assert!(boxes > 0);
        (boxes, world.checkpoint().unwrap())
    });
    assert_eq!(runs[0], runs[1]);
}

#[test]
fn a_spawner_from_before_the_placement_settings_runs_as_the_current_one_does() {
    let new = source_controller("box-spawner");
    let mut old: Value = serde_json::from_slice(include_bytes!(
        "../../../../../test-corpus/parts/oip.box-spawner/14536-1u61owdpckk.json"
    ))
    .unwrap();
    old["id"] = new["id"].clone();
    assert!(!old["behavior"].as_str().unwrap().contains("orientation"));
    // An unchanged copy keeps the lane solver. An edited one is bound from its source.
    let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
    let templates = catalog["binding"]["catalog"]["contact"].as_array().unwrap();
    let mut edited = old.clone();
    edited["behavior"] = format!("{}\n", old["behavior"].as_str().unwrap()).into();
    assert!(recipe(&old, "test", templates).unwrap()["guidedRecipe"].is_object());
    assert!(recipe(&edited, "test", templates).unwrap()["guidedRecipe"].is_null());
    for (old, params) in [
        (&old, json!({})),
        (&edited, json!({})),
        (&edited, json!({"turnSpread":40,"randomSize":true,"fixedRate":false})),
    ] {
        let [old, new] = [old, &new].map(|pkg| {
            let project = json!({"packages":[pkg], "scene":{"version":scene()["version"], "parts":[
                {"id":"feed","type":"part","packageId":pkg["id"],"position":[0,3,0],"rotationY":0.2,"params":params}
            ]}});
            let mut world =
                World::from_plan(compile_project(CATALOG, &project, 60).unwrap()).unwrap();
            for _ in 0..180 {
                world.step().unwrap();
            }
            world
                .cargo
                .boxes
                .iter()
                .map(|b| (b.half, b.pose))
                .collect::<Vec<_>>()
        });
        assert!(old.len() >= 2);
        assert_eq!(old, new, "{params}");
    }
}
