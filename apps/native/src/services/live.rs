//! Live Link v1. Tokens, per-client grants and subscriptions last for one editor session.
use super::*;
use std::collections::BTreeSet;
use std::sync::Weak;

const RIGHTS: [&str; 4] = ["write", "force", "control", "load"];
const MAX_CHANGES: usize = 5_000;
const MAX_STREAMS: usize = 8;
const MAX_NAMES: usize = 20_000;
// The editor samples the union once. Bound distinct names even when streams share few tags.
const MAX_DISTINCT_NAMES: usize = 40_000;
const MAX_PACKETS: usize = 8;
const MAX_STREAM_BYTES: usize = 8 << 20;
const MAX_FEEDS: usize = 4;
const MAX_FEED_FPS: f64 = 60.0;
const BOUNDARY: &str = "oipframe";
const RTSP_PORT: u16 = 5191;
/// How many requests wait for the same answer.
const WAITING: usize = 4;
const CORS: &[(&str, &str)] = &[
    ("Access-Control-Allow-Origin", "*"),
    (
        "Access-Control-Allow-Headers",
        "authorization, content-type",
    ),
    ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
    ("Access-Control-Allow-Private-Network", "true"),
];

fn token() -> Option<String> {
    crate::platform::random_hex::<32>().ok()
}

fn permissions() -> Value {
    json!({"write":false,"force":false,"control":false,"load":false})
}

struct Watch {
    who: String,
    names: Option<BTreeSet<String>>,
    events: mpsc::SyncSender<Packet>,
    pending: Arc<AtomicUsize>,
}

/// Include the packet being written to a slow socket in the stream budget.
struct Packet {
    data: Box<str>,
    pending: Arc<AtomicUsize>,
}

impl Drop for Packet {
    fn drop(&mut self) {
        self.pending.fetch_sub(self.data.len(), Ordering::Relaxed);
    }
}

impl Watch {
    fn new(who: String, names: Option<BTreeSet<String>>) -> (Self, mpsc::Receiver<Packet>) {
        let (events, rx) = mpsc::sync_channel(MAX_PACKETS);
        let pending = Arc::new(AtomicUsize::new(0));
        (
            Self {
                who,
                names,
                events,
                pending,
            },
            rx,
        )
    }

    fn send(&self, data: String) -> bool {
        // Only the link lock holder adds bytes. A receiver can only free space.
        if data.len() > MAX_STREAM_BYTES - self.pending.load(Ordering::Relaxed) {
            return false;
        }
        self.pending.fetch_add(data.len(), Ordering::Relaxed);
        self.events
            .try_send(Packet {
                data: data.into_boxed_str(),
                pending: self.pending.clone(),
            })
            .is_ok()
    }
}

