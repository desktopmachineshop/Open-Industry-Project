//! Bind a passive OIP product once per placement. The rest pose supplies
//! both the compound collision body and each beam's local sensing volumes.
use super::{
    parcel,
    shape::{DEFAULT_HEIGHT, DEFAULT_SIZE, Shape},
};
use crate::project::{oip::resolve, rig};
use serde_json::{Value, json};

pub(crate) fn recipe(
    mut row: Value,
    pkg: &Value,
    script: &Value,
    geometry: Value,
) -> Result<Value, String> {
    if ["controller", "components", "program", "unit", "draw"]
        .iter()
        .any(|k| script.get(k).is_some())
        || ["assembly", "conveyor", "holds"]
            .iter()
            .any(|k| pkg.get(k).is_some())
        || !row["tagFields"].as_array().is_some_and(Vec::is_empty)
        || !matches!(geometry["kind"].as_str(), Some("cargo" | "rig"))
    {
        return Err("Expected a passive product".into());
    }
    row["productGeometry"] = geometry;
    row["material"] = pkg["cargo"].clone();
    row["schema"] = script["params"].clone();
    row["parts"] = json!([]);
    row["poses"]
        .as_array_mut()
        .ok_or("Missing product poses")?
        .push(json!([0, 0, 0, 0, 0, 0, 1]));
    // Unit loads resolve their children before individual placements are bound.
    row["cargo"]["stock"] = json!([{"id":1,"body":2,"anchor":0,"spec":{"owned":false}}]);
    Ok(row)
}

fn caps(decl: &Value, default: u8) -> u8 {
    let fields = ["forkPockets", "heavy", "loadBase", "separateContacts"];
    if decl.get("nestDepth").is_none() && fields.iter().all(|k| decl.get(k).is_none()) {
        return default;
    }
    fields.iter().enumerate().fold(0, |bits, (i, key)| {
        bits | (u8::from(decl[*key] == true) << i)
    })
}

/// Editor batches use five decimal places so numerically equivalent poses
/// from independently bound placements share the same mesh.
fn shape_key(id: &str, pieces: &[rig::CargoPiece]) -> String {
    fn coords(out: &mut String, v: &[f64]) {
        let mut buffer = ryu_js::Buffer::new();
        for (i, n) in v.iter().enumerate() {
            if i > 0 {
                out.push(',')
            }
            let scaled = n * 1e5;
            let base = scaled.floor();
            let rounded = base + f64::from(scaled - base >= 0.5);
            out.push_str(buffer.format(rounded / 1e5));
        }
    }
    let mut result = format!("{id}|");
    for (i, piece) in pieces.iter().enumerate() {
        if i != 0 {
            result.push(';')
        }
        if piece.cylinder {
            result.push('c');
            coords(&mut result, &piece.half[..2]);
        } else {
            result.push('b');
            coords(&mut result, &piece.half);
        }
        result.push('@');
        coords(&mut result, &piece.center);
        result.push('/');
        coords(&mut result, &piece.rotation);
    }
    result
}

fn compound(geo: &Value, params: &Value) -> Option<Shape> {
    let pieces = rig::cargo_pieces(geo, params).ok()?;
    let mut data = Vec::with_capacity(10 * pieces.len());
    for p in &pieces {
        if !p.half.iter().all(|v| (*v as f32) > 0.) {
            return None;
        }
        data.extend(p.center);
        data.extend(p.rotation);
        data.extend(p.half);
    }
    let bounds = oip_cargo_geometry::host::piece_extents(&data);
    let half = std::array::from_fn(|i| (bounds.hi[i] - bounds.lo[i]) / 2.);
    Some(Shape { half, pieces })
}

fn marks(schema: &Value, params: &Value) -> Option<crate::Tags> {
    let mut map = crate::Tags::new();
    for (key, field) in schema.as_object()? {
        if field["attribute"] != true {
            continue;
        }
        let v = &params[key];
        if match field["type"].as_str()? {
            "boolean" => v.is_boolean(),
            "number" => v.is_number(),
            "string" => v.is_string(),
            _ => false,
        } {
            map.insert(key.clone(), v.clone());
        }
    }
    (!map.is_empty()).then_some(map)
}

