//! Parameterized cargo from verified catalog templates.
mod parcel;
pub(crate) mod products;
mod shape;
mod stack;

use super::{Assembly, HashMap, HashSet, PlacementRow, Value, json};
pub(super) use shape::Shape;
pub(super) use stack::configure as configure_unit;

pub(super) fn is_unit(row: &Value) -> bool {
    row["cargo"]["units"][0]["product"]
        .as_str()
        .is_some_and(|product| row["id"] == product)
}

pub(super) fn soft_box(row: &Value, part: &Value) -> Option<parcel::Model> {
    match row["id"].as_str()? {
        "oip.box" => parcel::Model::of(&part["params"]),
        "oip.polybag" => Some(parcel::Model::bag(
            part["params"].get("fill").unwrap_or(&row["defaults"]["fill"]),
        )),
        _ => None,
    }
}

pub(super) fn configure(row: &mut Value, part: &Value) -> Option<()> {
    if row["cargo"]["stock"][0]["spec"]["product"] != row["id"] {
        return None;
    }
    let params = &part["params"];
    if !params
        .as_object()?
        .keys()
        .all(|key| row["defaults"].get(key).is_some())
    {
        return None;
    }
    let mut refs = json!({});
    let soft = soft_box(row, part);
    let spec = &mut row["cargo"]["stock"][0]["spec"];
    let shape = if let Some(model) = soft {
        let shape = Shape::nominal(spec, params, &mut refs)?;
        row["layout"]["bodies"][1] = parcel::body(spec, shape.half, model)?;
        shape
    } else {
        let shape = Shape::bind(spec, params, &mut refs)?;
        let mass = spec["mass"].as_f64()?;
        shape.body(&mut row["layout"]["bodies"][1], mass)?;
        shape
    };
    // A placed box carries its starting marks itself.
    let item = &mut row["cargo"]["stock"][0];
    if let Some(marks) = item["spec"].as_object_mut()?.remove("attributes") {
        item["marks"] = marks;
    }
    row["cargo"]["shapeRefs"] = refs;
    row["layout"]["stock"][0] = json!(shape.half);
    Some(())
}

/// A box spawner supplies dimensions independently of its product settings.
pub(super) fn parcel_feed(row: &mut Value) -> Option<()> {
    let settings = &row["parts"][0]["rig"]["params"];
    let params = json!({
        "length": settings["length"], "width": settings["width"], "height": settings["height"],
        "cargoModel": "softParcel"
    });
    let mut refs = json!({});
    let feed = &mut row["cargo"]["feeds"][0];
    let spec = &mut feed["spec"];
    if spec["product"] != "oip.box" {
        return None;
    }
    let shape = Shape::nominal(spec, &params, &mut refs)?;
    parcel::bind(spec, shape.half, parcel::Model::Carton)?;
    feed["floor"] = (-shape.half[1]).into();
    row["cargo"]["shapeRefs"] = refs;
    Some(())
}