/// A status and the reason.
type Refusal = (u16, &'static str);

/// A token, or why there is none.
type Answer = Arc<OnceLock<Result<String, Refusal>>>;

pub(super) struct Link {
    listener: Option<Listener>,
    /// Absent while its port is in use by another program.
    rtsp: Option<rtsp::Server>,
    token: String,
    allowed: Value,
    clients: HashMap<String, Value>,
    refused: BTreeSet<String>,
    /// What the person is asked about, and what they say.
    asking: Option<(Value, Answer)>,
    streams: HashMap<u64, Watch>,
    feeds: HashMap<u64, String>,
    program: Value,
    forced: Value,
    state: Value,
}

impl Default for Link {
    fn default() -> Self {
        Self {
            listener: None,
            rtsp: None,
            token: String::new(),
            allowed: permissions(),
            clients: HashMap::new(),
            refused: BTreeSet::new(),
            asking: None,
            streams: HashMap::new(),
            feeds: HashMap::new(),
            program: Value::Null,
            forced: json!([]),
            state: json!({"running":false,"paused":false,"speed":1,"time":0,"fault":null}),
        }
    }
}

impl Link {
    fn rights(&self, who: &str) -> Option<&Value> {
        if who.is_empty() || self.token.is_empty() {
            return None;
        }
        if who == self.token {
            Some(&self.allowed)
        } else {
            self.clients.get(who).map(|c| &c["allowed"])
        }
    }

    fn settings(&self) -> Value {
        let connected: Vec<_> = self
            .streams
            .values()
            .map(|s| &s.who)
            .chain(self.feeds.values())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(|key| {
                let client = self.clients.get(key).unwrap_or(&Value::Null);
                json!({"name":client["name"],"origin":client["origin"]})
            })
            .collect();
        let rtsp = self.rtsp.as_ref().map(|s| format!("rtsp://127.0.0.1:{}", s.port()));
        json!({"enabled":self.listener.is_some(),"url":"http://127.0.0.1:5190","rtsp":rtsp,"token":self.token,"allowed":self.allowed,
            "clients":self.clients.values().collect::<Vec<_>>(),"refused":self.refused,"connected":connected})
    }

    fn hello(&self, who: &str) -> Value {
        json!({"oip":1,"app":"Open Industry Project","version":env!("OIP_BUILD_VERSION"),"allowed":self.rights(who),
            "program":self.program,"state":self.state,"forced":self.forced})
    }

    fn named(&self) -> impl Iterator<Item = &String> {
        self.streams
            .values()
            .flat_map(|s| s.names.iter().flatten())
    }

    fn can_watch(&self, names: Option<&BTreeSet<String>>) -> Result<(), Refusal> {
        if self.streams.len() >= MAX_STREAMS {
            return Err((503, "Too many streams"));
        }
        if let Some(names) = names {
            let union: BTreeSet<_> = self.named().chain(names).collect();
            if union.len() > MAX_DISTINCT_NAMES {
                return Err((503, "Too many distinct variable names across subscriptions"));
            }
        } else if self.program["variables"].as_u64().unwrap_or(0) > MAX_NAMES as u64 {
            return Err((400, "Name at most 20000 variables"));
        }
        Ok(())
    }

    fn changed(&self, page: &Page) {
        let names: BTreeSet<_> = self.named().collect();
        let all = self.streams.values().any(|s| s.names.is_none());
        page.emit(
            "want",
            if self.streams.is_empty() {
                Value::Null
            } else {
                json!({"all":all,"names":names})
            },
        );
        page.emit("link", self.settings());
    }

    fn publish(&mut self, page: &Page, what: &str, data: &Value) {
        match what {
            "detach" => {
                self.program = Value::Null;
                self.forced = json!([]);
                self.streams.clear();
                self.feeds.clear();
                self.changed(page);
                return;
            }
            "program" => {
                self.program = data.clone();
                self.forced = json!([]);
            }
            "forced" => self.forced = data.clone(),
            "state" => {
                let changed = ["running", "paused", "speed", "fault"]
                    .iter()
                    .any(|k| self.state[*k] != data[*k]);
                self.state = data.clone();
                if !changed {
                    return;
                }
            }
            "values" => self.state["time"] = data["time"].clone(),
            _ => return,
        }
        let mut failed = Vec::new();
        for (id, s) in &self.streams {
            let mut packet = String::new();
            let mut event = |name: &str, value: Value| {
                packet.push_str(&format!("event: {name}\ndata: {value}\n\n"))
            };
            match what {
                "program"
                    if s.names.is_none()
                        && self.program["variables"].as_u64().unwrap_or(0) > MAX_NAMES as u64 =>
                {
                    failed.push(*id);
                    continue;
                }
                "program" => event("hello", self.hello(&s.who)),
                "forced" => event("forced", json!({"names":data})),
                "state" => event("state", data.clone()),
                "values" => {
                    let mut values = serde_json::Map::new();
                    // The page appends values requested only by name after the listed ones.
                    let listed = data["listed"].as_u64().unwrap_or(0);
                    for (i, pair) in data["values"].as_array().into_iter().flatten().enumerate() {
                        if let Some(name) = pair[0].as_str()
                            && s.names
                                .as_ref()
                                .map_or((i as u64) < listed, |names| names.contains(name))
                        {
                            values.insert(name.to_string(), pair[1].clone());
                        }
                    }
                    if !values.is_empty() {
                        let mut frame = json!({"time":data["time"],"scan":data["scan"]});
                        frame["values"] = Value::Object(values);
                        event("values", frame)
                    }
                    let missing: Vec<_> = data["missing"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .filter(|n| s.names.as_ref().is_some_and(|names| names.contains(*n)))
                        .collect();
                    if !missing.is_empty() {
                        event("missing", json!({"names":missing}))
                    }
                }
                _ => {}
            }
            if !packet.is_empty() && !s.send(packet) {
                failed.push(*id)
            }
        }
        if !failed.is_empty() {
            for id in failed {
                self.streams.remove(&id);
            }
            self.changed(page);
        }
    }
}

impl Page {
    pub(super) fn live_command(self: &Arc<Self>, op: &str, data: &Value) -> Value {
        let mut error = String::new();
        if op == "link" && data == true && self.live.lock().unwrap().listener.is_none() {
            if std::env::var("OIP_LIVE").as_deref() == Ok("0") {
                error = "Live link disabled by OIP_LIVE".into();
            } else if confirm(
                "Enable Live link for this editor session?\n\nPrograms with a token can read the open simulation's variables. Only share the token with trusted clients. Changes require separate permissions.",
                &mut error,
            ) {
                let mut link = self.live.lock().unwrap();
                if self.open.load(Ordering::Acquire) {
                    match token()
                        .ok_or_else(|| "Token unavailable".to_string())
                        .and_then(|t| Listener::start(self, 5190, serve).map(|l| (l, t)))
                    {
                        Ok((listener, key)) => {
                            link.token = key;
                            link.rtsp = rtsp::Server::start(RTSP_PORT, Cameras::new(self, &listener.grant)).ok();
                            link.listener = Some(listener);
                        }
                        Err(e) => error = e,
                    }
                }
            }
        }
        let right = data["what"].as_str().unwrap_or("");
        let allow = op == "allow"
            && RIGHTS.contains(&right)
            && (data["on"] == false
                || (data["on"] == true
                    && confirm(&format!(
                        "Allow the Live link token in Settings to use the {right} permission?\n\nThis permits changing the simulation or its program. Only grant it if you trust every holder of this token."
                    ), &mut error)));
        let mut link = self.live.lock().unwrap();
        if op == "link" && data == false {
            *link = Link::default()
        }
        if link.listener.is_some() {
            match op {
                "publish" => {
                    link.publish(self, right, &data["value"]);
                    return Value::Null;
                }
                "allow" if allow => link.allowed[right] = data["on"].clone(),
                "rotate" => {
                    if let Some(key) = token() {
                        let old = std::mem::replace(&mut link.token, key);
                        link.streams.retain(|_, s| s.who != old);
                        link.feeds.retain(|_, who| *who != old);
                        link.changed(self);
                    }
                }
                "remove" => {
                    if let Some(key) = link
                        .clients
                        .iter()
                        .find(|(_, c)| c["id"] == *data)
                        .map(|(k, _)| k.clone())
                    {
                        link.clients.remove(&key);
                        link.streams.retain(|_, s| s.who != key);
                        link.feeds.retain(|_, who| *who != key);
                        link.changed(self);
                    }
                }
                "forget" => {
                    if let Some(origin) = data.as_str() {
                        link.refused.remove(origin);
                    }
                }
                _ => {}
            }
        }
        let mut state = link.settings();
        if !error.is_empty() {
            state["error"] = error.into()
        }
        state
    }
}

/// A client that does not read keeps this waiting. Let go of the link first.
fn reply(req: Request, status: u16, value: Value) {
    respond_with(req, status, value, CORS)
}

fn fail(req: Request, status: u16, why: &str) {
    reply(req, status, json!({"error":why}))
}

/// The token of a client that the person lets in.
fn pair(page: &Page, req: &mut Request, grant: &AtomicBool) -> Result<String, Refusal> {
    if req.method() != "POST" || !is_json(req) {
        return Err((400, "Expected JSON POST"));
    }
    let Some(data) = body(req, 4096) else {
        return Err((400, "Invalid pairing request"));
    };
    let name = data["name"].as_str().unwrap_or("").trim();
    let origin = req.header("Origin").unwrap_or("").to_owned();
    if name.is_empty()
        || name.chars().count() > 60
        || name.chars().any(moves_text)
        || (!origin.is_empty()
            && (origin.len() > 265
                || !(origin.starts_with("https://") || origin.starts_with("http://"))
                || !origin.bytes().all(|c| c.is_ascii_graphic())))
    {
        return Err((400, "Invalid client name or origin"));
    }
    let mut allowed = permissions();
    if let Some(requested) = data.get("wants") {
        let Some(list) = requested.as_array() else {
            return Err((400, "Invalid permission list"));
        };
        for item in list {
            let Some(right) = item.as_str().filter(|r| RIGHTS.contains(r)) else {
                return Err((400, "Invalid permission"));
            };
            if allowed[right] == true {
                return Err((400, "Duplicate permission"));
            }
            allowed[right] = true.into();
        }
    }
    let (answer, first) = {
        let mut link = page.live.lock().unwrap();
        if !grant.load(Ordering::Acquire)
            || link.refused.contains(&origin)
            || link.clients.len() >= 32
            || link.refused.len() >= 64
        {
            return Err((403, "Pairing unavailable"));
        }
        let this = json!([origin, name, allowed]);
        let first = link.asking.is_none();
        let (open, answer) = link.asking.get_or_insert_with(|| (this.clone(), Answer::default()));
        if *open != this || Arc::strong_count(answer) > WAITING {
            return Err((503, "Another question is open"));
        }
        (answer.clone(), first)
    };
    if first {
        let left = || Arc::strong_count(&answer) == 1 && req.gone();
        return answer.get_or_init(|| admit(page, grant, left, name, &origin, allowed)).clone();
    }
    // Others that ask the same wait until the person has answered. One that gives up frees its place.
    loop {
        if let Some(said) = answer.get() {
            return said.clone();
        }
        if req.gone() {
            return Err(LEFT);
        }
        thread::sleep(Duration::from_millis(100));
    }
}

/// Control characters, line separators and characters that set the direction of
/// writing could make the question read as another one.
fn moves_text(c: char) -> bool {
    c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

const LEFT: Refusal = (503, "The client has left");

/// Ask the person. `left` says whether nobody waits for the answer any more.
fn admit(page: &Page, grant: &AtomicBool, left: impl Fn() -> bool, name: &str, origin: &str, allowed: Value) -> Result<String, Refusal> {
    let source = if origin.is_empty() {
        "local program (unverified)"
    } else {
        origin
    };
    let wants: Vec<_> = RIGHTS.into_iter().filter(|right| allowed[*right] == true).collect();
    let rights = if wants.is_empty() {
        "read only".to_string()
    } else {
        format!("read values and use {}", wants.join(", "))
    };
    let yes = {
        let _one = DIALOG.lock().unwrap();
        grant.load(Ordering::Acquire) && prompt(&format!(
            "Allow a Live link client for this session?\n\nSource: {source}\nReported name: {name}\nRequested access: {rights}\n\nOnly approve a client you just asked to connect."
        ))
    };
    let mut link = page.live.lock().unwrap();
    if !grant.load(Ordering::Acquire) {
        return Err((403, "Link closed"));
    }
    link.asking = None;
    if !yes {
        link.refused.insert(origin.into());
        page.emit("link", link.settings());
        return Err((403, "Pairing refused"));
    }
    if left() {
        return Err(LEFT);
    }
    let key = token().ok_or((503, "Token unavailable"))?;
    let id = page.next.fetch_add(1, Ordering::Relaxed).to_string();
    let added = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    link.clients.insert(key.clone(),json!({"name":name,"id":id,"origin":(!origin.is_empty()).then_some(origin),"allowed":allowed,"added":added}));
    page.emit("link", link.settings());
    Ok(key)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 1000
}

fn valid_names(data: &Value, max: usize) -> bool {
    match (data.get("all"), data.get("names")) {
        (Some(Value::Bool(true)), None) => true,
        (None, Some(Value::Array(a))) => {
            !a.is_empty() && a.len() <= max && a.iter().all(|n| n.as_str().is_some_and(valid_name))
        }
        _ => false,
    }
}

fn valid(what: &str, d: &Value) -> bool {
    let program = d["program"].as_str().is_some_and(|s| !s.is_empty());
    match what {
        "stream" => valid_names(d, MAX_NAMES),
        "release" => program && valid_names(d, MAX_CHANGES),
        "write" | "force" => {
            program
                && d["values"].as_object().is_some_and(|m| {
                    !m.is_empty()
                        && m.len() <= MAX_CHANGES
                        && m.iter().all(|(k, v)| {
                            valid_name(k)
                                && (v.is_boolean()
                                    || v.is_number()
                                    || v.as_str().is_some_and(|s| s.len() <= 1024))
                        })
                })
        }
        "program" => {
            d["manifest"].is_object()
                && d.get("name")
                    .is_none_or(|s| s.as_str().is_some_and(|n| !n.is_empty() && n.len() <= 200))
                && d["wasm"].as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.len() <= 22_369_624
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"+/=".contains(&c))
                })
        }
        "control" => match d["action"].as_str() {
            Some("run" | "stop" | "pause" | "resume" | "reload") => true,
            Some("speed") => d["speed"].is_number(),
            Some("step") => {
                let args: Vec<_> = ["steps", "seconds", "until"]
                    .iter()
                    .filter_map(|k| d.get(*k))
                    .collect();
                args.len() <= 1 && args.iter().all(|v| v.is_number())
            }
            _ => false,
        },
        _ => false,
    }
}

