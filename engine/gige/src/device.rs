//! The registers of the camera and the control protocol (GVCP) that reads and writes them.
use crate::{gvsp, image::{PixelFormat, Shot}, xml};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

pub const FPS: (f32, f32) = (0.1, 60.0);
pub const EXPOSURE_US: (f32, f32) = (10.0, 1_000_000.0);
pub const GAIN_DB: (f32, f32) = (0.0, 48.0);
pub const BLACK_LEVEL: (f32, f32) = (0.0, 25.0);
pub const GAMMA: (f32, f32) = (0.1, 4.0);
/// The smallest region, and the step of its size and place.
pub const REGION_STEP: u32 = 4;
pub const REGION_MIN: u32 = 16;

/// What the camera starts with. A client changes it through the registers.
#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    /// the pixels of the sensor
    pub width: u32,
    pub height: u32,
    pub depth: bool,
    pub format: PixelFormat,
    pub fps: f32,
    pub exposure_us: f32,
    pub gain_db: f32,
    pub black_level: f32,
    pub gamma: f32,
    pub reverse_x: bool,
    pub reverse_y: bool,
    /// Wait for a trigger before each picture.
    pub trigger: bool,
    /// The trigger is the input line of the camera, which [`crate::server::Server::pulse`] is, and not a command.
    pub line: bool,
}

/// One camera of the device. Each has a stream channel and registers of its own.
#[derive(Clone, Debug, PartialEq)]
pub struct Feed {
    /// what [`crate::Source`] knows it by
    pub key: u32,
    /// what vision software shows beside its number
    pub name: String,
    pub settings: Settings,
}

/// The stream channels that the protocol has registers for.
pub const MAX_FEEDS: usize = 512;

/// Who the device says it is, and the adapter it is on.
#[derive(Clone, Debug)]
pub struct Identity {
    /// at most 15 bytes, to tell devices apart
    pub serial: String,
    /// at most 15 bytes, the name that a person gave it
    pub name: String,
    pub version: String,
    pub ip: Ipv4Addr,
    pub mask: Ipv4Addr,
    pub mac: [u8; 6],
    /// the largest IP packet that leaves the adapter whole
    pub mtu: u32,
}

/// What the device is doing, for the person who runs it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Status {
    /// the address of the program that controls it
    pub client: Option<IpAddr>,
    /// the last program that searched for cameras, and how long ago
    pub searched: Option<(IpAddr, Duration)>,
    /// The scene has changed, and the client keeps what it has until it lets go.
    pub waiting: bool,
    /// The cameras as the client sees them now, in the order of their stream channels.
    pub feeds: Vec<FeedStatus>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FeedStatus {
    pub key: u32,
    pub streaming: bool,
    pub frames: u64,
    /// packets that the client asked for again
    pub resent: u64,
    pub error: String,
    /// none until it is measured, and while a trigger decides when a picture is due
    pub rate: Option<Rate>,
}

/// Frames a second: what leaves, and what the frame rate and the exposure ask for.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rate {
    pub fps: f32,
    pub target: f32,
}

/// Registers of our own start here, with a block for each camera. Everything below is laid out by the standard.
const OWN: u32 = 0x1_0000;
pub const OWN_STEP: u32 = 0x100;
/// The registers of a stream channel, which follow each other from the first.
pub const CHANNELS: u32 = 0x0d00;
pub const CHANNEL_STEP: u32 = 0x40;
pub const XML: u32 = 0xC000_0000;

/// The addresses of our own registers, for the first camera.
pub mod reg {
    use super::OWN;
    macro_rules! registers {
        ($($name:ident = $at:literal,)*) => { $(pub const $name: u32 = OWN + $at;)* };
    }
    registers! {
        START = 0x00, STOP = 0x04, MODE = 0x08, FRAME_COUNT = 0x0c,
        WIDTH = 0x10, HEIGHT = 0x14, OFFSET_X = 0x18, OFFSET_Y = 0x1c,
        WIDTH_LIMIT = 0x20, HEIGHT_LIMIT = 0x24, OFFSET_X_LIMIT = 0x28, OFFSET_Y_LIMIT = 0x2c,
        SENSOR_WIDTH = 0x30, SENSOR_HEIGHT = 0x34, FORMAT = 0x38, PAYLOAD = 0x3c,
        FPS = 0x40, EXPOSURE = 0x44, GAIN = 0x48, BLACK_LEVEL = 0x4c, GAMMA = 0x50,
        REVERSE_X = 0x54, REVERSE_Y = 0x58,
        TRIGGER = 0x5c, TRIGGER_SOFTWARE = 0x60, RESULTING_FPS = 0x64, LOCKED = 0x68, IS_DEPTH = 0x6c, IS_PICTURE = 0x70,
        TRIGGER_SOURCE = 0x74,
    }
}

/// The registers of the standard that a stream or a client needs.
pub mod std_reg {
    pub const TIMESTAMP_CONTROL: u32 = 0x0944;
    pub const HEARTBEAT: u32 = 0x0938;
    pub const CONTROL: u32 = 0x0a00;
    pub const STREAM_PORT: u32 = 0x0d00;
    pub const PACKET_SIZE: u32 = 0x0d04;
    pub const PACKET_DELAY: u32 = 0x0d08;
    pub const STREAM_IP: u32 = 0x0d18;
    pub const SOURCE_PORT: u32 = 0x0d1c;
}

const OK: u16 = 0;
const NOT_IMPLEMENTED: u16 = 0x8001;
const INVALID_PARAMETER: u16 = 0x8002;
const INVALID_ADDRESS: u16 = 0x8003;
const WRITE_PROTECT: u16 = 0x8004;
const BAD_ALIGNMENT: u16 = 0x8005;
const ACCESS_DENIED: u16 = 0x8006;
const INVALID_HEADER: u16 = 0x800E;

const EXCLUSIVE: u32 = 1;
const CONTROL: u32 = 2;
/// The longest answer to a memory read.
const MAX_READ: usize = 536;
const DISCOVERY: usize = 0xf8;
const MIN_PACKET: u32 = 576;
const TICKS_PER_SECOND: u64 = 1_000_000_000;

