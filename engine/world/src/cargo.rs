//! A logical product keeps its own sensor row when several products are
//! wrapped into one rigid body. Grips and the solver operate on whole bodies.
use crate::{
    Frame, Tags,
    bus::{Bus, Input, Signal},
    put, read, scratch,
};
use oip_cargo_geometry::host::{self as geo, Group, Session};
use oip_contact::bridge as physics;
use serde::Deserialize;
use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use std::{borrow::Cow, collections::HashMap, sync::Arc};

/// The attribute a box shows by itself when no code is chosen for it.
const LABEL_MARK: &str = "code";

mod grips;
pub(crate) use grips::GripPort;
mod holds;
mod parcels;
use parcels::Parcels;
pub(crate) mod loads;
pub(crate) mod printed;
use printed::{Code, Printed};
#[cfg(test)]
mod tests;
mod variant_feed;
mod weighing;

#[derive(Clone, Deserialize)]
struct Piece {
    pose: [f64; 7],
    geometry: Vec<f32>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
pub(crate) struct Shell {
    pub(crate) layer: f32,
    pub(crate) radius: f32,
    pub(crate) vertices: Vec<f32>,
    pub(crate) triangles: Vec<u32>,
    /// Set for a polybag. The solver builds its mesh from the half size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) fill: Option<f64>,
}

impl Shell {
    pub(crate) fn words(
        &self,
        half: [f64; 3],
        pose: [f32; 7],
        velocity: [f32; 6],
        mass: f32,
        friction: f32,
    ) -> Vec<f32> {
        let mut data = Vec::with_capacity(17 + self.vertices.len() + self.triangles.len());
        data.extend(pose);
        data.extend(velocity);
        data.extend([mass, friction, self.layer, self.radius]);
        if let Some(fill) = self.fill {
            data.extend(half.map(|n| n as f32));
            data.push(fill as f32);
        }
        data.extend(&self.vertices);
        data.extend(self.triangles.iter().map(|&n| n as f32));
        data
    }

    fn create(
        &self,
        world: usize,
        pose: [f32; 7],
        velocity: [f32; 6],
        spec: &Spec,
        half: [f64; 3],
    ) -> u32 {
        let mut data = self.words(half, pose, velocity, spec.mass as f32, spec.friction as f32);
        if spec.sampled_box {
            Self::resize_box(&mut data, half);
        }
        scratch(world, &data);
        if self.fill.is_some() {
            return physics::add_bag(world);
        }
        physics::add_parcel(world, self.vertices.len() / 3, self.triangles.len() / 3)
    }
}

#[derive(Clone, Deserialize)]
pub(super) struct Spec {
    #[serde(skip)]
    pub(super) origin: Option<String>,
    #[serde(skip)]
    pub(super) sampled_box: bool,
    #[serde(default)]
    pub(super) soft: bool,
    shell: Option<Shell>,
    pub(super) product: String,
    #[serde(default)]
    color: Option<[f64; 3]>,
    #[serde(default, rename = "partId")]
    pub(super) part_id: Option<String>,
    #[serde(default)]
    pub(super) owned: bool,
    #[serde(default)]
    pub(super) shape: Option<String>,
    #[serde(skip)]
    pub(super) placement_ref: Option<Box<Value>>,
    /// The marks a new item of a project's product starts with.
    #[serde(default)]
    attributes: Option<Box<Tags>>,
    #[serde(default)]
    code: Option<Box<Code>>,
    half: [f64; 3],
    pub(super) kind: u32,
    pub(super) caps: u32,
    mass: f64,
    friction: f64,
    pieces: Vec<Piece>,
    sensor: Vec<f64>,
}

impl Spec {
    /// The item's own bounds about its origin. A custom body need not be centred there.
    fn bounds(&self, half: [f64; 3]) -> geo::Bounds {
        if self.kind != 3 || self.sensor.is_empty() {
            return geo::Bounds {
                lo: half.map(|h| -h),
                hi: half,
            };
        }
        let mut data = self.sensor.clone();
        for piece in data.as_chunks_mut::<10>().0 {
            // A cylinder stores its negative radius and half height.
            if piece[7] < 0. {
                piece[7] = -piece[7];
                piece[9] = piece[7];
            }
        }
        geo::piece_extents(&data)
    }
}

#[derive(Deserialize)]
struct Stock {
    marks: Option<Tags>,
    id: u32,
    body: u32,
    anchor: u32,
    local: Option<[f64; 7]>,
    spec: Spec,
}

impl Stock {
    fn product(self) -> Product {
        let mut item = Product::loose(self.id, self.body, Arc::new(self.spec));
        item.anchor = self.anchor;
        item.marks = self.marks.filter(|m| !m.is_empty()).map(Arc::new);
        item.print();
        item.local = self.local.map(|p| geo::Pose::read(&p));
        item
    }
}

/// A single passive placement, resolved with the same recipe used at startup.
pub(super) struct Placement {
    stock: Stock,
    body: crate::layout::Body,
}

impl Placement {
    pub(super) fn prepare(layout: &Value, cargo: &Value) -> Option<Self> {
        let mut stock = Stock::deserialize(&cargo["stock"][0]).ok()?;
        if stock.id != 1
            || stock.body != 2
            || stock.anchor != 0
            || stock.local.is_some()
            || stock.spec.owned
            || stock.spec.part_id.is_none()
        {
            return None;
        }
        let body = crate::layout::Body::deserialize(&layout["bodies"][1]).ok()?;
        body.validate().ok()?;
        let key = stock.spec.shape.as_ref()?;
        let shape = cargo["shapeRefs"].get(key)?;
        stock.spec.placement_ref = Some(Box::new(shape.clone()));
        Some(Self { stock, body })
    }

