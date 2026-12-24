//! Optional desktop transports. A page owns one event stream and all of its grants.
//! The private host checks the origin and launch capability before dispatch.
mod clients;
pub(crate) mod live;
mod mcp;
mod model;
mod plc;
#[cfg(test)]
mod tests;

use crate::http::{Request, Running, Server, Stream};
use crate::project_files::ProjectFiles;
use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Default)]
struct Hub {
    page: Mutex<Option<Arc<Page>>>,
    projects: Option<Arc<ProjectFiles>>,
    /// Kept across a shell-initiated project reload (open_project / new_project).
    reloading_agent: AtomicBool,
    agent_listener: Mutex<Option<Listener>>,
}

#[derive(Default)]
pub(crate) struct Services {
    hwnd: isize,
    hub: Arc<Hub>,
}

/// The largest request of the editor, which is a picture of 4096 x 3072 pixels.
const MAX_BODY: usize = 48 << 20;

struct Page {
    key: String,
    open: AtomicBool,
    events: mpsc::SyncSender<Value>,
    next: &'static AtomicU64,
    calls: Mutex<HashMap<u64, mpsc::SyncSender<Value>>>,
    /// the pixels of the replies that had any, by the number of the call
    pictures: Mutex<HashMap<u64, Vec<u8>>>,
    hub: Arc<Hub>,
    agent: Mutex<mcp::Agent>,
    live: Mutex<live::Link>,
    plc: Mutex<plc::Sockets>,
    clients: clients::Clients,
}

impl Services {
    pub fn new(hwnd: isize, projects: Option<Arc<ProjectFiles>>) -> Self {
        Self {
            hwnd,
            hub: Arc::new(Hub { projects, ..Hub::default() }),
        }
    }
    pub fn serve(&self, mut req: Request) {
        // A picture comes as it is, with its reply in a header. As base64 in JSON it takes several times as long.
        let head = req.header("X-OIP-Reply").and_then(|h| serde_json::from_str::<Value>(h).ok());
        let (head, picture) = match head {
            Some(head) => (Some(head), req.body(MAX_BODY)),
            None => (body(&mut req, MAX_BODY), None),
        };
        let Some(body) = head else {
            return respond(req, 400, json!({"error":"Invalid native request"}));
        };
        let key = body["page"].as_str().unwrap_or("");
        let op = body["op"].as_str().unwrap_or("");
        if key.len() != 36 {
            return respond(req, 400, json!({"error":"Missing page"}));
        }
        if op == "events" {
            let (page, rx) = Page::with_hub(key, Arc::clone(&self.hub));
            let old = self.hub.page.lock().unwrap().replace(page.clone());
            if let Some(old) = old {
                old.close();
            }
            if self.hub.reloading_agent.load(Ordering::Acquire)
                && self.hub.agent_listener.lock().unwrap().is_some()
            {
                let _ = page.emit("door", json!({"enabled":true,"url":"http://127.0.0.1:5189/mcp"}));
            }
            let out = stream(req, "application/x-ndjson", &[]).and_then(|mut out| {
                out.chunk(b"\n")?;
                while page.open.load(Ordering::Acquire) {
                    let line = match rx.recv_timeout(Duration::from_secs(2)) {
                        Ok(event) => format!("{event}\n"),
                        Err(mpsc::RecvTimeoutError::Timeout) => "\n".to_string(),
                        Err(_) => break,
                    };
                    out.chunk(line.as_bytes())?;
                }
                Ok(out)
            });
            page.close();
            if let Ok(mut out) = out {
                let _ = out.chunk(b"");
            }
            return;
        }
        let page = self.hub.page.lock().unwrap().clone();
        let Some(page) = page.filter(|s| s.key == key && s.open.load(Ordering::Acquire)) else {
            return respond(req, 410, json!({"error":"Native service session closed"}));
        };
        let data = &body["data"];
        let result = match op {
            "close" => {
                page.close();
                Value::Null
            }
            "capture" => {
                let scale = data["scale"].as_f64().filter(|s| s.is_finite() && *s > 0.0).unwrap_or(1.0);
                let px = |k: &str| (data[k].as_f64().unwrap_or(0.0) * scale).round() as i32;
                let (x, y, w, h) = (px("x"), px("y"), px("width"), px("height"));
                match crate::chromium::capture_region(self.hwnd, x, y, w, h, 1280) {
                    Some(png) => json!({ "mimeType": "image/png", "data": BASE64_STANDARD.encode(png) }),
                    None => Value::Null,
                }
            }
            "readModel" => model::read_model(data.as_str().unwrap_or("")),
            "reply" => {
                let answered = data["id"].as_u64().and_then(|n| {
                    let mut calls = page.calls.lock().unwrap();
                    let tx = calls.remove(&n)?;
                    // Under the lock, so that a call that gives up at this moment still finds and drops the pixels.
                    if let Some(picture) = picture {
                        page.pictures.lock().unwrap().insert(n, picture);
                    }
                    Some(tx)
                });
                if let Some(tx) = answered {
                    let _ = tx.send(data["value"].clone());
                }
                Value::Null
            }
            "agent" | "tools" => page.agent_command(op, data),
            "link" | "rotate" | "remove" | "forget" | "allow" | "publish" => {
                page.live_command(op, data)
            }
            "listen" | "connect" | "poll" => match page.reserve_link(op, data) {
                Some((link, generation)) => page.approve_link(op, data, link, generation),
                None => json!({"error":"Invalid link","id":0}),
            },
            "write" | "drop" | "disconnect" | "pollTags" => page.plc_command(op, data),
            "eip" | "ads" | "opcua" | "opcuaServer" | "gige" => page.client_command(op, data),
            _ => return respond(req, 400, json!({"error":"Unknown native operation"})),
        };
        respond(req, 200, result);
    }
}

