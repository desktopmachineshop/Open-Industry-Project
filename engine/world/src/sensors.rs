use crate::{
    Tags,
    cargo::{Cargo, Holder, Product, printed::Printed},
};
use oip_cargo_geometry::host as geo;
use oip_contact::bridge;
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

#[derive(Clone, Deserialize)]
struct LoadCell {
    body: u32,
    half: [f64; 3],
    #[serde(skip)]
    kg: f64,
    #[serde(skip)]
    touching: bool,
}

/// Resolve a physical beam or a bank of rays once when binding a device.
/// A bank reports obstruction if any of its members is obstructed.
#[derive(Clone, Copy, Default)]
pub(crate) enum BeamSlot {
    #[default]
    None,
    Index(usize),
    Bank(usize),
}

#[derive(Default)]
pub(crate) struct Measurement<'a> {
    pub hit: bool,
    pub distance: f64,
    pub marks: Option<&'a Tags>,
}

#[derive(Clone, Default)]
pub(crate) struct MachineSensors {
    pub eye: bool,
    pub in_position: bool,
    pub station: usize,
    pub dispenser: [f64; 5],
}

#[derive(Clone, Copy, Default)]
enum ZoneRole {
    #[default]
    None,
    Read,
    Station,
    Stack(usize),
}

#[derive(Clone, Copy, Default)]
enum BeamRole {
    #[default]
    None,
    Scan,
    Eye,
    InPosition,
    Flex(u16),
}

const STACK_ZONES: [&str; 5] = ["seat", "second", "held", "bay", "magazine"];

#[derive(Clone, Deserialize)]
struct Beam {
    name: String,
    origin: [f64; 3],
    dir: [f64; 3],
    range: f64,
    #[serde(skip)]
    reading: Option<(f64, [f64; 3])>,
    #[serde(skip)]
    cargo: Option<u32>,
    #[serde(skip)]
    marks: Option<Arc<Tags>>,
    #[serde(skip)]
    role: BeamRole,
    #[serde(skip)]
    bank: Option<usize>,
}
#[derive(Clone, Deserialize)]
struct Zone {
    name: String,
    cx: f64,
    cy: f64,
    cz: f64,
    hx: f64,
    hy: f64,
    hz: f64,
    cos: f64,
    sin: f64,
    inv: Option<[f64; 4]>,
    #[serde(default)]
    overlap: bool,
    #[serde(skip)]
    watching: Option<Vec<u32>>,
    #[serde(skip)]
    collected: Option<Vec<usize>>,
    #[serde(skip)]
    role: ZoneRole,
    #[serde(skip)]
    outlet: bool,
}

#[derive(Clone, Default, Deserialize)]
pub struct Sensors {
    #[serde(default, rename = "loadCells")]
    load_cells: Vec<LoadCell>,
    #[serde(default)]
    beams: Vec<Beam>,
    #[serde(default)]
    zones: Vec<Zone>,
    #[serde(skip)]
    clear: bool,
    #[serde(skip)]
    pub(super) sink: Option<String>,
    #[serde(skip)]
    bound: bool,
    #[serde(skip)]
    banks: Vec<Option<(usize, f64)>>,
    #[serde(skip)]
    mounts: Box<[(usize, usize)]>,
    #[serde(skip)]
    pub station: Vec<usize>,
    #[serde(skip)]
    pub mouth: Vec<usize>,
    #[serde(skip)]
    pub read: Option<usize>,
    #[serde(skip)]
    pub flex: u16,
    #[serde(skip)]
    pub scan_count: u32,
    #[serde(skip)]
    pub scanned: u32,
    #[serde(skip)]
    pub machine: MachineSensors,
    /// Set for a scanner that reads a code only while its head can see it.
    #[serde(skip)]
    pub(super) facing: bool,
    /// The item on the scan line, and the code on it if the head sees it.
    #[serde(skip)]
    pub(super) item: Option<u32>,
    #[serde(skip)]
    pub(super) code: Option<Arc<Printed>>,
}

