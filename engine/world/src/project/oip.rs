//! Reuse the catalog floor and contact settings. Everything specific to a
//! project part is derived from its own source and authored rig.
pub(super) mod controls;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

fn geometry(package: &Value, script: &Value) -> Result<Value, String> {
    let geo = &package["geometry"];
    let controller = script["controller"]["kind"].as_str();
    let moving_bed = matches!(controller, Some("flex" | "turntable"));
    let drawn =
        geo["kind"] == "drawn" && script["draw"].is_object() && !package["conveyor"].is_object();
    if (geo["kind"] != "rig" && !drawn)
        || package.get("assembly").is_some()
        || (package.get("holds").is_some() && controller != Some("dispenser"))
        || script.get("unit").is_some()
        || (controller.is_some() && (drawn || (package["conveyor"].is_object() && !moving_bed)))
    {
        return Err("This part needs an additional controller or shape binding".into());
    }
    if drawn {
        if script["geometry"]["links"].is_array() {
            return Err("A drawing cannot declare rig links".into());
        }
        return Ok(json!({"kind":"drawn","links":[],"joints":[]}));
    }
    let mut geo = geo.clone();
    let links = geo["links"].as_array_mut().ok_or("Missing rig links")?;
    // Saved packages already contain generated links. Regenerate them
    // from the current source even when an edit removed some links.
    if let Some(old) = package["scriptLinks"].as_array() {
        links.retain(|link| !old.contains(&link["name"]));
    }
    if let Some(added) = script["geometry"]["links"].as_array() {
        links.extend(added.iter().cloned());
    }
    let mut seen = HashSet::new();
    for link in links.iter() {
        let name = link["name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Missing link name")?;
        if !seen.insert(name) {
            return Err(format!("Duplicate rig link {name}"));
        }
    }
    Ok(geo)
}