/// What a command asks of the stream.
#[derive(Debug, PartialEq)]
pub enum Effect {
    /// Send a packet of this many bytes with its IP header, to find the largest that arrives.
    Test { channel: usize, size: u32 },
    Resend { channel: usize, block: u16, first: u32, last: u32 },
}

struct Holder {
    peer: SocketAddr,
    privilege: u32,
    heard: Instant,
}

pub struct Device {
    identity: Identity,
    /// what `channels` began as
    feeds: Vec<Feed>,
    channels: Vec<Channel>,
    /// A name and cameras of the scene that wait for the client to let go.
    pending: Option<(String, Vec<Feed>)>,
    /// the last search: from where, its number, and when
    searched: Option<((SocketAddr, u16), Instant)>,
    xml: Vec<u8>,
    started: Instant,
    latched: u64,
    holder: Option<Holder>,
    heartbeat_ms: u32,
    pub source_port: u16,
    /// counts starts, so that a stream notices a stop and start between two looks
    run: u64,
}

struct Channel {
    key: u32,
    settings: Settings,
    width: u32,
    height: u32,
    x: u32,
    y: u32,
    /// 0 continuous, 1 a single frame, 2 several
    mode: u32,
    frame_count: u32,
    locked: u32,
    stream_port: u16,
    stream_ip: Ipv4Addr,
    packet_size: u32,
    packet_flags: u32,
    packet_delay: u32,
    acquiring: bool,
    run: u64,
    triggers: u32,
}

/// One picture's worth of settings.
pub struct Job {
    pub key: u32,
    pub shot: Shot,
    pub to: SocketAddr,
    /// the payload bytes of a packet
    pub step: usize,
    pub delay: Duration,
}

/// How far a stream may go now.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Pace {
    pub run: u64,
    pub triggered: bool,
    pub period: Duration,
    /// stop after this many frames
    pub frames: Option<u32>,
}

fn text(s: &str, len: usize) -> Vec<u8> {
    let mut end = s.len().min(len - 1);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = s.as_bytes()[..end].to_vec();
    out.resize(len, 0);
    out
}

