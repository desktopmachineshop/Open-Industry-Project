//! Exercise the physical signal path with real catalog geometry.
use crate::{CATALOG, allocations::steady};
use oip_world::{World, compile_project};
use serde_json::{Value, json};

pub(super) fn part(kind: &str, id: &str, pos: [f64; 3], params: Value) -> Value {
    json!({"type":"part","packageId":format!("oip.{kind}"),"id":id,"position":pos,"rotationY":0,"params":params})
}

pub(super) fn world(parts: Vec<Value>, source: &str) -> World {
    world_at_hz(parts, source, 100)
}

fn world_at_hz(parts: Vec<Value>, source: &str, hz: u32) -> World {
    let catalog: Value = serde_json::from_slice(CATALOG).unwrap();
    let project = json!({
        "scene":{"version":catalog["binding"]["scene"]["version"], "parts":parts},
        "packages":[], "stProgram":source,"stScanMs":10
    });
    let plan = compile_project(CATALOG, &project, hz).unwrap();
    let world = World::from_plan(plan).unwrap();
    assert!(!world.is_guided());
    world
}

#[test]
fn pallet_stack_limits_overlap_from_the_first_step_at_60_hz() {
    const HEIGHT: f64 = 0.135;
    for size in [
        "1219x1016",
        "1200x800",
        "1200x1000",
        "1165x1165",
        "1100x1100",
        "1067x1067",
    ] {
        let parts = (0..8)
            .map(|i| {
                let level = f64::from(i);
                let y = HEIGHT * (level + 0.5) + 0.002 * level;
                part(
                    "pallet",
                    &format!("p{i}"),
                    [0., y, 0.],
                    json!({"size":size}),
                )
            })
            .collect();
        let mut w = world_at_hz(parts, "", 60);
        let mut worst = (0., 0, 0);
        // The stack can recover from deep overlap before it comes to rest.
        for step in 1..=60 {
            w.step().unwrap();
            assert_eq!(w.motion().len(), 8);
            let mut support = 0.;
            for (level, (_, pose)) in w.motion().enumerate() {
                let y = f64::from(pose[1]);
                assert!(y.is_finite());
                let overlap = support - (y - HEIGHT / 2.);
                if overlap > worst.0 {
                    worst = (overlap, step, level + 1);
                }
                if step == 60 {
                    assert!(overlap > -0.0015, "{size} stack did not settle");
                }
                support = y + HEIGHT / 2.;
            }
        }
        let (depth, step, level) = worst;
        assert!(
            depth < 0.0005,
            "{size}: {:.3} mm overlap below pallet {level} at step {step}",
            depth * 1000.
        );
    }
}

#[test]
fn changing_drive_and_disabled_feed_reuse_bound_signals() {
    let mut w = world(
        vec![
            part(
                "roller-conveyor",
                "belt",
                [0., 0.8, 0.],
                json!({
                    "width":0.8,"skew":5,"runTag":"Run","speedTag":"Speed",
                    "encoderTag":"Travel","pulseTag":"Tick","velocityTag":"Velocity","runningTag":"Active"
                }),
            ),
            part(
                "box-spawner",
                "feed",
                [-1., 1.25, 0.],
                json!({"runTag":"ReleaseBox","countTag":"Made","conveyorId":"belt"}),
            ),
            part(
                "push-button",
                "button",
                [0., 0.75, 2.],
                json!({"tag":"Start","lampTag":"Run","lampSource":"tag"}),
            ),
        ],
        "VAR_INPUT Start,Active,Tick:BOOL; Travel,Velocity,Made:REAL; END_VAR
       VAR_OUTPUT Run,ReleaseBox:BOOL; Speed:REAL; END_VAR
       Speed := 1.0; Run := NOT Run; ReleaseBox := FALSE;",
    );
    steady(&mut w);
    assert_eq!(w.products(), 0);
    assert_eq!(w.frames().nth(1).unwrap().1.tags["Made"].as_f64(), Some(0.));
    assert_eq!(w.scans(), 14);
}

#[test]
fn randomized_feeds_reuse_their_clocks_and_lists_between_releases() {
    let active = json!({
        "boxesPerMinute":1,"fixedRate":false,"countTag":"Made",
        "randomSize":true,"turnSpread":15,"randomColors":true,
        "boxColors":"#ff0000,#00ff00","mixAttribute":"lot,good","mixValues":"003|true,004|false"
    });
    let mut held = active.clone();
    held["runTag"] = "ReleaseBox".into();
    held["countTag"] = "Held".into();
    let mut w = world(
        vec![
            part("box-spawner", "active", [0., 0.4, 0.], active),
            part("box-spawner", "held", [3., 0.4, 0.], held),
        ],
        "VAR_INPUT Made,Held:REAL; END_VAR VAR_OUTPUT ReleaseBox:BOOL; END_VAR
         ReleaseBox := FALSE;",
    );
    for _ in 0..200 {
        w.step().unwrap();
    }
    steady(&mut w);
    assert_eq!(w.products(), 1);
    let mut frames = w.frames();
    assert_eq!(frames.next().unwrap().1.tags["Made"].as_f64(), Some(1.));
    assert_eq!(frames.next().unwrap().1.tags["Held"].as_f64(), Some(0.));
}

