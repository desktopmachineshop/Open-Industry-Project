//! Bind the controller-specific parts of catalog rigs. The authored links
//! supply all local transforms, limits and contact dimensions. The verified
//! template supplies body roles, materials, slots and controller wiring.
mod flex;
#[cfg(test)]
mod tests;
use super::{motion, settings, stock::Shape};
use crate::project::rig::{station_half, station_links};
use oip_motion::rig::Pose;
use serde_json::{Value, json};

/// The lane width also sets the outer rim and its two home-oriented ends.
pub(crate) fn turntable_radius(width: f64) -> Option<f64> {
    let radius = width * 0.75;
    (radius > 0. && (radius as f32).is_finite()).then_some(radius)
}

pub(super) fn accepts(row: &Value) -> bool {
    row["motionRig"].is_object()
        && (matches!(
            row["parts"][0]["rig"]["kind"].as_str(),
            Some("scanner" | "dispenser" | "turntable" | "flex")
        ) || row["parts"][0]["ops"][0]["kind"] == "transfer")
}

pub(super) fn configure(row: &mut Value, part: &Value) -> Option<()> {
    let params = motion::resolve(row, part)?;
    let geometry = row["motionRig"].take();
    if row["parts"][0]["rig"]["kind"] == "scanner" {
        row["geometry"] = geometry;
        crate::project::oip::assemble(row, part).ok()?;
        let device = &mut row["parts"][0];
        device["rig"]["kind"] = "scanner".into();
        let reader = &mut device["reader"];
        if reader["kind"] != "scanner" {
            return None;
        }
        for (field, key) in [
            ("mark", "codeMark"),
            ("read", "readTag"),
            ("count", "countTag"),
            ("label", "labelTag"),
            ("code", "codeTag"),
            ("facing", "checkFacing"),
            ("miss", "noReadTag"),
        ] {
            reader[field] = params[key].clone();
        }
        return Some(());
    }
    let (plan, poses) = station_links(&geometry, &params).ok()?;
    let links = geometry["links"].as_array()?;
    if links.len() != poses.len() {
        return None;
    }
    let station = Station {
        links,
        poses: &poses,
        params: &params,
    };
    match row["parts"][0]["rig"]["kind"].as_str()? {
        "dispenser" => station.dispenser(row)?,
        "turntable" => station.turntable(row)?,
        "flex" => station.flex(row)?,
        _ if row["parts"][0]["ops"][0]["kind"] == "transfer" => {
            crate::project::oip::configure_device(row, part).ok()?
        }
        _ => return None,
    }
    station.place(row)?;
    let rig = &mut row["parts"][0]["rig"];
    rig["params"] = params;
    rig["plan"] = json!(plan);
    Some(())
}

struct Station<'a> {
    links: &'a [Value],
    poses: &'a [Pose],
    params: &'a Value,
}

impl Station<'_> {
    /// Moving bodies are keyed by the link target packet. Fixed deck lanes
    /// are keyed separately by the order of the conveying links.
    fn place(&self, row: &mut Value) -> Option<()> {
        let device = &row["parts"][0];
        let rig = &device["rig"];
        let packet = rig["packet"].as_array()?;
        let mut assignments = vec![None; row["layout"]["bodies"].as_array()?.len()];
        let mut mount = |body: &Value, link: usize| -> Option<()> {
            let index = (body.as_u64()? as usize).checked_sub(1)?;
            let entry = assignments.get_mut(index)?;
            if entry.is_some_and(|v| v != link) || index == 0 {
                return None;
            }
            *entry = Some(link);
            Some(())
        };
        for i in 0..rig["count"].as_u64()? as usize {
            let at = 5 + 4 * i;
            if packet.get(at + 2)? != 0 {
                return None;
            }
            mount(packet.get(at + 1)?, packet.get(at)?.as_u64()? as usize)?;
        }
        if let Some(names) = rig["conveyLinks"].as_array() {
            let bodies = device["bodies"].as_array()?;
            if bodies.len() != names.len() {
                return None;
            }
            for (name, body) in names.iter().zip(bodies) {
                mount(body, self.links.iter().position(|l| l["name"] == *name)?)?;
            }
        }
        for (i, link) in assignments.into_iter().enumerate().skip(1) {
            let link = link?;
            let l = self.links.get(link)?;
            let half = match l["shape"]["kind"].as_str()? {
                "box" => station_half(&l["shape"], self.params).ok()?,
                "cylinder"
                    if row["parts"][0]["motor"]["kind"] == "turntable" && l["name"] == "deck" =>
                {
                    let radius = turntable_radius(self.params["width"].as_f64()?)?;
                    [radius, l["shape"]["height"].as_f64()? / 2., radius]
                }
                _ => return None,
            };
            let body = &mut row["layout"]["bodies"][i];
            if body["pieces"] != 1 {
                return None;
            }
            let words = body["words"].as_array_mut()?.get_mut(21..24)?;
            for (word, x) in words.iter_mut().zip(half) {
                let extent = x as f32;
                if !extent.is_finite() || extent <= 0. {
                    return None;
                }
                *word = extent.to_bits().into();
            }
            let Pose {
                p: [x, y, z],
                q: [a, b, c, d],
            } = *self.poses.get(link)?;
            *row["poses"].get_mut(i)? = json!([x, y, z, a, b, c, d]);
        }
        Some(())
    }

    fn dispenser(&self, row: &mut Value) -> Option<()> {
        let p = self.params;
        let count = p["capacity"].as_f64()?.round();
        if !(1.0..=10.0).contains(&count) {
            return None;
        }
        row["parts"][0]["rig"]["magazine"]["count"] = (count as usize).into();
        let mut refs = json!({});
        let spec = &mut row["cargo"]["dispensers"][0]["spec"];
        let params = json!({"size":p["palletSize"]});
        Shape::bind(spec, &params, &mut refs)?;
        spec["color"] = settings::color(&p["palletColor"])?;
        let mass = p["mass"].as_f64()?;
        if mass <= 0. || !(mass as f32).is_finite() {
            return None;
        }
        spec["mass"] = mass.into();
        row["cargo"]["shapeRefs"] = refs;
        Some(())
    }

    fn speed(&self, motor: &mut Value, key: &str) -> Option<()> {
        let fpm = self.params["fpmUnits"].as_bool()?;
        motor["fpm"] = fpm.into();
        motor["speed"] = self.params[if fpm { "speedFpm" } else { "speed" }].clone();
        motor[key] = self.params[if fpm { "speedFpmTag" } else { "speedTag" }].clone();
        Some(())
    }

    fn turntable(&self, row: &mut Value) -> Option<()> {
        let p = self.params;
        let motor = &mut row["parts"][0]["motor"];
        if motor["kind"] != "turntable" {
            return None;
        }
        self.speed(motor, "lane")?;
        for (field, key) in [
            ("command", "angleTag"),
            ("initial", "deckAngleDeg"),
            ("top", "rotationSpeedDeg"),
            ("enable", "enableTag"),
            ("done", "doneTag"),
        ] {
            motor[field] = p[key].clone();
        }
        let deck = self.links.iter().find(|l| l["name"] == "deck")?;
        row["cargo"]["grips"][0]["half"] = json!(station_half(&deck["grip"]["zone"], p).ok()?);
        let radius = turntable_radius(p["width"].as_f64()?)?;
        row["ends"] = json!([[radius, 0, 0, 1, 0], [-radius, 0, 0, -1, 0]]);
        Some(())
    }
}
