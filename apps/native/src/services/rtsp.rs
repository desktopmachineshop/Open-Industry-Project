//! An RTSP 1.0 server (RFC 2326) that sends Motion JPEG over RTP (RFC 2435), on this computer only. It knows nothing of
//! the editor: a [`Source`] checks the password and takes the pictures. Each connection has a thread and one stream.
use base64::prelude::*;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

mod jpeg;

pub(super) struct Picture {
    pub jpeg: Vec<u8>,
    /// The most pictures a second to ask for.
    pub fps: f64,
}

/// An RTSP status and its words.
pub(super) type Refusal = (u16, &'static str);
pub(super) const NOT_FOUND: Refusal = (404, "Not Found");
pub(super) const UNSUPPORTED: Refusal = (415, "Unsupported Media Type");
pub(super) const BUSY: Refusal = (453, "Not Enough Bandwidth");
pub(super) const UNAVAILABLE: Refusal = (503, "Service Unavailable");
pub(super) const UNAUTHORIZED: Refusal = (401, "Unauthorized");

pub(super) trait Source: Send + Sync + 'static {
    fn admits(&self, password: &str) -> bool;
    /// One picture of the camera at `path`, which has no slash at either end.
    fn picture(&self, path: &str) -> Result<Picture, Refusal>;
    /// The pictures of that camera for as long as the stream may run.
    fn play(&self, path: &str, password: &str) -> Result<Box<dyn Pictures>, Refusal>;
}

pub(super) trait Pictures {
    /// The next picture, taken now, or `None` when the stream is over.
    fn next(&mut self) -> Option<Picture>;
}

const MAX_CLIENTS: usize = 16;
const MAX_HEAD: usize = 8 << 10;
/// How often a waiting thread looks whether the server has stopped.
const TICK: Duration = Duration::from_millis(50);
/// A client that takes no data for this long is gone.
const PATIENCE: Duration = Duration::from_secs(5);
/// Fits a packet with its headers in an Ethernet frame.
const MAX_PAYLOAD: usize = 1400;
const REPORT_EVERY: Duration = Duration::from_secs(5);

pub(super) struct Server {
    port: u16,
    stop: Arc<AtomicBool>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        // wakes the thread that waits for a client
        let _ = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, self.port).into(), TICK);
    }
}

impl Server {
    pub fn start(port: u16, source: impl Source) -> std::io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
        let port = listener.local_addr()?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let (ended, source, clients) = (stop.clone(), Arc::new(source), Arc::new(AtomicUsize::new(0)));
        std::thread::Builder::new().name("rtsp".into()).spawn(move || {
            for client in listener.incoming() {
                if ended.load(Ordering::Acquire) {
                    break;
                }
                let Ok(client) = client else {
                    std::thread::sleep(TICK);
                    continue;
                };
                if clients.fetch_add(1, Ordering::AcqRel) >= MAX_CLIENTS {
                    clients.fetch_sub(1, Ordering::AcqRel);
                    continue;
                }
                let (ended, source, held) = (ended.clone(), source.clone(), clients.clone());
                let served = std::thread::Builder::new().name("rtsp client".into()).spawn(move || {
                    if let Ok(mut c) = Client::new(client, &*source, &ended) {
                        c.run();
                    }
                    held.fetch_sub(1, Ordering::AcqRel);
                });
                if served.is_err() {
                    clients.fetch_sub(1, Ordering::AcqRel);
                }
            }
        })?;
        Ok(Self { port, stop })
    }

    pub fn port(&self) -> u16 {
        self.port
    }
}

/// Where the packets go: into the RTSP connection, on the two channels the client named, or to two UDP ports.
enum Out {
    Tcp([u8; 2]),
    Udp([UdpSocket; 2]),
}

struct Session {
    id: String,
    path: String,
    out: Out,
    rtp: Rtp,
    playing: Option<Box<dyn Pictures>>,
}

struct Request {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
}

