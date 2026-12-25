//! Bind the variable feed lists once. Selection, timing and random draws
//! belong to oip_signals::builtin, shared with the script host.
use serde_json::{Value, json};

fn csv(text: &str) -> impl Iterator<Item = &str> {
    text.split(',').map(str::trim).filter(|v| !v.is_empty())
}

fn mark(text: &str) -> Value {
    match text {
        "true" => return true.into(),
        "false" => return false.into(),
        _ => {}
    }
    // An initial zero belongs to the barcode, even when the rest is numeric.
    let digits = text.trim_start_matches(['+', '-']).as_bytes();
    if digits.first() == Some(&b'0') && digits.get(1).is_some_and(u8::is_ascii_digit) {
        return text.into();
    }
    let number = match text.as_bytes() {
        [b'0', prefix @ (b'b' | b'B' | b'o' | b'O' | b'x' | b'X'), ..] => {
            let base = match prefix {
                b'b' | b'B' => 2,
                b'o' | b'O' => 8,
                _ => 16,
            };
            u64::from_str_radix(&text[2..], base).ok().map(|n| n as f64)
        }
        _ => text.parse::<f64>().ok(),
    };
    if let Some(n) = number.filter(|n| n.is_finite()) {
        // The scanner publishes the number as text. Keep integer labels
        // free of decimal suffixes just as JSON.stringify does.
        return serde_json::from_str(ryu_js::Buffer::new().format(n)).unwrap();
    }
    text.into()
}

fn labels(attributes: &str, values: &str) -> Vec<Value> {
    let names: Vec<_> = csv(attributes).collect();
    if names.is_empty() {
        return Vec::new();
    }
    csv(values)
        .map(|entry| {
            let mut row = json!({});
            if let [name] = names.as_slice() {
                row[*name] = mark(entry);
            } else {
                for (name, value) in names.iter().zip(entry.split('|').map(str::trim)) {
                    if !value.is_empty() && *name != "__proto__" {
                        row[*name] = mark(value);
                    }
                }
            }
            row
        })
        .collect()
}

enum Off {
    Number(f64),
    Text(&'static str),
    False,
}

impl Off {
    fn matches(&self, value: &Value) -> bool {
        match self {
            Self::Number(n) => value.as_f64() == Some(*n),
            Self::Text(s) => value == s,
            Self::False => value == &false,
        }
    }
}

/// Spawner settings that a project's older copy does not have, and the value of
/// each in a new one.
const ADDED: [(&str, Off); 11] = [
    ("releaseFrom", Off::Text("point")),
    ("orientation", Off::Text("upright")),
    ("areaLength", Off::Number(2.)),
    ("areaWidth", Off::Number(2.)),
    ("perRelease", Off::Number(1.)),
    ("arrangement", Off::Text("grid")),
    ("uniqueId", Off::False),
    ("idAttribute", Off::Text("code")),
    ("idPrefix", Off::Text("BOX-")),
    ("idStart", Off::Number(1.)),
    ("idDigits", Off::Number(6.)),
];

pub(crate) fn added(key: &str) -> bool {
    ADDED.iter().any(|(k, _)| *k == key)
}

/// The release area of a spawner that has one, or releases several items at once.
fn area<'a>(get: impl Fn(&str) -> &'a Value) -> Option<Value> {
    let spread = get("releaseFrom") == "area";
    let side = |key: &str| {
        let size = get(key).as_f64().filter(|_| spread);
        size.unwrap_or(0.).max(0.)
    };
    let (length, width) = (side("areaLength"), side("areaWidth"));
    let items = get("perRelease").as_f64().unwrap_or(1.);
    let items = items.floor().clamp(1., 200.);
    (length > 0. || width > 0. || items > 1.).then(|| {
        json!({"length":length,"width":width,"items":items,"scatter":spread && get("arrangement") == "scattered"})
    })
}