fn word(bytes: &[u8]) -> u32 {
    u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

/// The block that a register is in, and its address in the first one.
fn place(at: u32) -> (usize, u32) {
    let split = |start: u32, step: u32| (((at - start) / step) as usize, start + (at - start) % step);
    if (CHANNELS..CHANNELS + CHANNEL_STEP * MAX_FEEDS as u32).contains(&at) {
        split(CHANNELS, CHANNEL_STEP)
    } else if (OWN..OWN + OWN_STEP * MAX_FEEDS as u32).contains(&at) {
        split(OWN, OWN_STEP)
    } else {
        (0, at)
    }
}

impl Channel {
    fn new(feed: Feed, mtu: u32) -> Self {
        let s = feed.settings;
        Self {
            key: feed.key,
            // The region covers the sensor in whole steps.
            x: 0,
            y: 0,
            width: s.width / REGION_STEP * REGION_STEP,
            height: s.height / REGION_STEP * REGION_STEP,
            settings: Settings {
                fps: s.fps.clamp(FPS.0, FPS.1),
                exposure_us: s.exposure_us.clamp(EXPOSURE_US.0, EXPOSURE_US.1),
                gain_db: s.gain_db.clamp(GAIN_DB.0, GAIN_DB.1),
                black_level: s.black_level.clamp(BLACK_LEVEL.0, BLACK_LEVEL.1),
                gamma: s.gamma.clamp(GAMMA.0, GAMMA.1),
                ..s
            },
            mode: 0,
            frame_count: 1,
            locked: 0,
            stream_port: 0,
            stream_ip: Ipv4Addr::UNSPECIFIED,
            packet_size: mtu.clamp(MIN_PACKET, 1500),
            packet_flags: 0,
            packet_delay: 0,
            acquiring: false,
            run: 0,
            triggers: 0,
        }
    }

    fn stop(&mut self) {
        self.acquiring = false;
        self.triggers = 0;
    }

    /// A camera misses a trigger that comes while it is not waiting for one. One may wait here.
    fn trigger(&mut self, line: bool) {
        if self.acquiring && self.settings.trigger && self.settings.line == line {
            self.triggers = 1;
        }
    }

    /// The fastest rate that the exposure leaves room for.
    fn resulting_fps(&self) -> f32 {
        self.settings.fps.min(1e6 / self.settings.exposure_us)
    }

    /// What the stream does now, or nothing while it is stopped or has nowhere to go.
    fn pace(&self) -> Option<Pace> {
        (self.acquiring && self.stream_port != 0).then(|| Pace {
            run: self.run,
            triggered: self.settings.trigger,
            period: Duration::from_secs_f32(1.0 / self.resulting_fps()),
            frames: [None, Some(1), Some(self.frame_count)][self.mode as usize],
        })
    }

    fn job(&self) -> Job {
        let s = &self.settings;
        Job {
            key: self.key,
            shot: Shot {
                x: self.x,
                y: self.y,
                width: self.width,
                height: self.height,
                reverse_x: s.reverse_x,
                reverse_y: s.reverse_y,
                format: s.format,
                exposure_us: s.exposure_us,
                gain_db: s.gain_db,
                black_level: s.black_level,
                gamma: s.gamma,
            },
            to: self.stream_to(),
            step: self.packet_size as usize - gvsp::HEADERS,
            delay: Duration::from_nanos(self.packet_delay as u64),
        }
    }

    fn stream_to(&self) -> SocketAddr {
        (self.stream_ip, self.stream_port).into()
    }

    fn payload(&self) -> u32 {
        self.width * self.height * self.settings.format.bytes() as u32
    }

    /// A register by its address in the first block.
    fn read(&self, at: u32) -> Option<u32> {
        let s = &self.settings;
        Some(match at {
            std_reg::STREAM_PORT => self.stream_port as u32,
            std_reg::PACKET_SIZE => self.packet_flags | self.packet_size,
            std_reg::PACKET_DELAY => self.packet_delay,
            std_reg::STREAM_IP => self.stream_ip.into(),
            reg::START | reg::STOP | reg::TRIGGER_SOFTWARE => 0,
            reg::MODE => self.mode,
            reg::FRAME_COUNT => self.frame_count,
            reg::WIDTH => self.width,
            reg::HEIGHT => self.height,
            reg::OFFSET_X => self.x,
            reg::OFFSET_Y => self.y,
            reg::WIDTH_LIMIT => (s.width - self.x) / REGION_STEP * REGION_STEP,
            reg::HEIGHT_LIMIT => (s.height - self.y) / REGION_STEP * REGION_STEP,
            reg::OFFSET_X_LIMIT => (s.width - self.width) / REGION_STEP * REGION_STEP,
            reg::OFFSET_Y_LIMIT => (s.height - self.height) / REGION_STEP * REGION_STEP,
            reg::SENSOR_WIDTH => s.width,
            reg::SENSOR_HEIGHT => s.height,
            reg::FORMAT => s.format as u32,
            reg::PAYLOAD => self.payload(),
            reg::FPS => s.fps.to_bits(),
            reg::EXPOSURE => s.exposure_us.to_bits(),
            reg::GAIN => s.gain_db.to_bits(),
            reg::BLACK_LEVEL => s.black_level.to_bits(),
            reg::GAMMA => s.gamma.to_bits(),
            reg::REVERSE_X => s.reverse_x as u32,
            reg::REVERSE_Y => s.reverse_y as u32,
            reg::TRIGGER => s.trigger as u32,
            reg::TRIGGER_SOURCE => s.line as u32,
            reg::RESULTING_FPS => self.resulting_fps().to_bits(),
            reg::LOCKED => self.locked,
            reg::IS_DEPTH => s.depth as u32,
            reg::IS_PICTURE => !s.depth as u32,
            _ => return None,
        })
    }

    /// Write a register by its address in the first block. The answer is the size of a test packet, if it asks for one.
    fn write(&mut self, at: u32, v: u32, peer: SocketAddr, run: &mut u64, mtu: u32) -> Result<Option<u32>, u16> {
        let float = |(lo, hi): (f32, f32)| Some(f32::from_bits(v)).filter(|f| (lo..=hi).contains(f));
        let step = |v: u32| v.is_multiple_of(REGION_STEP);
        let (sensor_w, sensor_h) = (self.settings.width, self.settings.height);
        // Sizes and formats hold still while pictures are on their way.
        if self.acquiring
            && matches!(at, reg::WIDTH | reg::HEIGHT | reg::OFFSET_X | reg::OFFSET_Y | reg::FORMAT | std_reg::PACKET_SIZE)
        {
            return Err(ACCESS_DENIED);
        }
        macro_rules! check {
            ($ok:expr, $do:expr) => {
                if $ok { $do } else { return Err(INVALID_PARAMETER) }
            };
        }
        macro_rules! set {
            ($field:ident, $range:ident) => {
                match float($range) {
                    Some(f) => self.settings.$field = f,
                    None => return Err(INVALID_PARAMETER),
                }
            };
        }
        match at {
            std_reg::STREAM_PORT => {
                check!(v <= 0xffff, self.stream_port = v as u16);
                if v == 0 {
                    self.stop();
                }
            }
            std_reg::PACKET_SIZE => {
                let asked = v & 0xffff;
                self.packet_flags = v & 0x4000_0000;
                self.packet_size = (asked / 4 * 4).clamp(MIN_PACKET, mtu.clamp(MIN_PACKET, 0xfffc));
                // A larger one would arrive in fragments, which some receivers do not put together.
                if v & 0x8000_0000 != 0 && asked <= mtu {
                    return Ok(Some(asked));
                }
            }
            std_reg::PACKET_DELAY => self.packet_delay = v.min(1_000_000),
            // Pictures go only to the program in control. Another address could be one that did not ask for them.
            std_reg::STREAM_IP => check!(v == 0 || IpAddr::V4(v.into()) == peer.ip(), self.stream_ip = v.into()),
            reg::START => {
                self.acquiring = true;
                self.triggers = 0;
                *run += 1;
                self.run = *run;
            }
            reg::STOP => self.stop(),
            reg::MODE => check!(v <= 2, self.mode = v),
            reg::FRAME_COUNT => check!((1..=65535).contains(&v), self.frame_count = v),
            reg::WIDTH => check!(step(v) && v >= REGION_MIN && v <= sensor_w - self.x, self.width = v),
            reg::HEIGHT => check!(step(v) && v >= REGION_MIN && v <= sensor_h - self.y, self.height = v),
            reg::OFFSET_X => check!(step(v) && v <= sensor_w - self.width, self.x = v),
            reg::OFFSET_Y => check!(step(v) && v <= sensor_h - self.height, self.y = v),
            reg::FORMAT => match PixelFormat::from_number(v, self.settings.depth) {
                Some(format) => self.settings.format = format,
                None => return Err(INVALID_PARAMETER),
            },
            reg::FPS => set!(fps, FPS),
            reg::EXPOSURE => set!(exposure_us, EXPOSURE_US),
            reg::GAIN => set!(gain_db, GAIN_DB),
            reg::BLACK_LEVEL => set!(black_level, BLACK_LEVEL),
            reg::GAMMA => set!(gamma, GAMMA),
            reg::REVERSE_X => check!(v <= 1, self.settings.reverse_x = v == 1),
            reg::REVERSE_Y => check!(v <= 1, self.settings.reverse_y = v == 1),
            reg::TRIGGER => {
                check!(v <= 1, self.settings.trigger = v == 1);
                self.triggers = 0;
            }
            reg::TRIGGER_SOURCE => {
                check!(v <= 1, self.settings.line = v == 1);
                self.triggers = 0;
            }
            reg::TRIGGER_SOFTWARE => self.trigger(false),
            reg::LOCKED => self.locked = v,
            _ => return Err(if self.read(at).is_some() { WRITE_PROTECT } else { INVALID_ADDRESS }),
        }
        Ok(None)
    }
}

impl Device {
    /// `feeds`: at least one, and at most [`MAX_FEEDS`].
    pub fn new(identity: Identity, feeds: Vec<Feed>) -> Self {
        let mut device = Self {
            xml: Vec::new(),
            identity,
            feeds: Vec::new(),
            channels: Vec::new(),
            pending: None,
            searched: None,
            started: Instant::now(),
            latched: 0,
            holder: None,
            heartbeat_ms: 3000,
            source_port: 0,
            run: 0,
        };
        device.adopt(feeds.into_iter().take(MAX_FEEDS).collect());
        device
    }

    /// Take the cameras of the scene. A client in control keeps what it has until it lets go, unless none of its
    /// cameras is left: then it loses them all, as when they are unplugged, and finds the new ones when it connects.
    pub fn apply(&mut self, name: String, mut feeds: Vec<Feed>) {
        feeds.truncate(MAX_FEEDS);
        self.pending = None;
        if feeds == self.feeds {
            return;
        }
        self.pending = Some((name, feeds));
        let kept = self.pending.iter().flat_map(|(_, feeds)| feeds).any(|f| self.channels.iter().any(|c| c.key == f.key));
        if self.holder.is_none() || !kept {
            self.release();
        }
    }

    fn adopt(&mut self, feeds: Vec<Feed>) {
        self.xml = xml::describe(&feeds).into_bytes();
        self.channels = feeds.iter().cloned().map(|feed| Channel::new(feed, self.identity.mtu)).collect();
        self.feeds = feeds;
    }

    /// Whether a change of the scene waits for the client.
    pub fn waiting(&self) -> bool {
        self.pending.is_some()
    }

    pub fn searched(&self) -> Option<(IpAddr, Duration)> {
        self.searched.map(|((peer, _), at)| (peer.ip(), at.elapsed()))
    }

    /// A pulse on the input line of camera `key`.
    pub fn pulse(&mut self, key: u32) {
        self.channels.iter_mut().filter(|c| c.key == key).for_each(|c| c.trigger(true));
    }

    pub fn now(&self) -> u64 {
        self.started.elapsed().as_nanos() as u64
    }

    pub fn client(&self) -> Option<IpAddr> {
        self.holder.as_ref().map(|h| h.peer.ip())
    }

    /// Free the camera when its client has been silent for longer than the heartbeat.
    pub fn expire(&mut self) {
        let limit = Duration::from_millis(self.heartbeat_ms as u64);
        if self.holder.as_ref().is_some_and(|h| h.heard.elapsed() > limit) {
            self.release();
        }
    }

    fn release(&mut self) {
        self.holder = None;
        for channel in &mut self.channels {
            channel.stop();
            channel.stream_port = 0;
            channel.locked = 0;
        }
        if let Some((name, feeds)) = self.pending.take() {
            self.identity.name = name;
            self.adopt(feeds);
        }
    }

    /// The key of each camera and whether it sends, in the order of the stream channels.
    pub fn feeds(&self) -> impl Iterator<Item = (u32, bool)> {
        self.channels.iter().map(|c| (c.key, c.pace().is_some()))
    }

    /// The channels that send now.
    pub fn streaming(&self) -> impl Iterator<Item = usize> {
        self.channels.iter().enumerate().filter(|(_, c)| c.pace().is_some()).map(|(n, _)| n)
    }

    pub fn stop(&mut self, channel: usize) {
        if let Some(channel) = self.channels.get_mut(channel) {
            channel.stop();
        }
    }

    /// What a stream does now, or nothing while it is stopped or has nowhere to go.
    pub fn pace(&self, channel: usize) -> Option<Pace> {
        self.channels.get(channel)?.pace()
    }

    pub fn take_trigger(&mut self, channel: usize) -> bool {
        let Some(channel) = self.channels.get_mut(channel) else { return false };
        let ready = channel.triggers > 0;
        channel.triggers = channel.triggers.saturating_sub(1);
        ready
    }

    pub fn job(&self, channel: usize) -> Option<Job> {
        self.channels.get(channel).map(Channel::job)
    }

    pub fn stream_to(&self, channel: usize) -> Option<SocketAddr> {
        self.channels.get(channel).map(Channel::stream_to)
    }

    fn read(&self, at: u32) -> Option<u32> {
        let (id, mac) = (&self.identity, &self.identity.mac);
        Some(match at {
            // Version 1.2 of the standard, whose stream headers are what gvsp.rs writes.
            0x0000 => 0x0001_0002,
            // Big-endian, a transmitter, UTF-8.
            0x0004 => 0x8000_0001,
            0x0008 => u16::from_be_bytes([mac[0], mac[1]]) as u32,
            0x000c => word(&mac[2..]),
            // The operating system set the address. Link-local is the one method every device has.
            0x0010 | 0x0014 => 4,
            0x0024 => id.ip.into(),
            0x0034 => id.mask.into(),
            0x0600 => 1,
            0x0904 => self.channels.len() as u32,
            0x0900 | 0x0908 | 0x092c | 0x0930 => 0,
            // A serial number, a name, resends, memory writes and several registers in one command.
            0x0934 => 0xc000_0007,
            std_reg::HEARTBEAT => self.heartbeat_ms,
            0x093c => (TICKS_PER_SECOND >> 32) as u32,
            0x0940 => TICKS_PER_SECOND as u32,
            0x0948 => (self.latched >> 32) as u32,
            0x094c => self.latched as u32,
            std_reg::CONTROL => self.holder.as_ref().map_or(0, |h| h.privilege),
            std_reg::TIMESTAMP_CONTROL => 0,
            _ => {
                let (channel, first) = place(at);
                if (CHANNELS..).contains(&first) {
                    let channel = self.channels.get(channel)?;
                    return if first == std_reg::SOURCE_PORT { Some(self.source_port as u32) } else { channel.read(first) };
                }
                let bytes = self.strings(at)?;
                word(&bytes)
            }
        })
    }

    /// Four bytes of the text registers, or zeros from the gaps between the registers that a discovery answers with.
    fn strings(&self, at: u32) -> Option<[u8; 4]> {
        let id = &self.identity;
        let fields: [(u32, usize, &str); 7] = [
            (0x0048, 32, "Open Industry Project"),
            (0x0068, 32, if self.channels.iter().all(|c| c.settings.depth) { "Simulated Depth Camera" } else { "Simulated Camera" }),
            (0x0088, 32, &id.version),
            (0x00a8, 48, "Cameras in a simulated scene"),
            (0x00d8, 16, &id.serial),
            (0x00e8, 16, &id.name),
            (0x0200, 512, &format!("Local:oip_camera.xml;{XML:X};{:X}", self.xml.len())),
        ];
        for (start, len, s) in fields {
            if (start..start + len as u32).contains(&at) {
                let from = (at - start) as usize;
                return text(s, len)[from..from + 4].try_into().ok();
            }
        }
        ((at as usize) < DISCOVERY || (0x0400..0x0600).contains(&at)).then_some([0; 4])
    }

    fn write(&mut self, at: u32, v: u32, peer: SocketAddr, effects: &mut Vec<Effect>) -> u16 {
        match at {
            std_reg::TIMESTAMP_CONTROL => {
                if v & 1 != 0 {
                    self.started = Instant::now();
                }
                if v & 2 != 0 {
                    self.latched = self.now();
                }
            }
            std_reg::HEARTBEAT => self.heartbeat_ms = v.clamp(500, 600_000),
            _ => {
                let (channel, first) = place(at);
                if first < CHANNELS {
                    return if self.read(at).is_some() { WRITE_PROTECT } else { INVALID_ADDRESS };
                }
                let Some(to) = self.channels.get_mut(channel) else { return INVALID_ADDRESS };
                match to.write(first, v, peer, &mut self.run, self.identity.mtu) {
                    Ok(None) => {}
                    Ok(Some(size)) => effects.push(Effect::Test { channel, size }),
                    // The device answers for this one.
                    Err(INVALID_ADDRESS) if first == std_reg::SOURCE_PORT => return WRITE_PROTECT,
                    Err(status) => return status,
                }
            }
        }
        OK
    }

    /// Take, change or give up control.
    fn write_control(&mut self, v: u32, peer: SocketAddr) -> u16 {
        if self.holder.as_ref().is_some_and(|h| h.peer != peer) {
            return ACCESS_DENIED;
        }
        let privilege = v & (EXCLUSIVE | CONTROL);
        if privilege != 0 {
            self.holder = Some(Holder { peer, privilege, heard: Instant::now() });
        } else if self.holder.is_some() {
            self.release();
        }
        OK
    }

    fn read_memory(&self, at: u32, len: usize) -> Option<Vec<u8>> {
        if at >= XML {
            let from = (at - XML) as usize;
            let mut out = self.xml.get(from..(from + len).min(self.xml.len()))?.to_vec();
            // Clients read whole words, past the end of a file of another length.
            if from + len > self.xml.len().next_multiple_of(4) {
                return None;
            }
            out.resize(len, 0);
            return Some(out);
        }
        let mut out = Vec::with_capacity(len);
        for i in 0..len as u32 / 4 {
            out.extend_from_slice(&self.read(at.checked_add(4 * i)?)?.to_be_bytes());
        }
        Some(out)
    }

    /// Answer one command. Commands that no camera answers give nothing.
    pub fn handle(&mut self, packet: &[u8], peer: SocketAddr, effects: &mut Vec<Effect>) -> Option<Vec<u8>> {
        if packet.len() < 8 || packet[0] != 0x42 {
            return None;
        }
        let half = |i: usize| u16::from_be_bytes([packet[i], packet[i + 1]]);
        let (flags, command, len, id) = (packet[1], half(2), half(4) as usize, half(6));
        let body = &packet[8..];
        let answered = flags & 1 != 0;
        let reply = |status: u16, body: &[u8]| {
            let mut out = Vec::with_capacity(8 + body.len());
            for v in [status, command + 1, body.len() as u16, id] {
                out.extend_from_slice(&v.to_be_bytes());
            }
            out.extend_from_slice(body);
            answered.then_some(out)
        };
        if id == 0 {
            return None;
        }
        if body.len() < len {
            return reply(INVALID_HEADER, &[]);
        }
        let body = &body[..len];
        self.expire();
        let mine = self.holder.as_ref().is_some_and(|h| h.peer == peer);
        if mine && let Some(holder) = &mut self.holder {
            holder.heard = Instant::now();
        }
        let shut = !mine && self.holder.as_ref().is_some_and(|h| h.privilege & EXCLUSIVE != 0);
        let words = |b: &[u8]| b.as_chunks::<4>().0.iter().map(|w| u32::from_be_bytes(*w)).collect::<Vec<_>>();
        match command {
            // discovery
            0x0002 => {
                // On Windows one search arrives twice, at the socket of this address and at the one for all of them.
                let (now, this) = (Instant::now(), (peer, id));
                if self.searched.is_some_and(|(last, at)| last == this && now - at < Duration::from_millis(100)) {
                    return None;
                }
                self.searched = Some((this, now));
                reply(OK, &self.read_memory(0, DISCOVERY)?)
            }
            // A temporary address. The operating system owns ours, so only the one we have can be agreed to.
            0x0004 => {
                let ours = body.len() == 56 && body[2..8] == self.identity.mac && body[20..24] == self.identity.ip.octets();
                if ours { reply(OK, &[]) } else { None }
            }
            // resend
            0x0040 => {
                if mine && body.len() >= 12 {
                    effects.push(Effect::Resend {
                        channel: u16::from_be_bytes([body[0], body[1]]) as usize,
                        block: u16::from_be_bytes([body[2], body[3]]),
                        first: word(&body[4..]) & 0xff_ffff,
                        last: word(&body[8..]) & 0xff_ffff,
                    });
                }
                None
            }
            // read registers
            0x0080 => {
                if body.is_empty() || !body.len().is_multiple_of(4) || body.len() > MAX_READ {
                    return reply(INVALID_HEADER, &[]);
                }
                let mut out = Vec::new();
                for at in words(body) {
                    let status = match self.read(at) {
                        _ if !at.is_multiple_of(4) => BAD_ALIGNMENT,
                        _ if shut && at != std_reg::CONTROL => ACCESS_DENIED,
                        None => INVALID_ADDRESS,
                        Some(v) => {
                            out.extend_from_slice(&v.to_be_bytes());
                            continue;
                        }
                    };
                    return reply(status, &out);
                }
                reply(OK, &out)
            }
            // write registers
            0x0082 => {
                if body.is_empty() || !body.len().is_multiple_of(8) || body.len() > MAX_READ + 4 {
                    return reply(INVALID_HEADER, &[]);
                }
                let mut done = 0u16;
                let mut status = OK;
                for pair in words(body).chunks_exact(2) {
                    status = if pair[0] == std_reg::CONTROL {
                        self.write_control(pair[1], peer)
                    } else if self.holder.as_ref().is_none_or(|h| h.peer != peer) {
                        ACCESS_DENIED
                    } else {
                        self.write(pair[0], pair[1], peer, effects)
                    };
                    if status != OK {
                        break;
                    }
                    done += 1;
                }
                reply(status, &[&[0, 0], &done.to_be_bytes()[..]].concat())
            }
            // read memory
            0x0084 => {
                if body.len() != 8 {
                    return reply(INVALID_HEADER, &[]);
                }
                let (at, count) = (word(body), u16::from_be_bytes([body[6], body[7]]) as usize);
                if shut {
                    reply(ACCESS_DENIED, &[])
                } else if !at.is_multiple_of(4) || !count.is_multiple_of(4) {
                    reply(BAD_ALIGNMENT, &[])
                } else if count == 0 || count > MAX_READ {
                    reply(INVALID_PARAMETER, &[])
                } else {
                    match self.read_memory(at, count) {
                        Some(bytes) => reply(OK, &[&body[..4], &bytes].concat()),
                        None => reply(INVALID_ADDRESS, &[]),
                    }
                }
            }
            // write memory
            0x0086 => {
                if body.len() < 8 || !body.len().is_multiple_of(4) || body.len() > MAX_READ + 4 {
                    return reply(INVALID_HEADER, &[]);
                }
                let at = word(body);
                let (mut status, mut done) = (OK, 0u16);
                if !mine {
                    status = ACCESS_DENIED;
                } else if at == 0x00e8 && body.len() == 4 + 16 {
                    let name = body[4..].split(|b| *b == 0).next().unwrap_or(&[]);
                    self.identity.name = String::from_utf8_lossy(name).into_owned();
                    done = 16;
                } else {
                    for (i, v) in words(&body[4..]).into_iter().enumerate() {
                        let at = at.wrapping_add(4 * i as u32);
                        status = if at == std_reg::CONTROL { self.write_control(v, peer) } else { self.write(at, v, peer, effects) };
                        if status != OK {
                            break;
                        }
                        done += 4;
                    }
                }
                reply(status, &[&[0, 0], &done.to_be_bytes()[..]].concat())
            }
            _ => reply(NOT_IMPLEMENTED, &[]),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn settings() -> Settings {
        Settings {
            width: 642, height: 480, depth: false, format: PixelFormat::Mono8, fps: 20.0, exposure_us: 10_000.0,
            gain_db: 0.0, black_level: 0.0, gamma: 1.0, reverse_x: false, reverse_y: false, trigger: false, line: false,
        }
    }

    fn feeds(all: &[Settings]) -> Vec<Feed> {
        all.iter().zip(7..).map(|(s, key)| Feed { key, name: format!("Eye {key}"), settings: s.clone() }).collect()
    }

    fn device() -> Device {
        let identity = Identity {
            serial: "1234".into(), name: "Line 1".into(), version: "test".into(), ip: [10, 0, 0, 2].into(),
            mask: [255, 255, 255, 0].into(), mac: [2, 1, 2, 3, 4, 5], mtu: 1500,
        };
        Device::new(identity, feeds(&[settings()]))
    }

    struct Client(SocketAddr);

    impl Client {
        fn new(last: u8) -> Self {
            Self(([10, 0, 0, last], 5000).into())
        }

        fn send(&self, d: &mut Device, command: u16, words: &[u32]) -> (u16, Vec<u32>, Vec<Effect>) {
            let mut packet = vec![0x42, 1];
            for v in [command, 4 * words.len() as u16, 9] {
                packet.extend_from_slice(&v.to_be_bytes());
            }
            words.iter().for_each(|w| packet.extend_from_slice(&w.to_be_bytes()));
            let mut effects = Vec::new();
            let Some(answer) = d.handle(&packet, self.0, &mut effects) else { return (0xffff, Vec::new(), effects) };
            assert_eq!(answer[2..4], (command + 1).to_be_bytes());
            assert_eq!(answer[4..6], (answer.len() as u16 - 8).to_be_bytes());
            assert_eq!(answer[6..8], [0, 9]);
            let words = answer[8..].as_chunks::<4>().0.iter().map(|w| u32::from_be_bytes(*w)).collect();
            (u16::from_be_bytes([answer[0], answer[1]]), words, effects)
        }

        fn write(&self, d: &mut Device, at: u32, v: u32) -> u16 {
            self.send(d, 0x82, &[at, v]).0
        }

        fn read(&self, d: &mut Device, at: u32) -> u32 {
            let (status, words, _) = self.send(d, 0x80, &[at]);
            assert_eq!(status, OK, "{at:x}");
            words[0]
        }
    }

    #[test]
    fn discovery_says_who_and_where_it_is() {
        let packet = [0x42, 0x11, 0, 2, 0, 0, 0, 1];
        let mut d = device();
        let answer = d.handle(&packet, Client::new(9).0, &mut Vec::new()).unwrap();
        assert!(d.handle(&packet, Client::new(9).0, &mut Vec::new()).is_none(), "the same search again");
        assert_eq!(d.searched().unwrap().0, Client::new(9).0.ip());
        assert_eq!(answer[..8], [0, 0, 0, 3, 0, 0xf8, 0, 1]);
        let body = &answer[8..];
        assert_eq!(body.len(), 0xf8);
        assert_eq!(body[0x0a..0x10], [2, 1, 2, 3, 4, 5]);
        assert_eq!(body[0x24..0x28], [10, 0, 0, 2]);
        assert!(body[0x48..].starts_with(b"Open Industry Project\0"));
        assert!(body[0xd8..].starts_with(b"1234\0") && body[0xe8..].starts_with(b"Line 1\0"));
    }

    #[test]
    fn only_the_client_in_control_writes() {
        let mut d = device();
        let (a, b) = (Client::new(9), Client::new(10));
        assert_eq!(a.write(&mut d, reg::WIDTH, 320), ACCESS_DENIED);
        assert_eq!(a.write(&mut d, std_reg::CONTROL, CONTROL), OK);
        assert_eq!(a.write(&mut d, reg::WIDTH, 320), OK);
        assert_eq!(b.write(&mut d, std_reg::CONTROL, CONTROL), ACCESS_DENIED);
        assert_eq!(b.write(&mut d, reg::WIDTH, 160), ACCESS_DENIED);
        assert_eq!(b.send(&mut d, 0x86, &[reg::WIDTH, 160]).0, ACCESS_DENIED);
        assert_eq!(b.read(&mut d, reg::WIDTH), 320);
        assert_eq!(a.write(&mut d, std_reg::CONTROL, EXCLUSIVE), OK);
        assert_eq!(b.send(&mut d, 0x80, &[reg::WIDTH]).0, ACCESS_DENIED);
        assert_eq!(a.write(&mut d, std_reg::CONTROL, 0), OK);
        assert_eq!(b.write(&mut d, std_reg::CONTROL, CONTROL), OK);
    }

    #[test]
    fn a_silent_client_loses_control_and_its_stream() {
        let mut d = device();
        let (a, b) = (Client::new(9), Client::new(10));
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        a.write(&mut d, std_reg::STREAM_PORT, 6000);
        a.write(&mut d, reg::START, 1);
        assert!(d.pace(0).is_some());
        d.holder.as_mut().unwrap().heard -= Duration::from_secs(4);
        assert_eq!(b.write(&mut d, std_reg::CONTROL, CONTROL), OK);
        assert!(d.pace(0).is_none());
    }

    #[test]
    fn pictures_go_only_to_the_client_in_control() {
        let mut d = device();
        let a = Client::new(9);
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        assert_eq!(a.write(&mut d, std_reg::STREAM_IP, u32::from_be_bytes([10, 0, 0, 77])), INVALID_PARAMETER);
        assert_eq!(a.write(&mut d, std_reg::STREAM_IP, u32::from_be_bytes([10, 0, 0, 9])), OK);
    }

    #[test]
    fn a_region_stays_on_the_sensor() {
        let mut d = device();
        let a = Client::new(9);
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        // The sensor is 642 wide, and a region has a width in steps of four.
        assert_eq!(a.read(&mut d, reg::WIDTH), 640);
        assert_eq!(a.write(&mut d, reg::OFFSET_X, 8), INVALID_PARAMETER);
        assert_eq!(a.write(&mut d, reg::WIDTH, 322), INVALID_PARAMETER);
        assert_eq!(a.write(&mut d, reg::WIDTH, 320), OK);
        assert_eq!(a.write(&mut d, reg::OFFSET_X, 320), OK);
        assert_eq!(a.read(&mut d, reg::WIDTH_LIMIT), 320);
        assert_eq!(a.read(&mut d, reg::PAYLOAD), 320 * 480);
        a.write(&mut d, reg::START, 1);
        assert_eq!(a.write(&mut d, reg::WIDTH, 160), ACCESS_DENIED);
        assert_eq!(a.write(&mut d, reg::EXPOSURE, 500f32.to_bits()), OK);
        assert_eq!(a.write(&mut d, reg::EXPOSURE, f32::NAN.to_bits()), INVALID_PARAMETER);
    }

    #[test]
    fn exposure_limits_the_rate() {
        let mut d = device();
        let a = Client::new(9);
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        assert_eq!(f32::from_bits(a.read(&mut d, reg::RESULTING_FPS)), 20.0);
        a.write(&mut d, reg::EXPOSURE, 100_000f32.to_bits());
        assert_eq!(f32::from_bits(a.read(&mut d, reg::RESULTING_FPS)), 10.0);
    }

    #[test]
    fn settings_from_the_scene_wait_for_the_client_to_let_go() {
        let mut d = device();
        let a = Client::new(9);
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        d.apply("Line 1".into(), feeds(&[Settings { width: 1280, ..settings() }]));
        assert_eq!(a.read(&mut d, reg::SENSOR_WIDTH), 642);
        assert!(d.waiting());
        a.write(&mut d, std_reg::CONTROL, 0);
        assert_eq!(a.read(&mut d, reg::SENSOR_WIDTH), 1280);
        // What the scene already said again changes nothing that a client set.
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        a.write(&mut d, reg::WIDTH, 320);
        d.apply("Line 1".into(), feeds(&[Settings { width: 1280, ..settings() }]));
        assert!(!d.waiting() && a.read(&mut d, reg::WIDTH) == 320);
    }

    #[test]
    fn a_client_loses_control_when_all_its_cameras_are_gone() {
        let mut d = device();
        let a = Client::new(9);
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        a.write(&mut d, std_reg::STREAM_PORT, 6000);
        a.write(&mut d, reg::START, 1);
        d.apply("Line 2".into(), vec![Feed { key: 99, name: String::new(), settings: Settings { width: 800, ..settings() } }]);
        assert_eq!((a.read(&mut d, std_reg::CONTROL), a.read(&mut d, reg::SENSOR_WIDTH)), (0, 800));
        assert!(d.pace(0).is_none() && !d.waiting());
    }

    #[test]
    fn a_line_and_a_command_trigger_only_when_they_are_the_source() {
        let mut d = device();
        let a = Client::new(9);
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        a.write(&mut d, reg::TRIGGER, 1);
        a.write(&mut d, reg::START, 1);
        d.pulse(7);
        assert!(!d.take_trigger(0));
        a.write(&mut d, reg::TRIGGER_SOFTWARE, 1);
        assert!(d.take_trigger(0));
        a.write(&mut d, reg::TRIGGER_SOURCE, 1);
        a.write(&mut d, reg::TRIGGER_SOFTWARE, 1);
        d.pulse(8);
        assert!(!d.take_trigger(0));
        d.pulse(7);
        assert!(d.take_trigger(0) && !d.take_trigger(0));
    }

    #[test]
    fn each_camera_has_a_stream_and_settings_of_its_own() {
        let mut d = device();
        d.apply("Line 1".into(), feeds(&[settings(), Settings { width: 320, trigger: true, ..settings() }]));
        let a = Client::new(9);
        let second = |at: u32| at + if at >= OWN { OWN_STEP } else { CHANNEL_STEP };
        assert_eq!(a.read(&mut d, 0x0904), 2);
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        assert_eq!([reg::WIDTH, second(reg::WIDTH)].map(|at| a.read(&mut d, at)), [640, 320]);
        a.write(&mut d, second(std_reg::STREAM_PORT), 6001);
        a.write(&mut d, second(reg::START), 1);
        assert!(d.pace(0).is_none() && d.pace(1).unwrap().triggered);
        assert_eq!(d.feeds().collect::<Vec<_>>(), [(7, false), (8, true)]);
        // The first may still change its size, and there is no third.
        assert_eq!(a.write(&mut d, reg::WIDTH, 160), OK);
        assert_eq!(a.write(&mut d, second(reg::WIDTH), 160), ACCESS_DENIED);
        assert_eq!(a.write(&mut d, second(second(reg::WIDTH)), 160), INVALID_ADDRESS);
        let asked = a.send(&mut d, 0x40, &[1 << 16 | 5, 2, 3]).2;
        assert_eq!(asked, [Effect::Resend { channel: 1, block: 5, first: 2, last: 3 }]);
        // Another camera list waits for the client, and then stops the streams of the old one.
        d.apply("Line 1".into(), feeds(&[settings()]));
        assert!(d.pace(1).is_some());
        a.write(&mut d, std_reg::CONTROL, 0);
        assert!(d.pace(1).is_none() && a.read(&mut d, 0x0904) == 1);
    }

    #[test]
    fn packets_are_never_larger_than_the_adapter_sends_whole() {
        let mut d = device();
        let a = Client::new(9);
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        assert_eq!(a.send(&mut d, 0x82, &[std_reg::PACKET_SIZE, 0x8000_0000 | 9000]).2, []);
        assert_eq!(a.read(&mut d, std_reg::PACKET_SIZE), 1500);
        assert_eq!(a.send(&mut d, 0x82, &[std_reg::PACKET_SIZE, 0xc000_0000 | 1400]).2, [Effect::Test { channel: 0, size: 1400 }]);
        assert_eq!(a.read(&mut d, std_reg::PACKET_SIZE), 0x4000_0000 | 1400);
    }

    #[test]
    fn the_description_is_read_whole_through_the_url() {
        let mut d = device();
        let a = Client::new(9);
        let mut url = Vec::new();
        for w in a.send(&mut d, 0x84, &[0x0200, 512]).1.into_iter().skip(1) {
            url.extend_from_slice(&w.to_be_bytes());
        }
        let url = String::from_utf8(url).unwrap();
        let parts: Vec<_> = url.trim_end_matches('\0').split(';').collect();
        let (at, len) = (u32::from_str_radix(parts[1], 16).unwrap(), usize::from_str_radix(parts[2], 16).unwrap());
        let mut xml = Vec::new();
        while xml.len() < len {
            let n = (len - xml.len()).next_multiple_of(4).min(512);
            for w in a.send(&mut d, 0x84, &[at + xml.len() as u32, n as u32]).1.into_iter().skip(1) {
                xml.extend_from_slice(&w.to_be_bytes());
            }
        }
        assert!(xml.starts_with(b"<?xml") && String::from_utf8_lossy(&xml[..len]).trim_end().ends_with("</RegisterDescription>"));
    }

    #[test]
    fn nonsense_is_refused_and_never_panics() {
        let mut d = device();
        let a = Client::new(9);
        a.write(&mut d, std_reg::CONTROL, CONTROL);
        assert_eq!(a.send(&mut d, 0x84, &[0x10000, 3]).0, BAD_ALIGNMENT);
        assert_eq!(a.send(&mut d, 0x80, &[0xffff_fffc]).0, INVALID_ADDRESS);
        assert_eq!(a.send(&mut d, 0x84, &[0xffff_fffc, 512]).0, INVALID_ADDRESS);
        assert_eq!(a.send(&mut d, 0x999, &[]).0, NOT_IMPLEMENTED);
        let mut state = 1u32;
        for _ in 0..200_000 {
            let mut next = || {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                state
            };
            let command = [0x02, 0x04, 0x40, 0x80, 0x82, 0x84, 0x86][next() as usize % 7];
            let len = next() as usize % 80;
            let mut packet = vec![0x42, 1, 0, command, 0, (next() % 80) as u8, 0, 1];
            packet.extend((0..len).map(|_| next() as u8));
            // Often a register that exists.
            if len >= 12 {
                let at = [reg::START, std_reg::CONTROL, std_reg::STREAM_PORT][next() as usize % 3] + next() % 0x78;
                packet[8..12].copy_from_slice(&at.to_be_bytes());
            }
            d.handle(&packet, a.0, &mut Vec::new());
            let _ = (d.pace(0), d.job(0));
        }
    }
}