    pub(super) fn validate_batch(placements: &[Self]) -> bool {
        if placements.is_empty() {
            return true;
        }
        // Mass properties and parcel meshes can fail inside the solver. Check all
        // of them before removing an old body or consuming any IDs in the run.
        let probe = crate::layout::Contact(physics::create_world(false, placements.len()));
        placements.iter().all(|p| p.body.create(probe.0) != 0)
    }
}

#[derive(Clone, Deserialize)]
pub(super) struct Source {
    id: String,
    pos: [f64; 3],
    fwd: [f64; 3],
    #[serde(deserialize_with = "shared_spec")]
    spec: Arc<Spec>,
    #[serde(default)]
    batch: Option<Box<variant_feed::Batch>>,
}

fn shared_spec<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Arc<Spec>, D::Error> {
    Spec::deserialize(d).map(Arc::new)
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Feed {
    #[serde(flatten)]
    source: Source,
    variation: Option<Box<variant_feed::Variation>>,
    run: String,
    count: String,
    #[serde(default)]
    conveyor: String,
    /// A pallet spawner can release another product. Absent, the product decides.
    #[serde(default)]
    pallet: Option<bool>,
    #[serde(skip)]
    conveyor_row: Option<usize>,
    #[serde(skip)]
    blocked: bool,
    #[serde(skip)]
    command: Input,
    #[serde(skip)]
    output: usize,
    #[serde(skip)]
    used: bool,
    disabled: bool,
    rearm: bool,
    keep_spacing: bool,
    period_sec: f64,
    floor: f64,
    yaw: f64,
    offset: [f64; 3],
    #[serde(skip)]
    clock: [f64; 4],
}

#[derive(Deserialize)]
struct Config {
    #[serde(default, rename = "shapeRefs")]
    shape_refs: Tags,
    #[serde(default)]
    solids: Vec<(u32, String)>,
    #[serde(default, rename = "loadTypes")]
    load_types: HashMap<String, String>,
    #[serde(default)]
    wrappers: Vec<loads::Wrapper>,
    restitution: f32,
    stock: Vec<Stock>,
    units: Vec<loads::Unit>,
    feeds: Vec<Feed>,
    dispensers: Vec<Source>,
    #[serde(default)]
    changes: Vec<Change>,
    grips: Vec<grips::Grip>,
}

#[repr(u8)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Holder {
    Loose = 0,
    Pin = 1,
    Pilot = 2,
    Grip = 3,
}

/// The product a part turns cargo into.
#[derive(Clone, Deserialize)]
struct Change {
    id: String,
    #[serde(deserialize_with = "shared_spec")]
    spec: Arc<Spec>,
}

struct Release {
    yaw: f64,
    /// A rotation applied before the heading. The lowest corner then stands at the point.
    tumble: Option<geo::Q>,
    /// The point is the item's centre however it is turned.
    centred: bool,
    floor: f64,
    half: [f64; 3],
    color: [f64; 3],
    marks: Option<Arc<Tags>>,
}

#[derive(Clone)]
pub struct Product {
    pub id: u32,
    pub body: u32,
    pub anchor: u32,
    pub half: [f64; 3],
    pub pose: [f32; 7],
    color: [f64; 3],
    pub(super) holder: Holder,
    pub(super) born_step: u64,
    pub(super) grip_slot: usize,
    local: Option<geo::Pose>,
    pub(super) spec: Arc<Spec>,
    pub(super) load: Option<String>,
    pub(super) unit_id: Option<String>,
    pub(super) marks: Option<Arc<Tags>>,
    pub(super) printed: Option<Arc<Printed>>,
}

type FallenProduct = (u32, [f32; 3], Option<String>, String);

impl Product {
    fn loose(id: u32, body: u32, spec: Arc<Spec>) -> Self {
        Self {
            id,
            body,
            anchor: 0,
            half: spec.half,
            color: spec.color.unwrap_or([1.; 3]),
            pose: [0.; 7],
            holder: Holder::Loose,
            born_step: 0,
            grip_slot: 0,
            local: None,
            load: None,
            unit_id: None,
            marks: None,
            printed: None,
            spec,
        }
    }

    /// Print the code with the marks the item starts with.
    fn print(&mut self) {
        self.printed = Printed::new(&self.spec, self.half, self.marks.as_deref());
    }

    pub(super) fn color(&self) -> [f64; 3] {
        self.color
    }

