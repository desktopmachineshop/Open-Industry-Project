//! Share the collider list between physics, sensing and cargo registration.
use crate::project::rig::CargoPiece;
use serde_json::{Value, json};

pub(super) const DEFAULT_SIZE: &str = "1219x1016";
pub(super) const DEFAULT_HEIGHT: f64 = 0.135;

type V = [f64; 3];
fn block(center: V, half: V) -> CargoPiece {
    CargoPiece {
        center,
        half,
        rotation: [0., 0., 0., 1.],
        cylinder: false,
    }
}

pub(in crate::contact_scene) struct Shape {
    pub half: V,
    pub(super) pieces: Vec<CargoPiece>,
}

fn dimension(v: &Value) -> Option<f64> {
    let x = v.as_f64()?;
    (x > 0. && (x as f32).is_finite() && (x as f32) > 0.).then_some(x)
}

impl Shape {
    pub(super) fn carton(params: &Value, defaults: &Value) -> Option<Self> {
        let side = |key: &str, i: usize| match params.get(key) {
            Some(v) => Some(dimension(v)? / 2.),
            None => dimension(&defaults[i]),
        };
        let half = [side("length", 0)?, side("height", 1)?, side("width", 2)?];
        Some(Self {
            half,
            pieces: vec![block([0.; 3], half)],
        })
    }

    pub fn pallet(size: &str, height: f64) -> Option<Self> {
        let (length, width, eur) = match size {
            DEFAULT_SIZE => (1.22, 1.02, false),
            "1200x800" => (1.2, 0.8, true),
            "1200x1000" => (1.2, 1., true),
            "1165x1165" => (1.165, 1.165, false),
            "1100x1100" => (1.1, 1.1, false),
            "1067x1067" => (1.067, 1.067, false),
            _ => return None,
        };
        let half = [length / 2., height / 2., width / 2.];
        let [hx, hy, hz] = half;
        // As in core/pallet.ts the slab reaches the tops of the blocks.
        // Compute that face from their centers and extents to preserve f64 rounding.
        let thickness = if eur { 0.022 } else { 0.0245 };
        let ceiling = if eur {
            hy - 2. * thickness
        } else {
            hy - thickness - 0.016
        };
        let bottom = -hy + thickness;
        let top = (bottom + ceiling) / 2. + (ceiling - bottom) / 2.;
        let deck = (hy - top) / 2.;
        let mut pieces = Vec::with_capacity(13);
        let mut add = |center, half| pieces.push(block(center, half));
        add([0., hy - deck, 0.], [hx, deck, hz]);
        let runner = thickness / 2.;
        if eur {
            let xs = hx - 0.145 / 2.;
            let zs = hz - 0.1 / 2.;
            let rows = [(-zs, 0.1 / 2.), (0., 0.145 / 2.), (zs, 0.1 / 2.)];
            for x in [-xs, 0., xs] {
                for (z, w) in rows {
                    add([x, 0., z], [0.145 / 2., hy, w]);
                }
            }
            for (z, w) in rows {
                add([0., -hy + runner, z], [hx, runner, w]);
            }
        } else {
            let xs = hx - 0.054;
            let zs = hz - 0.05;
            for x in [-xs, 0., xs] {
                for z in [-zs, 0., zs] {
                    add([x, 0., z], [0.04, hy, 0.0455]);
                }
            }
            let width = 0.095 / 2.;
            let edge = hx - width;
            for x in [-edge, 0., edge] {
                add([x, -hy + runner, 0.], [width, runner, hz]);
            }
        }
        Some(Self { half, pieces })
    }

    pub fn bind(spec: &mut Value, params: &Value, refs: &mut Value) -> Option<Self> {
        if params.get("cargoModel").is_some_and(|v| v != "rigid") {
            return None;
        }
        Self::nominal(spec, params, refs)
    }

