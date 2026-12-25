//! Measure only the current test thread, after runtime and solver initialization.
use oip_world::World;
use serde_json::{Value, json};
#[path = "support/allocations.rs"]
mod allocations;
use allocations::{ALLOCATIONS, steady};

mod scans {
    mod contact;
    mod facing;
    mod guided;
}

const CATALOG: &[u8] = include_bytes!("../web/catalog.json");

fn plan(parts: Value, plc: Value) -> Value {
    let mut body = [0f32; 25];
    body[6] = 1.;
    body[18] = 1.;
    body[21..24].copy_from_slice(&[2., 0.1, 2.]);
    json!({
        "version": 1, "hz": 100,
        "layout": { "bodies": [{"pieces":1, "words":body.map(f32::to_bits)}],
            "decks":[], "facets":[], "seams":[], "floors":[1], "stock":[] },
        "cargo": {"restitution":0., "stock":[], "units":[], "grips":[], "feeds":[], "dispensers":[]},
        "parts":parts, "plc":plc,
    })
}

fn world(parts: Value, plc: Value) -> World {
    World::from_plan(plan(parts, plc)).unwrap()
}

// Publish in reverse joint order. Every slide travels a different distance
// so an incorrect binding shows up in the solved link poses.
fn slide_layout(width: usize, seconds: f64) -> Value {
    use oip_motion::rig::{IDENTITY, Link};

    let joints: Vec<_> = (0..width).map(|i| format!("Slide{i}")).collect();
    let mut fk = Vec::<u32>::new();
    for i in 0..width {
        let link = Link {
            rest: IDENTITY,
            axis: [0., 1., 0.],
            axis_length: -1.,
            value: 0.,
            row: i as u32,
            parent: -1,
            target: -1,
            flags: 0,
            up: [0., 1., 0.],
        };
        fk.extend_from_slice(bytemuck::cast_slice(&[link]));
    }
    for i in 0..width {
        let drive = [i as f64, i as f64, 1., 0., 0., 1., 0., 0.];
        fk.extend_from_slice(bytemuck::cast_slice(&drive));
    }
    let ops = (0..width)
        .rev()
        .map(|i| {
            json!({
                "kind":"jointActuator", "joint":joints[i], "tag":"Run",
                "stroke":(i + 1) as f64 / width as f64, "seconds":seconds
            })
        })
        .collect::<Vec<_>>();
    json!({
            "id":"bank", "ops":ops,
            "rig":{
                "scale":1, "pos":[0,0,0], "fwd":[1,0,0], "rotation":[0,0,0,1],
                "links":joints, "joints":joints, "plan":fk,
                "packet":[0,width,0,0,1], "count":0, "copies":[], "rays":[]
            }
    })
}

fn slide_bank(width: usize, seconds: f64) -> World {
    let mut w = world(json!([slide_layout(width, seconds)]), Value::Null);
    w.control(&json!({"type":"setDrivenTags","tags":["Run"]}))
        .unwrap();
    w.step().unwrap();
    w.control(&json!({"type":"setTags","tags":{"Run":true}}))
        .unwrap();
    w
}

#[test]
fn moving_slides_reuse_bound_joints_in_publication_order() {
    let mut w = slide_bank(256, 0.2);
    steady(&mut w);
    let (_, poses) = w.motion_links().next().unwrap();
    let (_, frame) = w.frames().next().unwrap();
    assert_eq!(poses.len(), 256);
    for (i, pose) in poses.iter().enumerate() {
        let (name, value) = frame.joints.get_index(255 - i).unwrap();
        assert_eq!(name, &format!("Slide{i}"));
        assert_eq!(pose[1], value.as_f64().unwrap());
        assert!((pose[1] - 0.75 * (i + 1) as f64 / 256.).abs() < 1e-9);
    }
}

