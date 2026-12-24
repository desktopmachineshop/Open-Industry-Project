//! A camera with a moving test pattern, to try vision software without the simulator.
//!
//!     cargo run --release --manifest-path engine/gige/Cargo.toml --example test_pattern -- [address of an adapter]
use oip_gige::{Identity, PORT, Picture, PixelFormat, Pixels, Settings, Source, nic, server::Server};
use std::{net::Ipv4Addr, sync::atomic::{AtomicU32, Ordering}, thread, time::Duration};

const WIDTH: u32 = 1280;
const HEIGHT: u32 = 720;

/// A grey ramp, colour bars and a white square that moves four pixels a picture.
struct Pattern(AtomicU32);

impl Source for Pattern {
    fn picture(&self) -> Result<Picture, String> {
        let at = self.0.fetch_add(4, Ordering::Relaxed) % (WIDTH - 100);
        let mut rgba = Vec::with_capacity((WIDTH * HEIGHT * 4) as usize);
        for y in 0..HEIGHT {
            for x in 0..WIDTH {
                let ramp = (x * 256 / WIDTH) as u8;
                let bar = x * 8 / WIDTH;
                let on = |bit: u32| if bar >> bit & 1 == 1 { 220 } else { 30 };
                rgba.extend_from_slice(&if (at..at + 100).contains(&x) && (310..410).contains(&y) {
                    [255; 4]
                } else if y < HEIGHT / 2 {
                    [ramp, ramp, ramp, 255]
                } else {
                    [on(0), on(1), on(2), 255]
                });
            }
        }
        Ok(Picture { width: WIDTH, height: HEIGHT, pixels: Pixels::Rgba(rgba) })
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let adapters = nic::adapters()?;
    let ip: Ipv4Addr = std::env::args().nth(1).map_or(Ok(Ipv4Addr::LOCALHOST), |s| s.parse())?;
    let Some(adapter) = adapters.iter().find(|a| a.ip == ip) else {
        return Err(format!("No adapter has {ip}. There are: {adapters:#?}").into());
    };
    let identity = Identity {
        serial: "TEST0001".into(), name: "Test pattern".into(), version: env!("CARGO_PKG_VERSION").into(),
        ip, mask: adapter.mask, mac: adapter.mac, mtu: adapter.mtu,
    };
    let settings = Settings {
        width: WIDTH, height: HEIGHT, depth: false, format: PixelFormat::Mono8, fps: 30.0, exposure_us: 10_000.0,
        gain_db: 0.0, black_level: 0.0, gamma: 1.0, reverse_x: false, reverse_y: false, trigger: false,
    };
    let camera = Server::start(adapter, PORT, identity, settings, Pattern(AtomicU32::new(0)))?;
    println!("A camera is on {} ({})", adapter.name, ip);
    let mut before = camera.status();
    loop {
        thread::sleep(Duration::from_millis(500));
        let now = camera.status();
        if (now.client, now.streaming) != (before.client, before.streaming) {
            println!("client {:?}, streaming {}, {} frames sent", now.client, now.streaming, now.frames);
        }
        before = now;
    }
}
