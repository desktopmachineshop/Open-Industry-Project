//! Cameras with a moving test pattern, to try vision software without the simulator.
//!
//!     cargo run --release --manifest-path engine/gige/Cargo.toml --example test_pattern -- [address of an adapter] [cameras] [separate]
//!
//! With `separate` each camera has an address, and otherwise they are streams of one device.
use oip_gige::{Feed, Identity, PORT, Picture, PixelFormat, Pixels, Settings, Source, addresses, nic, server::{Server, Setup}};
use std::{net::Ipv4Addr, sync::atomic::{AtomicU32, Ordering}, thread, time::Duration};

const WIDTH: u32 = 1280;
const HEIGHT: u32 = 720;

/// A grey ramp, colour bars and a white square that moves four pixels a picture.
struct Pattern(AtomicU32);

impl Source for Pattern {
    fn picture(&self, _: u32) -> Result<Picture, String> {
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
    #[cfg(windows)]
    if let Some(code) = addresses::helper() {
        std::process::exit(code);
    }
    let adapters = nic::adapters()?;
    let ip: Ipv4Addr = std::env::args().nth(1).map_or(Ok(Ipv4Addr::LOCALHOST), |s| s.parse())?;
    let cameras: u32 = std::env::args().nth(2).map_or(Ok(1), |s| s.parse())?;
    let Some(adapter) = adapters.iter().find(|a| a.ip == ip) else {
        return Err(format!("No adapter has {ip}. There are: {adapters:#?}").into());
    };
    let settings = Settings {
        width: WIDTH, height: HEIGHT, depth: false, format: PixelFormat::Mono8, fps: 30.0, exposure_us: 10_000.0,
        gain_db: 0.0, black_level: 0.0, gamma: 1.0, reverse_x: false, reverse_y: false, trigger: false, line: false,
    };
    let feeds: Vec<_> = (0..cameras.max(1)).map(|key| Feed { key, name: format!("Pattern {key}"), settings: settings.clone() }).collect();
    let setup = |ip: Ipv4Addr, feeds: Vec<Feed>| {
        let adapter = adapter.with(ip);
        let identity = Identity {
            serial: format!("TEST{:04}", feeds[0].key), name: feeds[0].name.clone(), version: env!("CARGO_PKG_VERSION").into(),
            ip, mask: adapter.mask, mac: adapter.mac, mtu: adapter.mtu,
        };
        Setup { adapter, identity, feeds }
    };
    let separate = std::env::args().nth(3).is_some_and(|s| s == "separate");
    let mut ips = addresses::own(adapter, &adapters, if separate { feeds.len() } else { 1 });
    let lack = if separate { feeds.len() - ips.len() } else { 0 };
    let extra = if lack > 0 { addresses::unused(adapter, &adapters, None, lack)? } else { Vec::new() };
    let _lent = if extra.is_empty() { None } else { Some(addresses::lend(adapter, &extra)?) };
    ips.extend(extra);
    let setups = if separate { ips.iter().zip(feeds).map(|(ip, feed)| setup(*ip, vec![feed])).collect() } else { vec![setup(ip, feeds)] };
    let mut server = Server::new(PORT, Pattern(AtomicU32::new(0)));
    server.set(setups)?;
    println!("{cameras} camera(s) on {} ({ips:?})", adapter.name);
    loop {
        thread::sleep(Duration::from_secs(2));
        for (ip, now, f) in server.status().iter().flat_map(|(ip, s)| s.feeds.iter().filter(|f| f.streaming).map(move |f| (ip, s, f))) {
            let rate = f.rate.map_or(String::new(), |r| format!(", {:.1} of {:.1} fps", r.fps, r.target));
            println!("camera {} on {ip}: {} frames sent to {:?}{rate}", f.key, f.frames, now.client);
        }
    }
}
