//! Controllers identify their links by name. Check a project-local rig against
//! the compiled contract before installing those bindings on a placement.
use serde_json::{Value, json};
mod motion;
pub(super) use motion::servo_axis;
mod stations;

fn controller_kind(template: &Value) -> Option<&str> {
    match template["cargo"]["feeds"][0]["spec"]["kind"].as_u64() {
        Some(0) => Some("boxFeed"),
        Some(1) => Some("palletFeed"),
        _ => template["parts"][0]["rig"]["kind"].as_str(),
    }
}

/// Whether a package is a revision of this built-in that runs exactly as the
/// current one does with its new settings at their defaults.
pub(in crate::project) fn is_earlier(template: &Value, package: &Value) -> Result<bool, String> {
    let Some(earlier) = template["earlier"].as_array() else {
        return Ok(false);
    };
    let digest = super::super::signature(package, true)?;
    Ok(earlier.iter().any(|d| *d == digest))
}

/// The recipe of a built-in under the identity of a project's copy of it.
pub(in crate::project) fn copy(template: &Value, package: &Value, signature: &str) -> Value {
    let mut row = template.clone();
    row.as_object_mut().unwrap().remove("authored");
    if row["mayGuide"] == true {
        row["guidedRecipe"] = json!({"id":template["id"],"signature":template["signature"]});
    }
    row["id"] = package["id"].clone();
    row["name"] = package["name"].clone();
    row["signature"] = signature.into();
    // A product has no device.
    if let Some(device) = row["parts"].get_mut(0) {
        device["packageId"] = package["id"].clone();
    }
    row
}

/// An unchanged library copy can share the complete layout, including its
/// guided recipe. A fork instead binds its declaration and geometry below.
pub(super) fn specialized(
    package: &Value,
    controller: &Value,
    signature: &str,
    templates: &[Value],
) -> Result<Option<Value>, String> {
    let kind = controller["kind"]
        .as_str()
        .ok_or("Missing controller kind")?;
    let geometry = &package["geometry"];
    let links = geometry["links"]
        .as_array()
        .ok_or_else(|| format!("Controller {kind} needs rig links"))?;
    let joints = geometry["joints"]
        .as_array()
        .ok_or_else(|| format!("Controller {kind} needs rig joints"))?;
    for (group, label) in [
        ("joints", "joint"),
        ("servos", "servo"),
        ("grippers", "gripper"),
    ] {
        for name in controller["definition"][group]
            .as_array()
            .into_iter()
            .flatten()
        {
            let valid = match group {
                "grippers" => links
                    .iter()
                    .any(|l| l["name"] == *name && l["grip"].is_object()),
                _ => joints
                    .iter()
                    .any(|j| j["name"] == *name && j["servo"].is_object() == (group == "servos")),
            };
            if !valid {
                return Err(format!("Controller {kind} requires {label} {name}"));
            }
        }
    }
    let authored = package.get("format").is_none();
    let field = if authored { "authored" } else { "signature" };
    let mut probe = package.clone();
    let mut needed = None;
    for template in templates {
        let part = &template["parts"][0];
        if controller_kind(template) != Some(kind) || template.get("authored").is_none() {
            continue;
        }
        probe["id"] = template["id"].clone();
        if super::super::signature(&probe, authored)? != template[field]
            && !is_earlier(template, &probe)?
        {
            needed = Some(part);
            continue;
        }
        return Ok(Some(copy(template, package, signature)));
    }
    if let Some(part) = needed {
        for (list, feature) in [("beams", "beam"), ("zones", "zone")] {
            for entry in part[list].as_array().into_iter().flatten() {
                let Some(name) = entry["name"].as_str() else {
                    continue;
                };
                if !links
                    .iter()
                    .any(|l| l["name"] == name && l[feature].is_object())
                {
                    return Err(format!("Controller {kind} requires {feature} {name}"));
                }
            }
        }
        if matches!(kind, "boxFeed" | "palletFeed") && !links.iter().any(|l| l["name"] == "marker")
        {
            return Err(format!("Controller {kind} requires link marker"));
        }
        return Ok(None);
    }
    Err(format!(
        "Controller {kind} has no compatible engine binding"
    ))
}