#[derive(Clone, Default)]
pub struct Grid {
    revision: u64,
    rows: Option<u64>,
    last_sample: u64,
    geometry: Option<u64>,
    radius: f64,
    pilot: Option<[f64; 3]>,
    sink_rows: Vec<usize>,
}

impl Grid {
    pub fn begin(&mut self) {
        self.rows = None;
    }
    fn refresh(&mut self, world: usize, cargo: &Cargo) {
        if self.rows == Some(cargo.layout_revision) && self.last_sample == cargo.sample_revision {
            return;
        }
        self.rows = Some(cargo.layout_revision);
        self.pilot = cargo.pilot_position();
        let mut changed = cargo.changed_since(self.last_sample);
        self.last_sample = cargo.sample_revision;
        // Culling and spawning can replace a shape without changing the count.
        if self.geometry != Some(cargo.layout_revision) {
            bridge::with_buffers(world, |b| *b.geometry = cargo.geometry());
            self.radius = bridge::cargo_radius(world);
            self.geometry = Some(cargo.layout_revision);
            changed = -1;
        }
        if changed != 0 {
            self.revision += 1;
            bridge::grid(world, self.revision as f64, changed);
        }
    }
}

impl Zone {
    fn query(&self, world: usize, radius: f64) -> usize {
        let (ex, ez) = if self.inv.is_some() {
            // An oriented zone can reach beyond either horizontal axis.
            // A body can intersect it even when its centre is outside.
            let r = (self.hx * self.hx + self.hy * self.hy + self.hz * self.hz).sqrt()
                + if self.overlap { radius } else { 0. };
            (r, r)
        } else {
            (
                (self.hx * self.cos).abs() + (self.hz * self.sin).abs() + 1e-6,
                (self.hx * self.sin).abs() + (self.hz * self.cos).abs() + 1e-6,
            )
        };
        bridge::with_buffers(world, |b| {
            *b.zone = [
                self.cx, self.cy, self.cz, self.hx, self.hy, self.hz, self.cos, self.sin, ex, ez,
            ]
        });
        bridge::zone(world, self.inv.is_some())
    }

    fn contains(&self, item: &Product) -> bool {
        if item.holder == Holder::Pilot {
            return false;
        }
        let Some(q) = self.inv else {
            // The contact grid already checked the level centre test.
            return true;
        };
        let [x, y, z, a, b, c, d] = item.pose.map(f64::from);
        geo::zone_contains(
            geo::Pose {
                p: [self.cx, self.cy, self.cz],
                q,
            },
            [self.hx, self.hy, self.hz],
            [x, y, z],
            self.overlap.then_some(([a, b, c, d], item.half)),
        )
    }
}

impl Sensors {
    pub fn contact(&self, index: usize) -> bool {
        self.load_cells[index].touching
    }

    pub fn load_cell(&self, index: usize) -> f64 {
        self.load_cells[index].kg
    }

    pub(super) fn weigh(
        &mut self,
        world: usize,
        cargo: &mut Cargo,
        grid: &mut Grid,
        dt: f64,
    ) -> Result<(), String> {
        if !self.load_cells.is_empty() {
            grid.refresh(world, cargo);
            for cell in &mut self.load_cells {
                (cell.kg, cell.touching) = cargo.weigh(cell.body, cell.half, grid.radius, dt)?;
            }
        }
        Ok(())
    }

