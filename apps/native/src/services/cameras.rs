//! Cameras of the scene on the network, as GigE Vision devices (engine/gige). The editor says which cameras there are
//! and with which settings (src/editor/links/gigeCamera.ts), and draws each picture when this asks for one.
//!
//! The person turns them on, and they stay on until the person turns them off. So they belong to the app and not to
//! the page: they go on while the page loads another project, and wait for an adapter that is away.
//!
//! The protocol has no login. A device answers programs on the network of the adapter that the person chose,
//! and one of them at a time controls it. It shows pictures of the scene and changes nothing in it.
use super::*;
use oip_gige::{
    Feed, Identity, MAX_FEEDS, Picture, PixelFormat, Pixels, Settings, Source,
    addresses::{self, Lent},
    nic::{self, Adapter},
    server::{Server, Setup},
};
use std::{
    net::Ipv4Addr,
    panic::AssertUnwindSafe,
    path::{Path, PathBuf},
    sync::{Condvar, MutexGuard, PoisonError, Weak},
};

const MAX_PIXELS: u64 = 4096 * 3072;
/// The pictures that the page has to draw at a time. Its queue of events is short, and a picture takes memory.
const AT_ONCE: u64 = 8;
/// How often the network is compared with what the person wants.
const LOOK: Duration = Duration::from_secs(1);
/// An adapter that is away for less than this keeps its devices, as after a short loss of the link.
const BLINK: Duration = Duration::from_secs(3);
/// How long the devices wait for the next page. One that takes longer has left the editor.
const AWAY: Duration = Duration::from_secs(120);
/// How long the page has for a picture. A slow computer with many cameras draws them, only later.
const PATIENCE: Duration = Duration::from_secs(30);
const OFF: &str = "the cameras are off";
const CANCELLED: &str = "cancelled";

/// Lets [`AT_ONCE`] cameras in, in the order that they come, so that none waits longer than the others.
#[derive(Default)]
struct Queue {
    /// how many have come and how many have gone
    count: Mutex<(u64, u64)>,
    gone: Condvar,
}

struct Turn<'a>(&'a Queue);

impl Queue {
    fn enter(&self) -> Turn<'_> {
        let mut count = self.count.lock().unwrap();
        let mine = count.0;
        count.0 += 1;
        while mine >= count.1 + AT_ONCE {
            count = self.gone.wait(count).unwrap();
        }
        Turn(self)
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.count.lock().unwrap().1 += 1;
        self.0.gone.notify_all();
    }
}

/// The editor's view as a sensor.
#[derive(Default)]
struct View {
    /// The page that draws. It is not kept alive by this.
    page: Mutex<Weak<Page>>,
    queue: Queue,
}

impl Source for View {
    fn picture(&self, key: u32) -> Result<Picture, String> {
        let _turn = self.queue.enter();
        let page = self.page.lock().unwrap().upgrade().ok_or("the editor is loading")?;
        page.picture(key)
    }
}

impl Page {
    fn picture(&self, key: u32) -> Result<Picture, String> {
        let n = self.next.fetch_add(1, Ordering::Relaxed);
        let (send, answer) = mpsc::sync_channel(1);
        self.pictures.lock().unwrap().insert(n, send);
        // A page that has closed since then does not answer.
        let asked = self.open.load(Ordering::Acquire) && self.events.try_send(json!(["picture", { "n": n, "key": key }])).is_ok();
        let picture = if asked { answer.recv_timeout(PATIENCE) } else { Err(mpsc::RecvTimeoutError::Disconnected) };
        self.pictures.lock().unwrap().remove(&n);
        picture.unwrap_or_else(|e| Err(match e {
            mpsc::RecvTimeoutError::Timeout => "the editor did not draw a picture in time",
            mpsc::RecvTimeoutError::Disconnected => "the editor is loading",
        }.into()))
    }

    /// What takes the pixels that the renderer reads back, for the request that says `head`: the page, the number of
    /// the picture, its size and whether it is of a depth camera. The pixels do not go through the page.
    pub(super) fn picture_for(self: &Arc<Self>, head: &Value) -> Option<TakePixels> {
        let size = |key: &str| head[key].as_u64().and_then(|n| u32::try_from(n).ok());
        let (n, width, height, depth) = (head["n"].as_u64()?, size("width")?, size("height")?, head["depth"] == true);
        let page = self.clone();
        Some(Box::new(move |bytes| {
            let pixels = |bytes: Vec<u8>| if depth {
                Pixels::Depth(bytes.as_chunks::<2>().0.iter().map(|b| u16::from_le_bytes(*b)).collect())
            } else {
                Pixels::Rgba(bytes)
            };
            page.answer_picture(n, bytes.map(|bytes| Picture { width, height, pixels: pixels(bytes) }));
        }))
    }

    /// False when nobody waits for this picture.
    pub(super) fn answer_picture(&self, n: u64, picture: Result<Picture, String>) -> bool {
        let waiting = self.pictures.lock().unwrap().remove(&n);
        waiting.is_some_and(|send| send.send(picture).is_ok())
    }
}