impl Assembly {
    /// A load with filed cargo ignores its course settings. Discover it
    /// before placement, even when its children appear later in the file.
    pub(super) fn index_stock(mut self, scene: &Value, parts: &[PlacementRow<'_>]) -> Option<Self> {
        let mut loads = Vec::new();
        let mut stock = HashSet::new();
        for (part, row) in parts.iter().filter_map(PlacementRow::package) {
            if is_unit(row) {
                loads.push(part["id"].as_str()?);
            } else if row["cargo"]["stock"][0]["spec"]["owned"] == false {
                stock.insert(part["id"].as_str()?);
            }
        }
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        for part in scene["parts"].as_array()? {
            let id = part["id"].as_str()?;
            if matches!(part["type"].as_str(), Some("group" | "annotation")) {
                self.bodies.insert(id.to_owned(), Vec::new());
            }
            if !loads.is_empty()
                && let Some(parent) = part["parent"].as_str()
            {
                children.entry(parent).or_default().push(id);
            }
        }
        for id in loads {
            let mut walk = vec![id];
            let mut seen = HashSet::new();
            let mut members = Vec::new();
            while let Some(node) = walk.pop() {
                if !seen.insert(node) {
                    return None;
                }
                if stock.contains(node) {
                    members.push(node.to_owned());
                }
                if let Some(kids) = children.get(node) {
                    walk.extend(kids.iter().rev());
                }
            }
            if !members.is_empty() {
                self.filed.insert(id.to_owned(), members);
            }
        }
        Some(self)
    }

    /// Filed indices refer to the final stock order. Generated cases have
    /// the load's id too, so only index independently authored products.
    pub(super) fn resolve_filed(&mut self) -> Option<()> {
        if self.filed.is_empty() {
            return Some(());
        }
        let mut indices = HashMap::new();
        for (i, item) in self.cargo["stock"].as_array()?.iter().enumerate() {
            let spec = &item["spec"];
            if spec["owned"] == false {
                indices.insert(spec["partId"].as_str()?.to_owned(), i);
            }
        }
        for unit in self.cargo["units"].as_array_mut()? {
            if let Some(ids) = self.filed.remove(unit["id"].as_str()?) {
                let mut filed = Vec::with_capacity(ids.len());
                for id in ids {
                    filed.push(*indices.get(&id)?);
                }
                unit["filed"] = json!(filed);
            }
        }
        self.filed.is_empty().then_some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const CATALOG: &[u8] = include_bytes!("../../web/catalog.json");

    fn compile(parts: Value) -> Result<Value, String> {
        compile_at(parts, 60)
    }

    fn compile_at(parts: Value, hz: u32) -> Result<Value, String> {
        let version =
            serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"]
                .clone();
        crate::compile_project(
            CATALOG,
            &json!({"scene":{"version":version,"parts":parts},"packages":[]}),
            hz,
        )
    }

    fn part(id: &str, kind: &str, params: Value) -> Value {
        json!({"id":id,"type":"part","position":[0,1,0],"rotationY":0,"packageId":format!("oip.{kind}"),"params":params})
    }

    #[test]
    fn a_placed_box_with_a_code_prints_its_text_and_carries_it_as_a_mark() {
        for (params, text) in [
            (json!({"codeType":"qr","codeText":"A-1"}), Some("A-1")),
            (json!({"codeType":"qr"}), Some("")),
            (json!({"codeType":"none","codeText":"A-1"}), None),
        ] {
            let mut item = part("a", "box", params);
            item["position"] = json!([1, 1.2, 0]);
            let line = json!([part("belt", "belt-conveyor", json!({})), item]);
            let world = crate::World::from_plan(compile(line).unwrap()).unwrap();
            assert_eq!(world.is_guided(), text.is_none());
            let Some(text) = text else { continue };
            let row = &world.cargo.boxes[0];
            assert_eq!(row.printed.as_ref().unwrap().text, text);
            let mark = row.marks.as_ref().and_then(|m| m.get("code"));
            assert_eq!(mark.and_then(Value::as_str).unwrap_or(""), text);
        }
    }

    #[test]
    fn authored_products_share_geometry_and_keep_independent_settings() {
        let version =
            serde_json::from_slice::<Value>(CATALOG).unwrap()["binding"]["scene"]["version"]
                .clone();
        let drum = json!({
            "id":"oip.roll", "name":"Roll", "cargo":{"friction":0.45},
            "geometry":{"kind":"rig","links":[
                {"name":"shell","shape":{"kind":"cylinder","radius":0.3,"height":0.8,
                    "sizeParams":[{"axis":0,"param":"diameter","scale":0.5}] }},
                {"name":"cap","shape":{"kind":"box","size":[1,2,3]},"collision":"none"}
            ],"joints":[]},
            "behavior":"oip Roll { param diameter: number = 0.6; param mass: number = 12; passive; }"
        });
        let tote = json!({
            "id":"oip.crate","name":"Crate","geometry":{"kind":"cargo","cargoKind":"tote"},
            "behavior":"oip Crate { passive; }"
        });
        let mut parts = vec![
            part("a", "roll", json!({"mass":36})),
            part("b", "roll", json!({"diameter":0.5})),
            part(
                "c",
                "crate",
                json!({"size":"400x300x220","color":"#ff8000"}),
            ),
        ];
        parts[1]["position"] = json!([2, 1, 0]);
        parts[1]["rotationX"] = std::f64::consts::FRAC_PI_2.into();
        parts[2]["position"] = json!([4, 1, 0]);
        let mut doc = json!({"scene":{"version":version,"parts":parts},"packages":[drum,tote]});
        let plan = crate::compile_project(CATALOG, &doc, 60).unwrap();
        let stock = &plan["cargo"]["stock"];
        assert_eq!(stock[0]["spec"]["shape"], "oip.roll|c0.3,0.4@0,0,0/0,0,0,1");
        assert_eq!(stock[0]["spec"]["mass"], 36.);
        let b = &stock[1]["spec"];
        assert_eq!(b["partId"], "b");
        assert_eq!(b["mass"], 12.);
        assert_eq!(b["half"], json!([0.25, 0.4, 0.25]));
        assert_eq!(b["sensor"][7], -0.25);
        assert_eq!(b["sensor"][9], 0.);
        assert_eq!(b["pieces"][0]["geometry"][1], 1);
        let c = &stock[2]["spec"];
        assert_eq!(c["caps"], 8);
        assert_eq!(c["half"], json!([0.2, 0.11, 0.15]));
        assert_eq!(c["color"], json!([1., 128. / 255., 0.]));
        assert_eq!(c["pieces"].as_array().unwrap().len(), 6);
        assert_eq!(plan["layout"]["bodies"][3]["pieces"], 6);
        assert_eq!(plan["cargo"]["shapeRefs"].as_object().unwrap().len(), 3);
        doc["packages"][0]["behavior"] =
            "oip Roll { output Running: bool = \"Run\"; write Running = true; }".into();
        assert!(
            crate::compile_project(CATALOG, &doc, 60)
                .unwrap_err()
                .contains("Expected a passive product")
        );
    }

    #[test]
    fn authored_parcel_preserves_the_placed_mesh_and_rigid_hold_shape() {
        use sha2::{Digest, Sha256};

        let mut regular = part("regular", "box", json!({}));
        regular["position"] = json!([-2, 0.4, 0]);
        let params = json!({
            "cargoModel":"softParcel", "length":0.63, "height":0.33, "width":0.42,
            "mass":2.25, "color":"#ff6600"
        });
        let mut parcel = part("parcel", "box", params.clone());
        parcel["position"] = json!([1.75, 0.55, -0.25]);
        parcel["rotationY"] = 0.4.into();
        // Compare captureLayout's body words and SimWorld's vertices after one second.
        for (hz, surface) in [
            (
                60,
                "0a237d2ac6483270fa48c281b14c7272c9bcfd8c8e2dd8f059059055bf77751c",
            ),
            (
                120,
                "40aebdbd817ac0715002ca519b255121c99cc00815bda7c74ff500a4c1fab6fa",
            ),
        ] {
            let plan = compile_at(json!([regular, parcel]), hz).unwrap();
            assert!(plan["layout"]["bodies"][1].get("parcel").is_none());
            let body = &plan["layout"]["bodies"][2];
            assert_eq!(body["pieces"], 0);
            assert_eq!(body["parcel"], json!([130, 256]));
            let words: Vec<u32> = serde_json::from_value(body["words"].clone()).unwrap();
            let digest = Sha256::digest(bytemuck::cast_slice::<_, u8>(&words));
            assert_eq!(
                format!("{digest:x}"),
                "137cb82831b81b23f0dcb299eb7111508924598b467dae3be0b2714d7c4c4d88"
            );
            let row = &plan["cargo"]["stock"][1];
            assert_eq!(row["id"], 2);
            assert_eq!(row["body"], 3);
            let spec = &row["spec"];
            assert_eq!(spec["partId"], "parcel");
            assert_eq!(spec["soft"], true);
            assert_eq!(spec["half"], json!([0.315, 0.165, 0.21]));
            assert_eq!(spec["color"], json!([1., 0.4, 0.]));
            assert_eq!(
                spec["pieces"][0]["geometry"],
                json!([0, 0, 0.315, 0.165, 0.21, 0])
            );
            let key = spec["shape"].as_str().unwrap();
            assert_eq!(plan["cargo"]["shapeRefs"][key]["params"], params);
            let shell: crate::cargo::Shell = serde_json::from_value(spec["shell"].clone()).unwrap();
            assert_eq!(shell.vertices.len(), 390);
            assert_eq!(shell.triangles.len(), 768);
            let mut world = crate::World::from_plan(plan).unwrap();
            assert!(!world.is_guided());
            for _ in 0..hz {
                world.step().unwrap();
            }
            let mut parcels = Vec::new();
            world.for_each_parcel(|id, points| {
                let digest = Sha256::digest(bytemuck::cast_slice::<_, u8>(points));
                parcels.push((id, format!("{digest:x}")));
            });
            assert_eq!(parcels, [(2, surface.to_owned())], "{hz} Hz");
        }
    }

    #[test]
    fn euro_stack_uses_open_pockets_and_distributes_mass() {
        let plan=compile(json!([part("u","unit-load",json!({"size":"1200x800","courses":2,"mass":100,"palletHeight":0.144,"wrapped":true,"loadId":"Batch A"}))])).unwrap();
        let unit = &plan["cargo"]["units"][0];
        assert_eq!(unit["stacked"], json!([0, 1, 2, 3, 4, 5, 6, 7, 8]));
        assert_eq!(unit["marks"], json!({"wrapped":true,"loadId":"Batch A"}));
        let pallet = &plan["cargo"]["stock"][0]["spec"];
        assert_eq!(pallet["sensor"].as_array().unwrap().len(), 130);
        assert_eq!(pallet["pieces"][10]["geometry"][2].as_f64(), Some(0.6));
        assert_eq!(
            plan["cargo"]["stock"][1]["spec"]["mass"].as_f64(),
            Some(10.)
        );
        assert_eq!(plan["layout"]["bodies"].as_array().unwrap().len(), 10);
        let mut world = crate::World::from_plan(plan).unwrap();
        world.step().unwrap();
    }

    #[test]
    fn filed_members_replace_courses_in_depth_first_order() {
        let mut a = part("a", "box", json!({"mass":10}));
        a["parent"] = "g".into();
        let mut b = part("b", "pallet", json!({}));
        b["parent"] = "load".into();
        let plan = compile(json!([a,part("load","unit-load",json!({})),b,
            {"id":"g","type":"group","parent":"load","position":[0,0,0],"rotationY":0}
        ]))
        .unwrap();
        assert_eq!(plan["cargo"]["units"][0]["filed"], json!([1, 0]));
        assert_eq!(plan["cargo"]["units"][0]["stacked"], json!([]));
        assert_eq!(
            plan["cargo"]["stock"][0]["spec"]["shape"],
            r#"oip.box|[["mass",10]]"#
        );
        assert_eq!(plan["layout"]["bodies"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn unsupported_products_do_not_receive_a_rigid_default() {
        for (kind, params) in [
            ("box", json!({"cargoModel":"unknown"})),
            ("box", json!({"cargoModel":"softParcel","mass":0})),
            ("box", json!({"cargoModel":"softParcel","length":-1})),
            ("unit-load", json!({"size":"unlisted"})),
            ("pallet", json!({"size":"invalid"})),
            (
                "box-spawner",
                json!({"randomSize":true,"product":"custom.product"}),
            ),
            (
                "box-spawner",
                json!({"randomSize":true,"productSettings":r#"{"cargoModel":"unknown"}"#}),
            ),
            ("pallet-spawner", json!({"product":"custom.product"})),
        ] {
            let result = compile(json!([
                part("p", "pallet", json!({})),
                part("x", kind, params)
            ]));
            assert!(result.is_err(), "{kind}");
        }
    }
}
