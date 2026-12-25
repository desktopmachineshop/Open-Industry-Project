//! Shared structural checks for saved tests and experiment variants.
use crate::Result;
use serde_json::Value;

fn populated(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.is_empty())
}

fn keys(v: &Value, names: &[&str]) -> usize {
    names.iter().filter(|&&k| v.get(k).is_some()).count()
}

fn known(v: &Value, allowed: &[&str]) -> Result<()> {
    for key in v.as_object().ok_or("expected an object")?.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unknown field {key}"));
        }
    }
    Ok(())
}

fn zone(v: &Value) -> Result<()> {
    known(v, &["min", "max"])?;
    let point = |name: &str| -> Result<[f64; 3]> {
        serde_json::from_value(v[name].clone())
            .map_err(|_| format!("zone.{name} needs three numbers"))
    };
    let (min, max) = (point("min")?, point("max")?);
    if (0..3).any(|i| min[i] > max[i]) {
        return Err("zone bounds reversed".into());
    }
    Ok(())
}

fn probe(v: &Value) -> Result<()> {
    let object = v
        .as_object()
        .filter(|o| o.len() == 1)
        .ok_or("expected one probe")?;
    let (kind, f) = object.iter().next().unwrap();
    match kind.as_str() {
        "pose" => {
            known(f, &["part", "axis"])?;
            if !populated(&f["part"])
                || !matches!(f["axis"].as_str(), Some("x" | "y" | "z" | "yaw"))
            {
                return Err("invalid pose probe".into());
            }
        }
        "joint" | "lamp" => {
            known(f, &["part", kind])?;
            if !populated(&f["part"]) || !populated(&f[kind]) {
                return Err(format!("invalid {kind} probe"));
            }
        }
        "count" | "passed" | "square" => {
            known(
                f,
                &[
                    "zone", "marked", "color", "product", "kind", "part", "heading",
                ],
            )?;
            if kind != "count" || f.get("zone").is_some() {
                zone(&f["zone"])?
            }
            if (kind == "square" && !f["heading"].is_number())
                || (kind != "square" && f.get("heading").is_some())
            {
                return Err("heading belongs to a square probe".into());
            }
            if f.get("kind")
                .is_some_and(|n| !matches!(n.as_str(), Some("box" | "pallet" | "tote")))
            {
                return Err("unknown cargo kind".into());
            }
            for k in ["part", "product"] {
                if f.get(k).is_some_and(|name| !populated(name)) {
                    return Err(format!("missing {k}"));
                }
            }
            if let Some(c) = f.get("color") {
                let color = c.as_str().unwrap_or("").to_ascii_lowercase();
                if !(matches!(color.as_str(), "red" | "green" | "blue" | "yellow")
                    || color
                        .strip_prefix('#')
                        .is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit())))
                {
                    return Err("invalid cargo color".into());
                }
            }
            if let Some(m) = f.get("marked") {
                if !populated(m)
                    && !m.as_object().is_some_and(|o| {
                        !o.is_empty()
                            && o.iter().all(|(k, v)| {
                                !k.is_empty() && (v.is_string() || v.is_boolean() || v.is_number())
                            })
                    })
                {
                    return Err("invalid mark filter".into());
                }
            }
        }
        _ => return Err(format!("unknown probe {kind}")),
    }
    Ok(())
}

fn is_time(v: &Value) -> bool {
    v.as_str()
        .and_then(|s| s.split_once('#'))
        .is_some_and(|(head, tail)| {
            !tail.is_empty()
                && (head.eq_ignore_ascii_case("t") || head.eq_ignore_ascii_case("time"))
        })
}

fn text(v: &Value) -> bool {
    v["text"].is_string() && v.as_object().is_some_and(|o| o.len() == 1)
}

fn wide_digits(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        let digits = s.strip_prefix('-').unwrap_or(s);
        digits.len() >= 16 && digits.bytes().all(|d| d.is_ascii_digit())
    })
}

#[derive(PartialEq)]
enum Operand {
    Number,
    Boolean,
    Text,
    Tag,
}

fn source(v: &Value) -> Result<Operand> {
    if let Some(p) = v.get("probe") {
        probe(p)?;
        Ok(if p.get("lamp").is_some() {
            Operand::Boolean
        } else {
            Operand::Number
        })
    } else if populated(&v["tag"]) {
        Ok(Operand::Tag)
    } else {
        Err("expected a tag or probe".into())
    }
}

