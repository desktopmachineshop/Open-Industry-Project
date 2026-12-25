//! Compile a project from its authored library and simulation settings.
//! The file loader has already assembled the program and resolved asset paths.
mod controller;
mod file;
pub use file::{Project, ProjectPlan};
pub(crate) mod drawing;
pub(crate) mod oip;
pub(crate) mod rig;
use crate::Tags;
use crate::scene::compile_with_controller;
use controller::controller;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cell::LazyCell;
use std::collections::{HashMap, HashSet};

fn geometry_names<'a>(value: &'a Value, names: &mut HashSet<&'a str>) {
    match value {
        Value::Object(map) => {
            for (key, value) in map {
                names.insert(key);
                geometry_names(value, names);
            }
        }
        Value::Array(items) => {
            for item in items {
                geometry_names(item, names);
            }
        }
        Value::String(s) => {
            names.insert(s);
        }
        _ => {}
    }
}

// Match the placement reload policy. A rebuilt behavior keeps typed state
// but starts its previous output image empty. A rewire keeps matching tags.
pub(crate) fn retains_feedback(
    recipe: &Value,
    package: &Value,
    before: &Tags,
    after: &Tags,
) -> bool {
    // Folder manifests omit the generated parameter table and links.
    let geo = recipe.get("geometry").unwrap_or(&package["geometry"]);
    let schema = recipe["declaration"]
        .get("params")
        .or_else(|| recipe["device"].get("params"))
        .unwrap_or(&package["params"]);
    if geo["kind"] != "rig" && !(geo["kind"] == "drawn" && geo["conveys"].is_object()) {
        return false;
    }
    let references = LazyCell::new(|| {
        let mut names = HashSet::new();
        geometry_names(geo, &mut names);
        names
    });
    before
        .keys()
        .chain(after.keys().filter(|k| !before.contains_key(*k)))
        .all(|key| {
            let field = &schema[key];
            let default = &recipe["defaults"][key];
            if before.get(key).unwrap_or(default) == after.get(key).unwrap_or(default) {
                return true;
            }
            let kind = &field["type"];
            oip_signals::reload::retains_placement(
                kind == "tag",
                kind == "number" && matches!(key.as_str(), "accelTime" | "decelTime"),
                references.contains(key.as_str()),
            )
        })
}

// Match canonicalJson, including JavaScript's shortest number spelling and
// UTF-16 property ordering. Authored files may use any whitespace or key order.
pub(super) fn canonical(value: &Value, out: &mut String) {
    match value {
        Value::Number(n) => out.push_str(ryu_js::Buffer::new().format(n.as_f64().unwrap())),
        Value::Array(rows) => {
            out.push('[');
            for (index, item) in rows.iter().enumerate() {
                if index != 0 {
                    out.push(',');
                }
                canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            let mut keys: Vec<_> = fields.keys().collect();
            keys.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index != 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap());
                out.push(':');
                canonical(&fields[key], out);
            }
            out.push('}');
        }
        _ => out.push_str(&value.to_string()),
    }
}

pub(super) fn signature(pkg: &Value, authored: bool) -> Result<String, String> {
    let mut source = json!({});
    let common = [
        "id",
        "geometry",
        "materials",
        "conveyor",
        "ports",
        "commsParam",
        "holds",
        "cargo",
        "assembly",
    ];
    let derived = [
        "format",
        "params",
        "scriptLinks",
        "interactive",
        "useParam",
        "useLinks",
        "unit",
    ];
    for key in common
        .into_iter()
        .chain(derived.into_iter().filter(|_| !authored))
    {
        if let Some(value) = pkg.get(key) {
            source[key] = value.clone();
        }
    }
    if let Some(snap) = rig::structure::snap(&pkg["snap"]) {
        source["snap"] = snap;
    }
    source["behavior"] = pkg["behavior"]
        .as_str()
        .ok_or("Missing part source")?
        .replace("\r\n", "\n")
        .into();
    let mut text = String::new();
    canonical(&source, &mut text);
    Ok(format!("{:x}", Sha256::digest(text.as_bytes())))
}

