use super::*;
use std::net::SocketAddr;
use std::sync::Mutex;

/// One picture coded twice by FFmpeg: with codes made for it, and with the standard ones.
const OWN_CODES: &[u8] = include_bytes!("fixtures/own-codes.jpg");
const STANDARD_CODES: &[u8] = include_bytes!("fixtures/standard-codes.jpg");

/// The compressed picture of a JPEG file, from the end of its last header to the end marker.
fn compressed(jpeg: &[u8]) -> &[u8] {
    let at = jpeg.windows(4).position(|w| w == [0xff, 0xda, 0, 12]).unwrap();
    &jpeg[at + 14..jpeg.len() - 2]
}

#[test]
fn recoding_gives_the_bytes_of_an_encoder_with_the_standard_codes() {
    let scan = jpeg::scan(OWN_CODES).unwrap();
    assert_eq!((scan.width, scan.height), (48, 40));
    assert_ne!(compressed(OWN_CODES), compressed(STANDARD_CODES));
    assert_eq!(scan.data, compressed(STANDARD_CODES));
    assert_eq!(jpeg::scan(STANDARD_CODES).unwrap(), scan);
}

#[test]
fn a_damaged_picture_is_refused_without_a_panic() {
    let jpeg = OWN_CODES;
    for end in 0..jpeg.len() - 8 {
        assert!(jpeg::scan(&jpeg[..end]).is_err(), "cut at {end}");
    }
    for at in 0..jpeg.len() {
        for value in [0, 1, 0x7f, 0xff] {
            let mut bad = jpeg.to_vec();
            bad[at] = value;
            let _ = jpeg::scan(&bad);
        }
    }
    // a progressive picture
    let mut other = jpeg.to_vec();
    let at = other.windows(2).position(|w| w == [0xff, 0xc0]).unwrap();
    other[at + 1] = 0xc2;
    assert!(jpeg::scan(&other).is_err());
}

struct Test {
    /// how many pictures a stream has
    left: usize,
    asked: Mutex<Vec<String>>,
}

impl Source for Arc<Test> {
    fn admits(&self, password: &str) -> bool {
        password == "token"
    }
    fn picture(&self, path: &str) -> Result<Picture, Refusal> {
        self.asked.lock().unwrap().push(path.into());
        match path {
            "camera 1/eye" => Ok(Picture { jpeg: OWN_CODES.into(), fps: 60. }),
            "depth/eye" => Ok(Picture { jpeg: b"\x89PNG".into(), fps: 60. }),
            _ => Err(NOT_FOUND),
        }
    }
    fn play(&self, _: &str, password: &str) -> Result<Box<dyn Pictures>, Refusal> {
        assert_eq!(password, "token");
        Ok(Box::new(self.left))
    }
}

impl Pictures for usize {
    fn next(&mut self) -> Option<Picture> {
        *self = self.checked_sub(1)?;
        Some(Picture { jpeg: OWN_CODES.into(), fps: 60. })
    }
}

struct Viewer {
    stream: TcpStream,
    input: Vec<u8>,
    sequence: u32,
    base: String,
}

impl Viewer {
    fn new(server: &Server) -> Self {
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, server.port()));
        let stream = TcpStream::connect(address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        Self { stream, input: Vec::new(), sequence: 0, base: format!("rtsp://{address}") }
    }

    fn fill(&mut self, len: usize) -> bool {
        let mut chunk = [0; 2048];
        while self.input.len() < len {
            match self.stream.read(&mut chunk).unwrap() {
                0 => return false,
                n => self.input.extend(&chunk[..n]),
            }
        }
        true
    }

    /// Sends a request and gives back the whole answer.
    fn ask(&mut self, method: &str, path: &str, headers: &str) -> String {
        self.sequence += 1;
        let request = format!("{method} {}/{path} RTSP/1.0\r\nCSeq: {}\r\n{headers}\r\n", self.base, self.sequence);
        self.stream.write_all(request.as_bytes()).unwrap();
        let end = loop {
            if let Some(end) = self.input.windows(4).position(|w| w == b"\r\n\r\n") {
                break end + 4;
            }
            let more = self.input.len() + 1;
            assert!(self.fill(more), "the server closed the connection");
        };
        let head: Vec<u8> = self.input.drain(..end).collect();
        let head = String::from_utf8(head).unwrap();
        assert!(head.contains(&format!("\r\nCSeq: {}\r\n", self.sequence)));
        let len = head.split("Content-Length: ").nth(1).map_or(0, |v| v.split("\r\n").next().unwrap().parse().unwrap());
        assert!(self.fill(len));
        head + &String::from_utf8(self.input.drain(..len).collect()).unwrap()
    }

    /// The next packet between the answers and its channel, or `None` at the end of the stream.
    fn packet(&mut self) -> Option<(u8, Vec<u8>)> {
        if !self.fill(4) {
            return None;
        }
        assert_eq!(self.input[0], b'$');
        let len = 4 + usize::from(u16::from_be_bytes([self.input[2], self.input[3]]));
        assert!(self.fill(len));
        let packet: Vec<u8> = self.input.drain(..len).collect();
        Some((packet[1], packet[4..].to_vec()))
    }
}