    fn mark(&mut self, name: &str) {
        self.set_mark(name, &Value::Bool(true));
    }

    /// True when the mark changed.
    fn set_mark(&mut self, name: &str, value: &Value) -> bool {
        let marks = self.marks.get_or_insert_with(Default::default);
        let changed = marks.get(name) != Some(value);
        if changed {
            Arc::make_mut(marks).insert(name.to_owned(), value.clone());
        }
        changed
    }

    /// The attribute a box shows by itself, as a QR code on its top. A box
    /// whose settings ask for a code has that one instead.
    pub(super) fn label(&self) -> Option<Cow<'_, str>> {
        if self.spec.kind != 0 || self.spec.soft || self.spec.code.is_some() {
            return None;
        }
        match self.marks.as_ref()?.get(LABEL_MARK)? {
            Value::String(s) if !s.trim().is_empty() => Some(s.as_str().into()),
            Value::Number(n) => Some(
                ryu_js::Buffer::new()
                    .format(n.as_f64()?)
                    .to_owned()
                    .into(),
            ),
            _ => None,
        }
    }

    /// The code a head can see on this item.
    pub(super) fn code(&self) -> Option<Arc<Printed>> {
        let own = || Printed::attribute(LABEL_MARK, self.label()?, self.half).into();
        self.printed.clone().or_else(own)
    }

    fn row(&self, row: usize, d: &mut Vec<f64>) {
        d.extend(self.pose.map(f64::from));
        d.extend(self.half);
        d.push(row as f64);
    }
}

#[derive(Clone, Copy)]
pub(super) struct Completions {
    pub hz: f64,
    pub count: u64,
    pub seconds: f64,
}

#[derive(Clone, Default)]
pub struct Cargo {
    pub boxes: Vec<Product>,
    pub(super) completions: Option<Completions>,
    pub(super) step_count: u64,
    pub(super) grip_revision: u64,
    holds: holds::Holds,
    pub(super) dressings: Vec<loads::Dressing>,
    wrappers: HashMap<String, loads::Wrapper>,
    pub(super) shape_refs: Tags,
    pub(super) solids: HashMap<u32, String>,
    pub(super) spawned: Vec<(u32, u32, [f32; 7], u32, String, String)>,
    load_types: HashMap<String, String>,
    world: usize,
    geometry: Session,
    restitution: f32,
    feeds: Vec<Feed>,
    feed_rows: HashMap<String, usize>,
    dispensers: HashMap<String, Source>,
    changes: HashMap<String, Change>,
    hands: grips::Hands,
    units: Vec<loads::Unit>,
    layout_changed: bool,
    parcels: Parcels,
    pub layout_revision: u64,
    pub(super) sample_revision: u64,
    changed: i32,
    last_cull: u64,
}

impl Cargo {
    pub(crate) fn set_world(&mut self, world: usize) {
        self.world = world;
    }

    pub(crate) fn has_part_binding(&self, id: &str) -> bool {
        self.feed_rows.contains_key(id)
            || self.dispensers.contains_key(id)
            || self.changes.contains_key(id)
            || self.wrappers.contains_key(id)
            || self.hands.has_part(id)
            || self.units.iter().any(|u| u.id.as_deref() == Some(id))
            || self
                .boxes
                .iter()
                .any(|b| b.unit_id.as_deref() == Some(id) || b.spec.part_id.as_deref() == Some(id))
    }

    pub(crate) fn mass(&self, row: usize) -> Option<f64> {
        let item = self.boxes.get(row)?;
        (item.anchor == 0
            && item.holder == Holder::Loose
            && !self.parcels.active(item)
            && physics::change(self.world, item.body, 12, 0.))
        .then_some(item.spec.mass)
    }

    pub(crate) fn set_mass(&mut self, row: usize, kg: f64) -> Result<(), String> {
        if !(0.01..=2000.).contains(&kg) || self.mass(row).is_none() {
            return Err("Mass requires a loose rigid product and 0.01 to 2000 kg".into());
        }
        let item = &mut self.boxes[row];
        if item.spec.mass != kg {
            if !physics::change(self.world, item.body, 11, kg as f32) {
                return Err("Cannot update product mass".into());
            }
            Arc::make_mut(&mut item.spec).mass = kg;
        }
        Ok(())
    }