/// What the person said yes to: an adapter on a network, and whether it may be lent addresses.
#[derive(Clone, Debug, PartialEq)]
struct Grant {
    adapter: String,
    network: Ipv4Addr,
    mask: Ipv4Addr,
    separate: bool,
}

impl Grant {
    fn new(adapter: &Adapter, separate: bool) -> Self {
        Self { adapter: adapter.device().into(), network: adapter.network(), mask: adapter.mask, separate }
    }

    fn covers(&self, asked: &Self) -> bool {
        (self.separate || !asked.separate) && Self { separate: self.separate, ..asked.clone() } == *self
    }

    fn read(file: &Path) -> Option<Self> {
        let v: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
        let ip = |key: &str| v[key].as_str()?.parse().ok();
        Some(Self { adapter: v["adapter"].as_str()?.into(), network: ip("network")?, mask: ip("mask")?, separate: v["separate"].as_bool()? })
    }

    fn write(&self, file: &Path) -> io::Result<()> {
        if let Some(folder) = file.parent() {
            std::fs::create_dir_all(folder)?;
        }
        std::fs::write(file, json!({
            "adapter": self.adapter, "network": self.network.to_string(), "mask": self.mask.to_string(), "separate": self.separate,
        }).to_string())
    }

    /// The adapter as it is now, by its address, or by its name when the network has given it another one.
    fn find(&self, ip: Ipv4Addr, all: &[Adapter], lent: &[Ipv4Addr]) -> Option<Adapter> {
        let mine = |a: &&Adapter| Self::new(a, self.separate) == *self && !lent.contains(&a.ip);
        all.iter().filter(mine).find(|a| a.ip == ip).or_else(|| all.iter().find(mine)).cloned()
    }
}

struct Camera {
    feed: Feed,
    serial: String,
}

type Lending = (Vec<Ipv4Addr>, Lent);

/// Which addresses the cameras lack.
struct Question {
    /// says that this is being asked for as long as it exists
    token: Arc<()>,
    adapter: Adapter,
    all: Vec<Adapter>,
    first: Option<Ipv4Addr>,
    need: usize,
}

impl Question {
    /// Addresses that nobody uses. This takes seconds.
    fn unused(&self) -> Result<Vec<Ipv4Addr>, String> {
        addresses::unused(&self.adapter, &self.all, self.first, self.need)
    }
}

fn add(adapter: &Adapter, ips: Vec<Ipv4Addr>) -> Result<Lending, String> {
    addresses::lend(adapter, &ips).map(|lent| (ips, lent))
}

/// The cameras while they are on.
struct On {
    grant: Grant,
    /// the address that the person chose, or the one that the adapter has had since
    ip: Ipv4Addr,
    separate: bool,
    /// where the lent addresses begin
    first: Option<Ipv4Addr>,
    cameras: Vec<Camera>,
    server: Server,
    /// The address of each camera, if they have one each. One that left the scene keeps it until another needs it.
    places: HashMap<u32, Ipv4Addr>,
    /// the cameras that have no address
    without: Vec<u32>,
    lent: Vec<Lending>,
    /// The [`Question`] that the system is asking the person.
    asking: Weak<()>,
    /// why the last addresses were not added
    refused: String,
    /// since when the adapter is away
    away: Option<Instant>,
    /// since when there is no page
    alone: Option<Instant>,
    problem: String,
    /// The page makes the pictures, which a minimized window would slow down.
    _follower: Follower,
}

#[derive(Default)]
struct State {
    /// Counts the calls that turn the cameras on and off. The answer to an earlier one changes nothing.
    turn: u64,
    grant: Option<Grant>,
    on: Option<On>,
    /// The thread that keeps the cameras on is running.
    kept: bool,
}

pub(super) struct Station {
    /// Keeps what the person said yes to when the app ends.
    file: Option<PathBuf>,
    port: u16,
    state: Mutex<State>,
    changed: Condvar,
    view: Arc<View>,
}

impl Default for Station {
    fn default() -> Self {
        Self::new(None, oip_gige::PORT)
    }
}