fn start(left: usize) -> (Server, Arc<Test>) {
    let test = Arc::new(Test { left, asked: Mutex::default() });
    (Server::start(0, test.clone()).unwrap(), test)
}

const CAMERA: &str = "camera%201/eye";
// "oip:token" and "oip:wrong"
const TOKEN: &str = "Authorization: Basic b2lwOnRva2Vu\r\n";
const WRONG: &str = "Authorization: Basic b2lwOndyb25n\r\n";

fn number(bytes: &[u8]) -> usize {
    bytes.iter().fold(0, |n, &b| n << 8 | usize::from(b))
}

/// Puts the packets of a stream back together as RFC 2435 says, and checks each header.
fn pictures(packets: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let scan = jpeg::scan(OWN_CODES).unwrap();
    let (mut out, mut data) = (Vec::new(), Vec::new());
    let mut times = Vec::new();
    for (i, p) in packets.iter().enumerate() {
        assert_eq!((p[0], p[1] & 0x7f), (0x80, 26));
        assert_eq!(number(&p[2..4]), (number(&packets[0][2..4]) + i) & 0xffff);
        assert_eq!(p[8..12], packets[0][8..12]);
        // offset, 4:2:0, tables in the packet, 48 by 40 pixels
        assert_eq!(number(&p[12..16]), data.len());
        assert_eq!(p[16..20], [1, 255, 6, 5]);
        let mut body = &p[20..];
        if data.is_empty() {
            assert_eq!((&body[..4], &body[4..132]), (&[0, 0, 0, 128][..], &scan.tables[..]));
            body = &body[132..];
            times.push(number(&p[4..8]) as u32);
        }
        assert_eq!(number(&p[4..8]) as u32, *times.last().unwrap());
        data.extend(body);
        if p[1] & 0x80 != 0 {
            out.push(std::mem::take(&mut data));
        }
    }
    assert!(data.is_empty());
    // The clock runs at 90 kHz, and pictures come 60 times a second at most.
    for pair in times.windows(2) {
        assert!((1300..90_000).contains(&pair[1].wrapping_sub(pair[0])), "{times:?}");
    }
    out
}

#[test]
fn a_viewer_gets_the_pictures_on_its_connection() {
    let (server, test) = start(3);
    let mut viewer = Viewer::new(&server);
    assert!(viewer.ask("OPTIONS", "", "").contains("Public: OPTIONS, DESCRIBE, SETUP, PLAY"));
    let about = viewer.ask("DESCRIBE", CAMERA, TOKEN);
    assert!(about.contains("m=video 0 RTP/AVP 26\r\n") && about.contains("a=control:trackID=1\r\n"), "{about}");
    let track = format!("{CAMERA}/trackID=1");
    let held = viewer.ask("SETUP", &track, &format!("{TOKEN}Transport: RTP/AVP/TCP;unicast;interleaved=2-3\r\n"));
    assert!(held.contains("interleaved=2-3"), "{held}");
    let session = held.split("Session: ").nth(1).unwrap().split(';').next().unwrap().to_owned();
    assert!(viewer.ask("PLAY", CAMERA, &format!("{TOKEN}Session: other\r\n")).starts_with("RTSP/1.0 454"));
    assert!(viewer.ask("PLAY", CAMERA, &format!("{TOKEN}Session: {session}\r\n")).starts_with("RTSP/1.0 200"));
    let packets: Vec<_> = std::iter::from_fn(|| viewer.packet()).collect();
    let video: Vec<_> = packets.iter().filter(|(c, _)| *c == 2).map(|(_, p)| p.clone()).collect();
    assert_eq!(pictures(&video), vec![compressed(STANDARD_CODES); 3]);
    // one report of the clock, for the same stream
    let reports: Vec<_> = packets.iter().filter(|(c, _)| *c == 3).map(|(_, p)| p).collect();
    assert_eq!(reports.len(), 1);
    assert_eq!((reports[0][1], &reports[0][4..8]), (200, &video[0][8..12]));
    assert!(test.asked.lock().unwrap().iter().all(|path| path == "camera 1/eye"));
}