    pub fn new(world: usize, config: &Value) -> Result<Self, String> {
        let mut c = Config::deserialize(config).map_err(|e| format!("Cargo configuration: {e}"))?;
        for feed in &mut c.feeds {
            feed.bind_variation()?;
        }
        let mut parcels = Parcels::default();
        let mut boxes = Vec::with_capacity(c.stock.len());
        for b in c.stock {
            if physics::cargo_row(world, b.id) != boxes.len() as i32 {
                return Err(format!("Invalid initial cargo row for {}", b.id));
            }
            let item = b.product();
            parcels.add(&item);
            boxes.push(item);
        }
        let mut cargo = Self {
            world,
            boxes,
            step_count: 0,
            grip_revision: 0,
            holds: Default::default(),
            dressings: Vec::new(),
            wrappers: c.wrappers.into_iter().map(|w| (w.id.clone(), w)).collect(),
            shape_refs: c.shape_refs,
            solids: c.solids.into_iter().collect(),
            spawned: Vec::new(),
            completions: None,
            load_types: c.load_types,
            restitution: c.restitution,
            layout_changed: true,
            parcels,
            layout_revision: 0,
            sample_revision: 0,
            changed: -1,
            last_cull: 0,
            geometry: Session::default(),
            feed_rows: c
                .feeds
                .iter()
                .enumerate()
                .map(|(i, f)| (f.source.id.clone(), i))
                .collect(),
            feeds: c
                .feeds
                .into_iter()
                .map(|mut f| {
                    Arc::make_mut(&mut f.source.spec).origin = Some(f.source.id.clone());
                    f
                })
                .collect(),
            dispensers: c
                .dispensers
                .into_iter()
                .map(|mut s| {
                    Arc::make_mut(&mut s.spec).origin = Some(s.id.clone());
                    if let Some(batch) = &mut s.batch {
                        batch.bind(&s.spec.half);
                    }
                    (s.id.clone(), s)
                })
                .collect(),
            changes: c
                .changes
                .into_iter()
                .map(|mut change| {
                    Arc::make_mut(&mut change.spec).origin = Some(change.id.clone());
                    (change.id.clone(), change)
                })
                .collect(),
            hands: grips::Hands::new(c.grips),
            units: c.units,
        };
        cargo.sample()?;
        Ok(cargo)
    }

    pub(super) fn scan(&mut self, row: usize) {
        self.mark_hit(row, "scanned", Value::Bool(true));
    }

    pub(super) fn mark_hit(&mut self, row: usize, key: &str, value: Value) {
        let anchor = self.boxes[row].anchor;
        let mut changed = false;
        if anchor == 0 {
            changed = self.boxes[row].set_mark(key, &value);
        } else {
            // A joined load shares marks. Do not overwrite an incompatible
            // attribute on a piece hidden behind the one the beam saw.
            if self.boxes.iter().any(|item| {
                item.anchor == anchor
                    && item
                        .marks
                        .as_ref()
                        .and_then(|m| m.get(key))
                        .is_some_and(|old| {
                            old.is_number() != value.is_number()
                                || old.is_boolean() != value.is_boolean()
                        })
            }) {
                return;
            }
            for item in &mut self.boxes {
                if item.anchor == anchor {
                    changed |= item.set_mark(key, &value);
                }
            }
        }
        // The labels are published with the layout.
        if changed && key == LABEL_MARK {
            self.layout_revision += 1;
        }
    }

    /// Rebuild the motion row bindings only on births, removals and joins.
    pub fn sample(&mut self) -> Result<(), String> {
        physics::with_buffers(self.world, |b| {
            let factory = b.factory;
            if self.layout_changed {
                self.layout_revision += 1;
                factory.track(self.boxes.iter().map(|p| p.body));
                let rows = self
                    .boxes
                    .iter()
                    .enumerate()
                    .filter_map(|(i, p)| p.local.map(|_| i));
                let locals = self.boxes.iter().filter_map(|p| p.local);
                for (out, pose) in factory.attachments(rows).iter_mut().zip(locals) {
                    out.p = pose.p;
                    out.q = pose.q;
                }
            }
            let count = factory.sample()?;
            self.sample_revision += 1;
            // The solver keeps one ordered change list for the packed poses.
            // A dense pass can read both tables sequentially.
            if self.layout_changed || count * 2 > self.boxes.len() {
                self.changed = -1;
                self.layout_changed = false;
                for (item, pose) in self.boxes.iter_mut().zip(factory.packed()) {
                    item.pose = *pose;
                }
            } else {
                self.changed = count as i32;
                for &row in &factory.changes()[..count] {
                    self.boxes[row as usize].pose = factory.packed()[row as usize];
                }
            }
            Some(())
        })
        .flatten()
        .ok_or_else(|| "Invalid cargo motion binding".to_owned())
    }

    /// A paused edit can take extra samples. Only the preceding sample
    /// can use the solver's current list. The bridge uses -1 for a full pass.
    pub(super) fn changed_since(&self, sample: u64) -> i32 {
        if self.sample_revision == sample {
            0
        } else if self.sample_revision == sample + 1 {
            self.changed
        } else {
            -1
        }
    }

    pub(super) fn parcel_ids(&self) -> &HashMap<u32, u32> {
        self.parcels.ids()
    }

    /// Sensor rows name optional piece tables following the half extents.
    pub fn geometry(&self) -> Vec<f64> {
        let mut data = vec![0.; self.boxes.len() * 4];
        for (row, item) in self.boxes.iter().enumerate() {
            data[row * 4..row * 4 + 3].copy_from_slice(&item.half);
            if self.parcels.active(item) {
                data[row * 4 + 3] = -1. - f64::from(item.body);
                continue;
            }
            let pieces = &item.spec.sensor;
            if !pieces.is_empty() {
                data[row * 4 + 3] = data.len() as f64;
                data.push((pieces.len() / 10) as f64);
                data.extend(pieces);
            }
        }
        data
    }