pub(super) fn check_magazines(controller: &Value, geo: &Value) -> Result<(), String> {
    let kind = controller["kind"]
        .as_str()
        .ok_or("Missing controller kind")?;
    // These stations rebuild a fixed set of contact slots from their template.
    if matches!(kind, "turntable" | "flex" | "dispenser") {
        return Err(format!(
            "Controller {kind} requires its station layout without extra magazines"
        ));
    }
    let grips = controller["definition"]["grippers"].as_array();
    for link in geo["links"].as_array().ok_or("Missing rig links")? {
        // The button cap has a separate pose command outside the joint program.
        if kind == "button" && link["parent"] == "cap" {
            return Err("An animated button cap cannot support a magazine rig".into());
        }
        if link.get("magazine").is_some()
            && (!link["grip"]["zone"].is_object()
                || grips.is_some_and(|names| names.contains(&link["name"]))
                || (kind == "button" && link["name"] == "cap"))
        {
            return Err(format!(
                "Controller {kind} requires an independent magazine grip"
            ));
        }
    }
    Ok(())
}

pub(super) fn prepare(
    row: &mut Value,
    pkg: &Value,
    geo: &Value,
    templates: &[Value],
) -> Result<(), String> {
    let kind = row["declaration"]["controller"]["kind"]
        .as_str()
        .ok_or("Missing controller kind")?;
    let template = templates
        .iter()
        .find(|t| controller_kind(t) == Some(kind) && t.get("authored").is_some())
        .ok_or_else(|| format!("Missing {kind} controller"))?;
    let rig = &template["parts"][0]["rig"];
    let keys = row["declaration"]["params"]
        .as_object()
        .ok_or("Missing parameter schema")?;
    // The compiler has checked the parameters of an arm that names its joints.
    let robot = &row["declaration"]["controller"]["definition"]["robot"];
    for key in template["defaults"]
        .as_object()
        .ok_or("Missing controller defaults")?
        .keys()
        .filter(|_| !robot["joints"].is_array())
    {
        // A project can hold a copy of the spawner from before its newer settings.
        if !keys.contains_key(key) && !crate::contact_scene::added_feed_setting(key) {
            return Err(format!("Controller {kind} requires parameter {key}"));
        }
    }
    let links = geo["links"].as_array().ok_or("Missing rig links")?;
    if links.iter().any(|link| link.get("position").is_some()) {
        return Err("Rig links use offset for their local position".into());
    }
    if !matches!(kind, "turntable" | "flex") && links.iter().any(|l| l["conveys"] == true) {
        return Err(format!("Controller {kind} cannot drive a conveying link"));
    }
    match kind {
        "dispenser" | "flex" | "turntable" => {
            stations::validate(kind, pkg, geo, &template["motionRig"])?;
            for field in ["parts", "cargo", "layout", "poses", "ends"] {
                row[field] = template[field].clone();
            }
            row["parts"][0]["packageId"] = pkg["id"].clone();
        }
        "boxFeed" | "palletFeed" => {
            row["parts"][0]["ops"] = json!([]);
            row["cargo"]["feeds"] = template["cargo"]["feeds"].clone();
            row["cargo"]["shapeRefs"] = template["cargo"]["shapeRefs"].clone();
            row["ports"] = template["ports"].clone();
            row["feedDefaults"] = template["defaults"].clone();
        }
        "wrapper" => row["cargo"]["wrappers"] = template["cargo"]["wrappers"].clone(),
        "gantry" => motion::validate_gantry(geo)?,
        "robot" => motion::validate_robot(geo, robot, &rig["robot"])?,
        _ => return Err(format!("Unsupported controller {kind}")),
    }
    row["machine"] = true.into();
    Ok(())
}

pub(super) fn assemble(
    row: &mut Value,
    declaration: &Value,
    geo: &Value,
    params: &Value,
) -> Result<(), String> {
    let controller = &declaration["controller"];
    let kind = controller["kind"]
        .as_str()
        .ok_or("Missing controller kind")?;
    if matches!(kind, "turntable" | "dispenser" | "flex") {
        row["motionRig"] = geo.clone();
        return crate::contact_scene::configure(row, &json!({"params":params}), false)
            .ok_or_else(|| format!("Invalid {kind} geometry or parameters"));
    }
    if matches!(kind, "boxFeed" | "palletFeed") {
        // Apply the same stock shape, color and rate rules to both authored
        // defaults and overrides. Extra declared fields can drive rig geometry.
        row["defaults"] = row["feedDefaults"].take();
        row["parts"][0]["rig"]["params"] = params.clone();
        let mut settings = row["defaults"].clone();
        for (key, value) in settings.as_object_mut().ok_or("Missing feeder defaults")? {
            // A setting the part's copy predates keeps the catalog's default.
            let Some(given) = params.get(key) else {
                continue;
            };
            // JSON source numbers and catalog integers denote the same parameter.
            if !value.is_number() || value.as_f64() != given.as_f64() {
                *value = given.clone();
            }
        }
        crate::contact_scene::configure(row, &json!({"params":settings}), false)
            .ok_or_else(|| format!("Unsupported {kind} product or feed settings"))?;
    } else {
        row["parts"][0]["kind"] = kind.into();
    }
    crate::project::rig::assemble(geo, params, row)?;
    match kind {
        "robot" => motion::robot(row, geo, params, &controller["definition"]["robot"]),
        "gantry" => motion::gantry(row, geo, params),
        _ => Ok(()),
    }
}