/// How a spawner numbers its items, if it does.
fn serial<'a>(get: impl Fn(&str) -> &'a Value) -> Option<Value> {
    let whole = |key: &str, fallback: f64, min: f64, max: f64| {
        get(key)
            .as_f64()
            .unwrap_or(fallback)
            .floor()
            .clamp(min, max) as u64
    };
    (get("uniqueId") == true).then(|| {
        let attribute = get("idAttribute").as_str().map_or("", str::trim);
        json!({
            "attribute":if attribute.is_empty() { "code" } else { attribute },
            "prefix":get("idPrefix").as_str().unwrap_or_default(),
            "start":whole("idStart", 1., 0., 999_999_999_999.),
            "digits":whole("idDigits", 6., 1., 12.)
        })
    })
}

/// Hash JSON.stringify of the resolved parameters, in declaration order.
/// Tags enter the seed before address normalization.
pub(crate) fn seed(params: &Value, overrides: &Value) -> Option<u32> {
    let mut text = String::from("{");
    let mut first = true;
    for (key, value) in params.as_object()? {
        let value = overrides.get(key).unwrap_or(value);
        // At its default, a newer setting leaves the random sequence as it was before.
        if ADDED.iter().any(|(k, off)| k == key && off.matches(value)) {
            continue;
        }
        if !std::mem::take(&mut first) {
            text.push(',');
        }
        text.push_str(&serde_json::to_string(key).ok()?);
        text.push(':');
        crate::project::canonical(value, &mut text);
    }
    text.push('}');
    Some(text.encode_utf16().fold(0x811c_9dc5, |h, unit| {
        (h ^ u32::from(unit)).wrapping_mul(0x0100_0193)
    }))
}

fn rate_key(pallet: bool) -> &'static str {
    if pallet {
        "palletsPerMinute"
    } else {
        "boxesPerMinute"
    }
}

/// The spawner's own rate names its type, whatever product it releases.
fn makes_pallets(row: &Value) -> bool {
    row["defaults"].get(rate_key(true)).is_some()
}

fn product_settings(params: &Value) -> Value {
    serde_json::from_str(params["productSettings"].as_str().unwrap_or_default())
        .unwrap_or(Value::Null)
}

fn other_product<'a>(row: &Value, part: &'a Value) -> Option<&'a str> {
    let own = row["cargo"]["feeds"][0]["spec"]["product"].as_str()?;
    part["params"]["product"].as_str().filter(|key| *key != own)
}

/// Look up the product a spawner selects in place of its usual one. A box
/// spawner's product settings are that product's parameters.
pub(super) fn attach_product<'a>(
    row: &mut Value,
    part: &Value,
    find: impl Fn(&str) -> Option<&'a Value>,
) -> Option<()> {
    let Some(key) = other_product(row, part) else {
        return Some(());
    };
    let settings = if makes_pallets(row) {
        Value::Null
    } else {
        product_settings(&part["params"])
    };
    let params = if settings.is_object() {
        settings
    } else {
        json!({})
    };
    let mut item = find(key)?.clone();
    super::configure(&mut item, &json!({"params":params}), false)?;
    // A unit load is several bodies, which one release cannot place.
    if item["cargo"]["stock"].as_array()?.len() != 1 {
        return None;
    }
    // Its shape is already bound to these settings.
    item.as_object_mut()?.remove("productGeometry");
    row["feedProduct"] = crate::project::oip::product(&item)?.1;
    Some(())
}

/// Bounds of a custom product come from all of its pieces.
pub(crate) fn underside(spec: &Value) -> Option<f64> {
    if spec["kind"] != 3 {
        return Some(-spec["half"][1].as_f64()?);
    }
    let mut data = Vec::new();
    for piece in spec["pieces"].as_array()? {
        for v in piece["pose"].as_array()? {
            data.push(v.as_f64()?);
        }
        for v in piece["geometry"].as_array()?.get(2..5)? {
            data.push(v.as_f64()?);
        }
    }
    Some(oip_cargo_geometry::host::piece_extents(&data).lo[1])
}