#[test]
fn a_viewer_gets_the_pictures_on_its_ports() {
    let (server, _) = start(3);
    let mut viewer = Viewer::new(&server);
    let ports = [0, 1].map(|_| UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap());
    let [a, b] = ports.each_ref().map(|p| p.local_addr().unwrap().port());
    let held = viewer.ask("SETUP", CAMERA, &format!("{TOKEN}Transport: RTP/AVP;multicast,RTP/AVP;unicast;client_port={a}-{b}\r\n"));
    assert!(held.contains(&format!("client_port={a}-{b};server_port=")), "{held}");
    assert!(viewer.ask("PLAY", CAMERA, TOKEN).starts_with("RTSP/1.0 200"));
    ports[0].set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut video = Vec::new();
    while video.iter().filter(|p: &&Vec<u8>| p[1] & 0x80 != 0).count() < 3 {
        let mut packet = [0; 2048];
        let n = ports[0].recv(&mut packet).unwrap();
        video.push(packet[..n].to_vec());
    }
    assert_eq!(pictures(&video), vec![compressed(STANDARD_CODES); 3]);
}

#[test]
fn a_viewer_without_the_token_gets_nothing() {
    let (server, test) = start(3);
    let transport = "Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n";
    let mut viewer = Viewer::new(&server);
    for auth in ["", WRONG, "Authorization: Basic ?\r\n", "Authorization: Bearer token\r\n"] {
        for method in ["DESCRIBE", "SETUP", "PLAY", "GET_PARAMETER", "TEARDOWN"] {
            let answer = viewer.ask(method, CAMERA, &format!("{auth}{transport}"));
            assert!(answer.starts_with("RTSP/1.0 401") && answer.contains("WWW-Authenticate: Basic"), "{method} {answer}");
            if method == "TEARDOWN" {
                // a connection ends with it, whoever asks
                viewer = Viewer::new(&server);
            }
        }
    }
    assert!(test.asked.lock().unwrap().is_empty());
}

#[test]
fn refusals_say_why() {
    let (server, _) = start(3);
    let mut viewer = Viewer::new(&server);
    for (method, path, headers, status) in [
        ("DESCRIBE", "other/eye", "", 404),
        ("DESCRIBE", "depth/eye", "", 415),
        ("PLAY", CAMERA, "", 455),
        ("SETUP", CAMERA, "Transport: RTP/AVP;multicast\r\n", 461),
        ("RECORD", CAMERA, "", 501),
    ] {
        let answer = viewer.ask(method, path, &format!("{TOKEN}{headers}"));
        assert!(answer.starts_with(&format!("RTSP/1.0 {status} ")), "{method} {path}: {answer}");
    }
}

#[test]
fn stopping_the_server_ends_its_streams_and_frees_the_port() {
    let (server, _) = start(usize::MAX);
    let port = server.port();
    let mut viewer = Viewer::new(&server);
    viewer.ask("SETUP", CAMERA, &format!("{TOKEN}Transport: RTP/AVP/TCP;interleaved=0-1\r\n"));
    viewer.ask("PLAY", CAMERA, TOKEN);
    assert!(viewer.packet().is_some());
    drop(server);
    let started = Instant::now();
    while viewer.packet().is_some() {
        assert!(started.elapsed() < Duration::from_secs(5));
    }
    while Server::start(port, Arc::new(Test { left: 0, asked: Mutex::default() })).is_err() {
        assert!(started.elapsed() < Duration::from_secs(5));
        std::thread::sleep(TICK);
    }
}
