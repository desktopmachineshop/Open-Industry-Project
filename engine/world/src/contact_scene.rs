//! Instantiate verified part definitions in placement order. Local body ids start
//! at two because every source has a ground plane at one. Facet slots and unit
//! members are zero based. Only a complete binding can be loaded as a world.
pub(crate) mod building;
pub(crate) mod conveyor;
mod diagnose;
pub(super) use diagnose::diagnose;
mod edit;
pub(crate) mod feed;
pub(crate) use feed::{added as added_feed_setting, seed as feed_seed};
mod motion;
pub(crate) use motion::{jobs as robot_jobs, pattern as robot_pattern};
mod pose;
mod settings;
mod stations;
pub(crate) use stations::turntable_radius;
mod stock;
pub(crate) use edit::PreparedEdit;
pub use edit::SceneEdits;
pub(crate) use pose::Placement;
pub(super) use pose::beam_direction;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
pub(crate) use stock::products::recipe as product_recipe;

fn shift(v: &mut Value, offset: usize) -> Option<()> {
    *v = (v.as_u64()?.checked_add(offset as u64)?).into();
    Some(())
}

pub(crate) fn magazine_shape(spec: &mut Value, params: &Value, refs: &mut Value) -> Option<()> {
    stock::Shape::bind(spec, params, refs).map(|_| ())
}

/// Authored and sampled cargo use the same canonical key for rendering.
pub(crate) fn shape_ref(product: &str, params: &crate::Tags, refs: &mut crate::Tags) -> String {
    let mut pairs: Vec<_> = params.iter().collect();
    pairs.sort_unstable_by_key(|(key, _)| *key);
    let mut key = format!("{product}|");
    crate::project::canonical(&json!(pairs), &mut key);
    refs.insert(key.clone(), json!({"packageId":product,"params":params}));
    key
}

pub(crate) fn configure(row: &mut Value, part: &Value, filed: bool) -> Option<()> {
    if row.get("productGeometry").is_some() {
        return stock::products::configure(row, part);
    }
    if row["geometry"].is_object() || row.get("draw").is_some() {
        return crate::project::oip::assemble(row, part).ok();
    }
    if motion::accepts(row) {
        return motion::configure(row, part);
    }
    if stations::accepts(row) {
        return stations::configure(row, part);
    }
    if matches!(row["id"].as_str(), Some("oip.box" | "oip.pallet" | "oip.polybag")) {
        return stock::configure(row, part);
    }
    if stock::is_unit(row) {
        return stock::configure_unit(row, part, filed);
    }
    let mut bind = false;
    for (key, value) in part["params"].as_object()? {
        if row["defaults"].get(key) == Some(value) {
            continue;
        }
        // A rig reads the resolved placement parameters again when posing a link.
        if let Some(field) = row["parts"]
            .get_mut(0)
            .and_then(|p| p.get_mut("rig"))
            .and_then(|r| r.get_mut("params"))
            .and_then(|params| params.get_mut(key))
        {
            *field = value.clone();
        }
        bind |= row["device"].is_object();
        if conveyor::field(row, key)
            || row["device"]["fields"]
                .as_array()
                .is_some_and(|names| names.iter().any(|v| v == key))
        {
            continue;
        }
        if let Some(paths) = row["ports"][key].as_array().cloned() {
            let bound = crate::bus::tag(value)?;
            for path in paths {
                *row.pointer_mut(path.as_str()?)? = bound.clone();
            }
            continue;
        }
        if key == "enableComms" && *value == true {
            continue;
        }
        match key.as_str() {
            "product" if row["feedProduct"].is_object() => (),
            "mode"
                if row["parts"][0]["kind"] == "gantry"
                    && matches!(value.as_str(), Some("follow" | "waypoints")) => {}
            "speed" if row["parts"][0]["drive"]["fpm"] == false => {
                row["parts"][0]["drive"]["authored"] = value.as_f64()?.into()
            }
            "accelTime" | "decelTime" if row["parts"][0]["drive"].is_object() => {
                row["parts"][0]["drive"][key] = value.as_f64()?.into()
            }
            "standHeight" if row["parts"][0]["drive"].is_object() && value.is_number() => (),
            "boxesPerMinute" | "palletsPerMinute" if row["cargo"]["feeds"][0].is_object() => {
                let rate = value.as_f64()?;
                let period = if rate == 0. { 0. } else { 60. / rate };
                if rate < 0. || !period.is_finite() {
                    return None;
                }
                row["cargo"]["feeds"][0]["periodSec"] = period.into();
            }
            "conveyorId" if row["cargo"]["feeds"][0].is_object() => {
                row["cargo"]["feeds"][0]["conveyor"] = value.as_str()?.into();
            }
            "normallyClosed" if row["parts"][0]["ops"][0]["kind"] == "presence" => {
                row["parts"][0]["ops"][0]["nc"] = value.as_bool()?.into();
            }
            "maxRange"
                if matches!(
                    row["parts"][0]["ops"][0]["kind"].as_str(),
                    Some("presence" | "distance" | "color")
                ) && row["parts"][0]["beams"][0]["range"].is_number()
                    && value.as_f64().is_some_and(|r| r > 0. && r.is_finite()) =>
            {
                row["parts"][0]["ops"][0]["range"] = value.clone();
                row["parts"][0]["beams"][0]["range"] = value.clone();
            }
            _ => settings::configure(row, part, key, value)?,
        }
    }
    if row["cargo"]["feeds"][0].is_object() {
        feed::configure(row, part)?;
    }
    if bind {
        crate::project::oip::configure_device(row, part).ok()?;
    }
    Some(())
}