fn bind_package(
    catalog: &[Value],
    package: &Value,
    expected: Option<&Value>,
) -> Result<Option<Value>, String> {
    let id = package["id"].as_str().ok_or("Invalid part definition")?;
    let authored = package.get("format").is_none();
    let digest = signature(package, authored)?;
    if let Some(expected) = expected {
        // Check the editor's full schema before looking up a recipe. Only a
        // raw manifest has a different digest for catalog matching.
        let matches = if authored {
            expected == &signature(package, false)?
        } else {
            expected == &digest
        };
        if !matches {
            return Err(format!("Changed source for {id}"));
        }
    }
    let field = if authored { "authored" } else { "signature" };
    if let Some(row) = catalog.iter().find(|row| row["id"] == id) {
        if row[field] == digest {
            return Ok(None);
        }
        if oip::controls::is_earlier(row, package)? {
            return Ok(Some(oip::controls::copy(row, package, &digest)));
        }
    }
    oip::recipe(package, &digest, catalog)
        .map(Some)
        .map_err(|e| format!("{id}: {e}"))
}

// A project can replace a catalog ID and also use a renamed copy of the
// original machine. Resolve both against the same unmodified templates.
fn install_packages(catalog: &mut Vec<Value>, local: Vec<Value>) {
    let original = catalog.len();
    // Each recipe was built from the templates alone, so give those that make
    // products the project's own as well.
    let products: Vec<_> = local.iter().filter_map(oip::product).collect();
    let templates: Vec<_> = local.iter().filter_map(oip::product_template).collect();
    for row in local {
        if let Some(slot) = catalog[..original]
            .iter_mut()
            .find(|r| r["id"] == row["id"])
        {
            *slot = row;
        } else {
            catalog.push(row);
        }
    }
    for row in catalog.iter_mut() {
        if let Some(list) = row.get_mut("products").and_then(Value::as_object_mut) {
            list.extend(products.iter().cloned());
        }
        if let Some(list) = row
            .get_mut("productTemplates")
            .and_then(Value::as_object_mut)
        {
            list.extend(templates.iter().cloned());
        }
    }
}

/// Only package sources with no matching compiled recipe cross the worker boundary.
/// The editor's signature also covers the generated links and parameter schema.
pub(crate) fn bind_sources(plan: &mut Value, scene: &Value) -> Result<(), String> {
    let Some(extra) = scene["sources"].as_array() else {
        return Ok(());
    };
    let catalog = plan["binding"]["catalog"]["contact"]
        .as_array_mut()
        .ok_or("Missing contact catalog")?;
    let identities = scene["packages"]
        .as_array()
        .ok_or("Missing scene packages")?;
    let mut added = HashSet::new();
    let mut local = Vec::new();
    for pkg in extra {
        let id = pkg["id"].as_str().ok_or("Invalid source package")?;
        if !added.insert(id) {
            return Err(format!("Duplicate package source {id}"));
        }
        let expected = identities
            .iter()
            .find(|p| p["id"] == id)
            .ok_or("Unknown source package")?;
        if let Some(row) = bind_package(catalog, pkg, Some(&expected["signature"]))? {
            local.push(row);
        }
    }
    install_packages(catalog, local);
    Ok(())
}

