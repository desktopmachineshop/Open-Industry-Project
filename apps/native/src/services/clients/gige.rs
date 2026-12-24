//! Cameras of the scene on the network, as GigE Vision devices (engine/gige). The editor says which cameras and with
//! which settings (src/editor/links/gigeCamera.ts), and draws each picture when this asks for one.
//!
//! The protocol has no login. A device answers programs on the network of the adapter that the person chose,
//! and one of them at a time controls it. It shows pictures of the scene and changes nothing in it.
use super::*;
use oip_gige::{
    Feed, Identity, MAX_FEEDS, Picture, PixelFormat, Pixels, Settings, addresses,
    nic::{self, Adapter},
    server::{Server, Setup},
};
use std::{net::Ipv4Addr, sync::{Condvar, Weak}};

const MAX_PIXELS: u64 = super::super::MAX_BODY as u64 / 4;
/// The pictures that the page has to draw at a time. Its queue of events is short, and a picture takes memory.
const AT_ONCE: u64 = 8;

/// The running devices, and the addresses they have only while they run.
struct Devices {
    server: Server,
    // Dropped after the server.
    _lent: Option<addresses::Lent>,
}

pub(super) struct Cameras {
    devices: Mutex<Option<Devices>>,
}

impl Client for Cameras {
    fn close(&self) {
        // Taken out first, since the end of a picture can take a while.
        let devices = self.devices.lock().unwrap().take();
        drop(devices);
    }
}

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

/// The editor's view as a sensor. It does not keep a closed page alive.
struct View {
    page: Weak<Page>,
    queue: Queue,
}

impl oip_gige::Source for View {
    fn picture(&self, key: u32) -> Result<Picture, String> {
        let _turn = self.queue.enter();
        let page = self.page.upgrade().ok_or("the editor is closed")?;
        let n = page.next.fetch_add(1, Ordering::Relaxed);
        let answer = page.ask_as(n, "picture", json!({ "key": key }));
        let bytes = page.pictures.lock().unwrap().remove(&n).unwrap_or_default();
        picture(&answer.ok_or("the editor did not draw a picture in time")?, bytes)
    }
}

fn picture(answer: &Value, bytes: Vec<u8>) -> Result<Picture, String> {
    if let Some(error) = answer["error"].as_str() {
        return Err(error.into());
    }
    let size = |key: &str| answer[key].as_u64().and_then(|n| u32::try_from(n).ok()).filter(|n| (1..=4096).contains(n));
    let (Some(width), Some(height)) = (size("width"), size("height")) else {
        return Err("the editor sent no picture".into());
    };
    let pixels = if answer["depth"] == true {
        Pixels::Depth(bytes.as_chunks::<2>().0.iter().map(|b| u16::from_le_bytes(*b)).collect())
    } else {
        Pixels::Rgba(bytes)
    };
    Ok(Picture { width, height, pixels })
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
    })
}