    pub fn cull(&mut self) -> Result<Vec<FallenProduct>, String> {
        self.clear_webs();
        if !self.units.is_empty() {
            self.seed()?;
        }
        let changed = self.changed_since(self.last_cull);
        self.last_cull = self.sample_revision;
        if changed == 0 {
            return Ok(Vec::new());
        }
        let n = physics::cargo_fallen(self.world, -5., changed);
        if n == 0 {
            return Ok(Vec::new());
        }
        let indices: Vec<usize> = read(self.world, n)
            .into_iter()
            .map(|v| v.to_bits() as usize)
            .collect();
        let lost = indices
            .iter()
            .filter_map(|&row| self.boxes.get(row))
            .map(|b| {
                (
                    b.id,
                    [b.pose[0], b.pose[1], b.pose[2]],
                    b.spec.part_id.clone(),
                    b.spec.product.clone(),
                )
            })
            .collect();
        self.remove_indices(indices)?;
        Ok(lost)
    }

    pub(super) fn remove_rows(&mut self, indices: &[usize]) -> Result<(), String> {
        let mut rows = indices.to_vec();
        rows.sort_unstable_by(|a, b| b.cmp(a));
        rows.dedup();
        if rows.first().is_some_and(|&row| row >= self.boxes.len()) {
            return Err("Invalid removal row".into());
        }
        // Only a sink completes a product. Culls and disassembly bypass this path.
        if let Some(tally) = &mut self.completions {
            let now = self.step_count as f64 / tally.hz;
            for &row in &rows {
                tally.count += 1;
                tally.seconds += now - self.boxes[row].born_step as f64 / tally.hz;
            }
        }
        self.remove_indices(rows)
    }

    pub(super) fn pending_units(&self) -> bool {
        !self.units.is_empty()
    }

    /// A user deletion does not count as a completed product. Keep creation
    /// order so a replacement reuses the same solver slots on both hosts.
    pub(super) fn remove_placed(&mut self, rows: &[usize]) -> Result<(), String> {
        self.remove_indices(rows.iter().enumerate().map(|(offset, row)| row - offset))
    }

    pub(super) fn add_placed(&mut self, placement: Placement, step: u64) -> Result<u32, String> {
        let Placement { mut stock, body } = placement;
        stock.body = body.create(self.world);
        if stock.body == 0 {
            return Err("Cannot allocate edited product".into());
        }
        let [hx, hy, hz] = stock.spec.half;
        stock.id = physics::cargo_add(self.world, hx, hy, hz);
        if stock.id == 0 {
            physics::remove_body(self.world, stock.body);
            return Err("Cargo id limit reached".into());
        }
        let mut item = stock.product();
        let body = item.body;
        item.born_step = step;
        self.parcels.add(&item);
        self.boxes.push(item);
        self.layout_changed = true;
        Ok(body)
    }

    fn remove_indices(&mut self, rows: impl IntoIterator<Item = usize>) -> Result<(), String> {
        for row in rows {
            let anchor = self.boxes[row].anchor;
            if anchor != 0 {
                self.split(anchor)?;
            }
            self.forget_grip(row);
            let item = self.boxes.remove(row);
            self.holds.forget(item.id);
            self.parcels.remove(&item);
            self.dressings.retain(|d| d.anchor != item.id);
            match physics::cargo_remove(self.world, row, item.id) {
                0 => return Err(format!("Invalid removed cargo row {row}")),
                1 => {
                    physics::remove_body(self.world, item.body);
                }
                _ => {}
            }
            self.layout_changed = true;
        }
        if self.layout_changed {
            self.sample()?;
        }
        Ok(())
    }

    pub(super) fn bind_feeds(&mut self, bus: &mut Bus, driven: &Tags, parts: &[crate::Part]) {
        if self.feeds.is_empty() {
            return;
        }
        let drives: HashMap<_, _> = parts
            .iter()
            .enumerate()
            .filter(|(_, p)| p.drive.is_some())
            .map(|(i, p)| (p.id.as_str(), i))
            .collect();
        for feed in &mut self.feeds {
            feed.command = Input::bind(bus, driven, &feed.run);
            feed.output = bus.sensor(&feed.count);
            feed.conveyor_row = drives.get(feed.conveyor.as_str()).copied();
        }
    }

    pub(super) fn feed_row(&self, id: &str) -> Option<usize> {
        self.feed_rows.get(id).copied()
    }

    /// Interlocks read the previous tick, even if the upstream belt runs first.
    pub(super) fn latch_feeds(&mut self, parts: &[crate::Part]) {
        for feed in &mut self.feeds {
            feed.blocked = feed
                .conveyor_row
                .is_some_and(|i| parts[i].frame.speed.unwrap_or(0.) == 0.);
        }
    }

    pub(super) fn grip_part(&self, slot: usize) -> Option<&str> {
        self.hands.part(slot)
    }

    pub(super) fn use_feed(&mut self, id: &str) -> bool {
        let Some(index) = self.feed_row(id) else {
            return false;
        };
        self.feeds[index].used = true;
        true
    }