fn declaration(mut script: Value, geo: &Value) -> Result<Value, String> {
    let links = geo["links"].as_array().ok_or("Missing links")?;
    let joints = geo["joints"].as_array().ok_or("Missing joints")?;
    let mut lamps = std::collections::BTreeSet::new();
    let mut grips = Vec::new();
    let mut names = Vec::new();
    for link in links {
        // A rowPose closes the grippers of a posable array, one by one.
        if link["grip"].is_object()
            && (link["array"]["posable"] != true || link["magazine"].is_object())
        {
            grips.push(&link["name"]);
        }
        for lamp in link["lamps"].as_array().into_iter().flatten() {
            if let Some(name) = lamp.get("name").unwrap_or(&link["name"]).as_str() {
                lamps.insert(name);
            }
        }
    }
    for joint in joints {
        if joint.get("servo").is_none() {
            names.push(&joint["name"]);
        }
    }
    if let Some(targets) = script["targets"].as_object() {
        for (kind, refs) in targets {
            for key in refs.as_object().ok_or("Invalid rig references")?.keys() {
                let found = match kind.as_str() {
                    "lamp" => lamps.contains(key.as_str()),
                    "joint" => names.iter().any(|n| **n == *key),
                    "gripper" => grips.iter().any(|n| **n == *key),
                    "servo" => joints
                        .iter()
                        .any(|j| j["name"] == *key && j["servo"].is_object()),
                    "magazine" => links
                        .iter()
                        .any(|l| l["name"] == *key && l["magazine"].is_object()),
                    "row" => {
                        let op = script["components"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .find(|op| op["row"] == *key);
                        let has = |field: &str| op.is_some_and(|op| op.get(field).is_some());
                        // The script owns the whole pose of an item.
                        links.iter().any(|l| {
                            l["name"] == *key
                                && l["array"]["posable"] == true
                                && (!has("speedFrom") || l["conveys"] == true)
                                && (!has("gripFrom") || l["grip"].is_object())
                                && ["magazine", "beam", "zone", "aim"]
                                    .iter()
                                    .all(|k| l.get(*k).is_none())
                        }) && !joints.iter().any(|j| j["link"] == *key)
                    }
                    "loadCell" => links.iter().any(|l| l["name"] == *key && l[kind] == true),
                    "link" => links.iter().any(|l| l["name"] == *key),
                    "deck" => links
                        .iter()
                        .any(|l| l["name"] == *key && l["conveys"] == true),
                    "beam" | "zone" => links
                        .iter()
                        .any(|l| l["name"] == *key && l[kind].is_object()),
                    _ => false,
                };
                if !found {
                    return Err(format!("Unknown {kind} {key}"));
                }
            }
        }
    }
    let mut def = json!({"lamps":lamps,"joints":names,"grippers":grips});
    // The binder accepts only the names the script uses.
    for (kind, list) in [("servo", "servos"), ("magazine", "magazines")] {
        if let Some(refs) = script["targets"][kind].as_object() {
            def[list] = refs.keys().map(String::as_str).collect();
        }
    }
    for key in ["params", "components", "program", "bindings", "controller"] {
        if let Some(v) = script.get_mut(key) {
            def[key] = v.take();
        }
    }
    Ok(def)
}

fn unit_recipe(
    pkg: &Value,
    script: &Value,
    signature: &str,
    templates: &[Value],
) -> Result<Value, String> {
    let unit = &script["unit"];
    let valid_dress = unit["dress"] == json!([])
        || unit["dress"]
            == json!([{
                "id": "film",
                "material": "film",
                "when": "wrapped",
                "colorParam": "filmColor",
                "opacityParam": "filmOpacity"
            }]);
    if pkg["geometry"]["kind"] != "rig"
        || pkg.get("assembly").is_some()
        || pkg.get("holds").is_some()
        || pkg.get("conveyor").is_some()
        || script["controller"].is_object()
        || script["program"].is_object()
        || script["components"]
            .as_array()
            .is_some_and(|ops| !ops.is_empty())
        || unit["joinWhen"] != "wrapped"
        || unit["pieces"] != json!({"pallet": "oip.pallet", "case": "oip.box"})
        || !valid_dress
    {
        return Err("This unit load needs an additional controller or shape binding".into());
    }
    let template = templates
        .iter()
        .find(|row| {
            row["id"] == "oip.unit-load"
                && row["cargo"]["units"][0]["product"] == "oip.unit-load"
                && row.get("authored").is_some()
        })
        .ok_or("Missing unit load template")?;
    let order = script["paramOrder"]
        .as_array()
        .ok_or("Missing parameter order")?;
    let mut defaults = Map::new();
    for field in order {
        let key = field.as_str().ok_or("Missing parameter name")?;
        let spec = &script["params"][key];
        let initial = match spec["type"].as_str() {
            Some("boolean") if spec["whenAbsent"].is_boolean() => &spec["whenAbsent"],
            _ => &spec["default"],
        };
        defaults.insert(key.to_owned(), initial.clone());
    }
    for (key, expected) in template["defaults"]
        .as_object()
        .ok_or("Missing unit load defaults")?
    {
        let Some(actual) = defaults.get(key) else {
            return Err(format!("Unit load requires parameter {key}"));
        };
        let compatible = (expected.is_boolean() && actual.is_boolean())
            || (expected.is_number() && actual.is_number())
            || (expected.is_string() && actual.is_string());
        if !compatible {
            return Err(format!(
                "Unit load parameter {key} has an incompatible type"
            ));
        }
    }
    let id = pkg["id"].as_str().ok_or("Missing package id")?;
    let mut row = template.clone();
    row.as_object_mut().unwrap().remove("authored");
    row["id"] = id.into();
    row["name"] = pkg["name"].clone();
    row["signature"] = signature.into();
    row["defaults"] = defaults.into();
    row["parts"][0]["packageId"] = id.into();
    row["cargo"]["units"][0]["product"] = id.into();
    Ok(row)
}

/// What a part needs to make or hold one of a cargo recipe's product.
pub(crate) fn product(template: &Value) -> Option<(String, Value)> {
    let mut own;
    let template = if template["productGeometry"].is_object() {
        // A project's own cargo gets its body from its default parameters.
        own = template.clone();
        crate::contact_scene::configure(&mut own, &json!({"params":{}}), false)?;
        &own
    } else {
        template
    };
    let cargo = &template["cargo"];
    let mut spec = cargo["stock"][0]["spec"].as_object()?.clone();
    spec.remove("owned");
    spec.remove("partId");
    let marks = &cargo["stock"][0]["marks"];
    if marks.is_object() {
        spec.insert("attributes".into(), marks.clone());
    }
    // A unit load starts as several bodies. Only a single item can replace one.
    let single = cargo["stock"].as_array().map(Vec::len) == Some(1);
    Some((
        template["id"].as_str()?.to_owned(),
        json!({
            "spec":spec,"single":single,
            "shapeRefs":cargo["shapeRefs"],"signature":template["signature"]
        }),
    ))
}

/// The unbound row of a product. A spawner that sets the product's own
/// parameters binds it again for each placement.
pub(crate) fn product_template(template: &Value) -> Option<(String, Value)> {
    let own = template["productGeometry"].is_object();
    (own || template["cargo"]["stock"][0]["spec"].is_object())
        .then(|| Some((template["id"].as_str()?.to_owned(), template.clone())))?
}

/// The product of a spawner, bound with the parameters its part gives it.
fn spawned(row: &Value, op: &Value, key: &str) -> Result<Value, String> {
    let missing = || format!("Unavailable product {key}");
    let (chosen, fixed) = (op["settings"].as_object(), op["params"].as_object());
    if chosen.is_none() && fixed.is_none() {
        return row["products"].get(key).cloned().ok_or_else(missing);
    }
    let mut item = row["productTemplates"]
        .get(key)
        .ok_or_else(missing)?
        .clone();
    // The chosen settings can be left over from another product.
    let mut params: Map<String, Value> = chosen
        .into_iter()
        .flatten()
        .filter(|(name, _)| item["defaults"].get(name).is_some())
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    for (name, value) in fixed.into_iter().flatten() {
        if item["defaults"].get(name).is_none() {
            return Err(format!("The product {key} has no parameter {name}"));
        }
        params.insert(name.clone(), value.clone());
    }
    let given = Value::Object(params);
    let refused = || format!("The product {key} cannot be made with {given}");
    crate::contact_scene::configure(&mut item, &json!({"params":given}), false)
        .ok_or_else(refused)?;
    // Its body is already bound to these parameters.
    if let Some(item) = item.as_object_mut() {
        item.remove("productGeometry");
    }
    product(&item)
        .map(|(_, product)| product)
        .filter(|product| product["spec"]["mass"].as_f64().is_some_and(|kg| kg > 0.))
        .ok_or_else(refused)
}

pub(crate) fn recipe(pkg: &Value, signature: &str, templates: &[Value]) -> Result<Value, String> {
    let source = pkg["behavior"].as_str().ok_or("Missing OIP source")?;
    if !oip_project::is_oip_script(source) {
        return Err("JavaScript parts require the sandbox".into());
    }
    let (script, interface) = crate::reload::compile(source)?;
    let stand = script["params"].as_object().and_then(|params| {
        let (param, spec) = params.iter().find(|(_, s)| s["rest"] == "surfaceBelow")?;
        Some(json!({"param":param,"min":spec["min"]}))
    });
    let mut row = compiled(pkg, script, interface, signature, templates)?;
    if let Some(stand) = stand {
        row["stand"] = stand;
    }
    Ok(row)
}

fn compiled(
    pkg: &Value,
    mut script: Value,
    interface: Option<String>,
    signature: &str,
    templates: &[Value],
) -> Result<Value, String> {
    let id = pkg["id"].as_str().ok_or("Missing package id")?;
    let cargo = pkg["geometry"]["kind"] == "cargo" || pkg.get("cargo").is_some();
    if !cargo && script["unit"].is_object() {
        return unit_recipe(pkg, &script, signature, templates);
    }
    if !cargo
        && let Some(kind) = script["controller"]["kind"].as_str()
        && !matches!(kind, "button" | "camera" | "scanner" | "agv")
        && let Some(row) = controls::specialized(pkg, &script["controller"], signature, templates)?
    {
        return Ok(row);
    }
    let geo = if pkg["geometry"]["kind"] == "cargo" {
        pkg["geometry"].clone()
    } else {
        geometry(pkg, &script)?
    };
    let order = script["paramOrder"]
        .as_array()
        .ok_or("Missing parameter order")?;
    let mut defaults = Map::new();
    let mut tags = Vec::new();
    for field in order {
        let key = field.as_str().ok_or("Missing parameter name")?;
        let spec = &script["params"][key];
        let initial = match spec["type"].as_str() {
            Some("boolean") if spec["whenAbsent"].is_boolean() => &spec["whenAbsent"],
            _ => &spec["default"],
        };
        defaults.insert(key.to_owned(), initial.clone());
        if spec["type"] == "tag" {
            let mut tag = spec.clone();
            tag["param"] = key.into();
            tags.push(tag);
        }
    }
    let first = templates.first().ok_or("Missing contact defaults")?;
    let mut row = json!({
        "id":id,"name":pkg["name"],"signature":signature,"defaults":defaults,"ports":{},"tagFields":tags,
        "ends":[],"mayGuide":false,"conveyor":pkg["conveyor"],"commsParam":pkg["commsParam"],
        "parts":[{"id":"unit","packageId":id,"pos":[0,0,0],"fwd":[1,0,0],"bodies":[],"slots":[],"beams":[],"zones":[]}],
        "poses":[first["poses"][0]],
        "layout":{"bodies":[first["layout"]["bodies"][0]],"floors":[1],"decks":[],"seams":[],"stock":[],"facets":[]},
        "cargo":{"stock":[],"feeds":[],"units":[],"dispensers":[],"wrappers":[],"grips":[],"shapeRefs":{},"solids":[[1,"floor"]],
          "restitution":first["cargo"]["restitution"],"loadTypes":first["cargo"]["loadTypes"]}
    });
    if cargo {
        return crate::contact_scene::product_recipe(row, pkg, &script, geo);
    }
    let spawns = script["components"].as_array().is_some_and(|ops| {
        ops.iter()
            .any(|op| op["kind"] == "spawner" || op["kind"] == "zoneProduct")
    });
    let magazines = geo["links"]
        .as_array()
        .is_some_and(|links| links.iter().any(|l| l.get("magazine").is_some()));
    if magazines {
        if script["controller"].is_object() {
            controls::check_magazines(&script["controller"], &geo)?;
        }
        for (key, field) in script["params"].as_object().into_iter().flatten() {
            if field["settings"].is_string() {
                row["magazineSettings"][key] = field["settings"].clone();
            }
        }
    }
    if spawns || magazines {
        for template in templates {
            if let Some((key, entry)) = product(template) {
                row["products"][key] = entry;
            }
        }
    }
    let sized = script["components"].as_array().is_some_and(|ops| {
        ops.iter().any(|op| {
            let param = op["productParam"].as_str().unwrap_or("");
            op["kind"] == "spawner"
                && (op["productParams"].is_object()
                    || script["params"][param]["settings"].is_string())
        })
    });
    if sized {
        row["productTemplates"] = templates.iter().filter_map(product_template).collect();
    }
    if let Some(interface) = interface {
        row["scriptInterface"] = interface.into();
    }
    let mut colors = Map::new();
    for op in script["components"].as_array().into_iter().flatten() {
        if op["kind"] != "zoneDress" {
            continue;
        }
        let id = op["material"].as_str().unwrap_or("");
        let material = pkg["materials"]
            .as_array()
            .and_then(|list| list.iter().find(|m| m["id"] == id))
            .ok_or_else(|| format!("Unknown material {id}"))?;
        if material["color"].is_array() {
            colors.insert(id.into(), material["color"].clone());
        }
    }
    let drawn = geo["kind"] == "drawn";
    if drawn {
        row["draw"] = script["draw"].take();
    }
    row["declaration"] = declaration(script, &geo)?;
    if !colors.is_empty() {
        row["declaration"]["colors"] = colors.into();
    }
    if let Some(kind) = row["declaration"]["controller"]["kind"].as_str()
        && !matches!(kind, "button" | "camera" | "scanner" | "agv")
    {
        controls::prepare(&mut row, pkg, &geo, templates)?;
    } else if row["declaration"]["controller"].is_object() {
        controls::validate(&row["declaration"], &geo)?;
        row["mayGuide"] =
            (!magazines && row["declaration"]["controller"]["kind"] == "button").into();
    }
    if !drawn {
        row["geometry"] = geo;
    }
    if let Some(snap) = super::rig::structure::snap(&pkg["snap"]) {
        row["snap"] = snap;
    }
    Ok(row)
}

pub(crate) fn resolve(row: &Value, schema: &Value, part: &Value) -> Result<Value, String> {
    let mut params = row["defaults"].clone();
    for (key, value) in part["params"]
        .as_object()
        .ok_or("Missing placement parameters")?
    {
        if key == "__proto__" {
            continue;
        }
        if schema[key]["type"] == "numberList"
            && !value.as_array().is_some_and(|rows| {
                rows.iter()
                    .all(|v| v.as_array().is_some_and(|x| x.iter().all(Value::is_number)))
            })
        {
            continue;
        }
        params[key] = value.clone();
    }
    Ok(params)
}

// A drive reports its command as the position. Check it against the
// placement's resolved limits before a linked trial or Play can start.
fn check_travel(
    row: &Value,
    params: &Value,
    axis: &Value,
    min: f64,
    max: f64,
) -> Result<(), String> {
    let joint = row["geometry"]["joints"]
        .as_array()
        .and_then(|joints| joints.iter().find(|joint| joint["name"] == *axis))
        .ok_or_else(|| format!("Unknown drive joint {axis}"))?;
    let [lo, hi] = super::rig::joint_limits(joint, params)?;
    if joint.get("mimic").is_some() || min < lo || max > hi {
        return Err(format!(
            "Position feedback for {axis} requires an independent joint with limits covering [{min}, {max}]"
        ));
    }
    Ok(())
}

fn bind_ops(row: &Value, declaration: &Value, params: &Value) -> Result<Vec<Value>, String> {
    let mut values = params.clone();
    let mut real = HashSet::new();
    for field in row["tagFields"].as_array().ok_or("Missing tag schema")? {
        let key = field["param"].as_str().ok_or("Missing tag parameter")?;
        let tag = params[key]
            .as_str()
            .ok_or_else(|| format!("Invalid tag {key}"))?;
        if let Some(keyed) = crate::bus::address(tag) {
            values[key] = keyed.into();
        }
        if field["stType"] == "REAL" && !tag.is_empty() {
            real.insert(values[key].as_str().unwrap().to_owned());
        }
    }
    let mut ops = oip_components::bind(declaration, &values)?;
    for op in ops.iter_mut().filter(|op| op["kind"] == "zoneDress") {
        if let Some(color) = op["material"]
            .as_str()
            .and_then(|id| declaration["colors"].get(id))
        {
            op["color"] = color.clone();
        }
    }
    for op in ops.iter_mut().filter(|op| op["kind"] == "servoDrive") {
        let joint = row["geometry"]["joints"]
            .as_array()
            .and_then(|joints| joints.iter().find(|j| j["name"] == op["servo"]))
            .ok_or_else(|| format!("Unknown servo {}", op["servo"]))?;
        let motion = controls::servo_axis(joint, params)?;
        if joint.get("mimic").is_some() || (op["velocity"] == true && motion["modulo"] == 0.) {
            return Err(format!(
                "Servo {} needs its own joint, and runTagParam needs one that wraps",
                op["servo"]
            ));
        }
        op["motion"] = motion;
    }
    // An axis the script leaves alone stands at its rest position. The logic
    // row stays last.
    for joint in row["geometry"]["joints"].as_array().into_iter().flatten() {
        if !joint["servo"].is_object() || ops.iter().any(|op| op["servo"] == joint["name"]) {
            continue;
        }
        let at = ops.len() - usize::from(ops.last().is_some_and(|op| op["kind"] == "logic"));
        ops.insert(
            at,
            json!({"kind":"servoDrive","servo":joint["name"],"velocity":false,"tag":"","speed":0,
                "scale":1,"speedScale":1,"motion":controls::servo_axis(joint, params)?}),
        );
    }
    for op in &ops {
        let collides = |key: &str| op[key].as_str().is_some_and(|tag| real.contains(tag));
        let conflict = match op["kind"].as_str() {
            Some(
                "logic" | "lampBank" | "distance" | "color" | "loadCell" | "contact" | "cargoMark"
                | "cargoMass",
            ) => false,
            Some("surfaceDrive") => collides("run") || collides("running"),
            Some("positionDrive") => {
                check_travel(
                    row,
                    params,
                    &op["axis"],
                    op["min"].as_f64().unwrap(),
                    op["max"].as_f64().unwrap(),
                )?;
                collides("inPositionTag")
                    || collides("atMinTag")
                    || collides("atMaxTag")
                    || (op["command"] == true && collides("tag"))
            }
            Some("servoDrive") => {
                collides("inPositionTag")
                    || collides("atSpeedTag")
                    || (op["velocity"] == true && collides("tag"))
            }
            Some("zoneSensor") => collides("countTag") || collides("presentTag"),
            Some("zoneMark") => collides("tag") || (op["type"] == "BOOL" && collides("setpoint")),
            Some("textMatch") => {
                collides("matchTag") || collides("indexTag") || collides("lengthTag")
            }
            Some("textSource") => collides("tag") || collides("source") || collides("target"),
            Some("magazine") => collides("tag") || collides("countTag") || collides("emptyTag"),
            Some("jointActuator") if op.get("positionTag").is_some() => {
                let stroke = op["stroke"].as_f64().ok_or("Missing actuator stroke")?;
                check_travel(row, params, &op["joint"], stroke.min(0.), stroke.max(0.))?;
                collides("tag")
            }
            Some("gripper") => collides("tag") || collides("holdingTag"),
            Some("curtain") => collides("muting") || collides("tag"),
            _ => collides("tag"),
        };
        if conflict {
            return Err("Conflicting component tag types".into());
        }
    }
    Ok(ops)
}

fn install_device(row: &mut Value, mut ops: Vec<Value>) -> Result<(), String> {
    for op in &mut ops {
        if op["kind"] == "spawner" && op["product"] != "" {
            let key = op["product"].as_str().ok_or("Missing spawner product")?;
            let product = spawned(row, op, key)?;
            let mut source =
                json!({"id":"unit","pos":[0,0,0],"fwd":[1,0,0],"spec":product["spec"]});
            let based = op["base"] == true;
            let floor = if based {
                crate::contact_scene::feed::underside(&product["spec"])
                    .ok_or("Missing product bounds")?
            } else {
                0.
            };
            let batch = &op["batch"];
            if batch.is_object() {
                // A turned item has its own underside, so the queue places it.
                source["batch"] = json!({"floor":floor,"centred":!based,"variation":{
                    "seed":batch["seed"],"rate":1e9,"fixed":true,"tumble":batch["tumble"],"area":batch}});
            } else if based {
                let y = op["offset"][1].as_f64().ok_or("Invalid spawn offset")?;
                op["offset"][1] = (y - floor).into();
            }
            row["cargo"]["dispensers"] = json!([source]);
            row["cargo"]["shapeRefs"] = product["shapeRefs"].clone();
        }
    }
    for op in &ops {
        if op["kind"] == "zoneProduct" && op["product"] != "" {
            let key = op["product"].as_str().ok_or("Missing changed product")?;
            let product = row["products"]
                .get(key)
                .filter(|product| product["single"] == true)
                .ok_or_else(|| format!("{key} is not a product cargo can turn into"))?
                .clone();
            row["cargo"]["changes"] = json!([{"id":"unit","spec":product["spec"]}]);
            row["cargo"]["shapeRefs"]
                .as_object_mut()
                .ok_or("Missing product shapes")?
                .append(
                    product["shapeRefs"]
                        .clone()
                        .as_object_mut()
                        .ok_or("Missing product shape")?,
                );
        }
    }
    let device = &mut row["parts"][0];
    if ops.is_empty() {
        device["kind"] = "passive".into();
    } else if ops.len() == 1
        && ops[0]["kind"] == "surfaceDrive"
        && ops[0].get("runFrom").is_none()
        && ops[0].get("deck").is_none()
    {
        let mut drive = ops.pop().unwrap();
        if let Some(mut encoder) = drive.get("encoder").cloned() {
            encoder["speed"] = 0.into();
            drive["travel"] = encoder;
        }
        device["drive"] = drive;
    } else {
        device["ops"] = ops.into();
    }
    Ok(())
}

/// Resolve stock controls before the contact world adds its travel counters.
pub(crate) fn device_ops(row: &Value, part: &Value) -> Result<Vec<Value>, String> {
    let declaration = &row["device"];
    let params = resolve(row, &declaration["params"], part)?;
    bind_ops(row, declaration, &params)
}

pub(crate) fn configure_device(row: &mut Value, part: &Value) -> Result<(), String> {
    let ops = device_ops(row, part)?;
    install_device(row, ops)
}

pub(crate) fn assemble(row: &mut Value, part: &Value) -> Result<(), String> {
    // A catalog recipe has a bound default rig. Reuse it when only the
    // component ports changed, including for large banks of identical eyes.
    let authored = row["declaration"].is_object();
    let declaration = row[if authored { "declaration" } else { "device" }].take();
    let mut params = resolve(row, &declaration["params"], part)?;
    if declaration["controller"].is_object() {
        controls::install(row, &declaration, &mut params)?;
    } else if declaration.is_object() {
        let mut ops = bind_ops(row, &declaration, &params)?;
        if let Some(interface) = row.get("scriptInterface") {
            let logic = ops
                .last_mut()
                .filter(|op| op["kind"] == "logic")
                .ok_or("Missing OIP logic")?;
            let mut values = Map::new();
            for binding in declaration["bindings"].as_array().into_iter().flatten() {
                let key = binding["key"].as_str().ok_or("Missing binding name")?;
                values.insert(key.to_owned(), params[key].clone());
            }
            logic["script"] = json!({"id":row["id"],"interface":interface,"params":values});
        }
        install_device(row, ops)?;
    }
    if row.get("draw").is_some() {
        super::drawing::assemble(row, &params)?;
        let device = row["parts"][0].as_object_mut().ok_or("Missing device")?;
        device.remove("beams");
        device.remove("zones");
        return Ok(());
    }
    if !authored {
        let controls = declaration["fields"].as_array();
        let array_beams = row["parts"][0]["beams"]
            .as_array()
            .is_some_and(|beams| beams.iter().any(|beam| beam.get("offset").is_some()));
        let placed_array = ["rotationX", "rotationY", "rotationZ"]
            .iter()
            .any(|field| part[*field].as_f64().is_some_and(|angle| angle != 0.))
            && row["geometry"]["links"].as_array().is_some_and(|links| {
                links
                    .iter()
                    .any(|l| l["array"].is_object() && l["collision"] != "none")
            });
        if row["cut"] != true
            && !placed_array
            && !array_beams
            && part["params"]
                .as_object()
                .ok_or("Missing placement parameters")?
                .iter()
                .all(|(key, value)| {
                    row["defaults"].get(key) == Some(value)
                        || controls.is_some_and(|fields| fields.iter().any(|field| field == key))
                })
        {
            row["parts"][0]["rig"]["params"] = params;
            return Ok(());
        }
        // Rebuild the contacts from the same geometry that supplies runtime
        // joint targets. Only the floor belongs to the scene.
        row["layout"]["bodies"]
            .as_array_mut()
            .ok_or("Expected contact layout")?
            .truncate(1);
        row["poses"]
            .as_array_mut()
            .ok_or("Missing placements")?
            .truncate(1);
        row["cargo"]["solids"] = json!([[1, "floor"]]);
        row["cargo"]["grips"] = json!([]);
        row["parts"][0]["beams"] = json!([]);
        row["parts"][0]["zones"] = json!([]);
    }
    let geo = row["geometry"].take();
    if row["machine"] == true {
        controls::assemble(row, &declaration, &geo, &params)?;
    } else {
        super::rig::assemble(&geo, &params, row)?;
    }
    if declaration["controller"]["kind"] == "scanner" {
        row["parts"][0]["rig"]["kind"] = "scanner".into();
    }
    let device = row["parts"][0].as_object_mut().ok_or("Missing device")?;
    for key in ["beams", "zones"] {
        if device
            .get(key)
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
        {
            device.remove(key);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