impl Request {
    fn parse(head: &str) -> Option<Self> {
        let mut lines = head.split("\r\n");
        let mut first = lines.next()?.split(' ');
        let (method, url, version) = (first.next()?, first.next()?, first.next()?);
        if version != "RTSP/1.0" || first.next().is_some() {
            return None;
        }
        let headers = lines
            .map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned())))
            .collect::<Option<_>>()?;
        Some(Self { method: method.into(), url: url.into(), headers })
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    /// The password of `Authorization: Basic`. The user's name can be anything.
    fn password(&self) -> Option<String> {
        let (kind, value) = self.header("authorization")?.split_once(' ')?;
        let text = String::from_utf8(BASE64_STANDARD.decode(value.trim()).ok()?).ok()?;
        kind.eq_ignore_ascii_case("basic").then(|| text.split_once(':').map(|(_, p)| p.to_owned()))?
    }

    /// The path of the address without its host, query and the name of the one track.
    fn path(&self) -> Option<String> {
        let rest = self.url.strip_prefix("rtsp://")?;
        let path = rest.split_once('/').map_or("", |(_, p)| p);
        let path = path.split('?').next()?.trim_matches('/');
        let path = path.strip_suffix(TRACK).filter(|p| p.is_empty() || p.ends_with('/')).unwrap_or(path);
        super::live::percent_decode(path.trim_end_matches('/'))
    }
}

const TRACK: &str = "trackID=1";

struct Client<'a> {
    stream: TcpStream,
    source: &'a dyn Source,
    stop: &'a AtomicBool,
    input: Vec<u8>,
    session: Option<Session>,
}

impl<'a> Client<'a> {
    fn new(stream: TcpStream, source: &'a dyn Source, stop: &'a AtomicBool) -> std::io::Result<Self> {
        stream.set_nodelay(true)?;
        stream.set_read_timeout(Some(TICK))?;
        stream.set_write_timeout(Some(PATIENCE))?;
        Ok(Self { stream, source, stop, input: Vec::new(), session: None })
    }

    fn run(&mut self) {
        let mut heard = Instant::now();
        while !self.stop.load(Ordering::Acquire) {
            let started = Instant::now();
            let mut period = TICK;
            if let Some(session) = &mut self.session
                && let Some(pictures) = &mut session.playing
            {
                let Some(picture) = pictures.next() else { return };
                let Ok(scan) = jpeg::scan(&picture.jpeg) else { return };
                if session.send(&scan, &mut self.stream).is_err() {
                    return;
                }
                period = Duration::from_secs_f64(1. / picture.fps.clamp(0.1, 60.));
                heard = started;
            } else if heard.elapsed() > Duration::from_secs(60) {
                return;
            }
            // Answer the client until the next picture is due.
            loop {
                let left = period.saturating_sub(started.elapsed());
                match self.listen(left.clamp(Duration::from_millis(1), TICK)) {
                    None => return,
                    Some(true) => heard = Instant::now(),
                    Some(false) => {}
                }
                if left.is_zero() || self.stop.load(Ordering::Acquire) {
                    break;
                }
            }
        }
    }

