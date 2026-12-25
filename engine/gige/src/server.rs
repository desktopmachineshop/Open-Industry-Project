//! The devices of this process. Each has an address of its own and a thread that answers commands. A stream has threads
//! only while it sends. The port is the same for all devices, as the protocol has it.
use crate::{
    Feed, FeedStatus, Identity, Rate, Source, Status, batch,
    device::{Device, Effect, Job},
    gvsp::{self, Block},
    image::Curve,
    nic::Adapter,
};
use std::{
    collections::{HashMap, VecDeque},
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

/// The pictures kept for a client that missed a packet.
const KEPT: usize = 4;
/// The packets that one request can have again.
const MAX_RESEND: u32 = 4096;
const LOOK: Duration = Duration::from_millis(100);
/// The pictures of a stream that are on their way at a time. One is drawn while the one before it is converted and the
/// one before that is sent, so the slowest of the three sets the rate and not their sum.
const AT_ONCE: usize = 3;
/// A wait on a condition can end this much late, so the end of a wait for a picture is a sleep, which is exact.
const COARSE: Duration = Duration::from_millis(16);

struct Shared {
    device: Mutex<Device>,
    /// told after each command, which may have started, stopped or triggered a stream
    changed: Condvar,
    stream: UdpSocket,
    /// the streams that have threads, by their channel
    lanes: Mutex<HashMap<usize, Arc<Lane>>>,
    /// the last pictures of each stream channel
    kept: Mutex<HashMap<usize, VecDeque<Arc<Block>>>>,
    /// what each camera has done, by its key
    done: Mutex<HashMap<u32, FeedStatus>>,
    source: Arc<dyn Source>,
    stopping: AtomicBool,
}

/// One device: an address, who it says it is, and its cameras.
pub struct Setup {
    pub adapter: Adapter,
    pub identity: Identity,
    pub feeds: Vec<Feed>,
}

struct Running {
    adapter: Adapter,
    serial: String,
    control: Arc<UdpSocket>,
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.shared.stopping.store(true, Ordering::Release);
        self.shared.changed.notify_all();
        // The streams end by themselves. One that waits for a picture would hold this up.
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Stop devices. Each takes a moment to notice, so all are told first.
fn end(devices: Vec<Running>) {
    devices.iter().for_each(|d| d.shared.stopping.store(true, Ordering::Release));
}

/// What hears the searches for cameras, which are broadcasts. A socket on one address does not hear those on every
/// system.
struct Search {
    devices: Arc<Mutex<Vec<Searched>>>,
    stopping: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

struct Searched {
    adapter: Adapter,
    control: Arc<UdpSocket>,
    shared: Arc<Shared>,
}

impl Search {
    fn start(port: u16) -> io::Result<Self> {
        // Alone first: once the port is known to be free, sharing it hides no other program.
        drop(UdpSocket::bind((Ipv4Addr::UNSPECIFIED, port))?);
        let socket = bind_shared(Ipv4Addr::UNSPECIFIED, port)?;
        socket.set_read_timeout(Some(LOOK))?;
        let (devices, stopping) = (Arc::<Mutex<Vec<Searched>>>::default(), Arc::new(AtomicBool::new(false)));
        let thread = {
            let (devices, stopping) = (devices.clone(), stopping.clone());
            thread::Builder::new().name("Camera search".into()).spawn(move || {
                let mut buffer = [0; 2048];
                while !stopping.load(Ordering::Acquire) {
                    if let Some((len, peer)) = receive(&socket, &mut buffer) {
                        answer_search(&devices.lock().unwrap(), &buffer[..len], peer);
                    }
                }
            })?
        };
        Ok(Self { devices, stopping, thread: Some(thread) })
    }
}

impl Drop for Search {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Running devices. They go off the network when this is dropped.
pub struct Server {
    source: Arc<dyn Source>,
    port: u16,
    devices: Vec<Running>,
    search: Option<Search>,
}

impl Drop for Server {
    fn drop(&mut self) {
        end(std::mem::take(&mut self.devices));
    }
}

impl Server {
    /// Nothing is on the network until [`Self::set`]. `port` is [`crate::PORT`], and any other only in a test.
    pub fn new(port: u16, source: impl Source) -> Self {
        Self { source: Arc::new(source), port, devices: Vec::new(), search: None }
    }

    /// Have exactly these devices on the network. One that is there already goes on and takes its cameras as they are
    /// now, for which a client in control has to let go first. The answer is the first device that did not start, and
    /// the others run all the same.
    pub fn set(&mut self, setups: Vec<Setup>) -> io::Result<()> {
        let is = |d: &Running, s: &Setup| d.adapter == s.adapter && d.serial == s.identity.serial;
        let (stay, go) = std::mem::take(&mut self.devices).into_iter().partition(|d| setups.iter().any(|s| is(d, s)));
        self.devices = stay;
        self.list();
        end(go);
        let mut result = Ok(());
        for setup in setups {
            if let Some(running) = self.devices.iter().find(|d| is(d, &setup)) {
                running.shared.device.lock().unwrap().apply(setup.identity.name, setup.feeds);
                running.shared.changed.notify_all();
                continue;
            }
            match self.open(setup) {
                Ok(device) => self.devices.push(device),
                Err(e) => result = result.and(Err(e)),
            }
        }
        self.list();
        result
    }

    /// Tell the search which devices there are.
    fn list(&mut self) {
        if self.devices.is_empty() {
            self.search = None;
        }
        if let Some(search) = &self.search {
            *search.devices.lock().unwrap() = self.devices.iter()
                .map(|d| Searched { adapter: d.adapter.clone(), control: d.control.clone(), shared: d.shared.clone() })
                .collect();
        }
    }

    fn open(&mut self, Setup { adapter, identity, feeds }: Setup) -> io::Result<Running> {
        // Nobody searches over loopback.
        if !adapter.ip.is_loopback() && self.search.is_none() {
            self.search = Some(Search::start(self.port)?);
        }
        let control = if self.search.is_some() { bind_shared(adapter.ip, self.port)? } else { UdpSocket::bind((adapter.ip, self.port))? };
        control.set_read_timeout(Some(LOOK))?;
        control.set_broadcast(true)?;
        let stream = UdpSocket::bind((adapter.ip, 0))?;
        // A client that does not read must not hold this up.
        stream.set_write_timeout(Some(Duration::from_secs(1)))?;
        self.port = control.local_addr()?.port();
        let serial = identity.serial.clone();
        let mut device = Device::new(identity, feeds);
        device.source_port = stream.local_addr()?.port();
        let shared = Arc::new(Shared {
            device: Mutex::new(device),
            changed: Condvar::new(),
            stream,
            lanes: Mutex::default(),
            kept: Mutex::default(),
            done: Mutex::default(),
            source: self.source.clone(),
            stopping: AtomicBool::new(false),
        });
        let control = Arc::new(control);
        let thread = {
            let (shared, control, adapter) = (shared.clone(), control.clone(), adapter.clone());
            thread::Builder::new().name("Camera control".into()).spawn(move || shared.answer(&control, &adapter))?
        };
        Ok(Running { adapter, serial, control, shared, thread: Some(thread) })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// A pulse on the input line of camera `key`, for a client that chose it as the trigger.
    pub fn pulse(&self, key: u32) {
        for Running { shared, .. } in &self.devices {
            shared.device.lock().unwrap().pulse(key);
            shared.changed.notify_all();
        }
    }

    /// The address of each device and what it does.
    pub fn status(&self) -> Vec<(Ipv4Addr, Status)> {
        self.devices.iter().map(|d| (d.adapter.ip, d.shared.status())).collect()
    }
}

/// The next packet, or none for now.
fn receive(socket: &UdpSocket, buffer: &mut [u8]) -> Option<(usize, SocketAddr)> {
    use io::ErrorKind::{ConnectionReset, Interrupted, TimedOut, WouldBlock};
    match socket.recv_from(buffer) {
        Ok(packet) => Some(packet),
        Err(e) => {
            // Windows says here when an earlier answer found nobody. Any other error than these comes at once and
            // again, as from an adapter that is gone.
            if !matches!(e.kind(), TimedOut | WouldBlock | Interrupted | ConnectionReset) {
                thread::sleep(LOOK);
            }
            None
        }
    }
}

/// A socket on `ip` beside those of the other devices and the one that hears the searches on every address.
#[cfg(unix)]
fn bind_shared(ip: Ipv4Addr, port: u16) -> io::Result<UdpSocket> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let check = |result: i32| if result < 0 { Err(io::Error::last_os_error()) } else { Ok(result) };
    // SAFETY: The descriptor is new and has one owner. The option and the address outlive the calls that read them.
    unsafe {
        let socket = OwnedFd::from_raw_fd(check(libc::socket(libc::AF_INET, libc::SOCK_DGRAM, 0))?);
        let fd = socket.as_raw_fd();
        check(libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC))?;
        let on = 1i32;
        check(libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_REUSEADDR, (&raw const on).cast(), 4))?;
        let mut address: libc::sockaddr_in = std::mem::zeroed();
        address.sin_family = libc::AF_INET as _;
        address.sin_port = port.to_be();
        address.sin_addr.s_addr = u32::from(ip).to_be();
        check(libc::bind(fd, (&raw const address).cast(), size_of_val(&address) as u32))?;
        Ok(socket.into())
    }
}

/// Windows lets a socket on every address and sockets on single ones have the same port.
#[cfg(windows)]
fn bind_shared(ip: Ipv4Addr, port: u16) -> io::Result<UdpSocket> {
    UdpSocket::bind((ip, port))
}

const DISCOVERY: [u8; 2] = [0, 2];

/// Have every device answer a search from its own address. Other commands are for one address, whose socket hears them.
fn answer_search(devices: &[Searched], packet: &[u8], peer: SocketAddr) {
    if packet.get(2..4) != Some(&DISCOVERY) {
        return;
    }
    for Searched { control, shared, .. } in devices.iter().filter(|d| answers(&d.adapter, peer, packet)) {
        if let Some(answer) = shared.device.lock().unwrap().handle(packet, peer, &mut Vec::new()) {
            let _ = control.send_to(&answer, peer);
        }
    }
}

/// Whether to answer `packet` from `peer`. Any network may look for cameras. Only ours may use this one.
fn answers(adapter: &Adapter, peer: SocketAddr, packet: &[u8]) -> bool {
    let IpAddr::V4(ip) = peer.ip() else { return false };
    // A search over loopback would find an address that then does not answer there.
    adapter.reaches(ip) || !ip.is_loopback() && packet.get(2..4) == Some(&DISCOVERY)
}

/// Measures the frame rate over two seconds at a time.
#[derive(Default)]
struct Meter {
    /// the run and the time between frames that the count is for
    of: Option<(u64, Duration)>,
    since: Option<Instant>,
    frames: u32,
    rate: Option<Rate>,
}

impl Meter {
    /// A frame has gone out. `period`: the time between frames that is asked for, or none when a trigger says when.
    fn frame(&mut self, run: u64, period: Option<Duration>, now: Instant) -> Option<Rate> {
        let of = period.map(|p| (run, p));
        let (Some((_, period)), Some(since), true) = (of, self.since, of == self.of) else {
            *self = Self { of, since: Some(now), frames: 0, rate: None };
            return None;
        };
        self.frames += 1;
        let time = now - since;
        if time >= Duration::from_secs(2) {
            self.rate = Some(Rate { fps: self.frames as f32 / time.as_secs_f32(), target: 1.0 / period.as_secs_f32() });
            (self.since, self.frames) = (Some(now), 0);
        }
        self.rate
    }
}

/// A stream while it sends. Its threads take the pictures in turn, and each works on its own.
struct Lane {
    /// Held by the thread that waits for the next picture to be due.
    start: Mutex<Start>,
    /// Held by the thread that sends.
    end: Mutex<End>,
    /// told when a picture has been sent or given up
    sent: Condvar,
    /// Pictures that failed, for a client that asked for a number of them. Another may begin for each.
    again: AtomicU32,
    curve: Mutex<Option<Arc<Curve>>>,
}

struct Start {
    run: u64,
    due: Instant,
    /// the pictures begun, of all runs
    next: u64,
    /// the pictures of this run that may still begin, for a client that asked for a number of them
    left: Option<u32>,
    over: bool,
}

struct End {
    /// the picture whose turn it is
    next: u64,
    run: u64,
    id: u16,
    sent: u32,
    meter: Meter,
}

/// A picture to be taken.
struct Slot {
    n: u64,
    run: u64,
    job: Job,
    time: u64,
    began: Instant,
    /// none when a trigger says when
    period: Option<Duration>,
    /// the pictures that the client asked for
    frames: Option<u32>,
}

impl Shared {
    fn status(&self) -> Status {
        let (mut status, feeds) = {
            let mut device = self.device.lock().unwrap();
            device.expire();
            let status = Status { client: device.client(), searched: device.searched(), waiting: device.waiting(), feeds: Vec::new() };
            (status, device.feeds().collect::<Vec<_>>())
        };
        let done = self.done.lock().unwrap();
        status.feeds = feeds.into_iter().map(|(key, streaming)| {
            let done = done.get(&key).cloned().unwrap_or_default();
            FeedStatus { key, streaming, rate: done.rate.filter(|_| streaming), ..done }
        }).collect();
        status
    }

    fn stopping(&self) -> bool {
        self.stopping.load(Ordering::Acquire)
    }

    fn answer(self: Arc<Self>, control: &UdpSocket, adapter: &Adapter) {
        let mut buffer = [0; 2048];
        while !self.stopping() {
            let Some((len, peer)) = receive(control, &mut buffer) else {
                self.device.lock().unwrap().expire();
                continue;
            };
            let packet = &buffer[..len];
            if !answers(adapter, peer, packet) {
                continue;
            }
            let mut effects = Vec::new();
            let answer = self.device.lock().unwrap().handle(packet, peer, &mut effects);
            if let Some(answer) = answer {
                let _ = control.send_to(&answer, peer);
            }
            self.start_streams();
            self.changed.notify_all();
            for effect in effects {
                let (Effect::Test { channel, .. } | Effect::Resend { channel, .. }) = effect;
                let Some((to, key)) = ({
                    let device = self.device.lock().unwrap();
                    device.stream_to(channel).zip(device.feeds().nth(channel).map(|(key, _)| key))
                }) else { continue };
                match effect {
                    Effect::Test { size, .. } => {
                        let _ = self.stream.send_to(&vec![0; size as usize - 28], to);
                    }
                    Effect::Resend { block, first, last, .. } => {
                        let n = self.resend(channel, block, first, last, to);
                        self.done.lock().unwrap().entry(key).or_default().resent += n;
                    }
                }
            }
        }
    }

    fn resend(&self, channel: usize, id: u16, first: u32, last: u32, to: SocketAddr) -> u64 {
        let block = self.kept.lock().unwrap().get(&channel).and_then(|kept| kept.iter().find(|b| b.id == id).cloned());
        let Some(block) = block else {
            let _ = self.stream.send_to(&gvsp::unavailable(id, first), to);
            return 0;
        };
        let end = last.min(first.saturating_add(MAX_RESEND)).min(block.packets() - 1) + 1;
        for n in (first..end).step_by(batch::MOST as usize) {
            batch::send(&self.stream, to, &block, n..end.min(n + batch::MOST));
        }
        end.saturating_sub(first) as u64
    }

    /// Give threads to each stream that has begun and has none.
    fn start_streams(self: &Arc<Self>) {
        let device = self.device.lock().unwrap();
        // The device stays locked, as it does where a stream ends, so that no start falls between the two.
        let mut lanes = self.lanes.lock().unwrap();
        for channel in device.streaming().filter(|c| !lanes.contains_key(c)).collect::<Vec<_>>() {
            let now = Instant::now();
            let lane = Arc::new(Lane {
                start: Mutex::new(Start { run: 0, due: now, next: 0, left: None, over: false }),
                end: Mutex::new(End { next: 0, run: 0, id: 0, sent: 0, meter: Meter::default() }),
                sent: Condvar::new(),
                again: AtomicU32::new(0),
                curve: Mutex::default(),
            });
            let spawned = (0..AT_ONCE).filter(|_| {
                let (shared, lane) = (self.clone(), lane.clone());
                thread::Builder::new().name("Camera stream".into()).spawn(move || shared.stream(channel, &lane)).is_ok()
            }).count();
            // Without any, the next command tries again.
            if spawned > 0 {
                lanes.insert(channel, lane);
            }
        }
    }

    fn stream(&self, channel: usize, lane: &Lane) {
        while let Some(slot) = self.next(channel, lane) {
            let data = self.source.picture(slot.job.key).and_then(|picture| {
                let shot = &slot.job.shot;
                let curve = {
                    let mut kept = lane.curve.lock().unwrap();
                    match &*kept {
                        Some(curve) if curve.fits(shot) => curve.clone(),
                        _ => kept.insert(Arc::new(shot.curve())).clone(),
                    }
                };
                shot.expose(&picture, &curve)
            });
            let failed = data.is_err();
            if let Err(error) = &data {
                self.done.lock().unwrap().entry(slot.job.key).or_default().error = error.clone();
            } else {
                // The picture leaves the sensor when the exposure ends.
                self.wait_until(channel, slot.began + Duration::from_secs_f32(slot.job.shot.exposure_us / 1e6), slot.run);
            }
            self.finish(channel, lane, slot, data.ok());
            if failed {
                // Try again at an easy rate.
                thread::sleep(AT_ONCE as u32 * LOOK);
            }
        }
    }

    /// Wait until the next picture is due, or for the end of the stream.
    fn next(&self, channel: usize, lane: &Lane) -> Option<Slot> {
        let mut start = lane.start.lock().unwrap();
        loop {
            if start.over {
                return None;
            }
            let mut device = self.device.lock().unwrap();
            device.expire();
            let pace = device.pace(channel).filter(|_| !self.stopping());
            let Some(pace) = pace else {
                self.lanes.lock().unwrap().remove(&channel);
                start.over = true;
                return None;
            };
            let now = Instant::now();
            if pace.run != start.run {
                (start.run, start.due, start.left) = (pace.run, now, pace.frames);
                lane.again.store(0, Ordering::Release);
            }
            start.left = start.left.map(|n| n + lane.again.swap(0, Ordering::AcqRel));
            let wait = if start.left == Some(0) || pace.triggered && !device.take_trigger(channel) {
                LOOK
            } else if pace.triggered {
                Duration::ZERO
            } else {
                start.due.saturating_duration_since(now)
            };
            if !wait.is_zero() {
                self.doze(device, wait);
                continue;
            }
            let (job, time) = (device.job(channel)?, device.now());
            // A late picture delays the next ones. It does not make them come faster.
            start.due = (start.due + pace.period).max(now);
            start.left = start.left.map(|n| n - 1);
            start.next += 1;
            let period = (!pace.triggered).then_some(pace.period);
            return Some(Slot { n: start.next - 1, run: pace.run, job, time, began: now, period, frames: pace.frames });
        }
    }

    /// Wait for a command, at most for `time`.
    fn doze(&self, device: std::sync::MutexGuard<Device>, time: Duration) {
        if time > COARSE {
            drop(self.changed.wait_timeout(device, (time - COARSE).min(LOOK)).unwrap());
        } else {
            drop(device);
            thread::sleep(time);
        }
    }

    /// Wait until `at`, or less long when run `run` ends.
    fn wait_until(&self, channel: usize, at: Instant, run: u64) {
        loop {
            let device = self.device.lock().unwrap();
            let left = at.saturating_duration_since(Instant::now());
            if left.is_zero() || self.stopping() || device.pace(channel).is_none_or(|p| p.run != run) {
                return;
            }
            self.doze(device, left);
        }
    }

    fn wanted(&self, channel: usize, run: u64) -> bool {
        !self.stopping() && self.device.lock().unwrap().pace(channel).is_some_and(|p| p.run == run)
    }

    /// Send a picture when all before it have gone. `data` is none when there is no picture.
    fn finish(&self, channel: usize, lane: &Lane, Slot { n, run, job, time, period, frames, .. }: Slot, data: Option<Vec<u8>>) {
        let mut end = lane.end.lock().unwrap();
        while end.next != n {
            end = lane.sent.wait(end).unwrap();
        }
        end.next += 1;
        if end.run != run {
            // Block numbers start again with each acquisition.
            (end.run, end.id, end.sent) = (run, 0, 0);
            self.kept.lock().unwrap().remove(&channel);
        }
        if let Some(data) = data.filter(|_| self.wanted(channel, run)) {
            end.id = end.id.checked_add(1).unwrap_or(1);
            let shot = &job.shot;
            let block = Arc::new(Block {
                id: end.id, time, format: shot.format, x: shot.x, y: shot.y, width: shot.width, height: shot.height, data, step: job.step,
            });
            {
                let mut all = self.kept.lock().unwrap();
                let kept = all.entry(channel).or_default();
                kept.push_back(block.clone());
                if kept.len() > KEPT {
                    kept.pop_front();
                }
            }
            self.transmit(channel, &block, job.to, job.delay, run);
            end.sent += 1;
            let rate = end.meter.frame(run, period, Instant::now());
            {
                let mut done = self.done.lock().unwrap();
                let done = done.entry(job.key).or_default();
                done.frames += 1;
                done.error.clear();
                done.rate = rate;
            }
            if frames == Some(end.sent) {
                let mut device = self.device.lock().unwrap();
                if device.pace(channel).is_some_and(|p| p.run == run) {
                    device.stop(channel);
                }
            }
        } else if frames.is_some() {
            lane.again.fetch_add(1, Ordering::AcqRel);
        }
        drop(end);
        lane.sent.notify_all();
    }

    fn transmit(&self, channel: usize, block: &Block, to: SocketAddr, delay: Duration, run: u64) {
        let (mut n, all) = (0, block.packets());
        let mut next = Instant::now();
        while n < all {
            // A client that has gone does not need the rest.
            if n > 0 && n.is_multiple_of(256) && !self.wanted(channel, run) {
                return;
            }
            let end = if delay.is_zero() { all.min(n + batch::MOST) } else { n + 1 };
            batch::send(&self.stream, to, block, n..end);
            n = end;
            if !delay.is_zero() {
                // Too short for a sleep, which can take a millisecond.
                next += delay;
                while Instant::now() < next {
                    std::hint::spin_loop();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Picture, PixelFormat, Pixels, Settings, device::{reg, std_reg}};
    use std::sync::Barrier;

    /// Each picture is one shade brighter than the one before.
    struct Shades(AtomicU32);
    impl Source for Shades {
        fn picture(&self, _: u32) -> Result<Picture, String> {
            let shade = self.0.fetch_add(1, Ordering::Relaxed) as u8;
            Ok(Picture { width: 64, height: 64, pixels: Pixels::Rgba(vec![shade; 64 * 64 * 4]) })
        }
    }

    fn feed(key: u32, settings: Settings) -> Feed {
        Feed { key, name: String::new(), settings }
    }

    struct Client {
        control: UdpSocket,
        stream: UdpSocket,
        camera: Server,
    }

    impl Client {
        fn new(settings: impl FnOnce(&mut Settings)) -> Self {
            Self::with(Shades(AtomicU32::new(0)), settings)
        }

        fn with(source: impl Source, settings: impl FnOnce(&mut Settings)) -> Self {
            let mut s = Settings {
                width: 64, height: 64, depth: false, format: PixelFormat::Mono8, fps: 50.0, exposure_us: 100.0, gain_db: 0.0,
                black_level: 0.0, gamma: 1.0, reverse_x: false, reverse_y: false, trigger: false, line: false,
            };
            // The neutral brightness at this exposure.
            s.gain_db = 40.0;
            settings(&mut s);
            let lo = Adapter { name: "lo".into(), ip: Ipv4Addr::LOCALHOST, mask: [255, 0, 0, 0].into(), mac: [0; 6], mtu: 1500, index: 0 };
            let identity = Identity {
                serial: "1".into(), name: String::new(), version: "1".into(), ip: lo.ip, mask: lo.mask, mac: lo.mac, mtu: lo.mtu,
            };
            let mut camera = Server::new(0, source);
            camera.set(vec![Setup { adapter: lo, identity, feeds: vec![feed(0, s.clone()), feed(1, s)] }]).unwrap();
            let socket = || {
                let s = UdpSocket::bind("127.0.0.1:0").unwrap();
                s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                s
            };
            let client = Self { control: socket(), stream: socket(), camera };
            client.control.connect(("127.0.0.1", client.camera.port())).unwrap();
            client.write(std_reg::CONTROL, 2);
            client.write(std_reg::STREAM_IP, u32::from(Ipv4Addr::LOCALHOST));
            client.write(std_reg::STREAM_PORT, client.stream.local_addr().unwrap().port() as u32);
            client
        }

        fn command(&self, command: u16, words: &[u32]) {
            let mut packet = vec![0x42, (command != 0x40) as u8];
            for v in [command, 4 * words.len() as u16, 1] {
                packet.extend_from_slice(&v.to_be_bytes());
            }
            words.iter().for_each(|w| packet.extend_from_slice(&w.to_be_bytes()));
            self.control.send(&packet).unwrap();
        }

        fn write(&self, at: u32, v: u32) {
            self.command(0x82, &[at, v]);
            let mut answer = [0; 64];
            self.control.recv(&mut answer).unwrap();
            assert_eq!(answer[..2], [0, 0], "{at:x}");
        }

        /// The next packet: its block, its number and its bytes.
        fn packet(&self) -> io::Result<(u16, u32, Vec<u8>)> {
            let mut p = vec![0; 2000];
            let n = self.stream.recv(&mut p)?;
            p.truncate(n);
            Ok((u16::from_be_bytes([p[2], p[3]]), u32::from_be_bytes([0, p[5], p[6], p[7]]), p))
        }

        fn block(&self) -> io::Result<u16> {
            loop {
                let (block, n, _) = self.packet()?;
                if n == 0 {
                    return Ok(block);
                }
            }
        }

        fn quiet(&self) -> bool {
            self.stream.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
            let quiet = self.packet().is_err();
            self.stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            quiet
        }
    }

    #[test]
    fn a_missed_packet_can_be_had_again() {
        let c = Client::new(|s| s.trigger = true);
        c.write(reg::START, 1);
        c.write(reg::TRIGGER_SOFTWARE, 1);
        // 4096 bytes in packets of 1464: a leader, three of payload and a trailer.
        let sent: Vec<_> = (0..5).map(|_| c.packet().unwrap()).collect();
        assert_eq!(sent.iter().map(|p| (p.0, p.1)).collect::<Vec<_>>(), [(1, 0), (1, 1), (1, 2), (1, 3), (1, 4)]);
        c.command(0x40, &[1, 2, 3]);
        assert_eq!([c.packet().unwrap(), c.packet().unwrap()], sent[2..4]);
        // One that was never sent.
        c.command(0x40, &[99, 2, 3]);
        assert_eq!(c.packet().unwrap().2, [0x80, 0x0c, 0, 99, 3, 0, 0, 2]);
    }

    #[test]
    fn a_trigger_takes_one_picture() {
        let c = Client::new(|s| s.trigger = true);
        c.write(reg::START, 1);
        assert!(c.quiet());
        for n in 1..=3 {
            c.write(reg::TRIGGER_SOFTWARE, 1);
            assert_eq!(c.block().unwrap(), n);
            while c.packet().unwrap().1 != 4 {}
            assert!(c.quiet());
        }
    }

    #[test]
    fn acquisition_modes_stop_by_themselves() {
        let c = Client::new(|_| {});
        c.write(reg::MODE, 2);
        c.write(reg::FRAME_COUNT, 3);
        for _ in 0..2 {
            c.write(reg::START, 1);
            assert_eq!([(); 3].map(|_| c.block().unwrap()), [1, 2, 3]);
            for _ in 0..4 {
                c.packet().unwrap();
            }
            assert!(c.quiet());
        }
        assert_eq!(c.camera.status()[0].1.feeds[0].frames, 6);
    }

    #[test]
    fn the_input_line_triggers_a_picture() {
        let c = Client::new(|s| (s.trigger, s.line) = (true, true));
        c.write(reg::START, 1);
        c.write(reg::TRIGGER_SOFTWARE, 1);
        c.camera.pulse(1);
        assert!(c.quiet());
        c.camera.pulse(0);
        assert_eq!(c.block().unwrap(), 1);
    }

    /// Each picture is held until three are being taken, so the stream stops if they do not overlap.
    #[test]
    fn slow_pictures_overlap_and_leave_in_order() {
        struct Slow(AtomicU32, Barrier);
        impl Source for Slow {
            fn picture(&self, _: u32) -> Result<Picture, String> {
                let n = self.0.fetch_add(1, Ordering::Relaxed);
                self.1.wait();
                // The later ones are sooner ready than the ones before them.
                thread::sleep(Duration::from_millis([20, 10, 0][n as usize % 3]));
                Ok(Picture { width: 64, height: 64, pixels: Pixels::Rgba(vec![n as u8; 64 * 64 * 4]) })
            }
        }
        let c = Client::with(Slow(AtomicU32::new(0), Barrier::new(3)), |s| s.fps = 40.0);
        c.write(reg::MODE, 2);
        c.write(reg::FRAME_COUNT, 30);
        c.write(reg::START, 1);
        let mut last = 0;
        for n in 1..=30 {
            let (block, time) = loop {
                let (block, packet, bytes) = c.packet().unwrap();
                if packet == 0 {
                    break (block, u64::from_be_bytes(bytes[12..20].try_into().unwrap()));
                }
            };
            assert_eq!(block, n);
            assert!(time > last, "picture {n} was begun at {time}, and the one before it at {last}");
            last = time;
        }
    }

    #[test]
    fn a_picture_that_fails_does_not_count_and_the_stream_goes_on() {
        struct Sometimes(AtomicU32);
        impl Source for Sometimes {
            fn picture(&self, _: u32) -> Result<Picture, String> {
                match self.0.fetch_add(1, Ordering::Relaxed) {
                    0 | 2 => Err("not now".into()),
                    n => Ok(Picture { width: 64, height: 64, pixels: Pixels::Rgba(vec![n as u8; 64 * 64 * 4]) }),
                }
            }
        }
        let c = Client::with(Sometimes(AtomicU32::new(0)), |_| {});
        c.write(reg::MODE, 2);
        c.write(reg::FRAME_COUNT, 3);
        c.write(reg::START, 1);
        assert_eq!([(); 3].map(|_| c.block().unwrap()), [1, 2, 3]);
        for _ in 0..4 {
            c.packet().unwrap();
        }
        assert!(c.quiet());
        assert_eq!(c.camera.status()[0].1.feeds[0].frames, 3);
    }

    /// A picture that never comes must not hold up the person who turns the cameras off.
    #[test]
    fn the_cameras_go_off_while_a_picture_is_awaited() {
        struct Never;
        impl Source for Never {
            fn picture(&self, _: u32) -> Result<Picture, String> {
                thread::sleep(Duration::from_secs(5));
                Err("too late".into())
            }
        }
        let c = Client::with(Never, |_| {});
        c.write(reg::START, 1);
        thread::sleep(Duration::from_millis(50));
        let began = Instant::now();
        drop(c.camera);
        assert!(began.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn closing_the_stream_port_ends_the_stream() {
        let c = Client::new(|_| {});
        c.write(reg::START, 1);
        c.block().unwrap();
        assert!(c.camera.status()[0].1.feeds[0].streaming);
        c.write(std_reg::STREAM_PORT, 0);
        thread::sleep(Duration::from_millis(50));
        while !c.quiet() {}
        assert!(!c.camera.status()[0].1.feeds[0].streaming);
    }

    #[test]
    fn two_cameras_send_at_the_same_time() {
        let c = Client::new(|_| {});
        let other = UdpSocket::bind("127.0.0.1:0").unwrap();
        other.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        c.write(std_reg::STREAM_IP + 0x40, u32::from(Ipv4Addr::LOCALHOST));
        c.write(std_reg::STREAM_PORT + 0x40, other.local_addr().unwrap().port() as u32);
        c.write(reg::START, 1);
        c.write(reg::START + 0x100, 1);
        for n in 1..=3 {
            assert_eq!(c.block().unwrap(), n);
        }
        let mut p = [0; 2000];
        for n in 0..5 {
            other.recv(&mut p).unwrap();
            assert_eq!((p[3], p[7]), (1, n));
        }
        assert!(c.camera.status()[0].1.feeds.iter().all(|f| f.streaming && f.frames > 0));
        // Stopping one leaves the other.
        c.write(reg::STOP, 1);
        assert_eq!(c.camera.status()[0].1.feeds.iter().map(|f| f.streaming).collect::<Vec<_>>(), [false, true]);
    }

    #[test]
    fn the_meter_compares_free_running_frames_with_the_target() {
        let (mut meter, start) = (Meter::default(), Instant::now());
        let period = Some(Duration::from_millis(100));
        let mut at = |run, period, ms| meter.frame(run, period, start + Duration::from_millis(ms));
        for n in 0..8 {
            assert_eq!(at(1, period, n * 250), None);
        }
        let rate = at(1, period, 2000).unwrap();
        assert!((rate.fps - 4.0).abs() < 0.01 && (rate.target - 10.0).abs() < 0.01);
        assert_eq!(at(2, period, 2100), None, "another acquisition");
        assert_eq!([at(2, None, 9000), at(2, None, 19000)], [None, None], "a trigger");
    }

    #[test]
    fn only_our_network_is_answered_and_loopback_never_finds_the_camera() {
        let adapter = Adapter { name: "e".into(), ip: [10, 0, 0, 2].into(), mask: [255, 255, 255, 0].into(), mac: [0; 6], mtu: 1500, index: 0 };
        let (search, read) = ([0x42, 0x11, 0, 2], [0x42, 1, 0, 0x80]);
        let from = |ip: [u8; 4], packet: &[u8]| answers(&adapter, (ip, 5000).into(), packet);
        assert!(from([10, 0, 0, 9], &search) && from([10, 0, 0, 9], &read));
        assert!(from([192, 168, 0, 9], &search) && !from([192, 168, 0, 9], &read));
        assert!(!from([127, 0, 0, 1], &search) && !from([127, 0, 0, 1], &read));
    }

    /// Two devices share a port that is not that of the protocol, and each answers for its own address.
    #[cfg(target_os = "linux")]
    #[test]
    fn devices_with_an_address_each_are_told_apart() {
        let lo = Adapter { name: "lo".into(), ip: Ipv4Addr::LOCALHOST, mask: [255, 0, 0, 0].into(), mac: [0, 1, 2, 3, 4, 5], mtu: 1500, index: 0 };
        let port = UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let settings = Settings {
            width: 64, height: 64, depth: false, format: PixelFormat::Mono8, fps: 50.0, exposure_us: 100.0, gain_db: 0.0,
            black_level: 0.0, gamma: 1.0, reverse_x: false, reverse_y: false, trigger: false, line: false,
        };
        let setup = |last: u8, key: u32, settings: &Settings| {
            let adapter = lo.with([127, 0, 0, last].into());
            let identity = Identity {
                serial: key.to_string(), name: String::new(), version: "1".into(), ip: adapter.ip, mask: adapter.mask, mac: adapter.mac, mtu: 1500,
            };
            Setup { adapter, identity, feeds: vec![feed(key, settings.clone())] }
        };
        let mut server = Server::new(port, Shades(AtomicU32::new(0)));
        server.set(vec![setup(1, 0, &settings), setup(2, 1, &settings)]).unwrap();
        let client = UdpSocket::bind("127.0.0.1:0").unwrap();
        client.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let mut macs = Vec::new();
        for ip in ["127.0.0.1", "127.0.0.2"] {
            // Its address, by a register that only the device with the address has like this.
            client.send_to(&[0x42, 1, 0, 0x80, 0, 8, 0, 1, 0, 0, 0, 0x24, 0, 0, 0, 0x0c], (ip, port)).unwrap();
            let mut answer = [0; 64];
            let (_, from) = client.recv_from(&mut answer).unwrap();
            assert_eq!((from.ip().to_string(), Ipv4Addr::from([answer[8], answer[9], answer[10], answer[11]]).to_string()), (ip.into(), ip.into()));
            macs.push(answer[12..16].to_vec());
        }
        assert_ne!(macs[0], macs[1]);
        let there = |server: &Server| server.status().iter().map(|(ip, s)| (ip.octets()[3], s.feeds[0].key)).collect::<Vec<_>>();
        assert_eq!(there(&server), [(1, 0), (2, 1)]);
        // One leaves, one comes, and the one that stays keeps its client.
        client.send_to(&[0x42, 1, 0, 0x82, 0, 8, 0, 2, 0, 0, 0x0a, 0, 0, 0, 0, 2], ("127.0.0.2", port)).unwrap();
        client.recv_from(&mut [0; 64]).unwrap();
        server.set(vec![setup(2, 1, &Settings { fps: 10.0, ..settings.clone() }), setup(3, 2, &settings)]).unwrap();
        assert_eq!(there(&server), [(2, 1), (3, 2)]);
        let status = server.status();
        assert_eq!((status[0].1.client, status[0].1.waiting), (Some(Ipv4Addr::LOCALHOST.into()), true));
        // A device whose port another program has does not keep the others from running.
        let taken = UdpSocket::bind(("127.0.0.4", port)).unwrap();
        assert!(server.set(vec![setup(4, 3, &settings), setup(3, 2, &settings)]).is_err());
        assert_eq!(there(&server), [(3, 2)]);
        drop(taken);
        server.set(vec![setup(4, 3, &settings), setup(3, 2, &settings)]).unwrap();
        assert_eq!(server.status().len(), 2);
        server.set(Vec::new()).unwrap();
        drop(UdpSocket::bind(("127.0.0.3", port)).expect("the port is free again"));
    }
}