fn packages(plan: &mut Value, project: &Value) -> Result<Value, String> {
    let catalog = plan["binding"]["catalog"]["contact"]
        .as_array_mut()
        .ok_or("Missing part catalog")?;
    let mut definitions = HashMap::new();
    for pkg in project["packages"].as_array().into_iter().flatten() {
        let id = pkg["id"].as_str().ok_or("Invalid part definition")?;
        if definitions.insert(id, pkg).is_some() {
            return Err(format!("Duplicate part definition {id}"));
        }
    }
    let mut used = HashSet::new();
    let mut pending = Vec::new();
    let parts = project["scene"]["parts"]
        .as_array()
        .ok_or("Missing scene parts")?;
    for part in parts {
        if part["type"] == "part" {
            pending.push(
                part["packageId"]
                    .as_str()
                    .ok_or("Missing package id")?
                    .to_owned(),
            );
        }
    }
    let mut identities = Vec::new();
    let mut local = Vec::new();
    while let Some(id) = pending.pop() {
        if !used.insert(id.clone()) {
            continue;
        }
        let row = if let Some(pkg) = definitions.get(id.as_str())
            && let Some(row) = bind_package(catalog, pkg, None)?
        {
            local.push(row);
            local.last()
        } else {
            catalog.iter().find(|row| row["id"] == id)
        }
        .ok_or_else(|| format!("The part {id} requires a source binding"))?;
        identities.push(json!({"id":id,"signature":row["signature"]}));
        // Only follow genuine cargo references. "product" can be an unrelated parameter.
        for link in row["geometry"]["links"].as_array().into_iter().flatten() {
            let magazine = &link["magazine"];
            if magazine["startsFull"] == true {
                for part in parts.iter().filter(|p| p["packageId"] == id) {
                    if let Some(key) =
                        rig::magazines::product(magazine, &part["params"], &row["defaults"])
                    {
                        pending.push(key.to_owned());
                    }
                }
            }
        }
        for feed in row["cargo"]["feeds"].as_array().into_iter().flatten() {
            if let Some(product) = feed["spec"]["product"].as_str().filter(|s| !s.is_empty()) {
                pending.push(product.to_owned());
            }
            for part in parts.iter().filter(|p| p["packageId"] == id) {
                if let Some(product) = part["params"]["product"].as_str().filter(|s| !s.is_empty())
                {
                    pending.push(product.to_owned());
                }
            }
        }
        for component in row["declaration"]["components"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if component["kind"] != "spawner" && component["kind"] != "zoneProduct" {
                continue;
            }
            let param = component["productParam"]
                .as_str()
                .ok_or("Missing product parameter")?;
            for part in parts.iter().filter(|p| p["packageId"] == id) {
                if let Some(product) = part["params"]
                    .get(param)
                    .unwrap_or(&row["defaults"][param])
                    .as_str()
                    .filter(|s| !s.is_empty())
                {
                    pending.push(product.to_owned());
                }
            }
        }
    }
    install_packages(catalog, local);
    Ok(Value::Array(identities))
}

pub fn compile_project(catalog: &[u8], project: &Value, hz: u32) -> Result<Value, String> {
    let plan: Value = serde_json::from_slice(catalog).map_err(|_| "No factory catalog")?;
    bind(plan, project, hz)
}

/// A deck saved without a stand stands on the floor, as it does when the editor
/// loads it (core/stand.ts). The declared default suits only one height.
fn fill_missing_stands(plan: &Value, scene: &mut Value) {
    let stands: HashMap<&str, &Value> = plan["binding"]["catalog"]["contact"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["stand"].is_object())
        .filter_map(|row| Some((row["id"].as_str()?, &row["stand"])))
        .collect();
    for part in scene["parts"].as_array_mut().into_iter().flatten() {
        let Some(stand) = part["packageId"].as_str().and_then(|id| stands.get(id)) else {
            continue;
        };
        let Some(param) = stand["param"].as_str() else {
            continue;
        };
        let height = part["position"][1].as_f64().unwrap_or(0.);
        if height <= 0. || part["params"].get(param).is_some() {
            continue;
        }
        if part["params"].is_null() {
            part["params"] = json!({});
        }
        if let Some(params) = part["params"].as_object_mut() {
            let least = stand["min"].as_f64().unwrap_or(f64::NEG_INFINITY);
            params.insert(param.to_owned(), height.max(least).into());
        }
    }
}