/// The cameras that the editor names, with the serial number and the name of each.
fn cameras(v: &Value) -> Result<Vec<(Feed, String)>, String> {
    let all = list(v);
    if all.is_empty() || all.len() > MAX_FEEDS {
        return Err(format!("Choose 1 to {MAX_FEEDS} cameras"));
    }
    all.iter().map(|c| {
        let key = c["key"].as_u64().and_then(|n| u32::try_from(n).ok()).ok_or("no key")?;
        let text = |key: &str| c[key].as_str().unwrap_or("").to_string();
        Ok((Feed { key, name: text("name"), settings: settings(&c["camera"])? }, text("serial")))
    }).collect()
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

/// Put the cameras on `adapter`: as streams of one device, or as a device with an address each if `separate`.
fn start(adapter: &Adapter, cameras: Vec<(Feed, String)>, separate: bool, first: Option<Ipv4Addr>, port: u16, view: View) -> Result<Devices, String> {
    let (setups, lent) = if separate {
        let all = nic::adapters().map_err(|e| e.to_string())?;
        let (mut ips, extra) = addresses::choose(adapter, &all, first, cameras.len())?;
        let lent = if extra.is_empty() { None } else { Some(addresses::lend(adapter, &extra)?) };
        ips.extend(extra);
        let one = |(ip, (feed, serial)): (Ipv4Addr, (Feed, String))| setup(adapter.with(ip), serial, feed.name.clone(), vec![feed]);
        (ips.into_iter().zip(cameras).map(one).collect(), lent)
    } else {
        let name = if cameras.len() == 1 { cameras[0].0.name.clone() } else { "OIP cameras".into() };
        let serial = cameras[0].1.clone();
        (vec![setup(adapter.clone(), serial, name, cameras.into_iter().map(|(feed, _)| feed).collect())], None)
    };
    let server = Server::start(setups, port, view).map_err(|e| {
        if e.kind() == io::ErrorKind::AddrInUse {
            format!("Another program uses UDP port {port}, which GigE Vision needs. Close other camera software on this computer.")
        } else {
            e.to_string()
        }
    })?;
    Ok(Devices { server, _lent: lent })
}

fn adapters() -> Value {
    match nic::adapters() {
        Ok(all) => json!({"adapters": all.iter().map(|a| json!({"name":a.name,"ip":a.ip.to_string(),"mtu":a.mtu})).collect::<Vec<_>>()}),
        Err(e) => error(e.to_string()),
    }
}

impl Page {
    pub(super) fn gige_call(self: &Arc<Self>, call: &str, link: u64, generation: u64, options: &Value) -> Value {
        match call {
            "adapters" => adapters(),
            "open" => self.gige_open(link, generation, options, oip_gige::PORT),
            "settings" | "status" => {
                let Some(cameras) = self.clients.gige.get(link) else { return error(NOT_CONNECTED) };
                let devices = cameras.devices.lock().unwrap();
                let Some(Devices { server, .. }) = devices.as_ref() else { return error(NOT_CONNECTED) };
                if call == "settings" {
                    return match self::cameras(&options["cameras"]) {
                        Ok(all) => {
                            server.apply(&all.into_iter().map(|(feed, _)| feed).collect::<Vec<_>>());
                            json!({"error":""})
                        }
                        Err(e) => error(e),
                    };
                }
                let status = server.status();
                let all = status.iter().flat_map(|(ip, s)| s.feeds.iter().map(move |f| json!({
                    "key": f.key, "address": ip.to_string(), "client": s.client.map(|ip| ip.to_string()), "streaming": f.streaming,
                    "frames": f.frames, "problem": f.error, "fps": f.rate.map(|r| r.fps), "target": f.rate.map(|r| r.target),
                })));
                json!({"error":"","cameras":all.collect::<Vec<_>>()})
            }
            _ => error("not a call of the camera"),
        }
    }

    fn gige_open(self: &Arc<Self>, link: u64, generation: u64, options: &Value, port: u16) -> Value {
        let address = |key: &str| options[key].as_str().unwrap_or("").parse::<Ipv4Addr>();
        let Ok(ip) = address("adapter") else { return error("Choose a network adapter") };
        let first = match (options["first"].as_str().unwrap_or(""), address("first")) {
            ("", _) => None,
            (_, Ok(first)) => Some(first),
            _ => return error("The first extra address is not an IPv4 address"),
        };
        let cameras = match cameras(&options["cameras"]) {
            Ok(cameras) => cameras,
            Err(e) => return error(e),
        };
        let adapter = match nic::adapters() {
            Ok(all) => all.into_iter().find(|a| a.ip == ip),
            Err(e) => return error(e.to_string()),
        };
        let Some(adapter) = adapter else { return error(format!("No network adapter has the address {ip} now")) };
        let (count, separate) = (cameras.len(), options["separate"] == true);
        let extra = if separate && count > 1 {
            "\n\nEach camera gets an address. The adapter is lent those that it lacks while the cameras are on, for which the system asks for an administrator."
        } else {
            ""
        };
        let question = format!(
            "Put {count} camera(s) of the scene on the network as GigE Vision devices?\n\nAdapter: {ip}\nUDP port: {port}{extra}\n\nPrograms on that network can see their pictures without a password."
        );
        self.open_client(|c| &c.gige, (link, generation), &question, || {
            let view = View { page: Arc::downgrade(self), queue: Queue::default() };
            let devices = start(&adapter, cameras, separate, first, port, view).map_err(error)?;
            let port = devices.server.port();
            Ok((Arc::new(Cameras { devices: Mutex::new(Some(devices)) }), json!({"error":"","port":port})))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::tests::{ALONE, PERSON};
    use std::net::UdpSocket;

    fn camera() -> Value {
        json!({"width":16,"height":16,"fps":50,"depth":false,"pixelFormat":"RGB8","exposureUs":10000,"gainDb":0,
            "blackLevel":0,"gamma":1,"reverseX":false,"reverseY":false,"trigger":false})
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

    /// The whole way: a client takes control, starts the camera, the page draws and the picture arrives.
    #[test]
    fn a_client_receives_what_the_page_draws() {
        let _alone = ALONE.lock().unwrap();
        *PERSON.lock().unwrap() = (true, 0);
        let (page, rx) = Page::new("test");
        let generation = 1;
        page.clients.gige.reserve(0, generation);
        let opened = page.gige_open(0, generation, &json!({"adapter":"127.0.0.1","cameras":[{"key":4,"camera":camera(),"serial":"7","name":"eye"}]}), 0);
        assert_eq!(opened["error"], "", "{opened}");
        assert_eq!(PERSON.lock().unwrap().1, 1);

        let control = UdpSocket::bind("127.0.0.1:0").unwrap();
        let stream = UdpSocket::bind("127.0.0.1:0").unwrap();
        for s in [&control, &stream] {
            s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        }
        control.connect(("127.0.0.1", opened["port"].as_u64().unwrap() as u16)).unwrap();
        let write = |at: u32, v: u32| {
            let head = [0x42, 1, 0, 0x82, 0, 8, 0, 1];
            control.send(&[&head[..], &at.to_be_bytes(), &v.to_be_bytes()].concat()).unwrap();
            let mut answer = [0; 64];
            control.recv(&mut answer).unwrap();
            assert_eq!(answer[..2], [0, 0]);
        };
        write(0x0a00, 2);
        write(0x0d18, 0x7f00_0001);
        write(0x0d00, stream.local_addr().unwrap().port() as u32);
        write(0x1_0000, 1);

        let asked = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((&asked[0], &asked[1]["key"]), (&json!("picture"), &json!(4)));
        let rgba: Vec<u8> = (0..16 * 16).flat_map(|i| [i as u8, 10, 200, 255]).collect();
        let answer = json!({"width":16,"height":16,"depth":false});
        let n = asked[1]["n"].as_u64().unwrap();
        page.pictures.lock().unwrap().insert(n, rgba);
        page.calls.lock().unwrap().remove(&n).unwrap().send(answer).unwrap();

        let mut packet = [0; 2048];
        assert_eq!(stream.recv(&mut packet).unwrap(), 44);
        let len = stream.recv(&mut packet).unwrap();
        let rgb: Vec<u8> = (0..16 * 16).flat_map(|i| [i as u8, 10, 200]).collect();
        assert_eq!(packet[8..len], rgb);
        page.close();
        assert!(control.send(&[0; 8]).is_ok() && page.clients.gige.get(0).is_none());
    }
}