impl Station {
    pub(super) fn new(file: Option<PathBuf>, port: u16) -> Self {
        let state = State { grant: file.as_deref().and_then(Grant::read), ..State::default() };
        Self { file, port, state: Mutex::new(state), changed: Condvar::new(), view: Arc::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Take a call from the page. The answer follows as an `answer` event with the number of the call.
    pub(super) fn command(self: &Arc<Self>, page: &Arc<Page>, data: &Value) -> Value {
        let (call, options) = (data["call"].as_str().unwrap_or("").to_string(), data["options"].clone());
        if call == "pulse" {
            // Many can come a second, and nobody waits for an answer.
            if let (Some(on), Some(key)) = (&self.state().on, options["key"].as_u64()) {
                on.server.pulse(key as u32);
            }
            return Value::Null;
        }
        // Turning on and off keep their order, though each call goes on in a thread of its own.
        let (turn, off) = {
            let mut state = self.state();
            if call == "open" || call == "close" {
                state.turn += 1;
            }
            (state.turn, if call == "close" { self.forget(&mut state) } else { None })
        };
        // The port is free before the next call can ask for it.
        let lent = off.map(|On { server, lent, .. }| {
            drop(server);
            lent
        });
        let run = {
            let (station, page, n) = (self.clone(), page.clone(), data["n"].clone());
            move || {
                drop(lent);
                let value = std::panic::catch_unwind(AssertUnwindSafe(|| station.call(&page, &call, turn, &options)));
                page.emit("answer", json!({ "n": n, "value": value.unwrap_or_else(|_| error("the native service failed")) }));
            }
        };
        if let Err(e) = thread::Builder::new().name("Camera call".into()).spawn(run) {
            page.emit("answer", json!({ "n": data["n"], "value": error(e.to_string()) }));
        }
        Value::Null
    }

    fn call(self: &Arc<Self>, page: &Arc<Page>, call: &str, turn: u64, options: &Value) -> Value {
        if call != "open" {
            // It can be another page than before, also without a reload.
            *self.view.page.lock().unwrap() = Arc::downgrade(page);
        }
        match call {
            "adapters" => match nic::adapters() {
                Ok(all) => json!({ "adapters": all.iter().map(|a| json!({ "name": a.name, "ip": a.ip.to_string(), "mtu": a.mtu })).collect::<Vec<_>>() }),
                Err(e) => error(e.to_string()),
            },
            "open" => self.open(page, turn, options).unwrap_or_else(|refused| refused),
            "cameras" => match cameras(&options["cameras"]) {
                Ok(cameras) => {
                    if let Some(on) = &mut self.state().on {
                        on.cameras = still(cameras, std::mem::take(&mut on.cameras), options);
                    }
                    self.settle();
                    self.status()
                }
                Err(e) => error(e),
            },
            "status" => self.status(),
            "lend" => match first(options) {
                Ok(first) => {
                    if let Some(on) = &mut self.state().on {
                        on.first = first;
                    }
                    if let Some(question) = self.lacking() {
                        self.lend(question, Question::unused, add);
                    }
                    self.status()
                }
                Err(e) => error(e),
            },
            "close" => Value::Null,
            _ => error("not a call of the cameras"),
        }
    }

    /// Turn the cameras on, or go on with them for another page. `resume` asks nobody: it is for the page that finds
    /// them on in its settings, and has only what the person said yes to before.
    fn open(self: &Arc<Self>, page: &Arc<Page>, turn: u64, options: &Value) -> Result<Value, Value> {
        let ip = options["adapter"].as_str().and_then(|ip| ip.parse::<Ipv4Addr>().ok()).ok_or_else(|| error("Choose a network adapter"))?;
        let first = first(options).map_err(error)?;
        let cameras = cameras(&options["cameras"]).map_err(error)?;
        let (separate, resume) = (options["separate"] == true, options["resume"] == true);
        let there = nic::adapters().map_err(|e| error(e.to_string()))?.into_iter().find(|a| a.ip == ip);
        let given = self.state().grant.clone();
        let grant = match (given, there.map(|a| (Grant::new(&a, separate), a))) {
            (Some(given), Some((asked, _))) if given.covers(&asked) => given,
            // The adapter is away. Only the one that the person chose can come back as this one.
            (Some(given), None) if resume && (given.separate || !separate) => given,
            _ if resume => return Err(json!({ "error": "Turn the cameras on again for this network", "denied": true })),
            (_, None) => return Err(error(format!("No network adapter has the address {ip} now"))),
            (_, Some((asked, adapter))) => {
                self.ask(turn, &adapter, separate)?;
                asked
            }
        };
        {
            let mut state = self.state();
            if state.turn != turn {
                return Err(error(CANCELLED));
            }
            if state.grant.as_ref() != Some(&grant) {
                if let Some(Err(e)) = self.file.as_deref().map(|file| grant.write(file)) {
                    // They are on all the same, and have to be turned on again after a restart.
                    eprintln!("Network cameras: {e}");
                }
                state.grant = Some(grant.clone());
            }
            let going = state.on.take().filter(|on| on.separate == separate && on.grant.adapter == grant.adapter && on.grant.network == grant.network);
            state.on = Some(match going {
                Some(on) => On { grant, ip, first, cameras: still(cameras, on.cameras, options), ..on },
                None => On {
                    grant, ip, separate, first, cameras,
                    server: Server::new(self.port, self.view.clone()),
                    places: HashMap::new(), without: Vec::new(), lent: Vec::new(), asking: Weak::new(), refused: String::new(),
                    away: None, alone: None, problem: String::new(), _follower: Follower::new(),
                },
            });
        }
        *self.view.page.lock().unwrap() = Arc::downgrade(page);
        self.settle();
        self.keep();
        if let Some(question) = (!resume).then(|| self.lacking()).flatten() {
            // The person can take a while, and the other cameras are on the network already.
            let station = self.clone();
            let _ = thread::Builder::new().name("Camera addresses".into()).spawn(move || station.lend(question, Question::unused, add));
        }
        Ok(self.status())
    }

    fn ask(&self, turn: u64, adapter: &Adapter, separate: bool) -> Result<(), Value> {
        let extra = if separate {
            "\n\nEach camera gets an address. The adapter is lent those that it lacks while the cameras are on, for which the system asks for an administrator."
        } else {
            ""
        };
        let _one = DIALOG.lock().unwrap_or_else(PoisonError::into_inner);
        if self.state().turn != turn {
            return Err(error(CANCELLED));
        }
        let yes = prompt(&format!(
            "Put the cameras of the scene on the network as GigE Vision devices?\n\nAdapter: {} ({})\nUDP port: {}{extra}\n\nPrograms on that network can see their pictures without a password. The cameras stay on for every project that you open, also after a restart, until you turn them off in Settings.",
            adapter.name, adapter.ip, self.port
        ));
        if yes { Ok(()) } else { Err(json!({ "error": "The cameras were not allowed on the network", "denied": true })) }
    }

    /// The person turned the cameras off. The answer is what has to end.
    fn forget(&self, state: &mut State) -> Option<On> {
        state.grant = None;
        if let Some(file) = &self.file {
            let _ = std::fs::remove_file(file);
        }
        self.changed.notify_all();
        state.on.take()
    }

    /// Compare the network with what is wanted while the cameras are on.
    fn keep(self: &Arc<Self>) {
        let mut state = self.state();
        if state.kept {
            return;
        }
        let station = self.clone();
        state.kept = thread::Builder::new().name("Cameras".into()).spawn(move || {
            loop {
                let mut state = station.changed.wait_timeout(station.state(), LOOK).unwrap_or_else(PoisonError::into_inner).0;
                let there = station.view.page.lock().unwrap().upgrade().is_some_and(|page| page.open.load(Ordering::Acquire));
                if let Some(on) = &mut state.on {
                    if there {
                        on.alone = None;
                    } else if on.alone.get_or_insert_with(Instant::now).elapsed() > AWAY {
                        // A page that comes later turns them on again.
                        state.on = None;
                    }
                }
                if state.on.is_none() {
                    state.kept = false;
                    return;
                }
                drop(state);
                station.settle();
            }
        }).is_ok();
    }

    /// Have on the network what is wanted, as far as it can be there now.
    fn settle(&self) {
        let mut state = self.state();
        let Some(on) = &mut state.on else { return };
        on.problem = match nic::adapters().map_err(|e| e.to_string()).and_then(|all| on.settle(&all)) {
            Ok(()) => String::new(),
            Err(problem) => problem,
        };
    }

    /// What to ask the person when cameras lack an address, unless that is being asked already.
    fn lacking(&self) -> Option<Question> {
        let mut state = self.state();
        let on = state.on.as_mut().filter(|on| !on.asking() && !on.without.is_empty())?;
        let all = nic::adapters().ok()?;
        let adapter = on.grant.find(on.ip, &all, &on.lent_ips())?;
        let token = Arc::new(());
        on.asking = Arc::downgrade(&token);
        on.refused.clear();
        Some(Question { token, adapter, all, first: on.first, need: on.without.len() })
    }

    /// Have the system ask the person for the addresses that are missing. The cameras can be turned on again meanwhile,
    /// as with another choice, and then have the answer all the same.
    fn lend(
        &self, question: Question, unused: impl FnOnce(&Question) -> Result<Vec<Ipv4Addr>, String>,
        add: impl FnOnce(&Adapter, Vec<Ipv4Addr>) -> Result<Lending, String>,
    ) {
        let asked_here = |on: &&mut On| std::ptr::eq(on.asking.as_ptr(), Arc::as_ptr(&question.token));
        // This takes as long as the person does.
        let lent = unused(&question).and_then(|ips| {
            if self.state().on.as_mut().filter(asked_here).is_none() {
                return Err(CANCELLED.into());
            }
            add(&question.adapter, ips)
        });
        let late = match (self.state().on.as_mut().filter(asked_here), lent) {
            (Some(on), Ok(lent)) => {
                on.lent.push(lent);
                None
            }
            (Some(on), Err(e)) => {
                on.refused = e;
                None
            }
            (None, lent) => Some(lent),
        };
        // Giving addresses back takes a moment, for which nothing else waits.
        drop(late);
        self.settle();
    }

    fn status(&self) -> Value {
        let state = self.state();
        let Some(on) = &state.on else { return json!({ "error": OFF, "off": true }) };
        let status = on.server.status();
        let searched = status.iter().filter_map(|(_, s)| s.searched).min_by_key(|(_, ago)| *ago);
        let all = status.iter().flat_map(|(ip, s)| s.feeds.iter().enumerate().map(move |(n, f)| json!({
            "key": f.key, "address": ip.to_string(), "stream": (s.feeds.len() > 1).then_some(n), "client": s.client.map(|ip| ip.to_string()),
            "changed": s.waiting, "streaming": f.streaming, "frames": f.frames, "resent": f.resent, "problem": f.error,
            "fps": f.rate.map(|r| r.fps), "target": f.rate.map(|r| r.target),
        })));
        json!({
            "error": "", "adapter": on.ip.to_string(), "problem": on.problem, "cameras": all.collect::<Vec<_>>(),
            "without": on.without, "asking": on.asking(), "refused": on.refused,
            "searched": searched.map(|(ip, ago)| json!({ "ip": ip.to_string(), "seconds": ago.as_secs() })),
        })
    }
}

impl On {
    fn asking(&self) -> bool {
        self.asking.strong_count() > 0
    }

    fn lent_ips(&self) -> Vec<Ipv4Addr> {
        self.lent.iter().flat_map(|(ips, _)| ips).copied().collect()
    }

    fn settle(&mut self, all: &[Adapter]) -> Result<(), String> {
        let Some(adapter) = self.grant.find(self.ip, all, &self.lent_ips()) else {
            if self.away.get_or_insert_with(Instant::now).elapsed() > BLINK {
                let _ = self.server.set(Vec::new());
            }
            return Err(format!("{} is not connected to the network {} now. The cameras go on when it is.", self.grant.adapter, self.grant.network));
        };
        (self.away, self.ip) = (None, adapter.ip);
        let setups = if self.separate { self.one_each(&adapter, all) } else { self.together(adapter) };
        self.server.set(setups).map_err(|e| {
            if e.kind() == io::ErrorKind::AddrInUse {
                format!("Another program uses UDP port {}, which GigE Vision needs. Close other camera software on this computer.", self.server.port())
            } else {
                e.to_string()
            }
        })
    }

    /// One device with a stream for each camera.
    fn together(&mut self, adapter: Adapter) -> Vec<Setup> {
        self.without.clear();
        let name = match &self.cameras[..] {
            [] => return Vec::new(),
            [one] => one.feed.name.clone(),
            _ => "OIP cameras".into(),
        };
        // Vision software remembers a device by its number, so that does not change with the cameras.
        let serial = format!("OIP{}", adapter.mac.map(|b| format!("{b:02X}")).concat());
        vec![setup(adapter, serial, name, self.cameras.iter().map(|c| c.feed.clone()).collect())]
    }

    /// A device for each camera that has an address.
    fn one_each(&mut self, adapter: &Adapter, all: &[Adapter]) -> Vec<Setup> {
        let there = addresses::own(adapter, all, self.cameras.len() + self.places.len());
        self.places.retain(|_, ip| there.contains(ip));
        self.without.clear();
        for Camera { feed: Feed { key, .. }, .. } in &self.cameras {
            if self.places.contains_key(key) {
                continue;
            }
            let free = there.iter().copied().find(|ip| !self.places.values().any(|p| p == ip));
            let left = || self.places.iter().find(|(key, _)| self.cameras.iter().all(|c| c.feed.key != **key)).map(|(key, ip)| (*key, *ip));
            if let Some(ip) = free {
                self.places.insert(*key, ip);
            } else if let Some((old, ip)) = left() {
                self.places.remove(&old);
                self.places.insert(*key, ip);
            } else {
                self.without.push(*key);
            }
        }
        self.cameras.iter().filter_map(|Camera { feed, serial }| {
            let ip = *self.places.get(&feed.key)?;
            Some(setup(adapter.with(ip), serial.clone(), feed.name.clone(), vec![feed.clone()]))
        }).collect()
    }
}

fn setup(adapter: Adapter, serial: String, name: String, feeds: Vec<Feed>) -> Setup {
    let identity = Identity {
        serial,
        name,
        version: env!("OIP_BUILD_VERSION").into(),
        ip: adapter.ip,
        mask: adapter.mask,
        mac: adapter.mac,
        mtu: adapter.mtu,
    };
    Setup { adapter, identity, feeds }
}

/// Where the lent addresses begin, if the person says.
fn first(options: &Value) -> Result<Option<Ipv4Addr>, String> {
    match options["first"].as_str().unwrap_or("") {
        "" => Ok(None),
        ip => ip.parse().map(Some).map_err(|_| "The first extra address is not an IPv4 address".into()),
    }
}

/// `new`, and while the page loads its scene also the cameras that it does not have yet.
fn still(new: Vec<Camera>, old: Vec<Camera>, options: &Value) -> Vec<Camera> {
    let mut all = new;
    if options["loading"] == true {
        for camera in old {
            if all.iter().all(|c| c.feed.key != camera.feed.key) {
                all.push(camera);
            }
        }
    }
    all.truncate(MAX_FEEDS);
    all
}

fn error(text: impl Into<String>) -> Value {
    json!({ "error": text.into() })
}

fn settings(v: &Value) -> Result<Settings, String> {
    let real = |key: &str| v[key].as_f64().map(|n| n as f32).filter(|n| n.is_finite()).ok_or(format!("no {key}"));
    let side = |key: &str| v[key].as_u64().filter(|n| (16..=4096).contains(n)).map(|n| n as u32).ok_or(format!("no {key}"));
    let (width, height, depth) = (side("width")?, side("height")?, v["depth"] == true);
    if width as u64 * height as u64 > MAX_PIXELS {
        return Err("The camera can send at most 4096 x 3072 pixels".into());
    }
    let format = v["pixelFormat"].as_str().and_then(|name| PixelFormat::from_name(name, depth));
    Ok(Settings {
        width,
        height,
        depth,
        // A depth camera has formats of its own.
        format: format.unwrap_or(PixelFormat::offered(depth)[0]),
        fps: real("fps")?,
        exposure_us: real("exposureUs")?,
        gain_db: real("gainDb")?,
        black_level: real("blackLevel")?,
        gamma: real("gamma")?,
        reverse_x: v["reverseX"] == true,
        reverse_y: v["reverseY"] == true,
        trigger: v["trigger"] == true,
        line: v["line"] == true,
    })
}

/// The cameras that the editor names, with the serial number and the name of each. There may be none for now.
fn cameras(v: &Value) -> Result<Vec<Camera>, String> {
    let all = v.as_array().ok_or("no cameras")?;
    if all.len() > MAX_FEEDS {
        return Err(format!("At most {MAX_FEEDS} cameras can be on the network"));
    }
    all.iter().map(|c| {
        let key = c["key"].as_u64().and_then(|n| u32::try_from(n).ok()).ok_or("no key")?;
        let text = |key: &str| c[key].as_str().unwrap_or("").to_string();
        Ok(Camera { feed: Feed { key, name: text("name"), settings: settings(&c["camera"])? }, serial: text("serial") })
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::tests::{ALONE, PERSON};
    use std::net::UdpSocket;

    fn camera() -> Value {
        json!({"width":16,"height":16,"fps":50,"depth":false,"pixelFormat":"RGB8","exposureUs":10000,"gainDb":0,
            "blackLevel":0,"gamma":1,"reverseX":false,"reverseY":false,"trigger":false,"line":false})
    }

    fn list(keys: &[u32]) -> Value {
        keys.iter().map(|key| json!({ "key": key, "camera": camera(), "serial": key.to_string(), "name": "eye" })).collect()
    }

    fn free_port() -> u16 {
        UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
    }

    fn station(file: Option<PathBuf>) -> Arc<Station> {
        Arc::new(Station::new(file, free_port()))
    }

    /// Turn the cameras on as the page does, or go on with them.
    fn open(station: &Arc<Station>, page: &Arc<Page>, keys: &[u32], more: Value) -> Value {
        let mut options = json!({ "adapter": "127.0.0.1", "separate": false, "first": "", "loading": false, "resume": false, "cameras": list(keys) });
        options.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        station.state().turn += 1;
        let turn = station.state().turn;
        station.call(page, "open", turn, &options)
    }

    fn keys(status: &Value) -> Vec<u64> {
        status["cameras"].as_array().unwrap().iter().map(|c| c["key"].as_u64().unwrap()).collect()
    }

    fn asked() -> usize {
        PERSON.lock().unwrap().1
    }

    /// Vision software in control of the device.
    struct Client {
        control: UdpSocket,
        stream: UdpSocket,
    }

    impl Client {
        fn new(port: u16) -> Self {
            let (control, stream) = (UdpSocket::bind("127.0.0.1:0").unwrap(), UdpSocket::bind("127.0.0.1:0").unwrap());
            for s in [&control, &stream] {
                s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            }
            control.connect(("127.0.0.1", port)).unwrap();
            let client = Self { control, stream };
            client.write(0x0a00, 2);
            client.write(0x0d18, 0x7f00_0001);
            client.write(0x0d00, client.stream.local_addr().unwrap().port() as u32);
            client.write(0x1_0000, 1);
            client
        }

        fn write(&self, at: u32, v: u32) {
            let head = [0x42, 1, 0, 0x82, 0, 8, 0, 1];
            self.control.send(&[&head[..], &at.to_be_bytes(), &v.to_be_bytes()].concat()).unwrap();
            let mut answer = [0; 64];
            self.control.recv(&mut answer).unwrap();
            assert_eq!(answer[..2], [0, 0]);
        }

        /// The first packet of pixels that has `pixels`, among pictures that were not drawn.
        fn receive(&self, pixels: &[u8]) {
            let mut packet = [0; 2048];
            loop {
                let len = self.stream.recv(&mut packet).unwrap();
                if packet[8..len] == *pixels {
                    return;
                }
            }
        }
    }

    /// Draw the next picture that is asked for.
    fn draw(page: &Arc<Page>, events: &mpsc::Receiver<Value>, key: u32, light: u8) {
        let asked = events.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((&asked[0], &asked[1]["key"]), (&json!("picture"), &json!(key)));
        let take = page.picture_for(&json!({ "n": asked[1]["n"], "width": 16, "height": 16, "depth": false })).unwrap();
        take(Ok([light, 10, 200, 255].repeat(16 * 16)));
    }

    #[test]
    fn settings_are_checked() {
        let with = |key: &str, v: Value| {
            let mut c = camera();
            c[key] = v;
            settings(&c)
        };
        assert_eq!(settings(&camera()).unwrap().format, PixelFormat::RGB8);
        assert_eq!(with("depth", json!(true)).unwrap().format, PixelFormat::Mono16);
        assert!(with("line", json!(true)).unwrap().line);
        assert!(with("width", json!(5000)).is_err() && with("fps", Value::Null).is_err());
        let mut large = camera();
        (large["width"], large["height"]) = (json!(4096), json!(4096));
        assert!(settings(&large).is_err());
    }

    #[test]
    fn the_queue_lets_a_few_in_and_the_rest_in_turn() {
        let queue = Queue::default();
        let mut inside: Vec<_> = (0..AT_ONCE).map(|_| queue.enter()).collect();
        thread::scope(|scope| {
            let (tx, rx) = mpsc::channel();
            let queue = &queue;
            scope.spawn(move || {
                let _turn = queue.enter();
                tx.send(()).unwrap();
            });
            assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
            inside.pop();
            rx.recv_timeout(Duration::from_secs(5)).unwrap();
        });
    }

    /// A client takes control and receives what the page draws. It keeps the camera while the page is loaded again,
    /// and then receives what the new page draws.
    #[test]
    fn a_client_keeps_its_camera_while_the_page_loads_again() {
        let _alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
        *PERSON.lock().unwrap() = (true, 0);
        let station = station(None);
        let (page, events) = Page::new("one");
        let status = open(&station, &page, &[4], json!({}));
        assert_eq!((&status["error"], &status["problem"], keys(&status)), (&json!(""), &json!(""), vec![4]), "{status}");
        let client = Client::new(station.port);
        draw(&page, &events, 4, 1);
        client.receive(&[1, 10, 200].repeat(16 * 16));

        page.close();
        let (next, events) = Page::new("two");
        // The new page has no parts yet, and then all of them.
        let status = open(&station, &next, &[], json!({ "resume": true, "loading": true }));
        assert_eq!((keys(&status), &status["cameras"][0]["client"]), (vec![4], &json!("127.0.0.1")), "{status}");
        let status = station.call(&next, "cameras", 0, &json!({ "cameras": list(&[4]), "loading": false }));
        assert_eq!((keys(&status), &status["cameras"][0]["streaming"]), (vec![4], &json!(true)), "{status}");
        draw(&next, &events, 4, 2);
        client.receive(&[2, 10, 200].repeat(16 * 16));
        assert_eq!(asked(), 1);

        // No cameras is not off.
        let status = station.call(&next, "cameras", 0, &json!({ "cameras": [], "loading": false }));
        assert_eq!((&status["error"], keys(&status)), (&json!(""), vec![]));
        let status = station.call(&next, "cameras", 0, &json!({ "cameras": list(&[4, 9]), "loading": false }));
        assert_eq!(keys(&status), [4, 9]);
    }

    #[test]
    fn a_yes_is_kept_for_the_next_start_until_the_person_turns_the_cameras_off() {
        let _alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
        let folder = std::env::temp_dir().join(format!("oip-cameras-{}", std::process::id()));
        let file = folder.join("cameras.json");
        let (page, _events) = Page::new("one");
        let resume = json!({ "resume": true });

        *PERSON.lock().unwrap() = (false, 0);
        let first = station(Some(file.clone()));
        assert_eq!(open(&first, &page, &[1], json!({}))["denied"], true);
        assert!(!file.exists());
        *PERSON.lock().unwrap() = (true, 0);
        assert_eq!(open(&first, &page, &[1], resume.clone())["denied"], true);
        assert_eq!(open(&first, &page, &[1], json!({}))["error"], "");
        // Turning them on again for the same network does not ask again.
        assert_eq!(open(&first, &page, &[1, 2], json!({}))["error"], "");
        assert_eq!(asked(), 1);
        drop(first);

        let second = station(Some(file.clone()));
        assert_eq!(keys(&open(&second, &page, &[1], resume.clone())), [1]);
        assert_eq!(asked(), 1);
        // An address for each camera needs a yes of its own.
        assert_eq!(open(&second, &page, &[1], json!({ "resume": true, "separate": true }))["denied"], true);
        assert_eq!(second.status()["error"], "");
        second.command(&page, &json!({ "n": 1, "call": "close", "options": {} }));
        assert_eq!(second.status()["off"], true);
        assert!(!file.exists());
        assert_eq!(open(&second, &page, &[1], resume)["denied"], true);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn an_adapter_that_is_away_is_waited_for() {
        let _alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
        *PERSON.lock().unwrap() = (true, 0);
        let station = station(None);
        let (page, _events) = Page::new("one");
        open(&station, &page, &[1], json!({}));
        let there = nic::adapters().unwrap().into_iter().find(|a| a.ip == Ipv4Addr::LOCALHOST).unwrap();
        let settle = |all: &[Adapter]| {
            let mut state = station.state();
            let on = state.on.as_mut().unwrap();
            (on.settle(all), on.server.status().len(), on.ip)
        };
        let (problem, devices, _) = settle(&[]);
        assert!(problem.unwrap_err().contains("not connected"));
        // A short loss of the link takes nothing off the network.
        assert_eq!(devices, 1);
        station.state().on.as_mut().unwrap().away = Instant::now().checked_sub(BLINK * 2);
        assert_eq!(settle(&[]).1, 0);
        assert_eq!(settle(std::slice::from_ref(&there)), (Ok(()), 1, there.ip));
        // Another network on the same adapter is not the one that the person said yes to.
        let other = Adapter { ip: Ipv4Addr::new(192, 0, 2, 1), mask: Ipv4Addr::new(255, 255, 255, 0), ..there.clone() };
        assert!(settle(std::slice::from_ref(&other)).0.is_err());
    }

    /// With an address each, a camera keeps its own while others come and go, and one without an address says so.
    #[test]
    fn a_camera_keeps_its_address() {
        let _alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
        *PERSON.lock().unwrap() = (true, 0);
        let station = station(None);
        let (page, _events) = Page::new("one");
        open(&station, &page, &[], json!({ "separate": true }));
        let mut state = station.state();
        let on = state.on.as_mut().unwrap();
        let base = Adapter { name: "eth9".into(), ip: Ipv4Addr::new(10, 9, 0, 1), mask: Ipv4Addr::new(255, 255, 255, 0), mac: [2; 6], mtu: 1500, index: 9 };
        let all = [base.clone(), base.with(Ipv4Addr::new(10, 9, 0, 2))];
        let mut with = |keys: &[u32]| {
            on.cameras = cameras(&list(keys)).unwrap();
            let places: Vec<_> = on.one_each(&base, &all).iter().map(|s| (s.feeds[0].key, s.adapter.ip.octets()[3])).collect();
            (places, on.without.clone())
        };
        assert_eq!(with(&[5, 6, 7]), (vec![(5, 1), (6, 2)], vec![7]));
        assert_eq!(with(&[6]), (vec![(6, 2)], vec![]));
        assert_eq!(with(&[7, 6]), (vec![(7, 1), (6, 2)], vec![]));
        assert_eq!(with(&[6, 7, 5]), (vec![(6, 2), (7, 1)], vec![5]));
    }

    /// The person changes something while the system asks for addresses.
    #[test]
    fn the_answer_about_addresses_is_for_the_cameras_that_asked() {
        let _alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
        *PERSON.lock().unwrap() = (true, 0);
        let station = station(None);
        let (page, _events) = Page::new("one");
        let turn_on = || open(&station, &page, &[1], json!({ "separate": true }));
        let refuse = |meanwhile: &dyn Fn()| {
            station.state().on.as_mut().unwrap().without = vec![7];
            station.lend(station.lacking().unwrap(), |_| Ok(Vec::new()), |_, _| {
                assert_eq!(station.status()["asking"], true);
                meanwhile();
                Err("refused".into())
            });
            let status = station.status();
            (status["asking"].clone(), status["refused"].clone())
        };
        turn_on();
        assert_eq!(refuse(&|| assert_eq!(turn_on()["asking"], true)), (json!(false), json!("refused")));
        let off_and_on = || {
            station.command(&page, &json!({ "n": 1, "call": "close", "options": {} }));
            assert_eq!(turn_on()["asking"], false);
        };
        assert_eq!(refuse(&off_and_on), (json!(false), json!("")));
        // Nobody is asked once the cameras are off.
        station.state().on.as_mut().unwrap().without = vec![7];
        let question = station.lacking().unwrap();
        let off = |_: &Question| {
            station.command(&page, &json!({ "n": 1, "call": "close", "options": {} }));
            Ok(Vec::new())
        };
        station.lend(question, off, |_, _| panic!("asked"));
        assert_eq!(station.status()["off"], true);
    }

    #[test]
    fn an_answer_from_before_the_person_turned_the_cameras_off_is_dropped() {
        let _alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
        *PERSON.lock().unwrap() = (true, 0);
        let station = station(None);
        let (page, _events) = Page::new("one");
        station.state().turn = 5;
        let options = json!({ "adapter": "127.0.0.1", "cameras": list(&[1]) });
        assert_eq!(station.call(&page, "open", 4, &options)["error"], CANCELLED);
        assert_eq!((station.status()["off"].clone(), asked()), (json!(true), 0));
    }
}
