//! Instance settings for verified stock devices. Custom scripts take the
//! declaration path instead and compile their own components and geometry.
use serde_json::{Value, json};

pub(super) fn retro(row: &Value, part: &Value) -> bool {
    row["parts"][0]["ops"][0]["kind"] == "presence"
        && row["defaults"]["mode"] == "diffuse"
        && part["params"]["mode"] == "retro"
}

/// Lane rays only measure geometry. A mark filter needs the product record.
pub(super) fn marked_sensor(row: &Value, part: &Value) -> bool {
    matches!(
        row["parts"][0]["ops"][0]["kind"].as_str(),
        Some("presence" | "distance")
    ) && row["defaults"]["mark"].is_string()
        && part["params"]
            .get("mark")
            .unwrap_or(&row["defaults"]["mark"])
            .as_str()
            .is_some_and(|mark| !mark.is_empty())
}

pub(super) fn rgb(value: &Value) -> Option<[f64; 3]> {
    let text = value.as_str()?;
    let rgb = text.strip_prefix('#').unwrap_or(text);
    if rgb.len() != 6 || !rgb.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let rgb = u32::from_str_radix(rgb, 16).ok()?;
    Some([16, 8, 0].map(|shift| f64::from((rgb >> shift) & 255) / 255.))
}

pub(super) fn color(value: &Value) -> Option<Value> {
    Some(json!(rgb(value)?))
}

fn button(params: &mut Value, key: &str, value: &Value) -> Option<()> {
    match key {
        "text" if value.is_string() => (),
        "buttonColor" => {
            color(value)?;
        }
        "momentary" | "startPressed" | "emergencyStop" | "startStruck" | "normallyClosed"
            if value.is_boolean() => {}
        "lampSource" if matches!(value.as_str()?, "press" | "off" | "on" | "tag") => (),
        _ => return None,
    }
    params[key] = value.clone();
    Some(())
}

fn extent(row: &Value, part: &Value, key: &str, min: f64, max: f64) -> Option<f64> {
    let value = part["params"]
        .get(key)
        .unwrap_or(&row["defaults"][key])
        .as_f64()?;
    (value >= min && value <= max).then_some(value / 2.)
}

/// A fixed feed's shape key contains only spawn parameters. Its mass
/// and color apply to each product instance independently.
fn feed_shape(row: &mut Value, part: &Value) -> Option<()> {
    let params = if row["cargo"]["feeds"][0]["spec"]["kind"] == 1 {
        let size = part["params"]["palletSize"].as_str()?;
        json!({"size":size})
    } else {
        let dim = |key| extent(row, part, key, 0.1, f64::from(f32::MAX)).map(|h| h * 2.);
        json!({"length":dim("length")?,"height":dim("height")?,"width":dim("width")?})
    };
    let mut refs = json!({});
    let feed = &mut row["cargo"]["feeds"][0];
    let shape = super::stock::Shape::bind(&mut feed["spec"], &params, &mut refs)?;
    if feed["spec"]["kind"] == 0 {
        feed["floor"] = (-shape.half[1]).into();
    }
    row["cargo"]["shapeRefs"] = refs;
    Some(())
}

pub(super) fn configure(row: &mut Value, part: &Value, key: &str, value: &Value) -> Option<()> {
    let rig = &row["parts"][0]["rig"];
    if let Some(kind) = rig["kind"].as_str()
        && crate::rig::scalar_settings(kind).contains(&key)
        && rig["params"].get(key).is_some()
    {
        // configure has already copied the override into the rig's parameters.
        let default = &row["defaults"][key];
        return ((default.is_number() && value.is_number())
            || (default.is_boolean() && value.is_boolean()))
        .then_some(());
    }
    if row["parts"][0]["kind"] == "button" {
        return button(&mut row["parts"][0]["params"], key, value);
    }
    if row["parts"][0]["ops"][0]["kind"] == "despawner" {
        let axis = match key {
            "length" => "hx",
            "height" => "hy",
            "width" => "hz",
            "showReadout" if value.is_boolean() => return Some(()),
            _ => return None,
        };
        let half = extent(row, part, key, 0.05, 4.)?;
        let zone = &mut row["parts"][0]["zones"][0];
        zone[axis] = half.into();
        if axis == "hy" {
            zone["cy"] = half.into();
        }
        return Some(());
    }
    if key == "mode" && retro(row, part) {
        return Some(());
    }
    let feed = row.get_mut("cargo")?.get_mut("feeds")?.get_mut(0)?;
    let pallet = feed["spec"]["kind"] == 1 && feed["spec"]["product"] == "oip.pallet";
    if !pallet && (feed["spec"]["kind"] != 0 || feed["spec"]["product"] != "oip.box") {
        return None;
    }
    match key {
        "fixedRate" if value.is_boolean() => (),
        "randomSize" | "randomColors" | "uniqueId" if !pallet && value.is_boolean() => (),
        "boxColors" | "mixAttribute" | "mixValues" | "productSettings"
            if !pallet && value.is_string() => {}
        "turnSpread" | "areaLength" | "areaWidth" | "perRelease" | "idStart" | "idDigits"
            if !pallet && value.is_number() => {}
        "releaseFrom" | "arrangement" | "orientation" | "idAttribute" | "idPrefix"
            if !pallet && value.is_string() => {}
        "palletSize" if pallet => return feed_shape(row, part),
        "length" | "height" | "width" if !pallet => return feed_shape(row, part),
        "release" if !pallet && matches!(value.as_str()?, "enable" | "interval") => {
            feed["rearm"] = (value == "enable").into()
        }
        "disable" => feed["disabled"] = value.as_bool()?.into(),
        "turn" if !pallet => feed["yaw"] = (value.as_f64()? * std::f64::consts::PI / 180.).into(),
        "keepSpacing" if !pallet => feed[key] = value.as_bool()?.into(),
        "boxColor" if !pallet => feed["spec"]["color"] = color(value)?,
        "palletColor" if pallet => feed["spec"]["color"] = color(value)?,
        "mass" if (0.01..=2000.).contains(&value.as_f64()?) => feed["spec"]["mass"] = value.clone(),
        _ => return None,
    }
    Some(())
}