pub(in crate::contact_scene) fn configure(row: &mut Value, part: &Value) -> Option<()> {
    let id = row["id"].as_str()?;
    let src = &row["productGeometry"];
    let material = &row["material"];
    let params = resolve(row, &row["schema"], part).ok()?;
    let (shape, kind, default_caps, friction, default_mass) = match src["kind"].as_str()? {
        "rig" => (
            compound(src, &params)?,
            3,
            0,
            material["friction"].as_f64().unwrap_or(0.5),
            10.,
        ),
        "cargo" => match src["cargoKind"].as_str().unwrap_or("box") {
            "tote" => (
                Shape::tote(params["size"].as_str().unwrap_or("600x400x320"))?,
                2,
                8,
                0.4,
                2.,
            ),
            "pallet" => (
                Shape::pallet(
                    params["size"].as_str().unwrap_or(DEFAULT_SIZE),
                    params["height"]
                        .as_f64()
                        .unwrap_or(DEFAULT_HEIGHT)
                        .clamp(0.1, 0.2),
                )?,
                1,
                7,
                0.5,
                20.,
            ),
            "box" | "bag" => {
                let defaults = ["length", "height", "width"]
                    .map(|key| src["size"][key].as_f64().map(|n| n / 2.));
                (Shape::carton(&params, &json!(defaults))?, 0, 0, 0.5, 10.)
            }
            _ => return None,
        },
        _ => return None,
    };
    if !shape
        .half
        .iter()
        .all(|n| (*n as f32) > 0. && (*n as f32).is_finite())
    {
        return None;
    }
    let name = |key: &str, fallback: &'static str| {
        if kind == 3 {
            material[key].as_str().unwrap_or(fallback)
        } else {
            fallback
        }
    };
    let mass = params[name("massParam", "mass")]
        .as_f64()
        .unwrap_or(default_mass);
    let color = params[name("colorParam", "color")]
        .as_str()
        .unwrap_or("#ffffff");
    let mut refs = crate::Tags::new();
    let key = if kind == 3 {
        let key = shape_key(id, &shape.pieces);
        refs.insert(key.clone(), json!({"packageId":id,"params":params}));
        key
    } else {
        crate::contact_scene::shape_ref(id, part["params"].as_object()?, &mut refs)
    };
    let mut spec = json!({"product":id,"partId":"unit","owned":false,"caps":caps(material,default_caps),
        "kind":kind,"half":shape.half,"shape":key,"color":super::super::settings::color(&json!(color))?,
        "mass":mass,"friction":friction});
    shape.write_spec(&mut spec, kind != 0);
    let soft = if src["cargoKind"] == "bag" {
        Some(parcel::Model::bag(&params["fill"]))
    } else {
        parcel::Model::of(&params)
            .filter(|_| kind == 0 && row["schema"]["cargoModel"]["type"] == "enum")
    };
    let body = if let Some(model) = soft {
        parcel::body(&mut spec, shape.half, model)?
    } else {
        crate::cargo::placed_body(&spec, row["cargo"]["restitution"].as_f64()? as f32)?
    };
    let values = marks(&row["schema"], &params);
    if let Some(values) = &values {
        spec["attributes"] = json!(values);
    }
    if kind == 0 && soft.is_none() && row["schema"]["codeType"].is_object() {
        crate::cargo::printed::bind(&mut spec, part["params"].as_object()?, |key| &params[key]);
    }
    let values = spec.as_object_mut()?.remove("attributes");
    row["cargo"]["stock"][0]["spec"] = spec;
    row["cargo"]["stock"][0]["marks"] = values.unwrap_or_default();
    row["cargo"]["shapeRefs"] = Value::Object(refs);
    row["layout"]["bodies"].as_array_mut()?.push(body);
    row["layout"]["stock"] = json!([shape.half]);
    Some(())
}