    pub(crate) fn feed_spec(&self, id: &str) -> Option<Arc<Spec>> {
        self.feed_row(id)
            .map(|i| Arc::clone(&self.feeds[i].source.spec))
    }

    pub(crate) fn parse_spec(v: Value) -> Result<Arc<Spec>, String> {
        Spec::deserialize(v)
            .map(Arc::new)
            .map_err(|e| format!("Invalid cargo spec: {e}"))
    }

    pub(crate) fn restore_feed(
        &mut self,
        id: &str,
        clock: [f64; 4],
        used: bool,
    ) -> Result<(), String> {
        let i = self
            .feed_row(id)
            .ok_or_else(|| format!("Missing feed {id}"))?;
        let feed = &mut self.feeds[i];
        feed.clock = clock;
        feed.used = used;
        Ok(())
    }

    pub(crate) fn restore_guided_box(
        &mut self,
        id: u32,
        pose: [f32; 7],
        motion: [f32; 6],
        born_step: u64,
        spec: Arc<Spec>,
    ) -> Result<(), String> {
        if !physics::cargo_skip(self.world, id.saturating_sub(1)) {
            return Err(format!("Invalid cargo sequence for {id}"));
        }
        let body = make_body(
            self.world,
            pose,
            spec.mass,
            spec.friction,
            self.restitution,
            [(None, spec.as_ref(), spec.half)],
        );
        if body == 0 {
            return Err(format!("Invalid cargo collider for {id}"));
        }
        let [hx, hy, hz] = spec.half;
        if physics::cargo_add(self.world, hx, hy, hz) != id {
            physics::remove_body(self.world, body);
            return Err(format!("Could not restore cargo {id}"));
        }
        scratch(self.world, &motion);
        if !physics::change(self.world, body, 7, 0.) {
            return Err(format!("Could not restore velocity for {id}"));
        }
        let mut item = Product::loose(id, body, spec);
        item.born_step = born_step;
        self.boxes.push(item);
        self.layout_changed = true;
        Ok(())
    }

    pub(crate) fn finish_guided_restore(
        &mut self,
        spawned: u32,
        pins: &[u32],
        layout_revision: u64,
    ) -> Result<(), String> {
        if !physics::cargo_skip(self.world, spawned) {
            return Err("Invalid cargo counter".into());
        }
        self.sample()?;
        for &id in pins {
            if let Some(row) = self.boxes.iter().position(|b| b.id == id) {
                self.pin_row(row)?;
            }
        }
        self.layout_revision = layout_revision;
        Ok(())
    }

    pub fn step(
        &mut self,
        index: usize,
        bus: &mut Bus,
        dt: f64,
        frame: &mut Frame,
    ) -> Result<(), String> {
        let feed = self.feeds.get_mut(index).ok_or("Missing cargo feed")?;
        let used = std::mem::take(&mut feed.used);
        let enabled = !feed.disabled && !feed.blocked && feed.command.enabled(bus);
        let (n, total) = if let Some(v) = &mut feed.variation {
            v.advance(dt, used, enabled)?
        } else {
            if used {
                feed.clock[1] = 1. - feed.clock[1];
            }
            let limit = if feed.source.spec.kind == 1 { 4 } else { 8 };
            let n = self.geometry.command(Group::Geometry, &mut feed.clock, || {
                geo::feed(
                    enabled,
                    feed.rearm,
                    feed.keep_spacing,
                    feed.period_sec,
                    dt,
                    limit,
                )
            });
            (n as usize, feed.clock[3])
        };
        put(&mut frame.tags, &feed.count, total);
        put(&mut frame.displays, "spawned", total);
        bus.publish(feed.output, Signal::number(total, false));
        let first = self.boxes.len();
        let waits = feed.variation.as_ref().is_some_and(|v| v.waits());
        for i in 0..n {
            let mut release = feed.source.release(feed.yaw, feed.floor);
            let mut offset = feed.offset;
            if let Some(v) = &feed.variation {
                v.select(i, &mut release);
                let [x, z] = v.shift(i);
                offset[0] += x;
                offset[2] += z;
            }
            let pose = feed.source.pose(&mut self.geometry, offset, &release);
            if waits
                && !clear(
                    &mut self.geometry,
                    &self.boxes,
                    pose,
                    feed.source.spec.bounds(release.half),
                )
            {
                break;
            }
            let mut item = feed
                .source
                .make(self.world, self.restitution, pose, release)?;
            // The next item of this release looks for this one before the next sample.
            item.pose = pose;
            item.born_step = self.step_count;
            self.parcels.add(&item);
            self.boxes.push(item);
        }
        let n = self.boxes.len() - first;
        if waits && let Some(v) = &mut feed.variation {
            v.placed(n);
        }
        if n > 0 {
            self.layout_changed = true;
            self.sample()?;
            for item in &self.boxes[first..] {
                self.spawned.push((
                    item.id,
                    item.body,
                    item.pose,
                    item.spec.kind,
                    item.spec.product.clone(),
                    self.feeds[index].source.id.clone(),
                ));
            }
        }
        Ok(())
    }