    /// Reads for at most `wait` and answers what came. True when something did, `None` when the client is gone.
    fn listen(&mut self, wait: Duration) -> Option<bool> {
        self.stream.set_read_timeout(Some(wait)).ok()?;
        let mut chunk = [0; 4096];
        match self.stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(n) => self.input.extend_from_slice(&chunk[..n]),
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => return Some(false),
            Err(_) => return None,
        }
        loop {
            // Reports of the client about the stream come between its requests.
            if self.input.first() == Some(&b'$') {
                let Some(head) = self.input.get(2..4) else { break };
                let len = 4 + usize::from(u16::from_be_bytes([head[0], head[1]]));
                if self.input.len() < len {
                    break;
                }
                self.input.drain(..len);
                continue;
            }
            let Some(end) = self.input.windows(4).position(|w| w == b"\r\n\r\n") else {
                if self.input.len() > MAX_HEAD {
                    return None;
                }
                break;
            };
            let request = Request::parse(std::str::from_utf8(&self.input[..end]).ok()?)?;
            let body = request.header("content-length").map_or(Some(0), |v| v.parse::<usize>().ok()).filter(|&n| n <= MAX_HEAD)?;
            if self.input.len() < end + 4 + body {
                break;
            }
            self.input.drain(..end + 4 + body);
            self.answer(&request)?;
        }
        Some(true)
    }

    fn answer(&mut self, request: &Request) -> Option<()> {
        let sequence = request.header("cseq").unwrap_or("0");
        let ((status, words), headers, body) = match self.handle(request) {
            Ok((headers, body)) => ((200, "OK"), headers, body),
            Err(UNAUTHORIZED) => (UNAUTHORIZED, "WWW-Authenticate: Basic realm=\"Live link\"\r\n".into(), String::new()),
            Err(refusal) => (refusal, String::new(), String::new()),
        };
        let mut reply = format!("RTSP/1.0 {status} {words}\r\nCSeq: {sequence}\r\n{headers}");
        if !body.is_empty() {
            reply += &format!("Content-Type: application/sdp\r\nContent-Length: {}\r\n", body.len());
        }
        reply += "\r\n";
        reply += &body;
        self.stream.write_all(reply.as_bytes()).ok()?;
        (request.method != "TEARDOWN").then_some(())
    }

    /// The headers and the body of the answer.
    fn handle(&mut self, request: &Request) -> Result<(String, String), Refusal> {
        if request.method == "OPTIONS" {
            return Ok(("Public: OPTIONS, DESCRIBE, SETUP, PLAY, PAUSE, GET_PARAMETER, TEARDOWN\r\n".into(), String::new()));
        }
        let password = request.password().filter(|p| self.source.admits(p)).ok_or(UNAUTHORIZED)?;
        let path = request.path().ok_or((400, "Bad Request"))?;
        if let Some(id) = request.header("session")
            && self.session.as_ref().is_none_or(|s| Some(s.id.as_str()) != id.split(';').next())
        {
            return Err((454, "Session Not Found"));
        }
        let session = |s: &Option<Session>| s.as_ref().map_or(String::new(), |s| format!("Session: {};timeout=60\r\n", s.id));
        match request.method.as_str() {
            "DESCRIBE" => {
                let picture = self.source.picture(&path)?;
                jpeg::scan(&picture.jpeg).map_err(|_| UNSUPPORTED)?;
                let base = request.url.trim_end_matches('/');
                Ok((format!("Content-Base: {base}/\r\n"), describe(picture.fps)))
            }
            "SETUP" => {
                if self.session.as_ref().is_some_and(|s| s.playing.is_some()) {
                    return Err((455, "Method Not Valid in This State"));
                }
                self.source.picture(&path)?;
                let (out, transport) = self.transport(request.header("transport").unwrap_or(""))?;
                let rtp = Rtp::new();
                let ssrc = rtp.ssrc;
                self.session = Some(Session { id: format!("{:016x}", random()), path, out, rtp, playing: None });
                Ok((format!("{}Transport: {transport};ssrc={ssrc:08X}\r\n", session(&self.session)), String::new()))
            }
            "PLAY" => {
                let held = self.session.as_mut().ok_or((455, "Method Not Valid in This State"))?;
                if held.playing.is_none() {
                    held.playing = Some(self.source.play(&held.path, &password)?);
                }
                Ok((format!("{}Range: npt=now-\r\n", session(&self.session)), String::new()))
            }
            "PAUSE" => {
                self.session.as_mut().ok_or((455, "Method Not Valid in This State"))?.playing = None;
                Ok((session(&self.session), String::new()))
            }
            "GET_PARAMETER" => Ok((session(&self.session), String::new())),
            "TEARDOWN" => {
                self.session = None;
                Ok(Default::default())
            }
            _ => Err((501, "Not Implemented")),
        }
    }

    /// Takes the first way to send that both sides know.
    fn transport(&self, offers: &str) -> Result<(Out, String), Refusal> {
        for offer in offers.split(',').map(str::trim) {
            let mut fields = offer.split(';');
            let kind = fields.next().unwrap_or("");
            let pair = |name: &str| {
                let value = offer.split(';').find_map(|f| f.trim().strip_prefix(name)?.strip_prefix('='))?;
                let (a, b) = value.split_once('-')?;
                Some([a.parse::<u16>().ok()?, b.parse::<u16>().ok()?])
            };
            if offer.split(';').any(|f| f.trim() == "multicast") {
                continue;
            }
            if kind == "RTP/AVP/TCP" {
                let [a, b] = pair("interleaved").unwrap_or([0, 1]).map(|c| u8::try_from(c).unwrap_or(0));
                return Ok((Out::Tcp([a, b]), format!("RTP/AVP/TCP;unicast;interleaved={a}-{b}")));
            }
            if matches!(kind, "RTP/AVP" | "RTP/AVP/UDP")
                && let Some([a, b]) = pair("client_port")
                && let Ok(host) = self.stream.peer_addr().map(|p| p.ip())
            {
                let open = |port: u16| {
                    let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))?;
                    socket.connect((host, port))?;
                    let own = socket.local_addr()?.port();
                    Ok::<_, std::io::Error>((socket, own))
                };
                if let (Ok((rtp, c)), Ok((reports, d))) = (open(a), open(b)) {
                    return Ok((Out::Udp([rtp, reports]), format!("RTP/AVP;unicast;client_port={a}-{b};server_port={c}-{d}")));
                }
            }
        }
        Err((461, "Unsupported Transport"))
    }
}