    pub fn bind(&mut self, rig: Option<&super::rig::Rig>) {
        if self.bound {
            return;
        }
        self.bound = true;
        // The sensor list also includes fixed beams. Match the first rig
        // mount of each name once, independent of declaration order.
        if let Some(rig) = rig
            && !self.beams.is_empty()
            && !rig.ray_names().is_empty()
        {
            let mut rays = std::collections::HashMap::with_capacity(rig.ray_names().len());
            for (i, name) in rig.ray_names().iter().enumerate() {
                rays.entry(name).or_insert(i);
            }
            self.mounts = self
                .beams
                .iter()
                .enumerate()
                .filter_map(|(i, beam)| rays.get(&beam.name).map(|&ray| (i, ray)))
                .collect();
        }
        let mut banks = std::collections::HashMap::new();
        for beam in &mut self.beams {
            if let Some((group, _)) = beam.name.split_once('#') {
                beam.bank = Some(*banks.entry(group).or_insert_with(|| {
                    self.banks.push(None);
                    self.banks.len() - 1
                }));
            }
            beam.role = match beam.name.as_str() {
                "eye" => BeamRole::Eye,
                "inPos" => BeamRole::InPosition,
                "scanLine" => BeamRole::Scan,
                name => name
                    .strip_prefix('e')
                    .filter(|s| s.len() == 1 || s.starts_with('1'))
                    .and_then(|s| s.parse::<u32>().ok())
                    .and_then(|i| 1u16.checked_shl(i))
                    .map_or(BeamRole::None, BeamRole::Flex),
            };
        }
        for zone in &mut self.zones {
            zone.outlet = zone.name == self.sink.as_deref().unwrap_or("mouth");
            zone.role = match zone.name.as_str() {
                "station" => ZoneRole::Station,
                "read" => ZoneRole::Read,
                name => STACK_ZONES
                    .iter()
                    .position(|&n| n == name)
                    .map_or(ZoneRole::None, ZoneRole::Stack),
            };
        }
    }

