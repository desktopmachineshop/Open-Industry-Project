//! One camera on one adapter: a thread that answers commands and a thread that sends pictures.
use crate::{
    Identity, Settings, Source, Status,
    device::{Device, Effect},
    gvsp::{self, Block},
    nic::Adapter,
};
use std::{
    collections::VecDeque,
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
    kept: Mutex<VecDeque<Arc<Block>>>,
    status: Mutex<Status>,
    stopping: AtomicBool,
}

/// A running camera. It goes off the network when this is dropped.
pub struct Server {
    shared: Arc<Shared>,
    port: u16,
    threads: Vec<JoinHandle<()>>,
}

impl Server {
    /// Put a camera on `adapter`. `port` is [`crate::PORT`], and any other only in a test.
    pub fn start(adapter: &Adapter, port: u16, identity: Identity, settings: Settings, source: impl Source) -> io::Result<Self> {
        // Discovery is a broadcast, which a socket on one address does not hear on every system. `answers` drops
        // what comes from other networks.
        let any = if adapter.ip.is_loopback() { adapter.ip } else { Ipv4Addr::UNSPECIFIED };
        let control = UdpSocket::bind((any, port))?;
        control.set_read_timeout(Some(LOOK))?;
        control.set_broadcast(true)?;
        let port = control.local_addr()?.port();
        let stream = UdpSocket::bind((adapter.ip, 0))?;
        // A client that does not read must not hold this up.
        stream.set_write_timeout(Some(Duration::from_secs(1)))?;
        let mut device = Device::new(identity, settings);
        device.source_port = stream.local_addr()?.port();
        let shared = Arc::new(Shared {
            device: Mutex::new(device),
            changed: Condvar::new(),
            stream,
            kept: Mutex::default(),
            status: Mutex::default(),
            stopping: AtomicBool::new(false),
        });
        let mut server = Self { shared: shared.clone(), port, threads: Vec::new() };
        let adapter = adapter.clone();
        server.threads.push(thread::Builder::new().name("Camera control".into()).spawn({
            let shared = shared.clone();
            move || shared.answer(&control, &adapter)
        })?);
        server.threads.push(thread::Builder::new().name("Camera stream".into()).spawn(move || shared.send(&source))?);
        Ok(server)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// The camera in the scene has other settings now.
    pub fn apply(&self, settings: Settings) {
        self.shared.device.lock().unwrap().apply(settings);
    }

    pub fn status(&self) -> Status {
        let (client, streaming) = {
            let mut device = self.shared.device.lock().unwrap();
            device.expire();
            (device.client(), device.pace().is_some())
        };
        Status { client, streaming, ..self.shared.status.lock().unwrap().clone() }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.shared.stopping.store(true, Ordering::Release);
        self.shared.changed.notify_all();
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
    }
}

/// Whether to answer `packet` from `peer`. Any network may look for cameras. Only ours may use this one.
fn answers(adapter: &Adapter, peer: SocketAddr, packet: &[u8]) -> bool {
    let IpAddr::V4(ip) = peer.ip() else { return false };
    adapter.reaches(ip) || packet.get(2..4) == Some(&[0, 2])
}

impl Shared {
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
            let (answer, to) = {
                let mut device = self.device.lock().unwrap();
                (device.handle(packet, peer, &mut effects), device.stream_to())
            };
            self.changed.notify_all();
            if let Some(answer) = answer {
                let _ = control.send_to(&answer, peer);
            }
            for effect in effects {
                match effect {
                    Effect::Test(size) => {
                        let _ = self.stream.send_to(&vec![0; size as usize - 28], to);
                    }
                    Effect::Resend { block, first, last } => self.resend(block, first, last, to),
                }
            }
        }
    }

    fn resend(&self, id: u16, first: u32, last: u32, to: SocketAddr) {
        let block = self.kept.lock().unwrap().iter().find(|b| b.id == id).cloned();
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

    fn fail(&self, error: String) {
        self.status.lock().unwrap().error = error;
    }

    /// Wait until `at`, or less long when the stream stops. True while run `run` goes on.
    fn wait_until(&self, at: Instant, run: u64) -> bool {
        let mut device = self.device.lock().unwrap();
        loop {
            if self.stopping() || device.pace().is_none_or(|p| p.run != run) {
                return false;
            }
            let Some(left) = at.checked_duration_since(Instant::now()).filter(|d| !d.is_zero()) else { return true };
            device = self.changed.wait_timeout(device, left.min(LOOK)).unwrap().0;
        }
    }

    fn send(&self, source: &impl Source) {
        let (mut run, mut taken, mut id, mut due) = (0, 0u32, 0u16, Instant::now());
        while !self.stopping() {
            // Wait for something to do.
            let pace = {
                let mut device = self.device.lock().unwrap();
                device.expire();
                let pace = device.pace();
                let ready = pace.is_some_and(|p| {
                    if p.run != run {
                        // Block numbers start again with each acquisition.
                        (run, taken, id, due) = (p.run, 0, 0, Instant::now());
                        self.kept.lock().unwrap().clear();
                    }
                    !p.triggered || device.take_trigger()
                });
                if !ready {
                    drop(self.changed.wait_timeout(device, LOOK).unwrap());
                    continue;
                }
                pace.expect("a stream that is ready")
            };
            if !pace.triggered && !self.wait_until(due, run) {
                continue;
            }
            let (job, time) = {
                let device = self.device.lock().unwrap();
                (device.job(), device.now())
            };
            let began = Instant::now();
            // A late picture delays the next ones. It does not make them come faster.
            due = (due + pace.period).max(began);
            let data = match source.picture().and_then(|p| job.shot.expose(&p)) {
                Ok(data) => data,
                Err(error) => {
                    self.fail(error);
                    // Try again at an easy rate.
                    due = due.max(began + LOOK);
                    continue;
                }
            };
            // The picture leaves the sensor when the exposure ends.
            if !self.wait_until(began + Duration::from_secs_f32(job.shot.exposure_us / 1e6), run) {
                continue;
            }
            id = id.checked_add(1).unwrap_or(1);
            let shot = &job.shot;
            let block = Arc::new(Block {
                id, time, format: shot.format, x: shot.x, y: shot.y, width: shot.width, height: shot.height, data, step: job.step,
            });
            {
                let mut kept = self.kept.lock().unwrap();
                kept.push_back(block.clone());
                if kept.len() > KEPT {
                    kept.pop_front();
                }
            }
            self.transmit(&block, job.to, job.delay, run);
            {
                let mut status = self.status.lock().unwrap();
                status.frames += 1;
                status.error.clear();
            }
            taken += 1;
            if pace.frames.is_some_and(|n| taken >= n) {
                let mut device = self.device.lock().unwrap();
                if device.pace().is_some_and(|p| p.run == run) {
                    device.stop();
                }
            }
        }
    }

    fn transmit(&self, block: &Block, to: SocketAddr, delay: Duration, run: u64) {
        let mut packet = Vec::with_capacity(block.step + 8);
        let mut next = Instant::now();
        for n in 0..block.packets() {
            // A client that has gone does not need the rest.
            if n % 256 == 255 && self.device.lock().unwrap().pace().is_none_or(|p| p.run != run) {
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
    use crate::{Picture, PixelFormat, Pixels, device::{reg, std_reg}};
    use std::sync::atomic::AtomicU32;

    /// Each picture is one shade brighter than the one before.
    struct Shades(AtomicU32);
    impl Source for Shades {
        fn picture(&self) -> Result<Picture, String> {
            let shade = self.0.fetch_add(1, Ordering::Relaxed) as u8;
            Ok(Picture { width: 64, height: 64, pixels: Pixels::Rgba(vec![shade; 64 * 64 * 4]) })
        }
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
            let lo = Adapter { name: "lo".into(), ip: Ipv4Addr::LOCALHOST, mask: [255, 0, 0, 0].into(), mac: [0; 6], mtu: 1500 };
            let identity = Identity {
                serial: "1".into(), name: String::new(), version: "1".into(), ip: lo.ip, mask: lo.mask, mac: lo.mac, mtu: lo.mtu,
            };
            let camera = Server::start(&lo, 0, identity, s, Shades(AtomicU32::new(0))).unwrap();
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
        assert_eq!(c.camera.status().frames, 6);
    }

    #[test]
    fn closing_the_stream_port_ends_the_stream() {
        let c = Client::new(|_| {});
        c.write(reg::START, 1);
        c.block().unwrap();
        assert!(c.camera.status().streaming);
        c.write(std_reg::STREAM_PORT, 0);
        thread::sleep(Duration::from_millis(50));
        while !c.quiet() {}
        assert!(!c.camera.status().streaming);
    }
}
