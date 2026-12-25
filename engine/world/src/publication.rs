//! Views of the most recent step. Hot consumers borrow solved poses directly.
use super::{Tags, World, bridge};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};

// Match Math.round at negative half units, including signed zero.
pub(crate) fn round(n: f64) -> f64 {
    let lower = n.floor();
    if n - lower < 0.5 {
        lower
    } else {
        (lower + 1.).copysign(n)
    }
}

impl World {
    /// Current shell limits in world coordinates, rounded to 0.1 mm.
    pub(crate) fn parcel_bounds(&self) -> HashMap<u32, Value> {
        let mut shells = HashMap::new();
        self.for_each_parcel(|id, points| {
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for coord in points.as_chunks::<3>().0 {
                for j in 0..3 {
                    lo[j] = lo[j].min(coord[j].into());
                    hi[j] = hi[j].max(coord[j].into());
                }
            }
            let limit = |n| round(n * 1e4) / 1e4;
            shells.insert(id, json!({"min":lo.map(limit),"max":hi.map(limit)}));
        });
        shells
    }

    pub fn has_live_product(&self, part: &str) -> bool {
        if let Some(g) = &self.guided {
            return g.has_live_product(part);
        }
        self.cargo
            .boxes
            .iter()
            .any(|b| b.spec.part_id.as_deref() == Some(part))
    }

    pub fn beam_marks(&self) -> impl Iterator<Item = (&str, &str, &Tags)> {
        self.components.beams.iter().flat_map(|&i| {
            let p = &self.parts[i];
            p.sensors
                .marks()
                .map(move |(name, marks)| (p.id.as_str(), name, marks))
        })
    }

    pub fn product_marks(&self) -> impl Iterator<Item = (&str, &Tags)> {
        self.cargo
            .boxes
            .iter()
            .filter_map(|p| {
                let marks = p.marks.as_deref()?;
                let part = p.spec.part_id.as_deref().filter(|_| !p.spec.owned);
                Some(([part, p.unit_id.as_deref()], marks))
            })
            .flat_map(|(ids, marks)| ids.into_iter().flatten().map(move |id| (id, marks)))
    }

    pub fn dressings(&self) -> &[super::Dressing] {
        &self.cargo.dressings
    }

    /// A grip can snap a load to its seat without changing any row IDs.
    pub fn grip_revision(&self) -> u64 {
        self.cargo.grip_revision
    }

    pub fn layout_revision(&self) -> u64 {
        self.guided
            .as_ref()
            .map_or(self.cargo.layout_revision, |g| g.layout_revision())
    }

    pub fn motion_links(&self) -> impl Iterator<Item = (&str, &[[f64; 7]])> {
        self.components.links.iter().filter_map(|&i| {
            let p = &self.parts[i];
            Some((p.id.as_str(), p.rig.as_ref()?.motion_links()?))
        })
    }

    pub fn motion_beams(&self) -> impl Iterator<Item = (&str, &str, f64, [f64; 3], bool)> {
        self.components
            .beams
            .iter()
            .flat_map(|&i| {
                let p = &self.parts[i];
                p.sensors
                    .samples()
                    .map(move |(name, distance, color, hit)| {
                        (p.id.as_str(), name, distance, color, hit)
                    })
            })
            .chain(self.guided.iter().flat_map(|g| g.motion_beams()))
    }

    /// Emit the product columns only when row membership or assembly changes.
    pub fn motion_layout(&self) -> Value {
        if let Some(g) = &self.guided {
            return g.motion_layout();
        }
        let rows = &self.cargo.boxes;
        // Rebuild sampled references from live rows only. Each release can
        // have a unique size, so retaining them on the feed would grow forever.
        let mut refs = self.cargo.shape_refs.clone();
        let shapes = rows
            .iter()
            .map(|p| {
                if let Some(code) = &p.printed {
                    refs.entry(code.key.clone())
                        .or_insert_with(|| code.shape.clone());
                    code.key.clone().into()
                } else if p.spec.sampled_box {
                    let [length, height, width] = p.half.map(|n| n * 2.);
                    let mut params = json!({"length":length,"height":height,"width":width});
                    if p.spec.soft {
                        params["cargoModel"] = "softParcel".into();
                    }
                    crate::contact_scene::shape_ref(
                        &p.spec.product,
                        params.as_object().unwrap(),
                        &mut refs,
                    )
                    .into()
                } else {
                    // A newly placed product can introduce its own dimensions. Keep
                    // its definition only while a live body still references it.
                    if let (Some(key), Some(shape)) = (&p.spec.shape, &p.spec.placement_ref) {
                        refs.entry(key.clone()).or_insert_with(|| (**shape).clone());
                    }
                    Value::from(p.spec.shape.clone())
                }
            })
            .collect();
        let mut layout = json!({
            "ids": rows.iter().map(|p| p.id).collect::<Vec<_>>(),
            "partIds": rows.iter().map(|p| &p.spec.part_id).collect::<Vec<_>>(),
            "colors": rows.iter().flat_map(|p| p.color()).collect::<Vec<_>>(),
            "halfExtents": rows.iter().flat_map(|p| p.half).collect::<Vec<_>>(),
            "kinds": rows.iter().map(|p| p.spec.kind).collect::<Vec<_>>(),
            "caps": rows.iter().map(|p| p.spec.caps).collect::<Vec<_>>(),
            "loads": rows.iter().map(|p| &p.load).collect::<Vec<_>>(),
        });
        layout["shapes"] = Value::Array(shapes);
        let labels: Vec<_> = rows.iter().map(|p| p.label()).collect();
        if labels.iter().any(Option::is_some) {
            layout["labels"] = json!(labels);
        }
        layout["shapeRefs"] = Value::Object(refs);
        layout
    }

    /// Query contacts once per rigid body, even when a pallet carries many rows.
    pub fn cargo_detail(&self) -> Value {
        if let Some(g) = &self.guided {
            return g.cargo_detail();
        }
        let world = self.contact_id();
        let n = self.products();
        let mut names = HashMap::new();
        for p in &self.cargo.boxes {
            names
                .entry(p.body)
                .or_insert_with(|| format!("cargo {}", p.id));
        }
        let has_velocity = bridge::cargo_velocities(world, n, false);
        bridge::with_buffers(world, |b| {
            let mut contacts = HashMap::new();
            let mut hits = Vec::new();
            let mut touching = Vec::with_capacity(n);
            for p in &self.cargo.boxes {
                let names = contacts.entry(p.body).or_insert_with(|| {
                    b.factory.cargo_contacts(p.body, 0.005, None, &mut hits);
                    hits.iter()
                        .map(|h| {
                            names
                                .get(&h.id)
                                .or_else(|| self.cargo.solids.get(&h.id))
                                .map_or("an unnamed body", String::as_str)
                        })
                        .collect::<BTreeSet<_>>()
                });
                touching.push(json!([p.id, names]));
            }
            let velocities = if has_velocity {
                &b.scratch[n..4 * n]
            } else {
                &[]
            };
            json!({
                "ids": self.motion().map(|(id, _)| id).collect::<Vec<_>>(),
                "velocities": velocities,
                "touching": touching,
            })
        })
        .expect("active world")
    }
}