#[derive(Default)]
struct Assembly {
    layout: Value,
    parts: Vec<Value>,
    cargo: Value,
    ends: Vec<f64>,
    belts: Vec<Vec<usize>>,
    body_count: usize,
    slots: usize,
    stock: usize,
    filed: HashMap<String, Vec<String>>,
    bodies: HashMap<String, Vec<u32>>,
}

impl Assembly {
    fn new(first: &Value) -> Option<Self> {
        let ground = first["layout"]["bodies"].get(0)?;
        Some(Self {
            layout: json!({"bodies":[ground],"floors":[1],"decks":[],"seams":[],"stock":[],"facets":[]}),
            cargo: json!({"stock":[],"feeds":[],"units":[],"dispensers":[],"wrappers":[],"grips":[],"shapeRefs":{},
                "solids":[],"restitution":first["cargo"]["restitution"],"loadTypes":first["cargo"]["loadTypes"]}),
            ..Self::default()
        })
    }

    fn place(&mut self, recipe: Value, part: &Value) -> Option<()> {
        self.place_part(recipe, part, false, None)
    }

    fn place_part(
        &mut self,
        mut recipe: Value,
        part: &Value,
        skip_stock: bool,
        authored_specs: Option<&mut HashMap<String, Value>>,
    ) -> Option<()> {
        let id = part["id"].as_str()?;
        let pose = Placement::new(part)?;
        let world_guards = conveyor::world_guards(&recipe);
        let world_facets = conveyor::world_facets(&recipe);
        let rig = recipe["geometry"]["kind"] == "rig";
        configure(&mut recipe, part, self.filed.contains_key(id))?;
        if skip_stock {
            let cargo = &mut recipe["cargo"];
            self.cargo["shapeRefs"]
                .as_object_mut()?
                .append(cargo["shapeRefs"].as_object_mut()?);
            if let Some(specs) = authored_specs
                && let Some(item) = cargo["stock"].as_array_mut()?.first_mut()
            {
                item["spec"]["partId"] = id.into();
                specs.insert(id.to_owned(), item["spec"].take());
            }
            self.bodies.insert(id.to_owned(), Vec::new());
            self.belts.push(Vec::new());
            return Some(());
        }
        pose.ends(self.belts.len(), &mut self.ends, &recipe["ends"])?;
        let bodies = recipe["layout"]["bodies"].as_array()?;
        let n = bodies.len().checked_sub(1)?;
        // Authored cargo belongs to the stock registry, outside the editable part group.
        let unit = stock::is_unit(&recipe);
        let stock = recipe["cargo"]["stock"].as_array()?;
        self.bodies.insert(
            id.to_owned(),
            (2..n + 2)
                .filter(|&i| !stock.iter().any(|s| s["body"].as_u64() == Some(i as u64)))
                .map(|i| (i + self.body_count) as u32)
                .collect(),
        );
        for (i, body) in bodies.iter().enumerate().skip(1) {
            let mut copy = body.clone();
            // Drawn guards already use the world poses from the merged runs.
            if unit {
                pose.unit_body(&mut copy, &recipe["poses"][i])?;
            } else if !world_guards || i < 2 {
                pose.body(&mut copy, &recipe["poses"][i], rig)?;
            }
            self.layout["bodies"].as_array_mut()?.push(copy);
        }
        let mut belts = Vec::new();
        let layout = &mut recipe["layout"];
        for mut deck in layout["decks"].take().as_array_mut()?.drain(..) {
            shift(&mut deck[0], self.body_count)?;
            if deck[2].as_u64()? > 0 {
                shift(&mut deck[1], self.slots)?;
            }
            belts.push(deck[0].as_u64()? as usize);
            self.layout["decks"].as_array_mut()?.push(deck);
        }
        self.belts.push(belts);
        let facets = layout["facets"].as_array_mut()?;
        let slot_count = facets.len();
        for mut facet in facets.drain(..) {
            if !world_facets {
                pose.facet(&mut facet)?;
            }
            self.layout["facets"].as_array_mut()?.push(facet);
        }
        self.layout["stock"]
            .as_array_mut()?
            .append(layout["stock"].as_array_mut()?);
        for mut device in recipe["parts"].as_array_mut()?.drain(..) {
            device["id"] = id.into();
            pose.device(&mut device)?;
            for slots in device["slots"].as_array_mut()? {
                for slot in slots.as_array_mut()? {
                    shift(slot, self.slots)?;
                }
            }
            for body in device["bodies"].as_array_mut()? {
                shift(body, self.body_count)?;
            }
            if let Some(cells) = device.get_mut("loadCells") {
                for cell in cells.as_array_mut()? {
                    shift(&mut cell["body"], self.body_count)?;
                }
            }
            if let Some(rig) = device.get_mut("rig") {
                for i in 0..rig["count"].as_u64()? as usize {
                    shift(rig["packet"].get_mut(6 + i * 4)?, self.body_count)?;
                }
                for copy in rig["copies"].as_array_mut()? {
                    shift(&mut copy["id"], self.body_count)?;
                }
                for owner in rig
                    .get_mut("rows")
                    .and_then(Value::as_array_mut)
                    .into_iter()
                    .flatten()
                {
                    for belt in owner
                        .get_mut("belts")
                        .and_then(Value::as_array_mut)
                        .into_iter()
                        .flatten()
                    {
                        shift(&mut belt[0], self.body_count)?;
                        shift(&mut belt[1], self.slots)?;
                    }
                }
            }
            self.parts.push(device);
        }
        let cargo = &mut recipe["cargo"];
        self.cargo["shapeRefs"]
            .as_object_mut()?
            .append(cargo["shapeRefs"].as_object_mut()?);
        for mut solid in cargo["solids"].as_array_mut()?.drain(..) {
            if solid[0] == 1 {
                continue;
            }
            shift(&mut solid[0], self.body_count)?;
            let label = solid[1].as_str()?;
            solid[1] = format!("{}{}", id, label.strip_prefix("unit")?).into();
            self.cargo["solids"].as_array_mut()?.push(solid);
        }
        for kind in ["feeds", "dispensers", "wrappers", "grips", "units"] {
            for mut binding in cargo[kind].as_array_mut()?.drain(..) {
                binding["id"] = id.into();
                match kind {
                    "feeds" | "dispensers" => pose.device(&mut binding)?,
                    "wrappers" => binding["height"] = part["position"][1].clone(),
                    "units" => {
                        for key in ["filed", "stacked"] {
                            for index in binding[key].as_array_mut()? {
                                shift(index, self.stock)?;
                            }
                        }
                    }
                    _ => (),
                }
                self.cargo[kind].as_array_mut()?.push(binding);
            }
        }
        if let Some(changes) = cargo["changes"].as_array_mut() {
            for mut change in changes.drain(..) {
                change["id"] = id.into();
                let list = &mut self.cargo["changes"];
                if list.is_null() {
                    *list = json!([]);
                }
                list.as_array_mut()?.push(change);
            }
        }
        let stock = cargo["stock"].as_array_mut()?;
        let stock_count = stock.len();
        for mut item in stock.drain(..) {
            shift(&mut item["id"], self.stock)?;
            shift(&mut item["body"], self.body_count)?;
            if item["anchor"] != 0 {
                shift(&mut item["anchor"], self.stock)?;
            }
            item["spec"]["partId"] = id.into();
            self.cargo["stock"].as_array_mut()?.push(item);
        }
        self.body_count += n;
        self.slots += slot_count;
        self.stock += stock_count;
        Some(())
    }