    pub fn dispense(&mut self, id: &str, heights: &[f64]) -> Result<(), String> {
        self.dispense_at(id, heights.iter().map(|&height| [0., height, 0.]))
    }

    pub(super) fn dispense_at(
        &mut self,
        id: &str,
        offsets: impl IntoIterator<Item = [f64; 3]>,
    ) -> Result<(), String> {
        let mut offsets = offsets.into_iter().peekable();
        if offsets.peek().is_none() {
            return Ok(());
        }
        let source = self
            .dispensers
            .get(id)
            .ok_or_else(|| format!("Missing dispenser {id}"))?;
        let first = self.boxes.len();
        for offset in offsets {
            let mut item = source.spawn(
                self.world,
                self.restitution,
                &mut self.geometry,
                offset,
                source.release(0., 0.),
            )?;
            item.born_step = self.step_count;
            self.parcels.add(&item);
            self.boxes.push(item);
        }
        self.publish_dispensed(first, id)
    }

    /// Offer the items of a component spawner's releases, and answer how many
    /// it has made in all. The first with no room keeps the rest waiting.
    pub(super) fn release_batch(
        &mut self,
        id: &str,
        offset: [f64; 3],
        start: bool,
        dt: f64,
    ) -> Result<f64, String> {
        let missing = || format!("Missing release queue {id}");
        let source = self.dispensers.get_mut(id).ok_or_else(missing)?;
        let mut batch = source.batch.take().ok_or_else(missing)?;
        let first = self.boxes.len();
        let (n, _) = batch.variation.advance(dt, false, start)?;
        for i in 0..n {
            let mut release = source.release(0., batch.floor);
            release.centred = batch.centred;
            batch.variation.select(i, &mut release);
            let [x, z] = batch.variation.shift(i);
            let at = [offset[0] + x, offset[1], offset[2] + z];
            let pose = source.pose(&mut self.geometry, at, &release);
            let bounds = source.spec.bounds(release.half);
            if !clear(&mut self.geometry, &self.boxes, pose, bounds) {
                break;
            }
            let mut item = source.make(self.world, self.restitution, pose, release)?;
            item.pose = pose;
            item.born_step = self.step_count;
            self.parcels.add(&item);
            self.boxes.push(item);
        }
        batch.variation.placed(self.boxes.len() - first);
        let total = batch.variation.total();
        source.batch = Some(batch);
        self.publish_dispensed(first, id)?;
        Ok(total)
    }

    pub(super) fn make_stock(
        &mut self,
        source: &Source,
        offset: [f64; 3],
        yaw: f64,
    ) -> Result<(), String> {
        let mut item = source.spawn(
            self.world,
            self.restitution,
            &mut self.geometry,
            offset,
            source.release(yaw, 0.),
        )?;
        item.born_step = self.step_count;
        self.parcels.add(&item);
        self.boxes.push(item);
        Ok(())
    }

    pub(super) fn publish_dispensed(&mut self, first: usize, id: &str) -> Result<(), String> {
        if first == self.boxes.len() {
            return Ok(());
        }
        self.layout_changed = true;
        self.sample()?;
        for item in &self.boxes[first..] {
            self.spawned.push((
                item.id,
                item.body,
                item.pose,
                item.spec.kind,
                item.spec.product.clone(),
                id.to_owned(),
            ));
        }
        Ok(())
    }
}

impl Source {
    pub(super) fn magazine(id: &str, pos: [f64; 3], fwd: [f64; 3], mut spec: Spec) -> Self {
        spec.origin = Some(id.to_owned());
        Self {
            id: id.into(),
            pos,
            fwd,
            spec: Arc::new(spec),
            batch: None,
        }
    }

    pub(super) fn place(&mut self, pos: [f64; 3], fwd: [f64; 3]) {
        self.pos = pos;
        self.fwd = fwd;
    }

    fn release(&self, yaw: f64, floor: f64) -> Release {
        Release {
            yaw,
            tumble: None,
            centred: false,
            floor,
            half: self.spec.half,
            color: self.spec.color.unwrap_or([1.; 3]),
            marks: self.spec.attributes.as_deref().cloned().map(Arc::new),
        }
    }

    fn spawn(
        &self,
        world: usize,
        restitution: f32,
        geometry: &mut Session,
        offset: [f64; 3],
        release: Release,
    ) -> Result<Product, String> {
        let pose = self.pose(geometry, offset, &release);
        self.make(world, restitution, pose, release)
    }