    /// Shape keys include the exact authored fields, even explicit defaults.
    /// Soft boxes retain the nominal pieces for a rigid hold.
    pub(super) fn nominal(spec: &mut Value, params: &Value, refs: &mut Value) -> Option<Self> {
        let product = spec["product"].as_str()?;
        let product_is_box = product == "oip.box";
        let shape = match product {
            "oip.box" | "oip.polybag" if spec["kind"] == 0 => Self::carton(params, &spec["half"])?,
            "oip.pallet" if spec["kind"] == 1 => Self::pallet(
                match params.get("size") {
                    Some(v) => v.as_str()?,
                    None => DEFAULT_SIZE,
                },
                match params.get("height") {
                    Some(v) => dimension(v)?.clamp(0.1, 0.2),
                    None => DEFAULT_HEIGHT,
                },
            )?,
            _ => return None,
        };
        spec["shape"] =
            super::super::shape_ref(product, params.as_object()?, refs.as_object_mut()?).into();
        spec["half"] = json!(shape.half);
        if let Some(v) = params.get("mass") {
            spec["mass"] = dimension(v)?.into();
        }
        if let Some(v) = params.get("color") {
            spec["color"] = super::super::settings::color(v)?;
        }
        if product_is_box {
            let params = params.as_object()?;
            crate::cargo::printed::bind(spec, params, |key| {
                params.get(key).unwrap_or(&Value::Null)
            });
        }
        shape.write_spec(spec, shape.pieces.len() > 1);
        Some(shape)
    }

    pub(super) fn tote(size: &str) -> Option<Self> {
        let half = match size {
            "600x400x320" => [0.3, 0.16, 0.2],
            "600x400x420" => [0.3, 0.21, 0.2],
            "600x400x220" => [0.3, 0.11, 0.2],
            "600x400x120" => [0.3, 0.06, 0.2],
            "400x300x320" => [0.2, 0.16, 0.15],
            "400x300x220" => [0.2, 0.11, 0.15],
            "400x300x120" => [0.2, 0.06, 0.15],
            "300x200x120" => [0.15, 0.06, 0.1],
            _ => return None,
        };
        let pieces = oip_cargo_geometry::host::tote_boxes(half)
            .into_iter()
            .map(|(center, half)| block(center, half))
            .collect();
        Some(Self { half, pieces })
    }

    pub(super) fn write_spec(&self, spec: &mut Value, include_sensor: bool) {
        let mut sensor = Vec::new();
        let mut pieces = Vec::with_capacity(self.pieces.len());
        for piece in &self.pieces {
            let [x, y, z] = piece.center;
            let [a, b, c] = piece.half;
            let [qx, qy, qz, qw] = piece.rotation;
            let pose = [x, y, z, qx, qy, qz, qw];
            pieces.push(json!({"pose":pose,"geometry":[0,u8::from(piece.cylinder),a,b,c,0]}));
            if include_sensor {
                sensor.extend(pose);
                sensor.extend(if piece.cylinder {
                    [-a, b, 0.]
                } else {
                    piece.half
                });
            }
        }
        spec["sensor"] = json!(sensor);
        spec["pieces"] = Value::Array(pieces);
    }

    pub fn body(&self, body: &mut Value, mass: f64) -> Option<()> {
        if body["pieces"].as_u64()? != self.pieces.len() as u64 {
            return None;
        }
        let (header, words) = body["words"].as_array_mut()?.split_at_mut_checked(12)?;
        let (pieces, rest) = words.as_chunks_mut::<13>();
        if pieces.len() != self.pieces.len() || !rest.is_empty() {
            return None;
        }
        header[11] = (mass as f32).to_bits().into();
        for (p, raw) in self.pieces.iter().zip(pieces) {
            for i in 0..3 {
                raw[i] = (p.center[i] as f32).to_bits().into();
                raw[i + 9] = (p.half[i] as f32).to_bits().into();
            }
        }
        Some(())
    }
}