fn describe(fps: f64) -> String {
    format!(
        "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=Simulated camera\r\nc=IN IP4 0.0.0.0\r\nt=0 0\r\na=control:*\r\na=range:npt=now-\r\n\
         m=video 0 RTP/AVP 26\r\na=rtpmap:26 JPEG/90000\r\na=framerate:{fps}\r\na=control:{TRACK}\r\n"
    )
}

fn random() -> u64 {
    RandomState::new().build_hasher().finish()
}

struct Rtp {
    ssrc: u32,
    sequence: u16,
    /// what the 90 kHz clock showed at `started`
    offset: u32,
    started: Instant,
    packets: u32,
    bytes: u32,
    reported: Option<Instant>,
}

impl Rtp {
    fn new() -> Self {
        let (a, b) = (random(), random());
        Self {
            ssrc: a as u32,
            sequence: (a >> 32) as u16,
            offset: b as u32,
            started: Instant::now(),
            packets: 0,
            bytes: 0,
            reported: None,
        }
    }

    /// The clock is real time, so a paused simulation repeats its picture and the stream goes on.
    fn clock(&self) -> u32 {
        self.offset.wrapping_add((self.started.elapsed().as_secs_f64() * 90_000.) as u64 as u32)
    }

    /// The packets of one picture.
    fn packets(&mut self, scan: &jpeg::Scan) -> Vec<Vec<u8>> {
        let time = self.clock();
        let mut out = Vec::with_capacity(scan.data.len() / MAX_PAYLOAD + 1);
        let mut at = 0;
        while at < scan.data.len() {
            let tables: &[u8] = if at == 0 { &scan.tables } else { &[] };
            let room = MAX_PAYLOAD - 8 - if at == 0 { 4 + tables.len() } else { 0 };
            let end = scan.data.len().min(at + room);
            let last = end == scan.data.len();
            let mut p = Vec::with_capacity(12 + MAX_PAYLOAD);
            p.extend([0x80, 26 | u8::from(last) << 7]);
            p.extend(self.sequence.to_be_bytes());
            p.extend(time.to_be_bytes());
            p.extend(self.ssrc.to_be_bytes());
            // the offset has 24 bits, after a byte that says the picture is not interlaced
            p.extend((at as u32).to_be_bytes());
            // 1 is 4:2:0 colour. 255: the tables come with each picture.
            p.extend([1, 255, scan.width.div_ceil(8) as u8, scan.height.div_ceil(8) as u8]);
            if at == 0 {
                p.extend([0, 0, 0, tables.len() as u8]);
                p.extend(tables);
            }
            p.extend(&scan.data[at..end]);
            self.sequence = self.sequence.wrapping_add(1);
            self.packets = self.packets.wrapping_add(1);
            self.bytes = self.bytes.wrapping_add((p.len() - 12) as u32);
            out.push(p);
            at = end;
        }
        out
    }

    /// Every few seconds, what the stream's clock shows at a time of day (RFC 3550, a sender report and a name).
    fn report(&mut self) -> Option<Vec<u8>> {
        if self.reported.is_some_and(|t| t.elapsed() < REPORT_EVERY) {
            return None;
        }
        self.reported = Some(Instant::now());
        // seconds since 1900
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64() + 2_208_988_800.;
        let mut p = vec![0x80, 200, 0, 6];
        for word in [self.ssrc, now as u64 as u32, (now.fract() * 4_294_967_296.) as u32, self.clock(), self.packets, self.bytes] {
            p.extend(word.to_be_bytes());
        }
        p.extend([0x81, 202, 0, 3]);
        p.extend(self.ssrc.to_be_bytes());
        p.extend([1, 3]);
        p.extend(b"oip\0\0\0");
        Some(p)
    }
}

impl Session {
    fn send(&mut self, scan: &jpeg::Scan, stream: &mut TcpStream) -> std::io::Result<()> {
        let packets = self.rtp.packets(scan);
        let report = self.rtp.report();
        let all = report.iter().map(|p| (1, p)).chain(packets.iter().map(|p| (0, p)));
        match &self.out {
            Out::Tcp(channels) => {
                let mut bytes = Vec::with_capacity(packets.iter().map(|p| p.len() + 4).sum::<usize>() + 64);
                for (i, p) in all {
                    bytes.extend([b'$', channels[i]]);
                    bytes.extend((p.len() as u16).to_be_bytes());
                    bytes.extend(p);
                }
                stream.write_all(&bytes)
            }
            Out::Udp(sockets) => {
                for (i, p) in all {
                    // A client that has not opened its port, or is slow, misses packets. The connection says if it is gone.
                    let _ = sockets[i].send(p);
                }
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests;