    fn finish_seams(&mut self) -> Option<()> {
        self.resolve_filed()?;
        self.cargo["solids"]
            .as_array_mut()?
            .push(json!([1, "floor"]));
        if !self.ends.is_empty() {
            for pair in oip_guided_layout::host::seams(&self.ends)
                .as_chunks::<2>()
                .0
            {
                for a in self.belts.get(pair[0] as usize)? {
                    for b in self.belts.get(pair[1] as usize)? {
                        self.layout["seams"].as_array_mut()?.push(json!([a, b]));
                    }
                }
            }
        }
        Some(())
    }

    fn finish(mut self, hz: u32) -> Option<Value> {
        self.finish_seams()?;
        Some(
            json!({"version":1,"hz":hz,"plc":null,"parts":self.parts,"cargo":self.cargo,"layout":self.layout,"bodyMap":self.bodies}),
        )
    }
}

enum PlacementRow<'a> {
    Building(&'a Value),
    Package(&'a Value, &'a Value),
}

impl<'a> PlacementRow<'a> {
    fn package(&self) -> Option<(&'a Value, &'a Value)> {
        match self {
            Self::Building(_) => None,
            Self::Package(part, row) => Some((part, row)),
        }
    }
}

// Preserve placement order even when a shell separates two stock devices.
fn placements<'a>(scene: &'a Value, templates: &'a [Value]) -> Option<Vec<PlacementRow<'a>>> {
    let mut catalog = HashMap::new();
    for pkg in scene["packages"].as_array()? {
        let key = pkg["id"].as_str()?;
        let recipe = templates.iter().find(|row| {
            row["id"] == key && row["signature"].is_string() && row["signature"] == pkg["signature"]
        })?;
        if catalog.insert(key, recipe).is_some() {
            return None;
        }
    }
    let mut ids = HashSet::new();
    let mut parts = Vec::new();
    for part in scene["parts"].as_array()? {
        if !ids.insert(part["id"].as_str()?) {
            return None;
        }
        parts.push(match part["type"].as_str()? {
            "annotation" | "group" => continue,
            "building" => PlacementRow::Building(part),
            "part" => {
                let recipe = *catalog.get(part["packageId"].as_str()?)?;
                if recipe.get("products").is_some() {
                    // An override of a stock package must never use its former shape.
                    for link in recipe["geometry"]["links"].as_array().into_iter().flatten() {
                        let mag = &link["magazine"];
                        if mag["startsFull"] == true {
                            let key = crate::project::rig::magazines::product(
                                mag,
                                &part["params"],
                                &recipe["defaults"],
                            )?;
                            if catalog.get(key)?["signature"]
                                != recipe["products"][key]["signature"]
                            {
                                return None;
                            }
                        }
                    }
                }
                PlacementRow::Package(part, recipe)
            }
            _ => return None,
        });
    }
    Some(parts)
}