// Both a moving hand and one still waiting for a product exercise the grip
// command on every step. Only one of the two hands can reach the carton.
#[test]
fn moving_and_seeking_grippers_reuse_their_solver_buffers() {
    for x in [0., 2.] {
        let project = json!({"scene":{"version":4,"parts":[{
            "type":"part","id":"carton","packageId":"oip.box",
            "position":[x,0.5,0],"rotationY":0,"params":{"color":"#ef3012"}
        }]},"packages":[]});
        let mut plan = oip_world::compile_project(CATALOG, &project, 100).unwrap();
        let mut bank = slide_layout(1, 0.2);
        bank["id"] = "lift".into();
        bank["rig"]["pos"] = json!([0., 0.5, 0.]);
        bank["ops"].as_array_mut().unwrap().push(json!({
            "kind":"gripper","gripper":"Slide0","tag":"Grip","holdingTag":"Held","requires":-1
        }));
        plan["parts"].as_array_mut().unwrap().push(bank);
        plan["cargo"]["grips"] = json!([{
            "id":"lift","name":"Slide0","scale":1,"zone":true,
            "half":[0.2,0.2,0.2],"offset":[0,0,0],"reach":0
        }]);
        let mut w = World::from_plan(plan).unwrap();
        w.control(&json!({"type":"setDrivenTags","tags":["Run","Grip"]}))
            .unwrap();
        w.control(&json!({"type":"setTags","tags":{"Grip":true}}))
            .unwrap();
        w.step().unwrap();
        w.control(&json!({"type":"setTags","tags":{"Grip":true,"Run":true}}))
            .unwrap();
        steady(&mut w);
        let (_, frame) = w.frames().find(|(id, _)| *id == "lift").unwrap();
        assert_eq!(frame.tags["Held"], x == 0.);
        let (_, pose) = w.motion().next().unwrap();
        if x == 0. {
            assert!((pose[1] - 1.25).abs() < 1e-5, "{pose:?}");
        } else {
            assert!(pose[1] < 0.5);
        }
    }
}

#[test]
#[ignore = "timing probe for reverse-order joint bindings"]
fn time_slide_banks() {
    for width in [1, 256, 2048, 10000] {
        let mut w = slide_bank(width, 300.);
        let steps = (4096 / width).max(1);
        for _ in 0..3 {
            w.step().unwrap();
        }
        let mut times = [0.; 5];
        for time in &mut times {
            let start = std::time::Instant::now();
            for _ in 0..steps {
                w.step().unwrap();
            }
            *time = start.elapsed().as_secs_f64() * 1e6 / steps as f64;
        }
        times.sort_by(f64::total_cmp);
        let (_, poses) = w.motion_links().next().unwrap();
        assert!((poses[width - 1][1] - (3 + 5 * steps) as f64 / 30000.).abs() < 1e-9);
        eprintln!("{width:5} slides: {:.2} us/step", times[2]);
    }
}

