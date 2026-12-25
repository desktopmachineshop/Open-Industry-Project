//! The code printed on a box (docs/cargo-bodies.md, "Printed codes"). The view
//! reads the same settings in src/core/codes/printedCode.ts.
use super::Spec;
use crate::Tags;
use oip_cargo_geometry::host::Label;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{borrow::Cow, sync::Arc};

/// The Box settings a printed code reads.
const PARAMS: [&str; 9] = [
    "codeType",
    "codeText",
    "codeAttribute",
    "codeFace",
    "codeX",
    "codeY",
    "codeWidth",
    "codeHeight",
    "codeTurn",
];

/// In the order the geometry kernel numbers them.
const FACES: [&str; 6] = ["top", "bottom", "front", "back", "right", "left"];

#[derive(Clone, Deserialize)]
pub(crate) struct Code {
    attribute: String,
    face: usize,
    at: [f64; 2],
    size: [f64; 2],
    turn: f64,
    /// What a box with this code is to the view, before its own text and size.
    params: Tags,
}

/// The label of one box, as it was when the box was made. A later mark does
/// not print it again.
pub(crate) struct Printed {
    pub(crate) attribute: String,
    pub(crate) text: String,
    pub(crate) label: Label,
    pub(crate) key: String,
    pub(crate) shape: Value,
}

/// Bind the code a rigid box has with these settings, and the attribute value
/// it gives the box. `get` answers with the product's own default for a
/// setting that `params` leaves out.
pub(crate) fn bind<'a>(spec: &mut Value, params: &Tags, get: impl Fn(&str) -> &'a Value) {
    let kind = get("codeType").as_str().unwrap_or("none");
    let linear = matches!(kind, "code128" | "gs1128");
    if !linear && !matches!(kind, "qr" | "dataMatrix") || get("cargoModel") == "softParcel" {
        return;
    }
    let number = |key: &str, fallback: f64| get(key).as_f64().unwrap_or(fallback);
    let side = |key: &str, fallback: f64| number(key, fallback).max(0.001);
    let width = side("codeWidth", 0.1);
    let height = if linear {
        side("codeHeight", 0.04)
    } else {
        width
    };
    let face = get("codeFace").as_str();
    let face = FACES.iter().position(|f| Some(*f) == face).unwrap_or(0);
    let attribute = get("codeAttribute").as_str().map_or("", str::trim);
    let attribute = if attribute.is_empty() {
        "code"
    } else {
        attribute
    };
    spec["code"] = json!({"attribute":attribute,"face":face,"at":[number("codeX",0.),number("codeY",0.)],
        "size":[width,height],"turn":number("codeTurn",0.),"params":params});
    if let Some(text) = get("codeText").as_str().filter(|t| !t.is_empty()) {
        spec["attributes"][attribute] = text.into();
    }
}

/// The printed code settings among a box spawner's product settings, if they
/// ask for a code.
pub(crate) fn chosen(settings: &Value) -> Tags {
    let mut code = json!({});
    bind(&mut code, &Tags::new(), |key| &settings[key]);
    PARAMS
        .iter()
        .filter(|_| code["code"].is_object())
        .filter_map(|key| Some(((*key).to_owned(), settings.get(*key)?.clone())))
        .collect()
}

/// A mark as the label shows it.
fn text(mark: &Value) -> String {
    match mark {
        Value::String(s) => s.clone(),
        Value::Number(n) => ryu_js::Buffer::new()
            .format(n.as_f64().unwrap_or_default())
            .to_owned(),
        other => other.to_string(),
    }
}

impl Printed {
    /// The label a box shows by itself: a square on the middle of its top, most
    /// of the shorter side and up to 200 mm. The view draws it from the
    /// attribute, so it has no shape of its own.
    pub(super) fn attribute(name: &str, text: Cow<str>, half: [f64; 3]) -> Arc<Self> {
        let side = (1.2 * half[0].min(half[2])).min(0.2);
        Arc::new(Self {
            attribute: name.into(),
            text: text.into_owned(),
            label: super::geo::label(half, 0, [0.; 2], [side; 2], [0., 1.]),
            key: String::new(),
            shape: Value::Null,
        })
    }

    pub(super) fn new(spec: &Spec, half: [f64; 3], marks: Option<&Tags>) -> Option<Arc<Self>> {
        let code = spec.code.as_deref()?;
        let text = marks
            .and_then(|m| m.get(&code.attribute))
            .map_or_else(String::new, text);
        let mut params = code.params.clone();
        if spec.sampled_box {
            for (key, h) in ["length", "height", "width"].into_iter().zip(half) {
                params.insert(key.into(), (h * 2.).into());
            }
        }
        if !text.is_empty() {
            params.insert("codeText".into(), text.clone().into());
        }
        let mut refs = Tags::new();
        let key = crate::contact_scene::shape_ref(&spec.product, &params, &mut refs);
        let turn = code.turn * std::f64::consts::PI / 180.;
        let turn = [libm::sin(turn), libm::cos(turn)];
        Some(Arc::new(Self {
            attribute: code.attribute.clone(),
            text,
            label: super::geo::label(half, code.face, code.at, code.size, turn),
            shape: refs.remove(&key)?,
            key,
        }))
    }
}
