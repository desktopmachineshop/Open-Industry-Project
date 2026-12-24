//! One camera of the scene on the network, as a GigE Vision device (engine/gige). The editor says which camera and
//! with which settings (src/editor/links/gigeCamera.ts), and draws each picture when this asks for one.
//!
//! The protocol has no login. The camera answers programs on the network of the adapter that the person chose,
//! and one of them at a time controls it. It shows pictures of the scene and changes nothing in it.
use super::*;
use oip_gige::{Identity, Picture, PixelFormat, Pixels, Settings, nic, server::Server};
use std::{net::Ipv4Addr, sync::Weak};

const MAX_PIXELS: u64 = super::super::MAX_BODY as u64 / 4;

pub(super) struct Camera {
    server: Mutex<Option<Server>>,
}

impl Client for Camera {
    fn close(&self) {
        // Taken out first, since the end of a picture can take a while.
        let server = self.server.lock().unwrap().take();
        drop(server);
    }
}

/// The editor's view as a sensor. It does not keep a closed page alive.
struct View(Weak<Page>);

impl oip_gige::Source for View {
    fn picture(&self) -> Result<Picture, String> {
        let page = self.0.upgrade().ok_or("the editor is closed")?;
        let answer = page.ask("picture", json!({})).ok_or("the editor did not draw a picture in time")?;
        picture(&answer, std::mem::take(&mut *page.picture.lock().unwrap()))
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
                let Some(camera) = self.clients.gige.get(link) else { return error(NOT_CONNECTED) };
                let server = camera.server.lock().unwrap();
                let Some(server) = server.as_ref() else { return error(NOT_CONNECTED) };
                if call == "settings" {
                    return match settings(&options["camera"]) {
                        Ok(settings) => {
                            server.apply(settings);
                            json!({"error":""})
                        }
                        Err(e) => error(e),
                    };
                }
                let s = server.status();
                json!({"error":"","client":s.client.map(|ip| ip.to_string()),"streaming":s.streaming,"frames":s.frames,"problem":s.error})
            }
            _ => error("not a call of the camera"),
        }
    }

    fn gige_open(self: &Arc<Self>, link: u64, generation: u64, options: &Value, port: u16) -> Value {
        let text = |key: &str| options[key].as_str().unwrap_or("").to_string();
        let Ok(ip) = text("adapter").parse::<Ipv4Addr>() else { return error("Choose a network adapter") };
        let settings = match settings(&options["camera"]) {
            Ok(settings) => settings,
            Err(e) => return error(e),
        };
        let adapter = match nic::adapters() {
            Ok(all) => all.into_iter().find(|a| a.ip == ip),
            Err(e) => return error(e.to_string()),
        };
        let Some(adapter) = adapter else { return error(format!("No network adapter has the address {ip} now")) };
        let question = format!(
            "Put a camera of the scene on the network as a GigE Vision device?\n\nAdapter: {ip}\nUDP port: {port}\n\nPrograms on that network can see its pictures without a password."
        );
        self.open_client(|c| &c.gige, (link, generation), &question, || {
            let identity = Identity {
                serial: text("serial"),
                name: text("name"),
                version: env!("OIP_BUILD_VERSION").into(),
                ip,
                mask: adapter.mask,
                mac: adapter.mac,
                mtu: adapter.mtu,
            };
            let server = Server::start(&adapter, port, identity, settings, View(Arc::downgrade(self))).map_err(|e| {
                error(if e.kind() == io::ErrorKind::AddrInUse {
                    format!("Another program uses UDP port {port}, which GigE Vision needs. Close other camera software on this computer.")
                } else {
                    e.to_string()
                })
            })?;
            let port = server.port();
            Ok((Arc::new(Camera { server: Mutex::new(Some(server)) }), json!({"error":"","port":port})))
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

    /// The whole way: a client takes control, starts the camera, the page draws and the picture arrives.
    #[test]
    fn a_client_receives_what_the_page_draws() {
        let _alone = ALONE.lock().unwrap();
        *PERSON.lock().unwrap() = (true, 0);
        let (page, rx) = Page::new("test");
        let generation = 1;
        page.clients.gige.reserve(0, generation);
        let opened = page.gige_open(0, generation, &json!({"adapter":"127.0.0.1","camera":camera(),"serial":"7","name":"eye"}), 0);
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
        assert_eq!(asked[0], "picture");
        let rgba: Vec<u8> = (0..16 * 16).flat_map(|i| [i as u8, 10, 200, 255]).collect();
        let answer = json!({"width":16,"height":16,"depth":false});
        *page.picture.lock().unwrap() = rgba;
        page.calls.lock().unwrap().remove(&asked[1]["n"].as_u64().unwrap()).unwrap().send(answer).unwrap();

        let mut packet = [0; 2048];
        assert_eq!(stream.recv(&mut packet).unwrap(), 44);
        let len = stream.recv(&mut packet).unwrap();
        let rgb: Vec<u8> = (0..16 * 16).flat_map(|i| [i as u8, 10, 200]).collect();
        assert_eq!(packet[8..len], rgb);
        page.close();
        assert!(control.send(&[0; 8]).is_ok() && page.clients.gige.get(0).is_none());
    }
}
