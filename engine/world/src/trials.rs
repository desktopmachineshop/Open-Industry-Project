//! Run a saved test or experiment in a fresh world. Native and WebAssembly callers
//! provide the same compiled plan and the same project test JSON.
mod cargo;
mod checks;
mod faults;
mod probes;
mod trace;

use crate::{Tags, World};
use checks::Checks;
use oip_observations::Observer;
use probes::Zone;
use serde_json::{Value, json};

/// Resolve the same tag fields for implicit PLC inputs and device faults.
/// Disabled parts and unwired parameters have no signal on the bus.
pub fn bind_fields(plan: &Value, scene: &Value) -> Value {
    let catalog = plan["binding"]["catalog"]["contact"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let mut fields = Vec::new();
    for part in scene["parts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["type"] == "part")
    {
        let Some(pkg) = catalog.iter().find(|p| p["id"] == part["packageId"]) else {
            continue;
        };
        let get = |name: &str| part["params"].get(name).unwrap_or(&pkg["defaults"][name]);
        if pkg["commsParam"]
            .as_str()
            .is_some_and(|name| !name.is_empty() && get(name) == false)
        {
            continue;
        }
        for field in pkg["tagFields"].as_array().into_iter().flatten() {
            let Some(param) = field["param"].as_str() else {
                continue;
            };
            if let Some(switch) = field["visibleWhen"]["param"].as_str() {
                let value = get(switch);
                let expected = &field["visibleWhen"]["is"];
                if !expected
                    .as_array()
                    .map_or_else(|| value == expected, |set| set.contains(value))
                {
                    continue;
                }
            }
            let Some(raw) = get(param).as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let canonical = crate::bus::address(raw);
            let tag = canonical.as_deref().unwrap_or(raw);
            let mut emit = |name: &str| {
                fields.push(json!({
                    "part":part["id"],"param":param,"tag":name,
                    "dir":field["dir"],"stType":field["stType"]
                }))
            };
            if let Some(count) = field["length"]
                .as_u64()
                .filter(|n| (1..=1_048_576).contains(n))
            {
                for i in 0..count {
                    emit(&format!("{tag}[{i}]"));
                }
            } else {
                emit(tag);
            }
        }
    }
    Value::Array(fields)
}

fn list<'a>(spec: &'a Value, name: &str) -> Result<&'a [Value], String> {
    match spec.get(name) {
        Some(Value::Array(rows)) => Ok(rows),
        None => Ok(&[]),
        _ => Err(format!("{name} must be an array")),
    }
}

struct Jam {
    zone: Zone,
    from: f64,
    to: f64,
    body: Option<u32>,
    caught: bool,
}
fn pin(world: &mut World, id: u32, held: bool) -> Result<bool, String> {
    if let Some(line) = &mut world.guided {
        line.pin_product(id, held)
    } else {
        world.cargo.pin_product(id, held)
    }
}
impl Jam {
    fn bind(f: &Value) -> Result<Self, String> {
        if f["kind"] != "jam" {
            return Err(format!("unsupported test fault {}", f["kind"]));
        }
        Ok(Self {
            zone: Zone::bind(&f["zone"])?,
            from: f["at"].as_f64().ok_or("missing jam time")?,
            to: f["until"].as_f64().unwrap_or(f64::INFINITY),
            body: None,
            caught: false,
        })
    }
    fn apply(&mut self, world: &mut World, candidates: &[u32]) -> Result<(), String> {
        if self.caught {
            if let Some(id) = self.body.take() {
                pin(world, id, false)?;
            }
        } else {
            for &id in candidates {
                if pin(world, id, true)? {
                    self.caught = true;
                    self.body = Some(id);
                    break;
                }
            }
        }
        Ok(())
    }
}

fn action(world: &mut World, event: &Value) -> Result<(), String> {
    match event["type"].as_str() {
        Some("writePlcVars" | "forceTag" | "setForces" | "controlMachinePlc") => {
            world.plc_command(event)
        }
        Some("freezeBody" | "moveBody" | "holdBody" | "setHoldTarget" | "setPilotBody"
            | "cameraResult")
            if world.control(event)? =>
        {
            Ok(())
        }
        _ => Err(format!("unsupported test action {}", event["type"])),
    }
}