fn operand(v: &Value, equality: bool) -> Result<Operand> {
    if v.get("probe").is_some() || v.get("tag").is_some() {
        known(v, &["probe", "tag"])?;
        if keys(v, &["probe", "tag"]) != 1 {
            return Err("expected exactly one tag or probe operand".into());
        }
        return source(v);
    }
    if let Some(number) = v.as_f64() {
        if equality && number.abs() >= 9_007_199_254_740_992. {
            return Err("write integers past 2^53 as quoted decimal digits".into());
        }
        return Ok(Operand::Number);
    }
    if is_time(v) || wide_digits(v) {
        return Ok(Operand::Number);
    }
    if equality && text(v) {
        return Ok(Operand::Text);
    }
    if equality && v.is_boolean() {
        return Ok(Operand::Boolean);
    }
    Err("invalid comparison operand".into())
}

fn assertion(v: &Value, duration: f64) -> Result<()> {
    known(
        v,
        &[
            "tag",
            "probe",
            "at",
            "from",
            "until",
            "within",
            "always",
            "eventually",
            "every",
            "lasts",
            "equals",
            "notEquals",
            "min",
            "max",
            "near",
            "tolerance",
        ],
    )?;
    if keys(v, &["tag", "probe"]) != 1 {
        return Err("expected a tag or probe".into());
    }
    if keys(v, &["at", "always", "eventually", "lasts", "every"]) != 1 {
        return Err("expected exactly one timing condition".into());
    }
    let lhs = source(v)?;
    if v.get("always").is_some_and(|b| *b != true)
        || v.get("eventually").is_some_and(|b| *b != true)
    {
        return Err("expected a true timing condition".into());
    }
    if v.get("at").is_some() && keys(v, &["from", "until", "within"]) != 0
        || v.get("within").is_some() && (v.get("until").is_some() || v["eventually"] != true)
    {
        return Err("invalid check window".into());
    }
    for field in ["at", "from", "until", "within", "tolerance"] {
        if field == "tolerance" && is_time(&v[field]) {
            continue;
        }
        if v.get(field)
            .is_some_and(|x| !x.as_f64().is_some_and(|n| n >= 0.))
        {
            return Err(format!("invalid {field}"));
        }
    }
    let from = v["from"].as_f64().unwrap_or(0.);
    if from >= duration
        || v["until"]
            .as_f64()
            .is_some_and(|t| t <= from || t > duration + 1e-9)
        || v["within"].as_f64().is_some_and(|t| t <= from)
    {
        return Err("invalid check window".into());
    }
    for field in ["lasts", "every"] {
        if let Some(bounds) = v.get(field) {
            known(bounds, &["min", "max"])?;
            if keys(bounds, &["min", "max"]) == 0
                || bounds
                    .as_object()
                    .unwrap()
                    .values()
                    .any(|v| !v.as_f64().is_some_and(|n| n >= 0.))
                || bounds["min"].as_f64().unwrap_or(0.)
                    > bounds["max"].as_f64().unwrap_or(f64::INFINITY)
            {
                return Err(format!("invalid {field} bounds"));
            }
        }
    }
    let n = keys(v, &["equals", "notEquals", "min", "max", "near"]);
    if n == 2 && keys(v, &["min", "max"]) == 2 {
        if lhs == Operand::Boolean {
            return Err("a lamp needs a boolean comparison".into());
        }
        if ![&v["min"], &v["max"]]
            .into_iter()
            .all(|x| x.is_number() || is_time(x))
            || v["min"]
                .as_f64()
                .zip(v["max"].as_f64())
                .is_some_and(|(min, max)| min > max)
        {
            return Err("invalid min/max range".into());
        }
        return Ok(());
    }
    if n != 1 {
        return Err("expected one predicate or a min/max range".into());
    }
    let key = ["equals", "notEquals", "min", "max", "near"]
        .into_iter()
        .find(|k| v.get(*k).is_some())
        .unwrap();
    let equality = matches!(key, "equals" | "notEquals");
    let rhs = operand(&v[key], equality)?;
    if !equality && (lhs == Operand::Boolean || rhs == Operand::Boolean) {
        return Err("a lamp needs a boolean comparison".into());
    }
    if lhs != Operand::Tag && rhs != Operand::Tag && lhs != rhs {
        return Err("comparison operand does not match the probe type".into());
    }
    Ok(())
}