/// The scene's own copy of a package, by the identity it was saved with.
fn package_row<'a>(scene: &Value, templates: &'a [Value], id: &str) -> Option<&'a Value> {
    let pkg = scene["packages"]
        .as_array()?
        .iter()
        .find(|p| p["id"] == id)?;
    templates
        .iter()
        .find(|row| row["id"] == id && row["signature"] == pkg["signature"])
}

pub(crate) fn compile_for_transfer(
    catalog_bytes: &[u8],
    scene: &Value,
    hz: u32,
    skip_stock: &HashSet<String>,
) -> Option<(Value, HashMap<String, Value>)> {
    let mut plan: Value = serde_json::from_slice(catalog_bytes).ok()?;
    crate::project::bind_sources(&mut plan, scene).ok()?;
    let binding = &plan["binding"];
    if binding["scene"]["version"] != scene["version"] {
        return None;
    }
    transfer_layout(
        binding["catalog"]["contact"].as_array()?,
        scene,
        hz,
        skip_stock,
    )
}

pub(crate) fn transfer_layout(
    templates: &[Value],
    scene: &Value,
    hz: u32,
    skip_stock: &HashSet<String>,
) -> Option<(Value, HashMap<String, Value>)> {
    if !(60..=1000).contains(&hz) {
        return None;
    }
    let parts = placements(scene, templates)?;
    let mut assembly = Assembly::new(templates.first()?)?.index_stock(scene, &parts)?;
    let cuts =
        crate::project::rig::structure::resolve(parts.iter().filter_map(PlacementRow::package))?;
    let mut authored_specs = HashMap::new();
    let beds = conveyor::resolve(parts.iter().filter_map(PlacementRow::package))?;
    for placement in parts {
        match placement {
            PlacementRow::Building(part) => assembly.place_building(part)?,
            PlacementRow::Package(part, row) => {
                let id = part["id"].as_str()?;
                let row = cuts.get(id).unwrap_or(row);
                let skip = skip_stock.contains(id);
                let mut recipe = conveyor::recipe(row, part, &beds)?;
                feed::attach_product(&mut recipe, part, |id| package_row(scene, templates, id))?;
                assembly.place_part(recipe, part, skip, Some(&mut authored_specs))?;
            }
        }
    }
    Some((assembly.finish(hz)?, authored_specs))
}