fn queue(
    schedule: &mut Observer,
    phase: usize,
    events: &[Value],
    duration: f64,
    hz: f64,
) -> Result<(), String> {
    let steps = schedule.steps(duration, hz);
    for (index, event) in events.iter().enumerate() {
        let time = event["at"]
            .as_f64()
            .filter(|&t| t >= 0. && t < duration)
            .ok_or("event outside the test")?;
        if phase == 2 && schedule.first_step(time, hz) >= steps {
            return Err("action after final step".into());
        }
        schedule.enqueue(phase, time, index as i32);
    }
    schedule.prepare(phase);
    Ok(())
}

/// Normalize only the value fields. Event times and windows stay in seconds.
pub fn normalize_times(spec: &mut Value) -> Result<(), String> {
    for (key, fields) in [
        ("inputs", &["value"][..]),
        (
            "checks",
            &["equals", "notEquals", "min", "max", "near", "tolerance"][..],
        ),
    ] {
        let Some(rows) = spec.get_mut(key).and_then(Value::as_array_mut) else {
            continue;
        };
        for row in rows {
            for field in fields {
                if let Some(raw) = row[*field].as_str()
                    && raw.contains('#')
                {
                    let value = oip_plc_compiler::time_literal_ms(raw)
                        .ok_or_else(|| format!("invalid TIME literal {raw}"))?;
                    row[*field] = value.into();
                }
            }
        }
    }
    Ok(())
}

pub fn validate(spec: &mut Value) -> Result<(), String> {
    normalize_times(spec)?;
    oip_project::validate_test(spec)
}

pub fn run(plan: Value, spec: &Value) -> Result<Value, String> {
    crate::ProjectPlan::from_plan(plan).trial(spec)
}

// An event inside the requested duration may still miss the last input phase.
fn check_interventions(
    schedule: &mut Observer,
    spec: &Value,
    hz: f64,
    steps: f64,
) -> Result<(), String> {
    for key in ["inputs", "uses", "actions", "faults"] {
        for (i, event) in list(spec, key)?.iter().enumerate() {
            let first = schedule.first_step(event["at"].as_f64().ok_or("missing event time")?, hz);
            if first >= steps {
                return Err(format!("{key}[{i}] falls after the last simulated step"));
            }
            if let Some(until) = event["until"].as_f64()
                && first >= schedule.first_step(until, hz)
            {
                return Err(format!(
                    "{key}[{i}] ends before a simulated step can observe it"
                ));
            }
        }
    }
    Ok(())
}