    /// Index only a many-to-many binding. A single curtain reads one bank
    /// even if it has hundreds of beams. Drop the index after attachment.
    pub(super) fn slots(&self, readers: usize) -> impl Fn(&str) -> BeamSlot + '_ {
        let index = (readers > 4 && self.beams.len() > 4).then(|| {
            let mut names =
                std::collections::HashMap::with_capacity(self.beams.len() + self.banks.len());
            for (i, beam) in self.beams.iter().enumerate() {
                names
                    .entry(beam.name.as_str())
                    .or_insert(BeamSlot::Index(i));
            }
            // An exact name takes priority over a bank with the same name.
            for beam in &self.beams {
                if let Some(bank) = beam.bank
                    && let Some((name, _)) = beam.name.split_once('#')
                {
                    names.entry(name).or_insert(BeamSlot::Bank(bank));
                }
            }
            names
        });
        move |name: &str| match &index {
            _ if name.is_empty() => BeamSlot::None,
            Some(names) => names.get(name).copied().unwrap_or_default(),
            None => self.slot(name),
        }
    }

    pub fn slot(&self, name: &str) -> BeamSlot {
        if name.is_empty() {
            return BeamSlot::None;
        }
        if let Some(index) = self.beams.iter().position(|b| b.name == name) {
            return BeamSlot::Index(index);
        }
        self.beams
            .iter()
            .find_map(|b| {
                let (group, _) = b.name.split_once('#')?;
                (name == group).then_some(BeamSlot::Bank(b.bank?))
            })
            .unwrap_or_default()
    }

    pub fn color(&self, index: usize) -> [f64; 3] {
        self.beams[index]
            .reading
            .map_or([0.; 3], |(_, color)| color)
    }

    /// A bank's closest ray wins, including a pilot blocking a farther
    /// product. Equal distances keep the first ray in declaration order.
    pub(super) fn product(&self, slot: BeamSlot) -> Option<(u32, Option<&Tags>)> {
        let beam = match slot {
            BeamSlot::None => return None,
            BeamSlot::Index(index) => &self.beams[index],
            BeamSlot::Bank(bank) => &self.beams[self.banks[bank]?.0],
        };
        Some((beam.cargo?, beam.marks.as_deref()))
    }

    pub fn measure(&self, slot: BeamSlot) -> Measurement<'_> {
        match slot {
            BeamSlot::None => Measurement::default(),
            BeamSlot::Index(i) => {
                let b = &self.beams[i];
                Measurement {
                    hit: b.reading.is_some(),
                    distance: b.reading.map_or(b.range, |(d, _)| d),
                    marks: b.marks.as_deref(),
                }
            }
            BeamSlot::Bank(i) => Measurement {
                hit: self.banks[i].is_some(),
                ..Measurement::default()
            },
        }
    }

    #[cfg(test)]
    pub fn from_samples(beams: &Tags, zones: &Tags) -> Self {
        let mut s = Self::default();
        for (name, value) in beams {
            if !value.is_boolean() {
                continue;
            }
            let range = beams
                .get(&format!("{name}.distance"))
                .and_then(Value::as_f64)
                .unwrap_or(0.);
            let marks = beams
                .get(&format!("{name}.marks"))
                .and_then(Value::as_object)
                .cloned()
                .map(Arc::new);
            s.beams.push(Beam {
                name: name.clone(),
                origin: [0.; 3],
                dir: [0.; 3],
                range,
                reading: (value == true).then_some((range, [0.; 3])),
                cargo: None,
                marks,
                role: BeamRole::None,
                bank: None,
            });
        }
        s.bind(None);
        s.machine.eye = beams.get("eye") == Some(&Value::Bool(true));
        s.machine.in_position = beams.get("inPos") == Some(&Value::Bool(true));
        let count = |key: &str| zones.get(key).and_then(Value::as_f64).unwrap_or_default();
        s.machine.station = count("station") as usize;
        s.machine.dispenser = STACK_ZONES.map(count);
        s.scan_count = count("read") as u32;
        s.scanned = count("scanned") as u32;
        s
    }

    // A part can have a spawner and a sink. Removal sees the cargo just
    // added, while the counters and zone watches use the original sample.
    pub(super) fn sink_rows<'a>(
        &self,
        world: usize,
        cargo: &Cargo,
        grid: &'a mut Grid,
    ) -> &'a [usize] {
        let Some(z) = self
            .zones
            .iter()
            .find(|z| z.name == self.sink.as_deref().unwrap_or("mouth"))
        else {
            return &[];
        };
        grid.refresh(world, cargo);
        let n = z.query(world, grid.radius);
        let rows = &mut grid.sink_rows;
        rows.clear();
        bridge::with_buffers(world, |b| {
            rows.extend(
                b.rows[..n]
                    .iter()
                    .map(|&r| r as usize)
                    .filter(|&r| z.contains(&cargo.boxes[r])),
            );
        });
        rows
    }

    pub(super) fn has_queries(&self) -> bool {
        self.has_beams() || !self.zones.is_empty()
    }

    pub(super) fn has_beams(&self) -> bool {
        !self.beams.is_empty()
    }

    pub(super) fn watch_zones(&mut self, mut select: impl FnMut(&str) -> bool) {
        for zone in &mut self.zones {
            zone.watching = select(&zone.name).then(Vec::new);
        }
    }

    pub(super) fn watched_zones(&self) -> impl Iterator<Item = (&str, [f64; 3], &[u32])> {
        self.zones
            .iter()
            .filter_map(|z| Some((z.name.as_str(), [z.cx, z.cy, z.cz], z.watching.as_deref()?)))
    }

    pub(super) fn marks(&self) -> impl Iterator<Item = (&str, &Tags)> {
        self.beams
            .iter()
            .filter_map(|b| Some((b.name.as_str(), b.marks.as_deref()?)))
    }

    pub(super) fn samples(&self) -> impl Iterator<Item = (&str, f64, [f64; 3], bool)> {
        self.beams.iter().map(|beam| {
            let (distance, color) = beam.reading.unwrap_or((beam.range, [0.; 3]));
            (beam.name.as_str(), distance, color, beam.reading.is_some())
        })
    }

    pub(super) fn flow_beams(&self) -> impl Iterator<Item = (&str, bool, Option<u32>, [f64; 3])> {
        self.beams.iter().map(|beam| {
            let distance = beam.reading.map_or(beam.range, |(d, _)| d);
            let point = [
                beam.origin[0] + beam.dir[0] * distance,
                beam.origin[1] + beam.dir[1] * distance,
                beam.origin[2] + beam.dir[2] * distance,
            ];
            (
                beam.name.as_str(),
                beam.reading.is_some(),
                beam.cargo,
                point,
            )
        })
    }

    pub fn update(&mut self, rig: &super::rig::Rig) {
        for &(i, ray) in &self.mounts {
            let beam = &mut self.beams[i];
            (beam.origin, beam.dir) = rig.ray(ray);
        }
    }
    pub(super) fn collect_zone(&mut self, name: &str) -> Result<usize, String> {
        let i = self
            .zones
            .iter()
            .position(|z| z.name == name)
            .ok_or_else(|| format!("Missing zone {name}"))?;
        self.zones[i].collected.get_or_insert_default();
        Ok(i)
    }

    /// The collected zone of that name, for a device bound after collect_zone.
    pub(super) fn zone_index(&self, name: &str) -> Option<usize> {
        self.zones
            .iter()
            .position(|z| z.name == name && z.collected.is_some())
    }

    pub(super) fn zone_rows(&self, zone: usize) -> &[usize] {
        self.zones[zone].collected.as_deref().unwrap_or(&[])
    }

    pub(super) fn magazine_contains(
        &self,
        zone: Option<usize>,
        product: &str,
        loose: bool,
        cargo: &Cargo,
    ) -> bool {
        zone.and_then(|i| self.zones[i].collected.as_deref())
            .is_some_and(|rows| {
                rows.iter().any(|&i| {
                    let item = &cargo.boxes[i];
                    (!loose || item.holder != Holder::Grip) && item.spec.product == product
                })
            })
    }

    pub fn sample(&mut self, world: usize, cargo: &Cargo, grid: &mut Grid) -> &Self {
        if !self.has_queries() {
            return self;
        }
        if !self.bound {
            self.bind(None);
        }
        self.station.clear();
        self.mouth.clear();
        self.read = None;
        self.item = None;
        self.code = None;
        self.banks.fill(None);
        self.flex = 0;
        self.machine = MachineSensors::default();
        grid.refresh(world, cargo);
        let radius = grid.radius;
        if !self.beams.is_empty() {
            bridge::with_buffers(world, |b| {
                b.rays.clear();
                for beam in &self.beams {
                    b.rays.extend(beam.origin);
                    b.rays.extend(beam.dir);
                    b.rays.extend([beam.range, -1., beam.range]);
                }
            });
            // The contact packed list starts with a sentinel. Cache only
            // unobstructed beam banks. A pilot and zones have independent hits.
            let clear =
                bridge::sense(world, radius) == 1 && grid.pilot.is_none() && self.zones.is_empty();
            if clear && self.clear {
                return self;
            }
            self.clear = clear;
            bridge::with_buffers(world, |b| {
                for (index, (beam, row)) in self
                    .beams
                    .iter_mut()
                    .zip(b.rays.as_chunks::<9>().0)
                    .enumerate()
                {
                    let person = grid
                        .pilot
                        .map(|center| Cargo::pilot_hit(center, beam.origin, beam.dir))
                        .filter(|&t| t <= beam.range && t < row[8]);
                    let product = row[7] >= 0. && person.is_none();
                    let hit = product || person.is_some();
                    let distance = person.unwrap_or(row[8]);
                    beam.reading = person.map(|d| (d, [0.35; 3])).or_else(|| {
                        product.then(|| (distance, cargo.boxes[row[7] as usize].color()))
                    });
                    beam.cargo = product.then(|| cargo.boxes[row[7] as usize].id);
                    // Hold the marks the beam actually read, even if the
                    // machine writes another mark in this same step.
                    beam.marks = if product {
                        cargo.boxes[row[7] as usize].marks.clone()
                    } else {
                        None
                    };
                    if hit && let Some(i) = beam.bank {
                        let closest = &mut self.banks[i];
                        if closest.is_none_or(|(_, d)| distance.total_cmp(&d).is_lt()) {
                            *closest = Some((index, distance));
                        }
                    }
                    match beam.role {
                        BeamRole::Scan if product => self.read = Some(row[7] as usize),
                        BeamRole::Eye => self.machine.eye = hit,
                        BeamRole::InPosition => self.machine.in_position = hit,
                        BeamRole::Flex(bit) if hit => self.flex |= bit,
                        _ => (),
                    }
                }
            });
        }
        for z in &mut self.zones {
            let n = z.query(world, radius);
            bridge::with_buffers(world, |b| {
                if let Some(ids) = &mut z.watching {
                    ids.clear();
                }
                if let Some(ids) = &mut z.collected {
                    ids.clear();
                }
                // Test each candidate once even when several consumers
                // share a zone. The grid supplies rows in creation order.
                let mut count = 0;
                let mut scanned = 0;
                for &row in &b.rows[..n] {
                    let r = row as usize;
                    let item = &cargo.boxes[r];
                    if !z.contains(item) {
                        continue;
                    }
                    count += 1;
                    if let Some(ids) = &mut z.watching {
                        ids.push(item.id);
                    }
                    if let Some(ids) = &mut z.collected {
                        ids.push(r);
                    }
                    if z.outlet {
                        self.mouth.push(r);
                    }
                    match z.role {
                        ZoneRole::Station => self.station.push(r),
                        ZoneRole::Read
                            if item
                                .marks
                                .as_deref()
                                .is_some_and(|m| m.get("scanned") == Some(&Value::Bool(true))) =>
                        {
                            scanned += 1
                        }
                        _ => (),
                    }
                }
                match z.role {
                    ZoneRole::None => (),
                    ZoneRole::Station => self.machine.station = self.station.len(),
                    ZoneRole::Stack(i) => self.machine.dispenser[i] = f64::from(count),
                    ZoneRole::Read => {
                        self.scan_count = count;
                        self.scanned = scanned;
                    }
                }
            });
        }
        if self.facing
            && let Some(row) = self.read
        {
            self.item = Some(cargo.boxes[row].id);
            self.code = self.sight(world, row, cargo, grid);
        }
        self
    }

    /// The code on this item, if it is in the read zone, faces the head and
    /// has nothing in front of it.
    fn sight(&self, world: usize, row: usize, cargo: &Cargo, grid: &Grid) -> Option<Arc<Printed>> {
        let item = &cargo.boxes[row];
        let code = item.printed.as_ref()?;
        let zone = self.zones.iter().find(|z| z.name == "read")?;
        let [x, y, z, a, b, c, d] = item.pose.map(f64::from);
        let zone = geo::ReadZone {
            center: [zone.cx, zone.cy, zone.cz],
            half: [zone.hx, zone.hy, zone.hz],
            yaw: [zone.cos, zone.sin],
            inv: zone.inv,
        };
        let pose = geo::Pose {
            p: [x, y, z],
            q: [a, b, c, d],
        };
        let geo::Sight { origin, dir, range } = geo::sight(&zone, pose, &code.label)?;
        bridge::with_buffers(world, |b| {
            b.rays.clear();
            b.rays.extend(origin);
            b.rays.extend(dir);
            b.rays.extend([range, -1., range]);
        });
        bridge::sense(world, grid.radius);
        let (hit, distance) = bridge::with_buffers(world, |b| (b.rays[7], b.rays[8]))?;
        let person = grid
            .pilot
            .map(|center| Cargo::pilot_hit(center, origin, dir))
            .is_some_and(|t| t <= range && t < distance);
        (!person && (hit < 0. || hit as usize == row)).then(|| code.clone())
    }
}

#[test]
fn beam_bindings_prefer_the_first_exact_name_before_a_bank() {
    let beam = |name: &str| {
        serde_json::json!({
            "name":name, "origin":[0,0,0], "dir":[1,0,0], "range":1
        })
    };
    let mut beams = ["A#0", "B#0", "A", "B#1", "A", ""].map(beam).to_vec();
    beams.extend((0..1024).map(|i| beam(&format!("ray{i}"))));
    let mut sensors: Sensors = serde_json::from_value(serde_json::json!({"beams": beams})).unwrap();
    sensors.bind(None);
    for readers in [1, 1024] {
        let slot = sensors.slots(readers);
        assert!(matches!(slot("A"), BeamSlot::Index(2)));
        assert!(matches!(slot("A#0"), BeamSlot::Index(0)));
        assert!(matches!(slot("B"), BeamSlot::Bank(1)));
        assert!(matches!(slot(""), BeamSlot::None));
        assert!(matches!(slot("unknown"), BeamSlot::None));
        assert!(matches!(slot("ray1023"), BeamSlot::Index(1029)));
    }
}