pub(super) fn validate(declaration: &Value, geometry: &Value) -> Result<(), String> {
    let controller = &declaration["controller"];
    let kind = controller["kind"]
        .as_str()
        .ok_or("Missing controller kind")?;
    let links = geometry["links"].as_array().ok_or("Missing links")?;
    let link = |name: &str| links.iter().find(|l| l["name"] == name);
    for key in ["joints", "grippers"] {
        for name in controller["definition"][key]
            .as_array()
            .into_iter()
            .flatten()
        {
            if !declaration[key]
                .as_array()
                .is_some_and(|items| items.contains(name))
            {
                return Err(format!("Controller {kind} requires {name} in rig {key}"));
            }
        }
    }
    // The camera and scanner need physical targets beyond the logical
    // outputs listed in the controller declaration.
    let missing = match kind {
        "button" if link("cap").is_none() => "cap link",
        "camera"
            if !declaration["joints"]
                .as_array()
                .is_some_and(|j| j.iter().any(|n| n == "tilt")) =>
        {
            "tilt joint"
        }
        "scanner" if !link("read").is_some_and(|l| l["zone"].is_object()) => "read zone",
        "scanner"
            if !link("scanLine")
                .is_some_and(|l| l["beam"].is_object() && l.get("array").is_none()) =>
        {
            "scanLine beam"
        }
        "agv" if link("beacon").is_none() => "beacon link",
        "button" | "camera" | "scanner" | "agv" => return Ok(()),
        _ => return Err(format!("Controller {kind} needs additional shape bindings")),
    };
    Err(format!("Controller {kind} requires a {missing}"))
}

pub(super) fn install(
    row: &mut Value,
    declaration: &Value,
    params: &mut Value,
) -> Result<(), String> {
    if row.get("feedDefaults").is_some() {
        row["feedSeed"] = crate::contact_scene::feed_seed(params, &Value::Null)
            .ok_or("Invalid feeder parameters")?
            .into();
    }
    for (key, spec) in declaration["params"]
        .as_object()
        .ok_or("Missing controller parameters")?
    {
        let value = &mut params[key];
        let valid = match spec["type"].as_str() {
            Some("tag") => {
                *value = crate::bus::tag(value)
                    .ok_or_else(|| format!("Invalid controller tag {key}"))?;
                true
            }
            Some("number") => value.is_number(),
            Some("boolean") => value.is_boolean(),
            Some("numberList") => value.as_array().is_some_and(|rows| {
                rows.iter().all(|row| {
                    row.as_array().is_some_and(|v| {
                        Some(v.len() as f64) == spec["arity"].as_f64()
                            && v.iter().all(Value::is_number)
                    })
                })
            }),
            _ => value.is_string(),
        };
        if !valid {
            return Err(format!("Invalid controller parameter {key}"));
        }
    }
    let kind = &declaration["controller"]["kind"];
    if matches!(kind.as_str(), Some("agv" | "gantry"))
        && params["waypoints"].as_array().is_some_and(Vec::is_empty)
    {
        params["waypoints"] = row["defaults"]["waypoints"].clone();
    }
    if row["machine"] == true {
        return Ok(());
    }
    let device = &mut row["parts"][0];
    if kind == "scanner" {
        device["ops"] = json!([]);
        device["reader"] = json!({"kind":"scanner","mark":params["codeMark"],"read":params["readTag"],
            "count":params["countTag"],"code":params["codeTag"],"label":params["labelTag"],"text":"",
            "facing":params["checkFacing"],"miss":params["noReadTag"]});
    } else {
        device["kind"] = kind.clone();
        if kind == "button" {
            device["params"] = params.clone();
        }
    }
    Ok(())
}
