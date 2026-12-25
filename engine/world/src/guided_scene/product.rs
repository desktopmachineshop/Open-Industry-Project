//! Convert the same verified stock recipe used for contacts into a lane
//! source. Geometry, shape keys and material overrides must survive transfer.
use serde_json::Value;

pub(super) fn bind(
    row: &mut Value,
    kind: &str,
    part: &Value,
    recipe: &Value,
    device: Option<&Value>,
    refs: &mut Value,
) -> Option<String> {
    let params = part["params"].as_object()?;
    if params.is_empty()
        || (kind == "spawners"
            && params
                .iter()
                .all(|(k, v)| recipe["defaults"].get(k) == Some(v)))
    {
        let key = recipe["keys"][0].as_str()?;
        refs[key] = recipe["shapeRefs"].get(key)?.clone();
        return Some(key.to_owned());
    }
    let device = device?;
    if crate::contact_scene::product_needs_contact(device, part) {
        return None;
    }
    let mut bound = device.clone();
    crate::contact_scene::configure(&mut bound, part, false)?;
    let cargo = &bound["cargo"];
    let spec = if kind == "authored" {
        row["params"] = part["params"].clone();
        &cargo["stock"][0]["spec"]
    } else {
        let feed = &cargo["feeds"][0];
        if feed.get("variation").is_some() {
            return None;
        }
        for field in [
            "periodSec",
            "keepSpacing",
            "rearm",
            "disabled",
            "conveyor",
            "yaw",
        ] {
            row[field] = feed.get(field)?.clone();
        }
        row["runTag"] = feed["run"].clone();
        row["countTag"] = feed["count"].clone();
        &feed["spec"]
    };
    if spec["kind"] != 0
        || spec["product"] != row["product"]
        || spec["soft"] == true
        || spec["code"].is_object()
    {
        return None;
    }
    for (i, key) in ["hx", "hy", "hz"].into_iter().enumerate() {
        row[key] = spec["half"].get(i)?.clone();
    }
    for field in ["mass", "color", "friction"] {
        row[field] = spec.get(field)?.clone();
    }
    let key = spec["shape"].as_str()?;
    refs[key] = cargo["shapeRefs"].get(key)?.clone();
    Some(key.to_owned())
}