pub(super) fn compile(plan: &Value, request: &Value) -> Option<Value> {
    compile_with_beds(plan, request, None)
}

pub(crate) fn tilted(part: &Value) -> bool {
    ["rotationX", "rotationZ"]
        .iter()
        .any(|k| !part[*k].is_null() && part[*k].as_f64() != Some(0.))
}

pub(crate) fn product_needs_contact(row: &Value, part: &Value) -> bool {
    stock::soft_box(row, part).is_some()
        || row["id"] == "oip.box" && !crate::cargo::printed::chosen(&part["params"]).is_empty()
        || feed::variable(row, part)
}

/// The guided compiler passes its resolved beds only when the lane solver
/// explicitly declined the layout. Reuse its cuts and ownership decisions.
pub(super) fn compile_with_beds(
    plan: &Value,
    request: &Value,
    beds: Option<&HashMap<&str, conveyor::Bed>>,
) -> Option<Value> {
    let scene = &request["scene"];
    let binding = &plan["binding"];
    if binding["scene"]["version"] != scene["version"] {
        return None;
    }
    let templates = binding["catalog"]["contact"].as_array()?;
    let parts = placements(scene, templates)?;
    // Editors can supply a contact-only catalog without any lane recipes.
    let shell_only = parts
        .iter()
        .all(|row| matches!(row, PlacementRow::Building(_)));
    let needs_contact = beds.is_some()
        || shell_only
        || parts
            .iter()
            .filter_map(PlacementRow::package)
            .any(|(part, row)| {
                row["mayGuide"] == false
                    || tilted(part)
                    || conveyor::skewed(row, part)
                    || settings::retro(row, part)
                    || settings::marked_sensor(row, part)
                    || product_needs_contact(row, part)
            });
    // An unsupported lane binding still needs the shared planner to select
    // physics. Changing solvers here would also change the recording format.
    if !needs_contact {
        return None;
    }
    let mut assembly = Assembly::new(templates.first()?)?.index_stock(scene, &parts)?;
    let cuts =
        crate::project::rig::structure::resolve(parts.iter().filter_map(PlacementRow::package))?;
    let computed;
    let beds = if let Some(beds) = beds {
        beds
    } else {
        computed = conveyor::resolve(parts.iter().filter_map(PlacementRow::package))?;
        &computed
    };
    for placement in parts {
        match placement {
            PlacementRow::Building(part) => assembly.place_building(part)?,
            PlacementRow::Package(part, row) => {
                let row = cuts.get(part["id"].as_str()?).unwrap_or(row);
                let mut recipe = conveyor::recipe(row, part, beds)?;
                feed::attach_product(&mut recipe, part, |id| package_row(scene, templates, id))?;
                assembly.place(recipe, part)?
            }
        }
    }
    assembly.finish(u32::try_from(request["hz"].as_u64()?).ok()?)
}