    fn pose(&self, geometry: &mut Session, offset: [f64; 3], release: &Release) -> [f32; 7] {
        let mut d = [0.; 11];
        d[..3].copy_from_slice(&self.pos);
        d[3..6].copy_from_slice(&offset);
        d[6] = release.yaw;
        geometry.command(Group::Geometry, &mut d, || {
            geo::spawn_batch(self.fwd[0], self.fwd[2])
        });
        let spec = self.spec.as_ref();
        let turn = d[6] * 0.5;
        let (y, w) = (libm::sin(turn), libm::cos(turn));
        let (q, floor) = match release.tumble {
            Some(tumble) => {
                let bounds = spec.bounds(release.half);
                let mut t = [0.; 12];
                t[..2].copy_from_slice(&[y, w]);
                t[2..6].copy_from_slice(&tumble);
                t[6..9].copy_from_slice(&bounds.lo);
                t[9..].copy_from_slice(&bounds.hi);
                geometry.command(Group::Geometry, &mut t, || geo::spawn_tumble());
                let floor = if release.centred { 0. } else { t[4] };
                ([t[0], t[1], t[2], t[3]], floor)
            }
            None => ([0., y, 0., w], release.floor),
        };
        [d[3], d[4] - floor, d[5], q[0], q[1], q[2], q[3]].map(|x| x as f32)
    }

    fn make(
        &self,
        world: usize,
        restitution: f32,
        pose: [f32; 7],
        release: Release,
    ) -> Result<Product, String> {
        let spec = self.spec.as_ref();
        let body = loose_body(world, pose, [0.; 6], spec, release.half, restitution);
        if body == 0 {
            return Err(format!("Invalid cargo collider for {}", self.id));
        }
        let [hx, hy, hz] = release.half;
        let id = physics::cargo_add(world, hx, hy, hz);
        if id == 0 {
            physics::remove_body(world, body);
            return Err("Cargo id limit reached".into());
        }
        let mut item = Product::loose(id, body, Arc::clone(&self.spec));
        item.half = release.half;
        item.color = release.color;
        item.marks = release.marks;
        item.print();
        Ok(item)
    }
}

/// Whether no item is where a new one would appear.
fn clear(geometry: &mut Session, boxes: &[Product], pose: [f32; 7], bounds: geo::Bounds) -> bool {
    let mut d = Vec::with_capacity((boxes.len() + 1) * 13);
    let mut row = |pose: [f32; 7], b: geo::Bounds| {
        d.extend(pose.map(f64::from));
        d.extend(b.lo);
        d.extend(b.hi);
    };
    row(pose, bounds);
    for item in boxes {
        row(item.pose, item.spec.bounds(item.half));
    }
    geometry.command(Group::Geometry, &mut d, || geo::spawn_clear())
}

/// One body for a loose product, moving at `velocity`. Zero means it failed.
fn loose_body(
    world: usize,
    pose: [f32; 7],
    velocity: [f32; 6],
    spec: &Spec,
    half: [f64; 3],
    restitution: f32,
) -> u32 {
    if let Some(shell) = &spec.shell {
        return shell.create(world, pose, velocity, spec, half);
    }
    let body = make_body(
        world,
        pose,
        spec.mass,
        spec.friction,
        restitution,
        [(None, spec, half)],
    );
    if body != 0 && velocity != [0.; 6] {
        scratch(world, &velocity);
        if !physics::change(world, body, 7, 0.) {
            physics::remove_body(world, body);
            return 0;
        }
    }
    body
}

fn make_body<'a>(
    world: usize,
    pose: [f32; 7],
    mass: f64,
    friction: f64,
    restitution: f32,
    components: impl IntoIterator<Item = (Option<geo::Pose>, &'a Spec, [f64; 3])>,
) -> u32 {
    let (d, count) = body_data(pose, mass, friction, restitution, components);
    scratch(world, &d);
    physics::add_body(world, count)
}

/// Use the same compound body when a product is placed, wrapped or split.
pub(crate) fn placed_body(spec: &Value, restitution: f32) -> Option<Value> {
    let spec: Spec = serde_json::from_value(spec.clone()).ok()?;
    let (words, count) = body_data(
        [0., 0., 0., 0., 0., 0., 1.],
        spec.mass,
        spec.friction,
        restitution,
        [(None, &spec, spec.half)],
    );
    if count == 0 || words.iter().any(|v| !v.is_finite()) || words[9] < 0. || words[11] <= 0. {
        return None;
    }
    Some(
        serde_json::json!({"pieces":count,"words":words.into_iter().map(f32::to_bits).collect::<Vec<_>>()}),
    )
}

fn body_data<'a>(
    pose: [f32; 7],
    mass: f64,
    friction: f64,
    restitution: f32,
    components: impl IntoIterator<Item = (Option<geo::Pose>, &'a Spec, [f64; 3])>,
) -> (Vec<f32>, usize) {
    let mut d = pose.to_vec();
    d.extend([1., 1., friction as f32, restitution, mass as f32]);
    let mut count = 0;
    for (local, spec, half) in components {
        for piece in &spec.pieces {
            let mut p = geo::Pose::read(&piece.pose);
            if let Some(local) = local {
                p = local.compose(p);
            }
            d.extend(p.p.map(|v| v as f32));
            d.extend(p.q.map(|v| v as f32));
            d.extend(&piece.geometry);
            if spec.sampled_box {
                // Wrapping and splitting must retain each item's sampled dimensions.
                let start = d.len() - 4;
                d[start..start + 3].copy_from_slice(&half.map(|n| n as f32));
            }
            count += 1;
        }
    }
    (d, count)
}