impl Page {
    #[cfg(test)]
    fn new(key: &str) -> (Arc<Self>, mpsc::Receiver<Value>) {
        let hub = Arc::new(Hub::default());
        let (page, rx) = Self::with_hub(key, Arc::clone(&hub));
        *hub.page.lock().unwrap() = Some(page.clone());
        (page, rx)
    }

    fn with_hub(key: &str, hub: Arc<Hub>) -> (Arc<Self>, mpsc::Receiver<Value>) {
        // A delayed tool reply or socket write must never target a new session.
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let (tx, rx) = mpsc::sync_channel(128);
        let page = Arc::new(Self {
            key: key.to_string(),
            open: AtomicBool::new(true),
            events: tx,
            next: &NEXT_ID,
            calls: Mutex::default(),
            pictures: Mutex::default(),
            hub,
            agent: Mutex::default(),
            live: Mutex::default(),
            plc: Mutex::default(),
            clients: clients::Clients::default(),
        });
        (page, rx)
    }

    fn close(&self) {
        self.open.store(false, Ordering::Release);
        self.calls.lock().unwrap().clear();
        *self.agent.lock().unwrap() = mcp::Agent::default();
        if !self.hub.reloading_agent.load(Ordering::Acquire) {
            let is_current = self
                .hub
                .page
                .lock()
                .unwrap()
                .as_ref()
                .is_none_or(|p| p.key == self.key);
            if is_current {
                *self.hub.agent_listener.lock().unwrap() = None;
            }
        }
        *self.live.lock().unwrap() = live::Link::default();
        *self.plc.lock().unwrap() = plc::Sockets::default();
        self.clients.clear();
    }

    fn emit(&self, event: &str, data: Value) -> bool {
        if self.open.load(Ordering::Acquire) && self.events.try_send(json!([event, data])).is_ok() {
            return true;
        }
        // An overrun loses ordering guarantees. Retire the whole session.
        self.open.store(false, Ordering::Release);
        false
    }

    fn ask(&self, event: &str, data: Value) -> Option<Value> {
        self.ask_as(self.next.fetch_add(1, Ordering::Relaxed), event, data)
    }

    /// Ask with a number that the caller took.
    fn ask_as(&self, n: u64, event: &str, mut data: Value) -> Option<Value> {
        data[if event == "call" || event == "shell" { "id" } else { "n" }] = n.into();
        let (send, rx) = mpsc::sync_channel(1);
        self.calls.lock().unwrap().insert(n, send);
        // The page itself gives up a replay after 270 seconds.
        let timeout = if event == "call" {
            300
        } else if event == "shell" {
            60
        } else if data["data"]["action"] == "step" {
            600
        } else if event == "picture" {
            // A slow computer with many cameras draws them, only later.
            30
        } else {
            5
        };
        let reply = if self.emit(event, data) {
            rx.recv_timeout(Duration::from_secs(timeout)).ok()
        } else {
            None
        };
        self.calls.lock().unwrap().remove(&n);
        reply
    }
}

// Dropping a grant stops accepting requests. Old requests check the same grant again after reading.
struct Listener {
    #[cfg_attr(not(test), allow(dead_code))]
    port: u16,
    grant: Arc<AtomicBool>,
    _server: Running,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.grant.store(false, Ordering::Release);
    }
}