#[test]
fn a_saved_check_keeps_one_scan_pulses_without_allocating_per_release() {
    let run = |duration: f64| {
        let p = plan(
            json!([{"id":"floor","kind":"passive"}]),
            json!({"hz":100,"periodSec":0.0005,
                "source":"VAR Totals : ARRAY[9998..9999] OF DINT; END_VAR
                    Totals[9999] := Totals[9999] + 1;"}),
        );
        let spec = json!({"duration":duration,"checks":[
            {"eventually":true,"tag":"Totals[9999]","equals":1}
        ]});
        ALLOCATIONS.with(|n| n.set(Some(0)));
        let result = oip_world::trials::run(p, &spec).unwrap();
        let count = ALLOCATIONS.with(|n| n.take().unwrap());
        assert_eq!(result["ok"], true, "{result}");
        let satisfied = result["checks"][0]["satisfiedAt"].as_f64().unwrap();
        assert!((satisfied - 0.0105).abs() < 1e-9, "{result}");
        count
    };
    // Include compilation and the final report on both runs. More than
    // 3,000 intervening releases should not add a buffer per release.
    run(0.1);
    let short = run(0.1);
    let long = run(2.);
    assert!(long <= short + 64, "short: {short}, long: {long}");
}

#[test]
fn named_trial_trace_preserves_intra_step_changes_and_the_last_pre_window_value() {
    let plan = oip_world::ProjectPlan::from_plan(plan(
        json!([{"id":"floor","kind":"passive"}]),
        json!({"hz":100,"periodSec":0.002,
            "source":"VAR Totals : ARRAY[0..9999] OF DINT; Ready : BOOL; END_VAR
                Totals[9999] := Totals[9999] + 1; Ready := TRUE;"}),
    ));
    let spec = json!({"duration":0.03,"checks":[{"at":0.03,"tag":"Ready","equals":true}]});
    let result = plan
        .observe(
            &spec,
            &json!({
                "trace":["Totals[9999]","Missing","Totals[9999]"],
                "windows":[{"from":0.014,"to":0.02},{"from":0.012,"to":0.012}]
            }),
        )
        .unwrap();
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["traces"][0].as_array().unwrap().len(), 1);
    let row = &result["traces"][0][0];
    assert_eq!(row["tag"], "Totals[9999]");
    assert_eq!(row["start"].as_f64(), Some(1.));
    let changes = row["changes"].as_array().unwrap();
    assert_eq!(changes.len(), 4, "{result}");
    for (i, change) in changes.iter().enumerate() {
        assert_eq!(change["v"].as_f64(), Some(i as f64 + 2.));
        assert!((change["t"].as_f64().unwrap() - (0.014 + 0.002 * i as f64)).abs() < 1e-9);
    }
    assert_eq!(result["traces"][1][0]["start"].as_f64(), Some(0.));
    assert_eq!(plan.run(&spec).unwrap()["final"], result["final"]);
    let all = plan.observe(&spec, &json!({"trace":"all"})).unwrap();
    let listed = all["traces"][0].as_array().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["tag"], "Ready");
}

fn flicker_panel(width: usize) -> World {
    let ports = |name: &str| {
        (0..width)
            .map(|i| json!({"tag":format!("{name}[{i}]"),"type":"BOOL"}))
            .collect::<Vec<_>>()
    };
    let mut w = world(
        json!([{
            "id":"panel",
            "beams":[
                {"name":"low","origin":[-1.,0.5,0.],"dir":[1.,0.,0.],"range":2.},
                {"name":"high","origin":[-1.,1.,0.],"dir":[1.,0.,0.],"range":2.}
            ],
            "ops":[{"kind":"logic","fields":[],"registers":vec![0;width],
                "inputs":ports("Drive"),"outputs":ports("Seen"),
                "code":[34,0,0,width,1, 35,0,0,width,0]}]
        }]),
        Value::Null,
    );
    w.configure_breakpoints(&json!({"kinds":["flicker"]}))
        .unwrap();
    w.control(&json!({"type":"setDrivenTags","tags":["Drive[0]","Drive[64]","Drive[9999]"]}))
        .unwrap();
    w
}

#[test]
fn flicker_observation_reuses_wide_boolean_columns() {
    let mut w = flicker_panel(10000);
    for step in 0..16 {
        w.control(&json!({"type":"setTags","tags":{"Drive[9999]":step % 3 == 0}}))
            .unwrap();
        w.step().unwrap();
        assert_eq!(
            w.frames().next().unwrap().1.tags["Seen[9999]"],
            step % 3 == 0
        );
        if step >= 3 {
            ALLOCATIONS.with(|n| n.set(Some(0)));
        }
        assert!(w.check_breakpoints().is_none());
        if step >= 3 {
            assert_eq!(ALLOCATIONS.with(|n| n.take().unwrap()), 0);
        }
    }
}

#[test]
fn flicker_gaps_keep_the_same_tag_baseline_and_merge_after_drain() {
    let mut w = flicker_panel(65);
    let sample = |w: &mut World, blocked, a, b| {
        let position = if blocked { Some([0., 0., 0.]) } else { None };
        w.control(&json!({"type":"setPilotBody","position":position}))
            .unwrap();
        w.control(&json!({"type":"setTags","tags":{"Drive[0]":a,"Drive[64]":b}}))
            .unwrap();
        w.step().unwrap();
        w.check_breakpoints()
    };
    assert!(sample(&mut w, true, false, false).is_none());
    assert!(sample(&mut w, false, true, false).is_none());
    let hit = sample(&mut w, true, false, false).unwrap();
    assert_eq!(hit["kind"], "flicker");
    let (first, overflow) = w.drain_events();
    assert_eq!((first.len(), overflow), (2, 0));
    assert_eq!(first[0]["link"], "low");
    assert_eq!(first[1]["link"], "high");
    for fact in &first {
        assert_eq!(fact["tags"], json!(["Seen[0]"]));
    }
    assert!(sample(&mut w, false, false, false).is_none());
    assert!(sample(&mut w, false, false, true).is_none());
    assert!(sample(&mut w, true, false, false).is_none());
    let (merged, _) = w.drain_events();
    assert_eq!(merged.len(), 2);
    for (next, old) in merged.iter().zip(&first) {
        assert_eq!(next["id"], old["id"]);
        assert_eq!(next["count"], 2);
        assert_eq!(next["gap"], 0.02);
        assert_eq!(next["tags"], json!(["Seen[0]", "Seen[64]"]));
    }
}

#[test]
fn flicker_baselines_are_independent_when_clear_intervals_overlap() {
    let mut w = flicker_panel(65);
    let sample = |w: &mut World, height: Option<f64>, a, b| {
        w.control(&json!({"type":"setPilotBody","position":null}))
            .unwrap();
        if let Some(y) = height {
            w.control(&json!({"type":"setPilotBody","position":[0.,y,0.]}))
                .unwrap();
        }
        w.control(&json!({"type":"setTags","tags":{"Drive[0]":a,"Drive[64]":b}}))
            .unwrap();
        w.step().unwrap();
        w.check_breakpoints()
    };
    sample(&mut w, Some(0.), false, false);
    sample(&mut w, Some(0.75), true, false);
    sample(&mut w, None, true, true);
    sample(&mut w, Some(0.), true, true);
    let (facts, _) = w.drain_events();
    assert_eq!(facts.len(), 2);
    assert_eq!(facts[0]["tags"], json!(["Seen[0]", "Seen[64]"]));
    assert_eq!(facts[1]["tags"], json!(["Seen[64]"]));
    for _ in 0..12 {
        sample(&mut w, None, false, false);
    }
    assert!(sample(&mut w, Some(0.), false, false).is_none());
    assert!(w.drain_events().0.is_empty());
}

#[test]
fn flicker_discards_the_sensor_tag_a_controller_takes_over() {
    let mut w = world(
        json!([{
            "id":"panel",
            "beams":[
                {"name":"low","origin":[-1.,0.5,0.],"dir":[1.,0.,0.],"range":2.},
                {"name":"high","origin":[-1.,1.,0.],"dir":[1.,0.,0.],"range":2.}
            ],
            "ops":[
                {"kind":"presence","tag":"A","beam":"low","range":2},
                {"kind":"presence","tag":"B","beam":"high","range":2}
            ]
        }]),
        Value::Null,
    );
    w.configure_breakpoints(&json!({"kinds":["flicker"]}))
        .unwrap();
    let sample = |w: &mut World, change: Value| {
        w.control(&change).unwrap();
        w.step().unwrap();
        w.check_breakpoints()
    };
    let blocked = json!({"type":"setPilotBody","position":[0.,0.,0.]});
    sample(&mut w, blocked.clone());
    assert_eq!(w.frames().next().unwrap().1.tags.len(), 2);
    sample(&mut w, json!({"type":"setDrivenTags","tags":["B"]}));
    assert_eq!(w.frames().next().unwrap().1.tags.len(), 1);
    sample(&mut w, json!({"type":"setPilotBody","position":null}));
    let hit = sample(&mut w, blocked).unwrap();
    assert_eq!(hit["tags"], json!(["A"]));
}

fn wide_panel() -> World {
    let ports = |name: &str| {
        (0..10_000)
            .map(|i| json!({"tag":format!("{name}[{i}]"),"type":"BOOL"}))
            .collect::<Vec<_>>()
    };
    let mut world = world(
        json!([{"id":"panel", "ops":[{
            "kind":"logic","fields":[],"registers":vec![0;10000],
            "inputs":ports("Drive"),"outputs":ports("Seen"),
            "code":[34,0,0,10000,1, 35,0,0,10000,0]
        }]},{"id":"sensor","ops":[{"kind":"presence","tag":"Clear","beam":"eye","nc":true,"range":2}]}]),
        json!({"hz":100,"periodSec":0.01,
            "source":"VAR_INPUT Seen : ARRAY[0..9999] OF BOOL; Clear : BOOL; END_VAR VAR_OUTPUT Drive : ARRAY[0..9999] OF BOOL; END_VAR Drive := Seen; Drive[1] := Clear; Drive[9999] := NOT Seen[9999];"}),
    );
    world
        .control(&json!({"type":"setTags","tags":{"Drive[0]":true}}))
        .unwrap();
    world
}

#[test]
fn wide_checkpoint_reuses_frame_storage() {
    let mut world = wide_panel();
    for _ in 0..5 {
        world.step().unwrap();
    }
    let _ = world.checkpoint().unwrap();
    for (step, world_hash, plc_hash) in [(5, 1208618119, 2066936907), (6, 60036639, 1070956257)] {
        // Only the returned object may allocate. Count it separately so this
        // stays independent of the JSON map's allocation strategy.
        ALLOCATIONS.with(|n| n.set(Some(0)));
        let expected = json!({"step":step, "world":world_hash, "plc":plc_hash});
        let envelope = ALLOCATIONS.with(|n| n.take().unwrap());
        ALLOCATIONS.with(|n| n.set(Some(0)));
        let check = world.checkpoint().unwrap();
        let count = ALLOCATIONS.with(|n| n.take().unwrap());
        assert_eq!(count, envelope, "hashing a warm panel allocated");
        assert_eq!(check, expected);
        let state = world.state().unwrap();
        assert_eq!(state["hash"], check["world"]);
        assert_eq!(state["plc"], check["plc"]);
        assert_eq!(state["parts"][0][1].as_object().unwrap().len(), 10_000);
        world.step().unwrap();
    }
}

#[test]
fn steady_numeric_scans_use_preallocated_storage() {
    let mut world = wide_panel();
    steady(&mut world);
    assert_eq!(world.scans(), 14);
    let tags = &world.frames().next().unwrap().1.tags;
    assert_eq!(tags["Seen[0]"], Value::Bool(true));
    assert_eq!(tags["Seen[1]"], Value::Bool(true));
    assert_eq!(tags["Seen[9999]"], Value::Bool(false));
}

#[test]
fn ten_thousand_physical_indicators_reuse_the_bound_frame() {
    let ops: Vec<_> = (0..10_000)
        .map(|i| json!({"kind":"indicator","requires":-1,"tag":format!("Drive[{i}]"),"lamp":format!("Led{i}")}))
        .collect();
    let mut world = world(
        json!([{"id":"indicators","ops":ops}]),
        json!({"hz":100,"periodSec":0.01,
            "source":"VAR_OUTPUT Drive : ARRAY[0..9999] OF BOOL; END_VAR
                Drive[0] := TRUE; Drive[9999] := NOT Drive[9999];"}),
    );
    steady(&mut world);
    let lamps = &world.frames().next().unwrap().1.lamps;
    assert_eq!(lamps.len(), 10_000);
    assert_eq!(lamps["Led0"], true);
    assert_eq!(lamps["Led9999"], false);
    world.step().unwrap();
    let lamps = &world.frames().next().unwrap().1.lamps;
    assert_eq!(lamps["Led9999"], true);
}

#[test]
fn delayed_machine_channels_publish_prebound_cells() {
    let station = |name: &str| {
        json!({
            "controller":format!("$machine/{name}"),"machinePlc":name,"instances":[name],"hz":100,
            "source":format!("PROGRAM S
            VAR_INPUT Remote : DINT; END_VAR
            VAR_OUTPUT Count : ARRAY[0..1] OF DINT; Mirrored : DINT; END_VAR
            Count[1] := Count[1] + 1; Mirrored := Remote;
            END_PROGRAM
            CONFIGURATION C RESOURCE R ON PLC
            TASK T(INTERVAL := T#10ms, PRIORITY := 1);
            PROGRAM {name} WITH T : S;
            END_RESOURCE END_CONFIGURATION"),
            "inputs":[format!("{name}.Remote")],
            "outputs":[format!("{name}.Mirrored"),format!("{name}.Count[1]")]
        })
    };
    let mut world = world(
        json!([{"id":"floor","kind":"passive"}]),
        json!({
            "hz":100,"members":[
                {"controller":null,"networkOnly":true,"hz":100,"source":"","inputs":[],"outputs":[]},
                station("A"),station("B")],
            "network":[{"from":"A.Count[1]","to":"B.Remote","delayMs":15}]
        }),
    );
    steady(&mut world);
    assert_eq!(world.outputs()["A.Count[1]"].as_f64(), Some(14.));
    assert_eq!(world.outputs()["B.Mirrored"].as_f64(), Some(11.));
    for action in ["stop", "restart"] {
        world
            .plc_command(&json!({"type":"controlMachinePlc","name":"A","action":action}))
            .unwrap();
        assert_eq!(world.outputs()["A.Count[1]"].as_f64(), Some(0.));
    }
    world.step().unwrap();
    world.step().unwrap();
    assert_eq!(world.outputs()["A.Count[1]"].as_f64(), Some(1.));
}

#[test]
fn field_updates_hold_ten_thousand_independent_cells_until_replaced() {
    let mut w = world(
        json!([{"id":"floor","kind":"passive"}]),
        json!({"hz":100,"periodSec":0.01, "source":"
          VAR_INPUT X : ARRAY[0..9999] OF DINT; END_VAR
          VAR_OUTPUT Y : DINT; END_VAR
          Y := X[0] + X[4999] + X[9999];"}),
    );
    for i in (0..10000).rev() {
        w.input(&format!("X[{i}]"), (i + 1).into()).unwrap();
    }
    assert!(w.input("Y", false.into()).is_err());
    assert!(w.input("X[10000]", 0.into()).is_err());
    assert!(w.input("X[9999]", "invalid".into()).is_err());
    steady(&mut w);
    assert_eq!(w.outputs()["Y"].as_f64(), Some(15001.));
    w.input("X[9999]", (-1).into()).unwrap();
    steady(&mut w);
    assert_eq!(w.outputs()["Y"].as_f64(), Some(5000.));
}

#[test]
fn shared_scanner_and_sleeping_logic_reuse_the_text_input_in_placement_order() {
    for scanner_first in [true, false] {
        let mut parts = json!([
            {"id":"scanner","reader":{"kind":"scanner","label":"Label","mark":"code"}},
            {"id":"logic","ops":[{
                "kind":"logic","fields":[],"registers":[1],"inputs":[],
                "outputs":[{"tag":"Label","type":"BOOL"}],"code":[21,0,0,0,0]
            }]}
        ]);
        if !scanner_first {
            parts.as_array_mut().unwrap().reverse();
        }
        let mut w = world(
            parts,
            json!({"hz":100,"periodSec":0.01,"inputs":["Label"],"source":"
                VAR Label : STRING[8]; END_VAR VAR_OUTPUT Echo : STRING[8]; END_VAR
                Echo := Label; Label := 'idle';"}),
        );
        steady(&mut w);
        assert_eq!(w.outputs()["Echo"], if scanner_first { "true" } else { "" });
        w.control(&json!({"type":"rebindProgram","wired":{"inputs":[],"outputs":[]}}))
            .unwrap();
        steady(&mut w);
        assert_eq!(w.outputs()["Echo"], "idle");
        w.control(&json!({"type":"rebindProgram","wired":{"inputs":["Label"],"outputs":[]}}))
            .unwrap();
        steady(&mut w);
        assert_eq!(w.outputs()["Echo"], if scanner_first { "true" } else { "" });
        w.input("Label", "held".into()).unwrap();
        steady(&mut w);
        assert_eq!(w.outputs()["Echo"], "held");
    }
}

#[test]
fn numeric_scanner_destinations_keep_the_raw_label_and_accept_numeric_overrides() {
    let mut w = world(
        json!([{"id":"scanner","reader":{"kind":"scanner","label":"Label","mark":"code"}}]),
        json!({"hz":100,"periodSec":0.01,"source":"
            VAR_INPUT Label : DINT := 99; END_VAR VAR_OUTPUT Echo : DINT; END_VAR
            Echo := Label;"}),
    );
    steady(&mut w);
    assert_eq!(w.outputs()["Echo"].as_f64(), Some(0.));
    assert_eq!(w.plc_frame(false).unwrap()["inputs"]["Label"], "");
    assert!(w.input("Label", "held".into()).is_err());
    w.input("Label", 42.into()).unwrap();
    steady(&mut w);
    assert_eq!(w.outputs()["Echo"].as_f64(), Some(42.));
    assert_eq!(
        w.plc_frame(false).unwrap()["inputs"]["Label"].as_f64(),
        Some(42.)
    );
}

#[test]
fn numeric_logic_to_text_reuses_storage_across_changes_and_holds() {
    let mut w = world(
        json!([{"id":"panel","ops":[{
            "kind":"logic","fields":[],"registers":[0,-12],
            "inputs":[{"tag":"Drive","type":"BOOL"}],
            "outputs":[{"tag":"Sense","type":"BOOL"},{"tag":"Reading[9999]","type":"DINT"}],
            "code":[0,0,0,1,0, 35,0,0,2,0]
        }]}]),
        json!({"hz":100,"periodSec":0.01,"inputs":["Sense","Reading[9999]"],"source":"
          VAR_INPUT Sense : STRING[4]; Reading : ARRAY[-3..9999] OF STRING[4]; END_VAR
          VAR_OUTPUT Drive : BOOL; Echo : STRING[4]; Latest : STRING[4]; END_VAR
          Drive := NOT Drive; Echo := Sense; Latest := Reading[9999];"}),
    );
    steady(&mut w);
    assert_eq!(w.outputs()["Echo"], "true");
    assert_eq!(w.outputs()["Latest"], "-12");
    w.step().unwrap();
    assert_eq!(w.outputs()["Echo"], "fals");
    w.input("Reading[9999]", "hold".into()).unwrap();
    steady(&mut w);
    assert_eq!(w.outputs()["Latest"], "hold");
}

#[test]
fn mixed_strings_hold_their_storage_across_scans_and_rebinding() {
    let mut w = world(
        json!([{"id":"floor","kind":"passive"}]),
        json!({"hz":100,"periodSec":0.01,"source":"
          VAR_INPUT First : USTRING[5]; Gate : BOOL; Second : STRING[7]; END_VAR
          VAR_OUTPUT A : USTRING[5]; Active : BOOL; B : STRING[3]; END_VAR
          A := First; Active := Gate; B := Second;"}),
    );
    w.input("First", "aééé".into()).unwrap();
    w.input("Gate", true.into()).unwrap();
    w.input("Second", "Ready".into()).unwrap();
    assert!(w.input("First", 5.into()).is_err());
    steady(&mut w);
    assert_eq!(w.outputs()["A"], "aéé");
    assert_eq!(w.outputs()["Active"], true);
    assert_eq!(w.outputs()["B"], "Rea");
    w.control(&json!({"type":"setDrivenTags","tags":["Active","A","B"]}))
        .unwrap();
    w.input("Second", "Running".into()).unwrap();
    steady(&mut w);
    assert_eq!(w.outputs()["A"], "aéé");
    assert_eq!(w.outputs()["B"], "Run");
}

#[test]
fn dynamic_plc_conversions_reuse_text_and_numeric_storage() {
    let mut w = world(
        json!([{"id":"floor","kind":"passive"}]),
        json!({"hz":100,"periodSec":0.01,"source":"
          VAR_INPUT Duration : WSTRING[96]; SpanText : WSTRING[48]; Stamp : WSTRING[48]; DayNo : INT; Speed : LREAL; END_VAR
          VAR_OUTPUT Formatted : STRING[72]; Reading : STRING[32]; Matched : BOOL; END_VAR
          VAR Built : DATE; Parsed : DATE; LongSpan : LTIME; END_VAR
          Formatted := TIME_TO_STRING(WSTRING_TO_TIME(Duration));
          Reading := LREAL_TO_STRING(Speed);
          Built := CONCAT_DATE(2024, 2, DayNo);
          Parsed := WSTRING_TO_DATE(Stamp);
          LongSpan := WSTRING_TO_LTIME(SpanText);
          Matched := Built = Parsed AND LongSpan = LT#1m2s3ms;"}),
    );
    w.input("Duration", "1m2s3ms".into()).unwrap();
    w.input("SpanText", "LT#62_003.0_0ms".into()).unwrap();
    w.input("Stamp", "date#2024-2-29".into()).unwrap();
    w.input("DayNo", 29.into()).unwrap();
    w.input("Speed", (-1.25).into()).unwrap();
    steady(&mut w);
    assert_eq!(w.outputs()["Formatted"], "T#1m2s3ms");
    assert_eq!(w.outputs()["Reading"], "-1.25");
    assert_eq!(w.outputs()["Matched"], true);
}

fn text_channel_world(program: &str, delay_ms: u32) -> World {
    let station = |name: &str, body: &str| {
        json!({
            "controller":format!("$machine/{name}"),"machinePlc":name,"instances":[name],"hz":100,
            "source":format!("PROGRAM S
            VAR_INPUT Incoming : STRING[3]; N : DINT; OnIn : BOOL; END_VAR
            VAR_OUTPUT Label : STRING[5]; ValueOut : DINT; Flag : BOOL; END_VAR
            {body}
            END_PROGRAM
            CONFIGURATION C RESOURCE R ON PLC
            TASK T(INTERVAL := T#10ms, PRIORITY := 1);
            PROGRAM {name} WITH T : S;
            END_RESOURCE END_CONFIGURATION"),
            "inputs":[format!("{name}.N"),format!("{name}.Incoming"),format!("{name}.OnIn")],
            "outputs":[format!("{name}.Flag"),format!("{name}.Label"),format!("{name}.ValueOut")]
        })
    };
    world(
        json!([{"id":"floor","kind":"passive"}]),
        json!({
            "hz":100,"members":[
                {"controller":null,"networkOnly":true,"hz":100,"source":"","inputs":[],"outputs":[]},
                station("A",program),
                station("B","Flag := OnIn; Label := Incoming; ValueOut := N;")],
            "network":[{"from":"A.Label","to":"B.Incoming","delayMs":delay_ms},{"from":"A.ValueOut","to":"B.N"},
                {"from":"A.Flag","to":"B.OnIn"}]
        }),
    )
}

#[test]
fn changing_label_lengths_reuse_immediate_and_delayed_machine_buffers() {
    for delay in [0, 20] {
        let mut w = text_channel_world(
            "Flag := NOT Flag; IF Flag THEN Label := 'Ready'; ELSE Label := 'Go'; END_IF;",
            delay,
        );
        for _ in 0..16 {
            w.step().unwrap();
        }
        steady(&mut w);
        // Both delays leave the receiving machine one or three releases behind.
        assert_eq!(w.outputs()["A.Label"], "Go");
        assert_eq!(w.outputs()["B.Label"], "Rea");
        w.step().unwrap();
        assert_eq!(w.outputs()["A.Label"], "Ready");
        assert_eq!(w.outputs()["B.Label"], "Go");
    }
}

#[test]
fn text_channels_keep_their_capacity_between_numeric_pins() {
    let mut w = text_channel_world(
        "Flag := TRUE; Label := 'Ready'; ValueOut := ValueOut + 1;",
        0,
    );
    w.control(&json!({"type":"setTags","tags":{"A.Label":"other","A.ValueOut":-12}}))
        .unwrap();
    for _ in 0..3 {
        w.step().unwrap();
    }
    assert_eq!(w.outputs()["A.Label"], "Ready");
    assert_eq!(w.outputs()["B.Label"], "Rea");
    assert_eq!(w.outputs()["B.ValueOut"].as_f64(), Some(1.));
    assert_eq!(w.outputs()["B.Flag"], true);
    steady(&mut w);
    w.plc_command(&json!({"type":"controlMachinePlc","name":"A","action":"stop"}))
        .unwrap();
    w.step().unwrap();
    w.step().unwrap();
    assert_eq!(w.outputs()["B.Label"], "");
    assert_eq!(w.outputs()["B.ValueOut"].as_f64(), Some(0.));
    assert_eq!(w.outputs()["B.Flag"], false);
}

#[test]
fn stable_text_traces_recordings_and_breakpoints_reuse_the_current_value() {
    let mut w = world(
        json!([{"id":"floor","kind":"passive"}]),
        json!({"hz":100,"periodSec":0.001,"source":"
          VAR_INPUT LabelIn : USTRING[32]; END_VAR
          VAR_OUTPUT LabelOut : USTRING[32]; END_VAR
          LabelOut := LabelIn;"}),
    );
    w.input("LabelIn", "Ready 📦".into()).unwrap();
    w.step().unwrap();
    w.step().unwrap();
    for recording in [false, true] {
        assert!(w.start_trace(vec!["LabelOut".into()], recording));
    }
    w.configure_breakpoints(&json!({"conditions":[{
        "id":"status","test":{"type":"change","key":"LabelOut"}
    }]}))
    .unwrap();
    assert!(w.check_breakpoints().is_none());
    steady(&mut w);
    ALLOCATIONS.with(|n| n.set(Some(0)));
    for _ in 0..10 {
        assert!(w.check_breakpoints().is_none());
    }
    assert_eq!(ALLOCATIONS.with(|n| n.take().unwrap()), 0);
    w.input("LabelIn", "Running".into()).unwrap();
    w.step().unwrap();
    let hit = w.check_breakpoints().unwrap();
    assert_eq!(hit["before"], "Ready 📦");
    assert_eq!(hit["after"], "Running");
    for trace in [w.finish_trace().unwrap(), w.drain_scans(true).unwrap()] {
        assert_eq!(trace["initial"]["LabelOut"], "Ready 📦");
        assert_eq!(trace["changes"].as_array().unwrap().len(), 1);
        assert_eq!(trace["changes"][0]["value"], "Running");
    }
}

#[test]
fn stable_filtered_product_probes_reuse_motion_rows() {
    let version =
        serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"].clone();
    let project = json!({"scene":{"version":version, "parts":[{
        "type":"part","id":"carton","packageId":"oip.box","position":[0,0.2,0],"rotationY":0,
        "params":{"color":"#ef3012"}
    }]},"packages":[]});
    let plan = oip_world::compile_project(CATALOG, &project, 100).unwrap();
    let run = |duration| {
        let zone = json!({"min":[-1., -1., -1.], "max":[1., 1., 1.]});
        let spec = json!({"duration":duration, "checks":[
            {"always":true,"probe":{"count":{"color":"#EF3012","kind":"box","part":"carton"}},"equals":1},
            {"always":true,"probe":{"passed":{"color":"#ef3012","zone":zone}},"equals":1},
            {"always":true,"probe":{"pose":{"part":"carton","axis":"x"}},"near":0,"tolerance":0.1}
        ]});
        let trial = plan.clone();
        ALLOCATIONS.with(|n| n.set(Some(0)));
        let result = oip_world::trials::run(trial, &spec).unwrap();
        let count = ALLOCATIONS.with(|n| n.take().unwrap());
        assert_eq!(result["ok"], true, "{result}");
        count
    };
    run(0.2);
    let short = run(0.2);
    let long = run(3.);
    assert!(long <= short + 64, "short: {short}, long: {long}");
}

#[test]
fn stable_text_trial_samples_reuse_their_utf16_storage() {
    let run = |duration| {
        let p = plan(
            json!([{"id":"floor","kind":"passive"}]),
            json!({"hz":100,"periodSec":0.0005,
                "source":"VAR LabelText : STRING[10]; END_VAR LabelText := 'Ready';"}),
        );
        let spec = json!({"duration":duration,"checks":[
            {"always":true,"from":0.02,"tag":"LabelText","equals":{"text":"Ready"}}
        ]});
        ALLOCATIONS.with(|n| n.set(Some(0)));
        let result = oip_world::trials::run(p, &spec).unwrap();
        let count = ALLOCATIONS.with(|n| n.take().unwrap());
        assert_eq!(result["ok"], true, "{result}");
        count
    };
    run(0.1);
    let short = run(0.1);
    let long = run(2.);
    assert!(long <= short + 64, "short: {short}, long: {long}");
}
