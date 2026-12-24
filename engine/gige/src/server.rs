//! The devices of this process. Each has an address of its own, a thread that answers commands, and a thread for each
//! of its cameras that sends the pictures. The port is the same for all devices, as the protocol has it.
use crate::{
    Feed, FeedStatus, Identity, Rate, Source, Status,
    device::{Device, Effect},
    gvsp::{self, Block},
    nic::Adapter,
};
use std::{
    collections::{HashMap, VecDeque},
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

/// The pictures kept for a client that missed a packet.
const KEPT: usize = 4;
/// The packets that one request can have again.
const MAX_RESEND: u32 = 4096;
const LOOK: Duration = Duration::from_millis(100);

struct Shared {
    device: Mutex<Device>,
    /// told after each command, which may have started, stopped or triggered the stream
    changed: Condvar,
    stream: UdpSocket,
    /// the last pictures of each stream channel
    kept: Mutex<HashMap<usize, VecDeque<Arc<Block>>>>,
    /// what each camera has done, by its key
    done: Mutex<HashMap<u32, FeedStatus>>,
    stopping: AtomicBool,
}

/// One device: an address, who it says it is, and its cameras.
pub struct Setup {
    pub adapter: Adapter,
    pub identity: Identity,
    pub feeds: Vec<Feed>,
}

struct Running {
    shared: Arc<Shared>,
    ip: Ipv4Addr,
    keys: Vec<u32>,
}

/// Running devices. They go off the network when this is dropped.
pub struct Server {
    devices: Vec<Running>,
    port: u16,
    threads: Vec<JoinHandle<()>>,
}

/// What hears the searches for cameras when there are several devices.
struct Found {
    adapter: Adapter,
    control: UdpSocket,
    shared: Arc<Shared>,
}

impl Server {
    /// Put `setups` on the network. `port` is [`crate::PORT`], and any other only in a test.
    pub fn start(setups: Vec<Setup>, port: u16, source: impl Source) -> io::Result<Self> {
        let loopback = setups.iter().any(|s| s.adapter.ip.is_loopback());
        // A search is a broadcast, which a socket on one address does not hear on every system. `answers` drops
        // what comes from other networks.
        let any = if loopback { None } else { Some(UdpSocket::bind((Ipv4Addr::UNSPECIFIED, port))?) };
        // One device can use that socket for everything. Several need one each, so that a command finds its device.
        let (single, search) = if setups.len() == 1 {
            (any, None)
        } else {
            // The port is known to be free now, so sharing it hides no other program.
            let shared = any.is_some();
            drop(any);
            (None, if shared { Some(bind_shared(Ipv4Addr::UNSPECIFIED, port)?) } else { None })
        };
        let source: Arc<dyn Source> = Arc::new(source);
        let mut server = Self { devices: Vec::new(), port, threads: Vec::new() };
        let mut found = Vec::new();
        let mut single = single;
        for Setup { adapter, identity, feeds } in setups {
            let control = match single.take() {
                Some(control) => control,
                None if search.is_some() => bind_shared(adapter.ip, port)?,
                None => UdpSocket::bind((adapter.ip, port))?,
            };
            control.set_read_timeout(Some(LOOK))?;
            control.set_broadcast(true)?;
            server.port = control.local_addr()?.port();
            let stream = UdpSocket::bind((adapter.ip, 0))?;
            // A client that does not read must not hold this up.
            stream.set_write_timeout(Some(Duration::from_secs(1)))?;
            let keys: Vec<_> = feeds.iter().map(|f| f.key).collect();
            let mut device = Device::new(identity, feeds);
            device.source_port = stream.local_addr()?.port();
            let shared = Arc::new(Shared {
                device: Mutex::new(device),
                changed: Condvar::new(),
                stream,
                kept: Mutex::default(),
                done: Mutex::default(),
                stopping: AtomicBool::new(false),
            });
            for channel in 0..keys.len() {
                let (shared, source) = (shared.clone(), source.clone());
                server.threads.push(thread::Builder::new().name("Camera stream".into()).spawn(move || shared.send(channel, &*source))?);
            }
            server.devices.push(Running { shared: shared.clone(), ip: adapter.ip, keys });
            if search.is_some() {
                found.push(Found { adapter: adapter.clone(), control: control.try_clone()?, shared: shared.clone() });
            }
            server.threads.push(thread::Builder::new().name("Camera control".into()).spawn(move || shared.answer(&control, &adapter))?);
        }
        if let Some(search) = search {
            search.set_read_timeout(Some(LOOK))?;
            server.threads.push(thread::Builder::new().name("Camera search".into()).spawn(move || answer_searches(&search, &found))?);
        }
        Ok(server)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// The scene has other settings for these cameras now. A client in control sees them after it lets go. The
    /// cameras of a device stay the same.
    pub fn apply(&self, feeds: &[Feed]) {
        for Running { shared, keys, .. } in &self.devices {
            let mine: Vec<_> = keys.iter().filter_map(|key| feeds.iter().find(|f| f.key == *key).cloned()).collect();
            if mine.len() == keys.len() {
                shared.device.lock().unwrap().apply(mine);
            }
        }
    }

    /// The address of each device and what it does.
    pub fn status(&self) -> Vec<(Ipv4Addr, Status)> {
        self.devices.iter().map(|d| (d.ip, d.shared.status())).collect()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        for device in &self.devices {
            device.shared.stopping.store(true, Ordering::Release);
            device.shared.changed.notify_all();
        }
        for thread in self.threads.drain(..) {
            let _ = thread.join();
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
fn answer_searches(search: &UdpSocket, found: &[Found]) {
    let mut buffer = [0; 2048];
    while !found.iter().all(|f| f.shared.stopping()) {
        let Ok((len, peer)) = search.recv_from(&mut buffer) else { continue };
        let packet = &buffer[..len];
        if packet.get(2..4) != Some(&DISCOVERY) {
            continue;
        }
        for Found { control, shared, .. } in found.iter().filter(|f| answers(&f.adapter, peer, packet)) {
            if let Some(answer) = shared.device.lock().unwrap().handle(packet, peer, &mut Vec::new()) {
                let _ = control.send_to(&answer, peer);
            }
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

impl Shared {
    fn status(&self) -> Status {
        let (client, feeds) = {
            let mut device = self.device.lock().unwrap();
            device.expire();
            (device.client(), device.feeds().collect::<Vec<_>>())
        };
        let done = self.done.lock().unwrap();
        let feed = |(key, streaming)| {
            let done = done.get(&key).cloned().unwrap_or_default();
            FeedStatus { key, streaming, rate: done.rate.filter(|_| streaming), ..done }
        };
        Status { client, feeds: feeds.into_iter().map(feed).collect() }
    }

    fn stopping(&self) -> bool {
        self.stopping.load(Ordering::Acquire)
    }

    fn answer(&self, control: &UdpSocket, adapter: &Adapter) {
        let mut buffer = [0; 2048];
        while !self.stopping() {
            // A timeout, or on Windows the news that an earlier answer found nobody.
            let Ok((len, peer)) = control.recv_from(&mut buffer) else { continue };
            let packet = &buffer[..len];
            if !answers(adapter, peer, packet) {
                continue;
            }
            let mut effects = Vec::new();
            let answer = self.device.lock().unwrap().handle(packet, peer, &mut effects);
            self.changed.notify_all();
            if let Some(answer) = answer {
                let _ = control.send_to(&answer, peer);
            }
            for effect in effects {
                let (Effect::Test { channel, .. } | Effect::Resend { channel, .. }) = effect;
                let Some(to) = self.device.lock().unwrap().stream_to(channel) else { continue };
                match effect {
                    Effect::Test { size, .. } => {
                        let _ = self.stream.send_to(&vec![0; size as usize - 28], to);
                    }
                    Effect::Resend { block, first, last, .. } => self.resend(channel, block, first, last, to),
                }
            }
        }
    }

    fn resend(&self, channel: usize, id: u16, first: u32, last: u32, to: SocketAddr) {
        let block = self.kept.lock().unwrap().get(&channel).and_then(|kept| kept.iter().find(|b| b.id == id).cloned());
        let mut packet = Vec::new();
        for n in first..=last.min(first.saturating_add(MAX_RESEND)) {
            match &block {
                Some(block) if block.write(n, &mut packet) => {
                    let _ = self.stream.send_to(&packet, to);
                }
                Some(_) => break,
                None => {
                    let _ = self.stream.send_to(&gvsp::unavailable(id, n), to);
                    break;
                }
            }
        }
    }

    fn fail(&self, key: u32, error: String) {
        self.done.lock().unwrap().entry(key).or_default().error = error;
    }

    /// Wait until `at`, or less long when the stream stops. True while run `run` goes on.
    fn wait_until(&self, channel: usize, at: Instant, run: u64) -> bool {
        let mut device = self.device.lock().unwrap();
        loop {
            if self.stopping() || device.pace(channel).is_none_or(|p| p.run != run) {
                return false;
            }
            let Some(left) = at.checked_duration_since(Instant::now()).filter(|d| !d.is_zero()) else { return true };
            device = self.changed.wait_timeout(device, left.min(LOOK)).unwrap().0;
        }
    }

    fn send(&self, channel: usize, source: &dyn Source) {
        let (mut run, mut taken, mut id, mut due) = (0, 0u32, 0u16, Instant::now());
        let mut meter = Meter::default();
        while !self.stopping() {
            // Wait for something to do.
            let pace = {
                let mut device = self.device.lock().unwrap();
                device.expire();
                let pace = device.pace(channel);
                let ready = pace.is_some_and(|p| {
                    if p.run != run {
                        // Block numbers start again with each acquisition.
                        (run, taken, id, due) = (p.run, 0, 0, Instant::now());
                        self.kept.lock().unwrap().remove(&channel);
                    }
                    !p.triggered || device.take_trigger(channel)
                });
                if !ready {
                    drop(self.changed.wait_timeout(device, LOOK).unwrap());
                    continue;
                }
                pace.expect("a stream that is ready")
            };
            if !pace.triggered && !self.wait_until(channel, due, run) {
                continue;
            }
            let (Some(job), time) = ({
                let device = self.device.lock().unwrap();
                (device.job(channel), device.now())
            }) else { continue };
            let began = Instant::now();
            // A late picture delays the next ones. It does not make them come faster.
            due = (due + pace.period).max(began);
            let data = match source.picture(job.key).and_then(|p| job.shot.expose(&p)) {
                Ok(data) => data,
                Err(error) => {
                    self.fail(job.key, error);
                    // Try again at an easy rate.
                    due = due.max(began + LOOK);
                    continue;
                }
            };
            // The picture leaves the sensor when the exposure ends.
            if !self.wait_until(channel, began + Duration::from_secs_f32(job.shot.exposure_us / 1e6), run) {
                continue;
            }
            id = id.checked_add(1).unwrap_or(1);
            let shot = &job.shot;
            let block = Arc::new(Block {
                id, time, format: shot.format, x: shot.x, y: shot.y, width: shot.width, height: shot.height, data, step: job.step,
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
            {
                let rate = meter.frame(run, (!pace.triggered).then_some(pace.period), Instant::now());
                let mut done = self.done.lock().unwrap();
                let done = done.entry(job.key).or_default();
                done.frames += 1;
                done.error.clear();
                done.rate = rate;
            }
            taken += 1;
            if pace.frames.is_some_and(|n| taken >= n) {
                let mut device = self.device.lock().unwrap();
                if device.pace(channel).is_some_and(|p| p.run == run) {
                    device.stop(channel);
                }
            }
        }
    }

    fn transmit(&self, channel: usize, block: &Block, to: SocketAddr, delay: Duration, run: u64) {
        let mut packet = Vec::with_capacity(block.step + 8);
        let mut next = Instant::now();
        for n in 0..block.packets() {
            // A client that has gone does not need the rest.
            if n % 256 == 255 && self.device.lock().unwrap().pace(channel).is_none_or(|p| p.run != run) {
                return;
            }
            block.write(n, &mut packet);
            let _ = self.stream.send_to(&packet, to);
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
    use std::sync::atomic::AtomicU32;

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
            let mut s = Settings {
                width: 64, height: 64, depth: false, format: PixelFormat::Mono8, fps: 50.0, exposure_us: 100.0, gain_db: 0.0,
                black_level: 0.0, gamma: 1.0, reverse_x: false, reverse_y: false, trigger: false,
            };
            // The neutral brightness at this exposure.
            s.gain_db = 40.0;
            settings(&mut s);
            let lo = Adapter { name: "lo".into(), ip: Ipv4Addr::LOCALHOST, mask: [255, 0, 0, 0].into(), mac: [0; 6], mtu: 1500, index: 0 };
            let identity = Identity {
                serial: "1".into(), name: String::new(), version: "1".into(), ip: lo.ip, mask: lo.mask, mac: lo.mac, mtu: lo.mtu,
            };
            let camera = Server::start(vec![Setup { adapter: lo, identity, feeds: vec![feed(0, s.clone()), feed(1, s)] }], 0, Shades(AtomicU32::new(0))).unwrap();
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
            black_level: 0.0, gamma: 1.0, reverse_x: false, reverse_y: false, trigger: false,
        };
        let setups = [[127, 0, 0, 1], [127, 0, 0, 2]].iter().zip(0..).map(|(ip, key)| {
            let adapter = lo.with((*ip).into());
            let identity = Identity {
                serial: key.to_string(), name: String::new(), version: "1".into(), ip: adapter.ip, mask: adapter.mask, mac: adapter.mac, mtu: 1500,
            };
            Setup { adapter, identity, feeds: vec![feed(key, settings.clone())] }
        });
        let server = Server::start(setups.collect(), port, Shades(AtomicU32::new(0))).unwrap();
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
        server.apply(&[feed(1, Settings { fps: 10.0, ..settings })]);
        assert_eq!(server.status().iter().map(|(ip, s)| (ip.octets()[3], s.feeds[0].key)).collect::<Vec<_>>(), [(1, 0), (2, 1)]);
    }
}