pub(crate) fn run_bound(
    plan: &Value,
    prepared: &crate::instance::Prepared,
    spec: &Value,
    request: &Value,
    experiment: bool,
) -> Result<Value, String> {
    let mut normalized = spec.clone();
    if experiment {
        normalize_times(&mut normalized)?;
        oip_project::validate_experiment(&normalized)?;
    } else {
        validate(&mut normalized)?;
    }
    let spec = &normalized;
    let duration = spec["duration"]
        .as_f64()
        .filter(|&t| t > 0.)
        .ok_or("invalid test duration")?;
    let inputs = list(spec, "inputs")?;
    let uses = list(spec, "uses")?;
    let actions = list(spec, "actions")?;
    let checks = list(spec, "checks")?;
    let events = list(spec, "faults")?;
    let mut bus = faults::Bus::bind(plan, prepared.controller(), events)?;
    let mut jams = events
        .iter()
        .filter(|f| f["kind"] == "jam")
        .map(Jam::bind)
        .collect::<Result<Vec<_>, _>>()?;
    let period = spec
        .get("scanMs")
        .map(|ms| {
            ms.as_f64()
                .filter(|m| *m > 0.)
                .map(|ms| ms * 0.001)
                .ok_or("invalid scanMs")
        })
        .transpose()?;
    let mut world = prepared.world(period)?;
    let hz = world.hz() as f64;
    if experiment {
        world.cargo.completions = Some(crate::cargo::Completions {
            hz,
            count: 0,
            seconds: 0.,
        });
    }
    let mut schedule = Observer::default();
    let count = schedule.steps(duration, hz);
    if count > 9_007_199_254_740_991. {
        return Err("duration exceeds a safe number of steps".into());
    }
    let steps = count as u64;
    if steps == 0 {
        return Err("test shorter than one step".into());
    }
    if experiment {
        check_interventions(&mut schedule, spec, hz, count)?;
    }
    let mut evaluator = Checks::bind(&mut world, checks, duration, spec, request)?;
    world.collect_flow_facts();
    for (phase, rows) in [inputs, uses, actions].into_iter().enumerate() {
        queue(&mut schedule, phase, rows, duration, hz)?;
    }
    for u in uses {
        if u.get("link").is_some() || !world.operable().any(|name| u["part"] == name) {
            return Err(format!("unknown operator target {}", u["part"]));
        }
    }
    let mut overlay = Tags::new();
    // A jam samples the product rows before operator actions. Apply those
    // same IDs afterwards, even when an action moved a product.
    let mut transitions = Vec::with_capacity(jams.len());
    let mut candidates = Vec::new();
    for step in 0..steps {
        let time = step as f64 / hz;
        let mut touched = false;
        while let Ok(i) = usize::try_from(schedule.due(0, time)) {
            let event = &inputs[i];
            let tag = event["tag"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("missing input tag")?;
            let v = &event["value"];
            let value = if v["text"].is_string() {
                v["text"].clone()
            } else if v.is_boolean() || v.is_number() {
                v.clone()
            } else {
                return Err(format!("unsupported input value on {tag}"));
            };
            overlay.insert(tag.into(), value);
            touched = true;
        }
        if bus.advance(&mut world, &mut schedule, time, &overlay, touched)? {
            evaluator.overlay(&bus.inputs);
        }
        while let Ok(i) = usize::try_from(schedule.due(1, time)) {
            world.use_part(uses[i]["part"].as_str().ok_or("missing use target")?)?;
        }
        candidates.clear();
        for (i, jam) in jams.iter().enumerate() {
            let active = schedule.active(time, jam.from, jam.to);
            if active && !jam.caught {
                let start = candidates.len();
                candidates.extend(
                    world
                        .motion()
                        .filter_map(|(id, pose)| jam.zone.contains(pose).then_some(id)),
                );
                if candidates.len() != start {
                    transitions.push((i, start..candidates.len()));
                }
            } else if !active && jam.body.is_some() {
                transitions.push((i, 0..0));
            }
        }
        world.settle_scans()?;
        while let Ok(i) = usize::try_from(schedule.due(2, time)) {
            action(&mut world, &actions[i])?;
        }
        for (i, range) in transitions.drain(..) {
            jams[i].apply(&mut world, &candidates[range])?;
        }
        world
            .step()
            .map_err(|e| format!("step {}: {e}", step + 1))?;
        if world.guided_exit() {
            return Err("test requires transfer to general contact".into());
        }
        world.check_breakpoints();
        evaluator.step(&mut world, &bus, &jams);
    }
    if let Some(index) = jams.iter().position(|jam| !jam.caught) {
        return Err(format!("jam {index} caught no cargo"));
    }
    let mut result = json!({});
    evaluator.observations(&mut result);
    let (results, report) = evaluator.finish(&world, checks, duration);
    world.finish_flow();
    let (facts, overflow) = world.drain_events();
    let ok = results.iter().all(|r| r["ok"] == true);
    let mut verdict = json!({
        "ok":ok,"checks":results,"steps":steps,"hz":world.hz(),"scans":world.scans(),
        "final":world.checkpoint()?,"facts":facts,"factsOverflow":overflow,"report":report
    });
    if let Some(tally) = world.cargo.completions {
        let (spawned, completed, seconds) = match &world.guided {
            Some(line) => line.production(),
            None => (
                crate::bridge::cargo_spawned(world.contact_id()),
                tally.count,
                tally.seconds,
            ),
        };
        verdict["production"] = json!({
            "spawned":spawned, "live":world.products(), "completed":completed, "cycleSeconds":seconds
        });
    }
    if let Value::Object(extra) = result {
        verdict.as_object_mut().unwrap().extend(extra);
    }
    Ok(verdict)
}

/// An experiment keeps the same machine and checks. Events with the
/// same timestamp follow the base test's events in declaration order.
pub fn variant(base: &Value, variant: &Value, hz: f64) -> Result<Value, String> {
    let fields = variant.as_object().ok_or("expected a variant object")?;
    let mut result = base.clone();
    if !result.is_object() {
        return Err("expected a test object".into());
    }
    let mut schedule = Observer::default();
    let steps = schedule.steps(
        base["duration"].as_f64().ok_or("missing test duration")?,
        hz,
    );
    if variant["name"].as_str().is_none_or(|s| s.trim().is_empty()) {
        return Err("each variant needs a name".into());
    }
    result["name"] = variant["name"].clone();
    for (field, events) in fields {
        if field == "name" {
            continue;
        }
        if !matches!(field.as_str(), "inputs" | "actions" | "faults" | "uses") {
            return Err(format!("invalid variant field {field}"));
        }
        let mut combined = list(base, field)?.to_vec();
        for event in events.as_array().ok_or("expected an event array")? {
            if schedule.first_step(event["at"].as_f64().ok_or("missing event time")?, hz) >= steps {
                return Err("variant event falls after final step".into());
            }
            combined.push(event.clone());
        }
        result[field] = Value::Array(combined);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_qualified_array_expands_for_controller_wiring_and_faults() {
        let plan = json!({"binding":{"catalog":{"contact":[{
            "id":"eye","defaults":{"states":"Main::Panel.States"},
            "tagFields":[{"param":"states","dir":"out","stType":"DINT","length":3}]
        }]}}});
        let scene = json!({"parts":[
            {"id":"a","type":"part","packageId":"eye","params":{}},
            {"id":"b","type":"part","packageId":"eye","params":{"states":""}}
        ]});
        let fields = bind_fields(&plan, &scene);
        assert_eq!(fields.as_array().unwrap().len(), 3);
        assert_eq!(
            fields[2],
            json!({"part":"a","param":"states","tag":"Main::Panel.States[2]","dir":"out","stType":"DINT"})
        );
    }

    #[test]
    fn port_binding_observes_defaults_switches_and_address_spelling() {
        let plan = json!({"binding":{"catalog":{"contact":[{
            "id":"eye","defaults":{"enabled":true,"mode":"bit","signal":"%i02.003","distance":"Range"},
            "commsParam":"enabled","tagFields":[
                {"param":"signal","dir":"out","stType":"BOOL","visibleWhen":{"param":"mode","is":["bit","both"]}},
                {"param":"distance","dir":"out","stType":"REAL","visibleWhen":{"param":"mode","is":"analog"}}
            ]
        }]}}});
        let scene = json!({"parts":[
            {"id":"a","type":"part","packageId":"eye","params":{}},
            {"id":"b","type":"part","packageId":"eye","params":{"mode":"analog","distance":" Beam "}},
            {"id":"c","type":"part","packageId":"eye","params":{"enabled":false}},
            {"id":"d","type":"part","packageId":"eye","params":{"signal":" "}},
            {"id":"e","type":"part","packageId":"eye","params":{"signal":"Cell:: %ix003.1"}}
        ]});
        assert_eq!(
            bind_fields(&plan, &scene),
            json!([
                {"part":"a","param":"signal","tag":"%IX2.3","dir":"out","stType":"BOOL"},
                {"part":"b","param":"distance","tag":"Beam","dir":"out","stType":"REAL"},
                {"part":"e","param":"signal","tag":"Cell::%IX3.1","dir":"out","stType":"BOOL"}
            ])
        );
    }

    #[test]
    fn variants_append_events_in_order_without_changing_the_baseline() {
        let base = json!({"duration":1,"inputs":[{"at":0.1,"tag":"Run","value":true}],"checks":[{"at":1,"tag":"Run","equals":false}]});
        let test = variant(
            &base,
            &json!({"name":"held","inputs":[{"at":0.1,"tag":"Run","value":false}]}),
            60.,
        )
        .unwrap();
        assert_eq!(base["inputs"].as_array().unwrap().len(), 1);
        assert_eq!(test["inputs"][0]["value"], true);
        assert_eq!(test["inputs"][1]["value"], false);
        for item in [
            json!({"name":"changed","checks":[]}),
            json!({"name":"late","inputs":[{"at":0.999}]}),
            json!({"name":""}),
        ] {
            assert!(variant(&base, &item, 60.).is_err());
        }
    }

    #[test]
    fn duration_literals_leave_the_test_clock_in_seconds() {
        let mut test = json!({"inputs":[{"at":0.5,"value":"T#1m30s"}],"checks":[{"at":1,"near":"time#90s","tolerance":"T#1ms"}]});
        normalize_times(&mut test).unwrap();
        assert_eq!(test["inputs"][0]["at"], 0.5);
        assert_eq!(test["inputs"][0]["value"], 90000.);
        assert_eq!(test["checks"][0]["near"], 90000.);
        assert_eq!(test["checks"][0]["tolerance"], 1.);
        test["checks"][0]["near"] = "T#10us".into();
        assert!(normalize_times(&mut test).is_err());
    }
}