fn subscribe(page: &Page, req: Request, who: String, d: Value, grant: &AtomicBool) {
    let id = page.next.fetch_add(1, Ordering::Relaxed);
    let begin = || {
        let mut link = page.live.lock().unwrap();
        if !grant.load(Ordering::Acquire) || link.rights(&who).is_none() {
            return Err((401, "Token revoked"));
        }
        let names = d["names"].as_array().map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        });
        link.can_watch(names.as_ref())?;
        let (watch, rx) = Watch::new(who, names);
        if !watch.send(format!(
            "event: hello\ndata: {}\n\n",
            link.hello(&watch.who)
        )) {
            return Err((503, "Stream byte limit exceeded"));
        }
        link.streams.insert(id, watch);
        link.changed(page);
        Ok(rx)
    };
    let rx = match begin() {
        Ok(rx) => rx,
        Err((status, why)) => return fail(req, status, why),
    };
    let _follower = Follower::new();
    let mut out = stream(req, "text/event-stream", &[("Access-Control-Allow-Origin", "*")]);
    while let Ok(out) = &mut out && grant.load(Ordering::Acquire) {
        let event = match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(e) => Some(e),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(_) => break,
        };
        let bytes = event
            .as_ref()
            .map_or(": keepalive\n\n", |e| &e.data)
            .as_bytes();
        if !page.live.lock().unwrap().streams.contains_key(&id) || out.chunk(bytes).is_err() {
            break;
        }
    }
    if let Ok(mut out) = out {
        let _ = out.chunk(b"");
    }
    let mut link = page.live.lock().unwrap();
    if link.streams.remove(&id).is_some() {
        link.changed(page)
    }
}