fn fault(v: &Value, at: f64) -> Result<()> {
    if v.get("until")
        .is_some_and(|end| !end.as_f64().is_some_and(|n| n > at))
    {
        return Err("until must be later than at".into());
    }
    match v["kind"].as_str() {
        Some("jam") => {
            known(v, &["kind", "at", "until", "zone"])?;
            zone(&v["zone"])?;
        }
        Some("sensorStuck" | "actuatorDead") => {
            if v["kind"] == "sensorStuck" {
                known(v, &["kind", "at", "until", "part", "param", "value"])?;
                if !v["value"].is_boolean() {
                    return Err("sensorStuck needs a boolean value".into());
                }
            } else {
                known(v, &["kind", "at", "until", "part", "param"])?;
            }
            if !populated(&v["part"]) || v.get("param").is_some_and(|p| !populated(p)) {
                return Err("expected a part id and optional parameter name".into());
            }
        }
        Some("commsLoss") => {
            known(
                v,
                &[
                    "kind",
                    "at",
                    "until",
                    "part",
                    "inputs",
                    "outputs",
                    "statusTag",
                ],
            )?;
            for key in ["inputs", "outputs"] {
                if v.get(key)
                    .is_some_and(|m| !matches!(m.as_str(), Some("off" | "hold")))
                {
                    return Err(format!("{key} must be off or hold"));
                }
            }
            for key in ["part", "statusTag"] {
                if v.get(key).is_some_and(|p| !populated(p)) {
                    return Err(format!("invalid {key}"));
                }
            }
        }
        _ => return Err("unknown fault kind".into()),
    }
    Ok(())
}

pub fn validate_test(v: &Value) -> Result<()> {
    validate(v, false)
}

/// A duration-only experiment has an explicit, empty list of checks.
pub fn validate_experiment(v: &Value) -> Result<()> {
    validate(v, true)
}

fn validate(v: &Value, allow_empty_checks: bool) -> Result<()> {
    known(
        v,
        &[
            "name", "scene", "duration", "scanMs", "actions", "inputs", "uses", "faults", "checks",
        ],
    )?;
    let duration = v["duration"]
        .as_f64()
        .filter(|d| *d > 0.)
        .ok_or("duration must be positive")?;
    if v.get("scanMs")
        .is_some_and(|n| !n.as_f64().is_some_and(|n| n > 0.))
    {
        return Err("scanMs must be positive".into());
    }
    if v.get("scene").is_some_and(|id| !id.is_string()) {
        return Err("scene must be a string".into());
    }
    for kind in ["inputs", "uses", "actions", "faults"] {
        let Some(list) = v.get(kind) else { continue };
        for (i, event) in list
            .as_array()
            .ok_or_else(|| format!("{kind} must be an array"))?
            .iter()
            .enumerate()
        {
            let at = event["at"]
                .as_f64()
                .filter(|t| *t >= 0. && *t < duration)
                .ok_or_else(|| format!("{kind}[{i}].at must be within the run"))?;
            match kind {
                "inputs" => known(event, &["at", "tag", "value"])?,
                "uses" => known(event, &["at", "part", "link"])?,
                "actions"
                    if !matches!(
                        event["type"].as_str(),
                        Some(
                            "controlMachinePlc"
                                | "writePlcVars"
                                | "forceTag"
                                | "setForces"
                                | "freezeBody"
                                | "moveBody"
                                | "holdBody"
                                | "setHoldTarget"
                                | "setPilotBody"
                                | "cameraResult"
                        )
                    ) =>
                {
                    return Err(format!("invalid actions[{i}]"));
                }
                "faults" => fault(event, at).map_err(|e| format!("faults[{i}] {e}"))?,
                _ => (),
            }
            match kind {
                "inputs"
                    if !populated(&event["tag"])
                        || !(event["value"].is_number()
                            || event["value"].is_boolean()
                            || text(&event["value"])
                            || is_time(&event["value"])) =>
                {
                    return Err(format!("invalid input {i}"));
                }
                "uses" if !populated(&event["part"]) => {
                    return Err(format!("uses[{i}] must name a part"));
                }
                "uses" if event.get("link").is_some_and(|l| !populated(l)) => {
                    return Err(format!("uses[{i}] must name a link"));
                }
                _ => (),
            }
        }
    }
    for (i, check) in v["checks"]
        .as_array()
        .filter(|a| allow_empty_checks || !a.is_empty())
        .ok_or(if allow_empty_checks {
            "checks must be an array"
        } else {
            "checks must be a non-empty array"
        })?
        .iter()
        .enumerate()
    {
        assertion(check, duration).map_err(|e| format!("checks[{i}] {e}"))?;
    }
    Ok(())
}