#[test]
fn sampled_color_and_marks_reach_the_scanner_and_plc() {
    let mut w = world(
        vec![
            part(
                "box-spawner",
                "feed",
                [0., 1.2, 0.],
                json!({
                    "randomSize":true,"turnSpread":5,"boxColors":"#00ff00,#ff0000",
                    "mixAttribute":"code,good","mixValues":"003|true,004|false"
                }),
            ),
            part(
                "barcode-scanner",
                "scanner",
                [0., 0., 0.],
                json!({"readTag":"Detected","countTag":"Scans","codeTag":"Code","labelTag":"Label"}),
            ),
            part(
                "color-sensor",
                "eye",
                [0., 0.8, -1.],
                json!({"colorTag":"Shade"}),
            ),
        ],
        "VAR_INPUT Detected:BOOL; Code, Scans, Shade:DINT; Label:STRING; END_VAR
         VAR_OUTPUT Good:BOOL; END_VAR
         Good := Detected AND Scans = 1 AND Code = 3 AND Label = '003' AND Shade = 2;",
    );
    for _ in 0..3 {
        w.step().unwrap();
    }
    assert_eq!(w.outputs()["Good"], true);
    let marks = w.beam_marks().find(|(id, _, _)| *id == "eye").unwrap().2;
    assert_eq!(marks["good"], true);
    assert_eq!(marks["code"], "003");
}

#[test]
fn hit_and_clear_rays_share_storage() {
    let mut w = world(
        vec![
            part(
                "box",
                "box",
                [0., 0.25, 0.],
                json!({"length":0.6,"width":0.6,"height":0.5}),
            ),
            part(
                "diffuse-sensor",
                "eye",
                [0., 0.2, -1.],
                json!({"tag":"Hit","maxRange":2.}),
            ),
            part(
                "diffuse-sensor",
                "clear",
                [2., 0.2, -1.],
                json!({"tag":"Clear","normallyClosed":true}),
            ),
            part("roller-conveyor", "belt", [10., 0.8, 0.], json!({"skew":5})),
        ],
        "VAR_INPUT Hit,Clear:BOOL; END_VAR VAR_OUTPUT Both:BOOL; END_VAR Both := Hit AND Clear;",
    );
    for _ in 0..100 {
        w.step().unwrap();
    }
    assert_eq!(w.outputs()["Both"], true);
    steady(&mut w);
}

#[test]
fn sensors_and_a_changing_sink_reuse_their_readouts() {
    let mut w = world(
        vec![
            part("box", "sample", [0., 0.25, 0.], json!({})),
            part(
                "despawner",
                "sink",
                [0., 0., 0.],
                json!({"countTag":"Removed","rateTag":"Rate","cycleTag":"Cycle"}),
            ),
            part(
                "barcode-scanner",
                "scanner",
                [4., 0., 0.],
                json!({"countTag":"Scans","readTag":"Read","codeTag":"Code"}),
            ),
        ],
        "VAR_INPUT Removed:INT; Rate,Cycle:REAL; Scans,Code:DINT; Read:BOOL; END_VAR
         VAR_OUTPUT Done: BOOL; END_VAR Done := (Removed > 0) AND NOT Read;",
    );
    steady(&mut w);
    let frame = w.frames().find(|(id, _)| *id == "sink").unwrap().1;
    assert_eq!(frame.tags["Removed"].as_f64(), Some(1.));
    assert_eq!(frame.displays["readout"], "1 done  400.0/min  0.0 s");
    assert_eq!(w.outputs()["Done"], true);
}

#[test]
fn moving_agv_and_pallet_station_keep_their_bound_ports() {
    let mut w = world(
        vec![
            part(
                "agv",
                "cart",
                [0., 0., 0.],
                json!({"executeTag":"Go","commandTag":"Target","doneTag":"Done"}),
            ),
            part(
                "pallet-dispenser",
                "station",
                [8., 0., 0.],
                json!({"enableTag":"Enable","countTag":"Pallets","busyTag":"Busy","bayTag":"Bay","levelTag":"Stock"}),
            ),
        ],
        "VAR_INPUT Done,Busy,Bay:BOOL; Stock:INT; Pallets:DINT; END_VAR
         VAR_OUTPUT Go,Enable:BOOL; Target:INT; END_VAR Target := 1; Go := TRUE; Enable := FALSE;",
    );
    steady(&mut w);
    let cart = w.frames().find(|(id, _)| *id == "cart").unwrap().1;
    assert_eq!(cart.tags["Done"], false);
    assert!(cart.pos.unwrap()[0] > 0.);
}

#[test]
fn stationary_robot_outputs_reuse_their_frames() {
    let mut w = world(
        vec![part(
            "six-axis-robot",
            "robot",
            [0., 0., 0.],
            json!({"executeTag":"Run","busyTag":"Busy","readyTag":"Ready"}),
        )],
        "VAR_INPUT Busy, Ready:BOOL; END_VAR VAR_OUTPUT Run:BOOL; END_VAR Run := FALSE;",
    );
    steady(&mut w);
    assert_eq!(w.frames().next().unwrap().1.tags["Busy"], false);
}