/// Guided lanes require a single fixed request and a positive period.
pub(super) fn variable(row: &Value, part: &Value) -> bool {
    let get = |key: &str| part["params"].get(key).unwrap_or(&row["defaults"][key]);
    let feed = &row["cargo"]["feeds"][0];
    feed.is_object()
        && (other_product(row, part).is_some()
            || get("fixedRate") == false
            || get(rate_key(makes_pallets(row))).as_f64() == Some(0.)
            || get("randomSize") == true
            || get("orientation") == "any"
            || get("uniqueId") == true
            || area(get).is_some()
            || get("turnSpread").as_f64().is_some_and(|v| v != 0.)
            || ["boxColors", "mixValues", "productSettings"]
                .iter()
                .any(|key| get(key).as_str().is_some_and(|v| !v.is_empty())))
}

pub(super) fn configure(row: &mut Value, part: &Value) -> Option<()> {
    if !variable(row, part) {
        return Some(());
    }
    let params = &row["parts"][0]["rig"]["params"];
    let pallet = makes_pallets(row);
    let other = row["feedProduct"].is_object();
    let fixed = params["fixedRate"].as_bool()?;
    let size = !pallet && !other && params["randomSize"].as_bool()?;
    let spread = if pallet {
        0.
    } else {
        params["turnSpread"].as_f64()?
    };
    let rate = params[rate_key(pallet)].as_f64()?;
    let seed = match row["feedSeed"].as_u64() {
        Some(s) => s as u32,
        None => seed(params, &part["params"])?,
    };
    let mut variation = json!({"rate":rate,"fixed":fixed,"seed":seed});
    let mut coded = false;
    if !pallet {
        let colors = csv(params["boxColors"].as_str()?)
            .filter(|hex| hex.len() >= 6)
            .map(|hex| super::settings::rgb(&hex.into()))
            .collect::<Option<Vec<_>>>()?;
        variation["colors"] = json!(colors);
        variation["marks"] = Value::Array(labels(
            params["mixAttribute"].as_str()?,
            params["mixValues"].as_str()?,
        ));
        variation["shuffle"] = params["randomColors"].as_bool()?.into();
        variation["turn"] = params["turn"].as_f64()?.into();
        variation["spread"] = spread.into();
        variation["randomSize"] = size.into();
        if params["orientation"] == "any" {
            variation["tumble"] = true.into();
        }
        if let Some(area) = area(|key| &params[key]) {
            variation["area"] = area;
        }
        if let Some(ids) = serial(|key| &params[key]) {
            variation["ids"] = ids;
        }
        let product = product_settings(params);
        coded = !other && {
            let mut code = crate::cargo::printed::chosen(&product);
            let coded = !code.is_empty();
            if coded {
                for key in ["length", "height", "width"] {
                    code.insert(key.into(), params[key].clone());
                }
                let spec = &mut row["cargo"]["feeds"][0]["spec"];
                crate::cargo::printed::bind(spec, &code, |key| &product[key]);
            }
            coded
        };
        match product.get("cargoModel").filter(|_| !other) {
            Some(model) if model == "softParcel" => super::stock::parcel_feed(row)?,
            Some(model) if model != "rigid" => return None,
            _ => (),
        }
    }
    if size || coded {
        // The shape of one item stays live only as long as its cargo row.
        row["cargo"]["shapeRefs"] = json!({});
        row["cargo"]["feeds"][0]["spec"]
            .as_object_mut()?
            .remove("shape");
    }
    if other {
        let product = row["feedProduct"].take();
        row["cargo"]["shapeRefs"] = product["shapeRefs"].clone();
        let feed = &mut row["cargo"]["feeds"][0];
        feed["pallet"] = pallet.into();
        feed["floor"] = if pallet {
            0.
        } else {
            underside(&product["spec"])?
        }
        .into();
        feed["spec"] = product["spec"].clone();
    }
    row["cargo"]["feeds"][0]["variation"] = variation;
    Some(())
}

#[cfg(test)]
mod tests;
