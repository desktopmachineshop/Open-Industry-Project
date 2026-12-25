//! A scanner that reads a code only while its head can see it. The editor's
//! simulation runs the same cases in src/sim/scanFacing.test.ts.
use super::contact::{part, world};
use serde_json::{Value, json};

const HEIGHT: f64 = 0.3;

/// A case with these settings that stands `at` metres upstream of the arch,
/// `aside` from the middle and `above` the conveyor.
fn case(i: usize, at: [f64; 3], settings: Value) -> Value {
    let mut params = json!({"length":0.4,"width":0.4,"height":HEIGHT});
    for (key, value) in settings.as_object().unwrap() {
        params[key] = value.clone();
    }
    let [upstream, above, aside] = at;
    part(
        "box",
        &format!("box{i}"),
        [-upstream, 1. + HEIGHT / 2. + above, aside],
        params,
    )
}

fn code(text: &str) -> Value {
    json!({"codeType":"qr","codeText":text})
}

fn with(mut settings: Value, key: &str, value: impl Into<Value>) -> Value {
    settings[key] = value.into();
    settings
}

/// What the arch did, in order: the label of each read, or - for a miss.
fn pass(cases: Vec<Value>, scanner: Value, seconds: usize) -> Vec<String> {
    let mut parts = vec![part(
        "roller-conveyor",
        "deck",
        [-2., 1., 0.],
        json!({"length":10,"width":1.8,"fpmUnits":false,"speed":0.6}),
    )];
    parts.extend(cases);
    let mut params = json!({"width":2,"surfaceHeight":1,"clearance":0.6,"checkFacing":true,
        "readTag":"Read","noReadTag":"Miss","labelTag":"Label"});
    for (key, value) in scanner.as_object().unwrap() {
        params[key] = value.clone();
    }
    let mut scan = part("barcode-scanner", "scan", [0.; 3], params);
    scan["rotationY"] = std::f64::consts::FRAC_PI_2.into();
    parts.push(scan);
    let mut w = world(parts, "");
    let mut seen = Vec::new();
    let mut last = [false; 2];
    for _ in 0..seconds * 100 {
        w.step().unwrap();
        let tags = &w.frames().find(|(id, _)| *id == "scan").unwrap().1.tags;
        let now = [tags["Read"] == true, tags["Miss"] == true];
        if now[0] && !last[0] {
            seen.push(tags["Label"].as_str().unwrap().to_owned());
        }
        if now[1] && !last[1] {
            seen.push("-".into());
        }
        last = now;
    }
    seen
}

#[test]
fn a_code_on_top_is_read_once_and_every_other_case_is_reported_once() {
    let row = |cases: [Value; 4]| {
        let cases = cases.into_iter().enumerate();
        cases
            .map(|(i, c)| case(i, [0.6 + 0.8 * i as f64, 0., 0.], c))
            .collect()
    };
    let turned = with(code("0042"), "codeTurn", 30);
    let sides = [
        code("TOP-1"),
        with(code("S"), "codeFace", "front"),
        with(code("S"), "codeFace", "left"),
        turned,
    ];
    assert_eq!(pass(row(sides), json!({}), 7), ["TOP-1", "-", "-", "0042"]);
    let blank = [
        with(code("S"), "codeFace", "bottom"),
        json!({}),
        json!({"codeType":"qr"}),
        with(code("LOT-7"), "codeAttribute", "lot"),
    ];
    let lot = json!({"codeMark":"lot"});
    assert_eq!(pass(row(blank), lot, 7), ["-", "-", "-", "LOT-7"]);
}

#[test]
fn the_check_is_off_by_default() {
    let under = with(code("A"), "codeFace", "bottom");
    let cases = vec![
        case(0, [0.6, 0., 0.], under),
        case(1, [1.4, 0., 0.], json!({})),
    ];
    let off = json!({"checkFacing":false});
    assert_eq!(pass(cases, off, 4), ["A", ""]);
}

#[test]
fn a_code_is_not_read_from_the_side_or_outside_the_window() {
    // The head is 0.3 m over the top of a case, so 60 degrees is 0.52 m aside.
    let cases = vec![
        case(0, [0.6, 0., 0.45], code("NEAR")),
        case(1, [1.4, 0., 0.58], code("FAR")),
    ];
    assert_eq!(pass(cases, json!({}), 4), ["NEAR", "-"]);
    // This window never holds both the middle of the case and its label.
    let ahead = with(with(code("AHEAD"), "codeX", 0.12), "codeWidth", 0.05);
    let cases = vec![
        case(0, [0.6, 0., 0.], ahead),
        case(1, [1.4, 0., 0.], code("MIDDLE")),
    ];
    assert_eq!(pass(cases, json!({"readDepth":0.1}), 4), ["-", "MIDDLE"]);
}

#[test]
fn a_code_is_not_read_through_another_case() {
    let cover = |length: f64| with(with(code("COVER"), "height", 0.1), "length", length);
    let cases = vec![
        case(0, [0.6, 0., 0.], code("UNDER")),
        case(1, [0.6, 0.2, 0.], cover(0.4)),
    ];
    assert_eq!(pass(cases, json!({}), 3), ["-"]);
    let beside = with(code("BESIDE"), "codeX", 0.12);
    let cases = vec![
        case(0, [0.6, 0., 0.], beside),
        case(1, [0.74, 0.2, 0.], cover(0.1)),
    ];
    assert_eq!(pass(cases, json!({}), 3), ["BESIDE"]);
}

#[test]
fn a_serial_number_is_read_off_the_label_a_box_shows_by_itself() {
    let feed = |code: Value| {
        let product = json!({"length":0.4,"width":0.4,"height":HEIGHT,"boxesPerMinute":45,
            "uniqueId":true,"idPrefix":"S","idDigits":2,"productSettings":code.to_string()});
        vec![part("box-spawner", "feed", [-1., 1.5, 0.], product)]
    };
    let seen = pass(feed(json!({})), json!({}), 6);
    assert_eq!(seen[..3], ["S01", "S02", "S03"]);
    let front = pass(feed(with(code(""), "codeFace", "front")), json!({}), 6);
    assert_eq!(front[..3], ["-", "-", "-"]);
}