fn bind(mut plan: Value, project: &Value, hz: u32) -> Result<Value, String> {
    if plan.is_null() {
        return Err("No factory catalog".into());
    }
    if !(60..=1000).contains(&hz) {
        return Err("Invalid simulation rate".into());
    }
    let packages = packages(&mut plan, project)?;
    let mut scene = project["scene"].clone();
    fill_missing_stands(&plan, &mut scene);
    let scene = &scene;
    let request = json!({"hz":hz, "scene":{"version":scene["version"],"parts":scene["parts"],"packages":packages},"commands":[],"standalone":true});
    let fields = crate::trials::bind_fields(&plan, scene);
    let plc = controller(project, &fields, hz)?;
    let mut result = compile_with_controller(plan, &request, plc)?;
    result["testFields"] = fields;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_numbers_and_utf16_keys_match_the_editor() {
        let mut text = String::new();
        canonical(
            &json!({"\u{e000}": 1e-8, "\u{10000}":[-0.0, 0.000001, 1.0]}),
            &mut text,
        );
        assert_eq!(text, "{\"\u{10000}\":[0,0.000001,1],\"\u{e000}\":1e-8}");
    }

    #[test]
    fn a_deck_without_a_stand_reaches_the_floor() {
        const CATALOG: &[u8] = include_bytes!("../web/catalog.json");
        let part = |id: &str, y: f64, params: Value| json!({"id":id,"type":"part","packageId":id,"position":[0,y,0],"rotationY":0,"params":params});
        let compile = |rows: Vec<Value>, packages: Vec<Value>| {
            let doc = json!({"version":9,"name":"Stand","scene":{"version":4,"parts":rows},"packages":packages});
            compile_project(CATALOG, &doc, 60).unwrap()
        };
        for id in ["oip.belt-conveyor", "oip.roller-conveyor"] {
            let bare = compile(vec![part(id, 0.8, json!({}))], vec![]);
            assert_eq!(
                bare,
                compile(vec![part(id, 0.8, json!({"standHeight":0.8}))], vec![])
            );
        }
        // The legs of a roller bed are placed by the stand.
        let id = "oip.roller-conveyor";
        assert_ne!(
            compile(vec![part(id, 0.8, json!({}))], vec![]),
            compile(vec![part(id, 0.8, json!({"standHeight":2}))], vec![])
        );

        // A project's own part names its stand in its source.
        let mut scene = json!({"parts":[
            part("own", 0.8, json!({})), part("own", 0.05, json!({})), part("own", 0., json!({})),
            part("own", 0.8, json!({"legs":2})), part("other", 0.8, json!({}))
        ]});
        let plan = json!({"binding":{"catalog":{"contact":[
            {"id":"own","stand":{"param":"legs","min":0.1}}, {"id":"other"}
        ]}}});
        fill_missing_stands(&plan, &mut scene);
        let params: Vec<_> = scene["parts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["params"].clone())
            .collect();
        assert_eq!(
            params,
            [
                json!({"legs":0.8}),
                json!({"legs":0.1}),
                json!({}),
                json!({"legs":2}),
                json!({})
            ]
        );
        let source = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../examples/parts/belt-conveyor/behavior.oips"),
        )
        .unwrap();
        let (script, _) = crate::reload::compile(&source).unwrap();
        assert_eq!(script["params"]["standHeight"]["rest"], "surfaceBelow");
    }

    #[test]
    fn source_verification_covers_generated_fields_even_for_a_catalog_hit() {
        for editor in [false, true] {
            let mut pkg =
                json!({"id":"belt","behavior":"oip Belt { passive; }","params":{"speed":1}});
            if editor {
                pkg["format"] = 5.into();
            }
            let signed = signature(&pkg, false).unwrap();
            let rows = [json!({
                "id":"belt","signature":signed,"authored":signature(&pkg, true).unwrap()
            })];
            let expected = Value::String(signed);
            assert!(
                bind_package(&rows, &pkg, Some(&expected))
                    .unwrap()
                    .is_none()
            );
            pkg["params"]["speed"] = 2.into();
            assert_eq!(
                bind_package(&rows, &pkg, Some(&expected)).unwrap_err(),
                "Changed source for belt"
            );
            if !editor {
                assert!(bind_package(&rows, &pkg, None).unwrap().is_none());
            }
        }
    }
}