struct FrameOptions {
    format: &'static str,
    quality: f64,
    fps: Option<f64>,
}

struct CameraFrame {
    bytes: Vec<u8>,
    format: &'static str,
    time: f64,
    fps: f64,
}

pub(crate) fn percent_decode(raw: &str) -> Option<String> {
    let mut out = Vec::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn parse_frame_options(query: &str) -> Result<FrameOptions, &'static str> {
    let mut format = "jpeg";
    let mut quality = 0.85_f64;
    let mut fps = None;
    for pair in query.split('&').filter(|s| !s.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        match k {
            "format" => match v {
                "jpeg" => format = "jpeg",
                "png" => format = "png",
                _ => return Err("format is jpeg or png"),
            },
            "quality" => {
                let q = v.parse::<f64>().unwrap_or(f64::NAN);
                if !(q > 0.0 && q <= 1.0) {
                    return Err("quality is a number above 0, at most 1");
                }
                quality = q;
            }
            "fps" => {
                let f = v.parse::<f64>().unwrap_or(f64::NAN);
                if !(f > 0.0 && f <= MAX_FEED_FPS) {
                    return Err("fps is a number above 0, at most 60");
                }
                fps = Some(f);
            }
            _ => {}
        }
    }
    Ok(FrameOptions { format, quality, fps })
}

fn ask_frame(page: &Page, camera: &str, opts: &FrameOptions) -> Result<CameraFrame, (u16, String)> {
    let Some(answer) = page.ask(
        "ask",
        json!({ "what": "frame", "data": { "camera": camera, "format": opts.format, "quality": opts.quality } }),
    ) else {
        return Err((503, "Editor unavailable".into()));
    };
    if let Some(error) = answer.get("error").and_then(Value::as_str) {
        return Err((404, error.into()));
    }
    let format = match answer.get("format").and_then(Value::as_str) {
        Some("jpeg") => "jpeg",
        Some("png") => "png",
        _ => return Err((503, "Editor unavailable".into())),
    };
    let fps = answer.get("fps").and_then(Value::as_f64).filter(|f| f.is_finite() && *f > 0.0)
        .ok_or_else(|| (503, "Editor unavailable".into()))?;
    let time = answer.get("time").and_then(Value::as_f64).filter(|t| t.is_finite()).unwrap_or(0.0);
    let encoded = answer.get("bytes").and_then(Value::as_str)
        .ok_or_else(|| (503, "Editor unavailable".into()))?;
    let bytes = BASE64_STANDARD.decode(encoded).map_err(|_| (503, "Editor unavailable".into()))?;
    Ok(CameraFrame { bytes, format, time, fps })
}

/// A stream of pictures that counts towards the limit. It ends when its client loses access.
struct Feed {
    page: Arc<Page>,
    grant: Arc<AtomicBool>,
    id: u64,
    _follower: Follower,
}

impl Feed {
    fn open(page: &Arc<Page>, grant: &Arc<AtomicBool>, who: String) -> Result<Self, Refusal> {
        let id = page.next.fetch_add(1, Ordering::Relaxed);
        let mut link = page.live.lock().unwrap();
        if !grant.load(Ordering::Acquire) || link.rights(&who).is_none() {
            return Err((401, "Token revoked"));
        }
        if link.feeds.len() >= MAX_FEEDS {
            return Err((503, "Too many camera feeds"));
        }
        link.feeds.insert(id, who);
        link.changed(page);
        drop(link);
        Ok(Self { page: page.clone(), grant: grant.clone(), id, _follower: Follower::new() })
    }

    fn allowed(&self) -> bool {
        self.grant.load(Ordering::Acquire) && self.page.live.lock().unwrap().feeds.contains_key(&self.id)
    }
}

impl Drop for Feed {
    fn drop(&mut self) {
        let mut link = self.page.live.lock().unwrap();
        if link.feeds.remove(&self.id).is_some() {
            link.changed(&self.page);
        }
    }
}

/// The cameras as the RTSP server asks for them. The password is a token of the link.
struct Cameras {
    page: Weak<Page>,
    grant: Arc<AtomicBool>,
}

impl Cameras {
    fn new(page: &Arc<Page>, grant: &Arc<AtomicBool>) -> Self {
        Self { page: Arc::downgrade(page), grant: grant.clone() }
    }
}

fn rtsp_picture(page: &Page, camera: &str) -> Result<rtsp::Picture, rtsp::Refusal> {
    let opts = FrameOptions { format: "jpeg", quality: 0.85, fps: None };
    match ask_frame(page, camera, &opts) {
        // a depth picture is not a JPEG
        Ok(frame) if frame.format != "jpeg" => Err(rtsp::UNSUPPORTED),
        Ok(frame) => Ok(rtsp::Picture { jpeg: frame.bytes, fps: frame.fps.min(MAX_FEED_FPS) }),
        Err((404, _)) => Err(rtsp::NOT_FOUND),
        Err(_) => Err(rtsp::UNAVAILABLE),
    }
}

impl rtsp::Source for Cameras {
    fn admits(&self, password: &str) -> bool {
        self.grant.load(Ordering::Acquire)
            && self.page.upgrade().is_some_and(|p| p.live.lock().unwrap().rights(password).is_some())
    }

    fn picture(&self, path: &str) -> Result<rtsp::Picture, rtsp::Refusal> {
        rtsp_picture(&*self.page.upgrade().ok_or(rtsp::UNAVAILABLE)?, path)
    }

    fn play(&self, path: &str, password: &str) -> Result<Box<dyn rtsp::Pictures>, rtsp::Refusal> {
        let page = self.page.upgrade().ok_or(rtsp::UNAVAILABLE)?;
        let feed = Feed::open(&page, &self.grant, password.to_owned()).map_err(|(status, _)| match status {
            503 => rtsp::BUSY,
            _ => rtsp::UNAUTHORIZED,
        })?;
        Ok(Box::new((feed, path.to_owned())))
    }
}