impl Listener {
    fn start_hub(
        hub: &Arc<Hub>,
        port: u16,
        handle: fn(Arc<Page>, Request, Arc<AtomicBool>),
    ) -> Result<Self, String> {
        let server = Server::bind(port).map_err(|e| e.to_string())?;
        let port = server.address().map_err(|e| e.to_string())?.port();
        let grant = Arc::new(AtomicBool::new(true));
        let (hub, open) = (Arc::downgrade(hub), grant.clone());
        let count = AtomicUsize::new(0);
        let server = server.run(move |req| {
            req.patience(Duration::from_secs(10));
            let valid = req.header("Host").is_some_and(|v| {
                v == format!("127.0.0.1:{port}") || v == format!("localhost:{port}")
            });
            let busy = count.fetch_add(1, Ordering::Relaxed) >= 16;
            let page = hub.upgrade().and_then(|h| h.page.lock().unwrap().clone());
            match page {
                Some(page) if valid && !busy && open.load(Ordering::Acquire) => handle(page, req, open.clone()),
                _ => respond(req, 403, Value::Null),
            }
            count.fetch_sub(1, Ordering::Relaxed);
        }).map_err(|e| e.to_string())?;
        Ok(Self { port, grant, _server: server })
    }

    fn start(
        page: &Arc<Page>,
        port: u16,
        handle: fn(Arc<Page>, Request, Arc<AtomicBool>),
    ) -> Result<Self, String> {
        let server = Server::bind(port).map_err(|e| e.to_string())?;
        let port = server.address().map_err(|e| e.to_string())?.port();
        let grant = Arc::new(AtomicBool::new(true));
        let (page, open) = (Arc::downgrade(page), grant.clone());
        let count = AtomicUsize::new(0);
        let server = server.run(move |req| {
            // Any program can connect here, also one that never reads its answers.
            req.patience(Duration::from_secs(10));
            let valid = req.header("Host").is_some_and(|v| {
                v == format!("127.0.0.1:{port}") || v == format!("localhost:{port}")
            });
            let busy = count.fetch_add(1, Ordering::Relaxed) >= 16;
            match page.upgrade() {
                Some(page) if valid && !busy && open.load(Ordering::Acquire) => handle(page, req, open.clone()),
                _ => respond(req, 403, Value::Null),
            }
            count.fetch_sub(1, Ordering::Relaxed);
        }).map_err(|e| e.to_string())?;
        Ok(Self { port, grant, _server: server })
    }
}

/// A program that is sent the values of the run as they change.
struct Follower;

static FOLLOWERS: AtomicUsize = AtomicUsize::new(0);
static CHANGED: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

impl Follower {
    fn new() -> Self {
        FOLLOWERS.fetch_add(1, Ordering::AcqRel);
        Self::tell();
        Self
    }

    fn tell() {
        if let Some(changed) = CHANGED.get() {
            changed();
        }
    }
}

impl Drop for Follower {
    fn drop(&mut self) {
        FOLLOWERS.fetch_sub(1, Ordering::AcqRel);
        Self::tell();
    }
}

pub(crate) fn followed() -> bool {
    FOLLOWERS.load(Ordering::Acquire) > 0
}

/// Hear when a program begins to follow or stops.
pub(crate) fn on_follow(changed: impl Fn() + Send + Sync + 'static) {
    let _ = CHANGED.set(Box::new(changed));
}

static DIALOG: Mutex<()> = Mutex::new(());

fn confirm(message: &str, error: &mut String) -> bool {
    let Ok(_guard) = DIALOG.try_lock() else {
        *error = "Answer the question that is already open first".into();
        return false;
    };
    prompt(message)
}

fn prompt(message: &str) -> bool {
    #[cfg(test)]
    if let Some(answer) = tests::answer() {
        return answer;
    }
    crate::platform::confirm_dialog(message)
}

fn is_json(req: &Request) -> bool {
    req.header("Content-Type")
        .and_then(|s| s.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"))
}

fn body(req: &mut Request, max: usize) -> Option<Value> {
    serde_json::from_slice(&req.body(max)?).ok()
}

fn respond(req: Request, status: u16, data: Value) {
    respond_with(req, status, data, &[]);
}

fn respond_with(req: Request, status: u16, data: Value, headers: &[(&str, &str)]) {
    let text = if status == 202 || status == 204 { String::new() } else { data.to_string() };
    let headers = [&[("Content-Type", "application/json"), ("Cache-Control", "no-store")], headers].concat();
    req.respond(status, &headers, text.as_bytes());
}

fn stream(req: Request, mime: &str, headers: &[(&str, &str)]) -> io::Result<Stream> {
    let own = [("Content-Type", mime), ("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff")];
    req.stream(&[&own, headers].concat())
}