impl rtsp::Pictures for (Feed, String) {
    fn next(&mut self) -> Option<rtsp::Picture> {
        self.0.allowed().then(|| rtsp_picture(&self.0.page, &self.1).ok())?
    }
}

fn serve_camera(
    page: &Arc<Page>,
    req: Request,
    who: String,
    camera: &str,
    mode: &str,
    opts: FrameOptions,
    grant: &Arc<AtomicBool>,
) {
    if mode == "frame" {
        match ask_frame(page, camera, &opts) {
            Err((status, why)) => fail(req, status, &why),
            Ok(frame) => {
                let mime = format!("image/{}", frame.format);
                let time = frame.time.to_string();
                let mut headers = Vec::with_capacity(CORS.len() + 5);
                headers.extend_from_slice(CORS);
                headers.push(("Cache-Control", "no-store"));
                headers.push(("X-Content-Type-Options", "nosniff"));
                headers.push(("Content-Type", &mime));
                headers.push(("X-OIP-Time", &time));
                headers.push(("Access-Control-Expose-Headers", "X-OIP-Time"));
                req.respond(200, &headers, &frame.bytes);
            }
        }
        return;
    }
    let feed = match Feed::open(page, grant, who) {
        Ok(feed) => feed,
        Err((status, why)) => return fail(req, status, why),
    };
    let mut req = Some(req);
    let mut out: Option<Stream> = None;
    let boundary_mime = format!("multipart/x-mixed-replace; boundary={BOUNDARY}");
    while feed.allowed() {
        let started = Instant::now();
        match ask_frame(page, camera, &opts) {
            Err((status, why)) => {
                if let Some(req) = req.take() {
                    fail(req, status, &why);
                } else if let Some(out) = &mut out {
                    let _ = out.chunk(format!("--{BOUNDARY}--\r\n").as_bytes());
                }
                break;
            }
            Ok(frame) => {
                if let Some(req) = req.take() {
                    let Ok(opened) = stream(req, &boundary_mime, CORS) else {
                        break;
                    };
                    out = Some(opened);
                }
                let Some(stream_out) = &mut out else { break };
                let head = format!(
                    "--{BOUNDARY}\r\nContent-Type: image/{}\r\nContent-Length: {}\r\nX-OIP-Time: {}\r\n\r\n",
                    frame.format,
                    frame.bytes.len(),
                    frame.time,
                );
                if stream_out.chunk(head.as_bytes()).is_err()
                    || stream_out.chunk(&frame.bytes).is_err()
                    || stream_out.chunk(b"\r\n").is_err()
                {
                    break;
                }
                let rate = opts.fps.unwrap_or(frame.fps).min(frame.fps).min(MAX_FEED_FPS);
                let period = Duration::from_secs_f64(1.0 / rate);
                let deadline = started + period;
                while let Some(rem) = deadline.checked_duration_since(Instant::now()) {
                    if !feed.allowed() {
                        break;
                    }
                    std::thread::sleep(rem.min(Duration::from_millis(50)));
                }
            }
        }
    }
    if let Some(mut out) = out {
        let _ = out.chunk(b"");
    }
}

fn serve(page: Arc<Page>, mut req: Request, grant: Arc<AtomicBool>) {
    if req.method() == "OPTIONS" {
        return reply(req, 204, Value::Null);
    }
    let (raw_path, query) = req.url().split_once('?').unwrap_or((req.url(), ""));
    let what = raw_path.strip_prefix("/v1/").unwrap_or("").to_string();
    let query = query.to_string();
    if what == "pair" {
        return match pair(&page, &mut req, &grant) {
            Ok(token) => reply(req, 200, json!({"token":token})),
            Err((status, why)) => fail(req, status, why),
        };
    }
    let who = req.header("Authorization")
        .and_then(|h| h.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_string();
    let hello = {
        let link = page.live.lock().unwrap();
        (link.rights(&who).is_some() && grant.load(Ordering::Acquire)).then(|| link.hello(&who))
    };
    let Some(hello) = hello else {
        return fail(req, 401, "Token required");
    };
    if let Some(rest) = what.strip_prefix("cameras/")
        && let Some((raw_id, mode)) = rest.split_once('/')
        && !raw_id.is_empty()
        && !mode.contains('/')
        && matches!(mode, "frame" | "feed")
    {
        if req.method() != "GET" {
            return fail(req, 405, "Expected GET");
        }
        let Some(camera) = percent_decode(raw_id) else {
            return fail(req, 400, "Invalid camera id");
        };
        let opts = match parse_frame_options(&query) {
            Ok(opts) => opts,
            Err(why) => return fail(req, 400, why),
        };
        return serve_camera(&page, req, who, &camera, mode, opts, &grant);
    }
    if matches!(what.as_str(), "hello" | "variables" | "cameras") {
        if req.method() != "GET" {
            return fail(req, 405, "Expected GET");
        }
        if what == "hello" {
            return reply(req, 200, hello);
        }
        if what == "variables" && hello["program"].is_null() {
            return reply(req, 200, json!({"program":null,"variables":[]}));
        }
        let Some(list) = page
            .ask("ask", json!({"what":what}))
            .filter(Value::is_array)
        else {
            return fail(req, 503, "Editor unavailable");
        };
        let same = {
            let link = page.live.lock().unwrap();
            link.rights(&who).is_some() && link.program == hello["program"]
        };
        if !same {
            return fail(req, 409, "Session changed");
        }
        return reply(
            req,
            200,
            if what == "variables" {
                json!({"program":hello["program"]["id"],"variables":list})
            } else {
                json!({"cameras":list})
            },
        );
    }
    let right = match what.as_str() {
        "write" | "control" | "force" => what.as_str(),
        "release" => "force",
        "program" => "load",
        "stream" => "",
        _ => return fail(req, 404, "Unknown endpoint"),
    };
    if req.method() != "POST" {
        return fail(req, 405, "Expected POST");
    }
    if !right.is_empty() && hello["allowed"][right] != true {
        return fail(req, 403, "Permission required");
    }
    let max = if what == "program" { 40 << 20 } else { 1 << 20 };
    let Some(d) = body(&mut req, max).filter(|d| valid(&what, d)) else {
        return fail(req, 400, "Invalid request");
    };
    if what == "stream" {
        return subscribe(&page, req, who, d, &grant);
    }
    let (allowed, same) = {
        let link = page.live.lock().unwrap();
        let allowed = grant.load(Ordering::Acquire) && link.rights(&who).is_some_and(|r| r[right] == true);
        (allowed, !matches!(right, "write" | "force") || link.program["id"] == d["program"])
    };
    if !allowed {
        return fail(req, 403, "Permission revoked");
    }
    if !same {
        return fail(req, 409, "Program changed");
    }
    let Some(answer) = page
        .ask("ask", json!({"what":what,"data":d}))
        .filter(Value::is_object)
    else {
        return fail(req, 503, "Editor unavailable");
    };
    reply(
        req,
        if answer.get("error").is_some() {
            409
        } else {
            200
        },
        answer,
    )
}

#[cfg(test)]
mod tests {
    use super::super::tests::{ALONE, PERSON, http, send};
    use super::*;
    #[test]
    fn token_checks_per_client_permissions_and_revocation() {
        let (page, _rx) = Page::new("test");
        {
            let mut link = page.live.lock().unwrap();
            link.listener = Some(Listener::start(&page, 0, serve).unwrap());
            link.token = "test".into();
            link.clients
                .insert("paired".into(), json!({"id":"42","allowed":{"write":true}}));
            link.program = json!({"id":"current","variables":1});
        }
        let master = "Authorization: Bearer test\r\n";
        let paired = "Authorization: Bearer paired\r\n";
        let get = |h: &str| http(&page, "/v1/hello", h, Value::Null, serve);
        let write = |h: &str| {
            http(
                &page,
                "/v1/write",
                h,
                json!({"program":"old","values":{"run":true}}),
                serve,
            )
        };
        assert_eq!(get("").0, 401);
        assert_eq!(get(master).1["allowed"]["write"], false);
        assert_eq!(get(paired).1["allowed"]["write"], true);
        assert_eq!(write(master).0, 403);
        assert_eq!(write(paired).0, 409);
        page.live_command("rotate", &Value::Null);
        assert_eq!(get(master).0, 401);
        assert_eq!(get(paired).0, 200);
        page.live_command("remove", &json!("42"));
        assert_eq!(get(paired).0, 401);
        page.live_command("link", &json!(false));
        assert_eq!(page.live.lock().unwrap().settings()["token"], "");
    }

    #[test]
    fn requests_that_ask_the_same_share_one_question() {
        let _alone = ALONE.lock().unwrap();
        let (page, _rx) = Page::new("test");
        page.live.lock().unwrap().token = "test".into();
        let ask = |origin: &str, name: &str| {
            let (page, origin) = (page.clone(), format!("Origin: {origin}\r\n"));
            let data = json!({"name":name,"wants":["write"]});
            thread::spawn(move || http(&page, "/v1/pair", &origin, data, serve))
        };
        let waiting = |n: usize| {
            while page.live.lock().unwrap().asking.as_ref().is_none_or(|(_, a)| Arc::strong_count(a) <= n) {
                thread::yield_now();
            }
        };
        let (a, b) = ("https://a.example", "https://b.example");
        // While the test holds this, nobody answers.
        let mut person = PERSON.lock().unwrap();
        let mut first = vec![ask(a, "Förderband")];
        waiting(1);
        assert_eq!(ask(a, "Other").join().unwrap().0, 503);
        assert_eq!(ask(b, "Förderband").join().unwrap().0, 503);
        assert_eq!(ask(b, "Read\u{202e}only").join().unwrap().0, 400);
        first.extend((1..WAITING).map(|_| ask(a, "Förderband")));
        waiting(WAITING);
        assert_eq!(ask(a, "Förderband").join().unwrap().0, 503);
        *person = (true, 0);
        drop(person);
        let first: Vec<_> = first.into_iter().map(|one| one.join().unwrap()).collect();
        let token = first[0].1["token"].as_str().unwrap();
        assert!(first.iter().all(|one| one.0 == 200 && one.1["token"] == token));
        assert_eq!(page.live.lock().unwrap().rights(token).unwrap()["write"], true);

        // A busy moment was no answer. A No is one, and is not asked for again.
        PERSON.lock().unwrap().0 = false;
        assert_eq!(ask(b, "Other").join().unwrap().1["error"], "Pairing refused");
        assert_eq!(ask(b, "Other").join().unwrap().1["error"], "Pairing unavailable");
        assert_eq!(PERSON.lock().unwrap().1, 2);
        assert_eq!(page.live.lock().unwrap().clients.len(), 1);
    }

    #[test]
    fn a_client_that_gives_up_frees_its_place_and_is_not_kept() {
        let _alone = ALONE.lock().unwrap();
        let (page, _rx) = Page::new("test");
        page.live.lock().unwrap().token = "test".into();
        let ask = || send(&page, "/v1/pair", "", json!({"name":"Impatient"}), serve);
        let until = |n: usize| {
            while page.live.lock().unwrap().asking.as_ref().map_or(0, |(_, a)| Arc::strong_count(a)) != n {
                thread::yield_now();
            }
        };
        let mut person = PERSON.lock().unwrap();
        let (_server, first) = ask();
        until(2);
        let (_servers, others): (Vec<_>, Vec<_>) = (1..WAITING).map(|_| ask()).unzip();
        until(WAITING + 1);
        drop(others);
        until(2);
        drop(first);
        *person = (true, 0);
        drop(person);
        until(0);
        assert!(page.live.lock().unwrap().clients.is_empty());
    }

    #[test]
    fn a_client_that_never_reads_does_not_hold_the_link() {
        let (page, _rx) = Page::new("test");
        let (server, same) = (Server::bind(0).unwrap(), page.clone());
        let mut client = std::net::TcpStream::connect(server.address().unwrap()).unwrap();
        let _server = server.run(move |req| serve(same.clone(), req, Arc::new(AtomicBool::new(true)))).unwrap();
        // The answers fill the connection until nobody takes another request from it.
        client.set_write_timeout(Some(Duration::from_secs(1))).unwrap();
        let many = b"GET /v1/hello HTTP/1.1\r\n\r\n".repeat(1000);
        let full = (0..10_000).any(|_| client.write_all(&many).is_err());
        assert!(full, "The server went on");
        let (done, rest) = mpsc::channel();
        thread::spawn(move || done.send(page.live_command("link", &json!(false))));
        assert_eq!(rest.recv_timeout(Duration::from_secs(3)).unwrap()["enabled"], false);
    }

    #[test]
    fn subscriptions_select_requested_variables_and_reject_bad_changes() {
        let (page, _) = Page::new("test");
        let (watch, rx) = Watch::new("private".into(), Some(BTreeSet::from(["motor".into()])));
        let mut link = Link::default();
        link.streams.insert(1, watch);
        link.publish(
            &page,
            "values",
            &json!({"time":1,"scan":2,"values":[["motor",true],["private",10]],"missing":[]}),
        );
        let event = rx.try_recv().unwrap();
        assert!(event.data.contains("motor") && !event.data.contains("private"));
        assert!(!valid(
            "release",
            &json!({"program":"id","names":["a"],"all":true})
        ));
        assert!(!valid(
            "control",
            &json!({"action":"step","seconds":2,"steps":3})
        ));
        assert!(!valid("write", &json!({"program":"id","values":{"x":{}}})));
        assert!(valid(
            "force",
            &json!({"program":"id","values":{"x":false}})
        ));
    }

    #[test]
    fn wide_subscriptions_preserve_one_scan_and_only_the_requested_names() {
        let (page, _events) = Page::new("test");
        let mut link = Link::default();
        let names: Vec<_> = ["Eye", "Lamp"]
            .into_iter()
            .flat_map(|tag| (0..10_000).map(move |i| format!("{tag}[{i}]")))
            .collect();
        let mut request = json!({"names":names});
        assert!(request.to_string().len() < 1 << 20);
        assert!(valid("stream", &request));
        request["names"]
            .as_array_mut()
            .unwrap()
            .push(json!("Extra"));
        assert!(!valid("stream", &request));
        assert!(!valid("stream", &json!({"names":["Eye"],"all":true})));
        assert!(!valid("stream", &json!({"names":[""]})));
        assert!(!valid("stream", &json!({"names":["X".repeat(1001)]})));
        assert!(valid(
            "release",
            &json!({"program":"id","names":&names[..5_000]})
        ));
        assert!(!valid(
            "release",
            &json!({"program":"id","names":&names[..5_001]})
        ));
        let writes: serde_json::Map<_, _> = names
            .iter()
            .take(5_001)
            .map(|name| (name.clone(), Value::Bool(false)))
            .collect();
        let edit = json!({"program":"id","values":writes});
        assert!(!valid("force", &edit));
        assert!(!valid("write", &edit));

        link.program = json!({"variables":20_000});
        assert!(link.can_watch(None).is_ok());
        let (all, all_rx) = Watch::new("all".into(), None);
        link.streams.insert(1, all);
        let (watch, rx) = Watch::new("named".into(), Some(names.iter().cloned().collect()));
        assert!(link.can_watch(watch.names.as_ref()).is_ok());
        link.streams.insert(2, watch);

        let mut pairs = vec![json!(["Status", 12])];
        pairs.extend(names.iter().enumerate().map(|(i, name)| json!([name, i])));
        link.publish(
            &page,
            "values",
            &json!({"scan":43,"time":1.2,"listed":1,"values":pairs}),
        );
        let packet = rx.try_recv().unwrap();
        let payload: Value =
            serde_json::from_str(packet.data.strip_prefix("event: values\ndata: ").unwrap())
                .unwrap();
        assert_eq!(payload["scan"], 43);
        assert_eq!(payload["time"], 1.2);
        assert_eq!(payload["values"].as_object().unwrap().len(), 20_000);
        assert_eq!(payload["values"]["Eye[9999]"], 9_999);
        assert_eq!(payload["values"]["Lamp[9999]"], 19_999);
        assert!(payload["values"].get("Status").is_none());
        assert!(rx.try_recv().is_err());
        let all_packet = all_rx.try_recv().unwrap();
        assert!(all_packet.data.contains("Status") && !all_packet.data.contains("Lamp"));
        link.publish(&page, "program", &json!({"variables":20_001}));
        assert_eq!(link.can_watch(None).unwrap_err().0, 400);
        assert!(!link.streams.contains_key(&1));
        assert!(link.streams.contains_key(&2));

        let more = names.iter().map(|n| format!("Other.{n}")).collect();
        assert!(link.can_watch(Some(&more)).is_ok());
        let (watch, _other) = Watch::new("other".into(), Some(more));
        link.streams.insert(3, watch);
        assert!(
            link.can_watch(Some(&BTreeSet::from(["Eye[9999]".into()])))
                .is_ok()
        );
        assert_eq!(
            link.can_watch(Some(&BTreeSet::from(["Extra".into()])))
                .unwrap_err()
                .0,
            503
        );
    }

    #[test]
    fn slow_streams_are_bounded_by_packets_and_bytes() {
        let (watch, rx) = Watch::new("slow".into(), None);
        assert!(watch.send("v".repeat(MAX_STREAM_BYTES)));
        let packet = rx.try_recv().unwrap();
        assert!(!watch.send("x".into()));
        drop(packet);
        for _ in 0..MAX_PACKETS {
            assert!(watch.send("x".into()));
        }
        assert!(!watch.send("x".into()));
        assert_eq!(watch.pending.load(Ordering::Relaxed), MAX_PACKETS);
        drop(rx);
        assert_eq!(watch.pending.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn camera_frames_and_feeds_validate_and_stream() {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        let (page, rx) = Page::new("test");
        let port = {
            let listener = Listener::start(&page, 0, serve).unwrap();
            let port = listener.port;
            let mut link = page.live.lock().unwrap();
            link.listener = Some(listener);
            link.token = "tok".into();
            port
        };
        let responder = page.clone();
        let worker = std::thread::spawn(move || {
            let mut count = 0u32;
            while let Ok(ev) = rx.recv_timeout(Duration::from_secs(3)) {
                if ev[0] != "ask" || ev[1]["what"] != "frame" {
                    continue;
                }
                let id = ev[1]["n"].as_u64().unwrap();
                let cam = ev[1]["data"]["camera"].as_str().unwrap_or("");
                let fmt = ev[1]["data"]["format"].as_str().unwrap_or("jpeg");
                let answer = if cam == "missing" {
                    json!({"error":"no such camera"})
                } else {
                    count += 1;
                    // Depth cameras answer PNG even when the client asked for JPEG.
                    let out_fmt = if cam == "depth1" { "png" } else { fmt };
                    json!({
                        "bytes": BASE64_STANDARD.encode([0x89, 0x50, 0x4e, 0x47]),
                        "format": out_fmt,
                        "time": 1.5,
                        "fps": 30.0,
                    })
                };
                if let Some(tx) = responder.calls.lock().unwrap().remove(&id) {
                    let _ = tx.send(answer);
                }
                if count >= 3 {
                    responder.live_command("rotate", &Value::Null);
                }
            }
        });
        let raw = |path: &str| {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            let req = format!(
                "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer tok\r\nConnection: close\r\n\r\n"
            );
            s.write_all(req.as_bytes()).unwrap();
            let mut out = Vec::new();
            s.read_to_end(&mut out).unwrap();
            String::from_utf8_lossy(&out).into_owned()
        };
        // Bad query parameter -> 400
        assert!(raw("/v1/cameras/cam1/frame?format=bmp").starts_with("HTTP/1.1 400"));
        assert!(raw("/v1/cameras/cam1/frame?quality=2").starts_with("HTTP/1.1 400"));
        // Unknown camera -> 404
        assert!(raw("/v1/cameras/missing/frame").starts_with("HTTP/1.1 404"));
        // Single PNG frame -> 200 with image/png and X-OIP-Time
        let frame = raw("/v1/cameras/cam%201/frame?format=png&quality=0.9");
        assert!(frame.starts_with("HTTP/1.1 200"));
        assert!(frame.contains("Content-Type: image/png"));
        assert!(frame.contains("X-OIP-Time: 1.5"));
        // Depth camera ignores default JPEG format and answers image/png.
        let depth_frame = raw("/v1/cameras/depth1/frame");
        assert!(depth_frame.starts_with("HTTP/1.1 200"));
        assert!(depth_frame.contains("Content-Type: image/png"));
        // MJPEG feed -> 200 multipart/x-mixed-replace, ends cleanly when token rotates
        let feed = raw("/v1/cameras/cam1/feed?fps=60&format=jpeg");
        assert!(feed.starts_with("HTTP/1.1 200"));
        assert!(feed.contains("multipart/x-mixed-replace; boundary=oipframe"));
        assert!(feed.contains("--oipframe\r\nContent-Type: image/jpeg"));
        // Wait: token rotated after feed closed above; restore token and test depth feed.
        {
            let mut link = page.live.lock().unwrap();
            link.token = "tok".into();
        }
        let depth_feed = raw("/v1/cameras/depth1/feed?fps=60&format=jpeg");
        assert!(depth_feed.starts_with("HTTP/1.1 200"));
        assert!(depth_feed.contains("--oipframe\r\nContent-Type: image/png"));
        page.close();
        let _ = worker.join();
    }

    #[test]
    fn rtsp_takes_a_token_and_ends_when_it_is_revoked() {
        use std::io::{Read, Write};
        let (page, rx) = Page::new("test");
        let port = {
            let listener = Listener::start(&page, 0, serve).unwrap();
            let mut link = page.live.lock().unwrap();
            let server = rtsp::Server::start(0, Cameras::new(&page, &listener.grant)).unwrap();
            let port = server.port();
            link.rtsp = Some(server);
            link.listener = Some(listener);
            link.token = "tok".into();
            assert_eq!(link.settings()["rtsp"], format!("rtsp://127.0.0.1:{port}"));
            port
        };
        let responder = page.clone();
        std::thread::spawn(move || {
            while let Ok(ev) = rx.recv() {
                if ev[0] != "ask" {
                    continue;
                }
                assert_eq!(ev[1]["data"]["format"], "jpeg");
                let answer = match ev[1]["data"]["camera"].as_str() {
                    Some("cam 1/eye") => json!({"bytes":BASE64_STANDARD.encode(include_bytes!("rtsp/fixtures/own-codes.jpg")),"format":"jpeg","time":0,"fps":60}),
                    Some("depth/eye") => json!({"bytes":"iVBORw==","format":"png","time":0,"fps":60}),
                    _ => json!({"error":"no such camera"}),
                };
                if let Some(tx) = responder.calls.lock().unwrap().remove(&ev[1]["n"].as_u64().unwrap()) {
                    let _ = tx.send(answer);
                }
            }
        });
        let connect = || {
            let stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            stream
        };
        let ask = |stream: &mut std::net::TcpStream, method: &str, camera: &str, token: &str| {
            let password = BASE64_STANDARD.encode(format!("oip:{token}"));
            let request = format!(
                "{method} rtsp://127.0.0.1:{port}/{camera} RTSP/1.0\r\nCSeq: 1\r\nAuthorization: Basic {password}\r\nTransport: RTP/AVP/TCP;interleaved=0-1\r\n\r\n"
            );
            stream.write_all(request.as_bytes()).unwrap();
            let mut chunk = [0; 2048];
            let n = stream.read(&mut chunk).unwrap();
            String::from_utf8_lossy(&chunk[..n]).into_owned()
        };
        let mut viewer = connect();
        for (camera, token, status) in
            [("cam%201/eye", "tok", 200), ("cam%201/eye", "other", 401), ("none/eye", "tok", 404), ("depth/eye", "tok", 415)]
        {
            let answer = ask(&mut viewer, "DESCRIBE", camera, token);
            assert!(answer.starts_with(&format!("RTSP/1.0 {status} ")), "{camera} {token}: {answer}");
        }
        // RTSP and HTTP streams share one limit.
        let mut viewers: Vec<_> = (0..=MAX_FEEDS).map(|_| connect()).collect();
        let played: Vec<_> = viewers
            .iter_mut()
            .map(|v| {
                assert!(ask(v, "SETUP", "cam%201/eye", "tok").starts_with("RTSP/1.0 200"));
                ask(v, "PLAY", "cam%201/eye", "tok")[9..12].to_owned()
            })
            .collect();
        assert_eq!(played, ["200", "200", "200", "200", "453"]);
        assert_eq!(page.live.lock().unwrap().feeds.len(), MAX_FEEDS);
        page.live_command("rotate", &Value::Null);
        for mut viewer in viewers.drain(..MAX_FEEDS) {
            // the server closes the connection, or drops it with data under way
            let _ = viewer.read_to_end(&mut Vec::new()).inspect_err(|e| assert_ne!(e.kind(), std::io::ErrorKind::WouldBlock));
        }
        page.live_command("link", &json!(false));
        assert!(page.live.lock().unwrap().rtsp.is_none());
        page.close();
    }
}
