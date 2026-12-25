//! Same-origin editor assets and a private, ordered scene port. HTTP threads
//! never call the renderer or wait on the window message loop.
use crate::http::{Request, Running, Server};
use crate::ring::wake::{Event, Wait};
use crate::simulation::WorkerPort;
use crate::viewport::{Images, Outcome, Readback, Target, Viewport};
use std::{
    collections::BTreeMap,
    fs::File,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

pub(crate) const MAX_BATCH: usize = 256 * 1024 * 1024;
const READERS: usize = 3;
type Result<T> = std::result::Result<T, String>;

pub struct Host {
    pub origin: String,
    pub token: String,
    send: mpsc::SyncSender<Job>,
    ready: Event,
    refresh_ns: Arc<AtomicU64>,
    #[cfg(unix)]
    page_size: Arc<AtomicU64>,
    files: Arc<crate::project_files::ProjectFiles>,
    _server: Running,
}

struct Port {
    ready: Event,
    authority: String,
    origin: String,
    prefix: String,
    dist: Option<PathBuf>,
    dev_upstream: Option<SocketAddr>,
    bench: bool,
    project: Mutex<Option<Vec<u8>>>,
    files: Arc<crate::project_files::ProjectFiles>,
    legacy: crate::legacy::Legacy,
    services: crate::services::Services,
    send: mpsc::SyncSender<Job>,
    simulation: Arc<WorkerPort>,
    program: Arc<WorkerPort>,
    replay: Arc<WorkerPort>,
    images: Arc<Images>,
}

enum Reply {
    Http(Request),
    Local(Taker),
}

struct Job {
    request: Reply,
    sequence: u64,
    data: Vec<u8>,
    /// Takes the pixels that the job reads back. The request is then answered without them as soon as they are drawn.
    pixels: Option<Taker>,
}

type Taker = Box<dyn FnOnce(Result<Vec<u8>>) + Send>;

impl Host {
    pub(crate) fn query(&self, sequence: u64, data: Vec<u8>, respond: impl FnOnce(Result<Vec<u8>>) + Send + 'static) {
        use mpsc::TrySendError::{Disconnected, Full};
        if let Err(Full(job) | Disconnected(job)) = self.send.try_send(Job { sequence, data, request: Reply::Local(Box::new(respond)), pixels: None }) {
            job.request.error(503, "Renderer queue unavailable");
        } else {
            self.ready.notify();
        }
    }

    pub(crate) fn queue_open(&self, path: &Path) -> bool {
        self.files.queue_open(path)
    }

    pub(crate) fn set_refresh_ms(&self, ms: f64) {
        if ms.is_finite() && (1.0..=100.0).contains(&ms) {
            self.refresh_ns
                .store((ms * 1_000_000.).round() as u64, Ordering::Relaxed);
        }
    }

    #[cfg(unix)]
    pub(crate) fn set_page_size(&self, width: u32, height: u32) {
        if width > 0 && height > 0 {
            let packed = (u64::from(width) << 32) | u64::from(height);
            self.page_size.store(packed, Ordering::Relaxed);
        }
    }

    pub fn start(
        target: Target,
        dist: Option<PathBuf>,
        dev_upstream: Option<SocketAddr>,
        bench: Option<PathBuf>,
        project: Option<&Path>,
        open_targets: &[PathBuf],
        profile: PathBuf,
    ) -> Result<Self> {
        // The command-line snapshot grants no further access to the source.
        let project = project
            .map(oip_project::load)
            .transpose()?
            .map(|value| value.to_string().into_bytes());
        // Keep the storage origin stable. Never navigate to an occupied port.
        // Windows hands out those from 49152 up and reserves blocks of them.
        let port = if bench.is_some() { 0 } else { 28173 };
        let server = Server::bind(port).map_err(|e| format!("Cannot host editor on port {port}: {e}"))?;
        let authority = server.address().map_err(|e| e.to_string())?.to_string();
        let origin = format!("http://{authority}");
        let token = random::<24>()?;
        // The page holds at most a few async requests and one query at a time.
        // A query that finds no room is lost together with its sequence number.
        let (send, jobs) = mpsc::sync_channel(16);
        let wait = Wait::new()?;
        let ready = wait.commands.clone();
        // Every program of this user can list the name, so it is not the token.
        let motion = format!("Local\\OipMotion-{}", random::<8>()?);
        let images = Arc::new(Images::default());
        let files = Arc::new(crate::project_files::ProjectFiles::new(bench.as_deref(), target.hwnd)?);
        for target_path in open_targets {
            files.queue_open(target_path);
        }
        let host_files = Arc::clone(&files);
        let refresh_ns = Arc::clone(&target.refresh_ns);
        #[cfg(unix)]
        let page_size = Arc::clone(&target.page_size);
        let cameras = if bench.is_some() { None } else { Some(crate::platform::app_data_dir()?.join("Native/network-cameras.json")) };
        let port = Port {
            ready: ready.clone(),
            images: Arc::clone(&images),
            simulation: Arc::new(WorkerPort::new("--worker", Some(motion.clone()))?),
            program: Arc::new(WorkerPort::new("--program-worker", None)?),
            replay: Arc::new(WorkerPort::new("--worker", None)?),
            authority,
            origin: origin.clone(),
            prefix: format!("/__native/{token}/"),
            dist,
            dev_upstream,
            bench: bench.is_some(),
            project: Mutex::new(project),
            legacy: crate::legacy::Legacy::new(bench.as_deref(), profile, Arc::clone(&files))?,
            services: crate::services::Services::new(target.hwnd, Some(Arc::clone(&files)), cameras),
            files,
            send: send.clone(),
        };
        let server = server.run(move |request| port.serve(request)).map_err(|e| e.to_string())?;
        thread::Builder::new()
            .name("viewport".into())
            .spawn(move || render(target, jobs, wait, bench, motion, images))
            .map_err(|e| e.to_string())?;
        Ok(Self {
            ready,
            refresh_ns,
            #[cfg(unix)]
            page_size,
            origin,
            token,
            send,
            files: host_files,
            _server: server,
        })
    }
}

fn random<const N: usize>() -> Result<String> {
    crate::platform::random_hex::<N>().map_err(|_| "Cannot initialize native scene port".into())
}

pub(crate) fn reject(request: Request, code: u16, message: &str) {
    request.respond(code, &[("Content-Type", "text/plain; charset=utf-8")], message.as_bytes());
}

impl Port {
    fn serve(&self, mut request: Request) {
        if request.header("Host") != Some(&self.authority) {
            return reject(request, 403, "Unexpected host");
        }
        if request.method() == "GET" || request.method() == "HEAD" {
            if let Some(upstream) = self.dev_upstream {
                if request.url().starts_with("/__native/") {
                    return reject(request, 404, "Unknown asset");
                }
                request.proxy(upstream, &self.origin);
                return;
            }
            return self.asset(request);
        }
        if request.method() != "POST" || request.header("Origin") != Some(&self.origin) {
            return reject(request, 403, "Unexpected origin");
        }
        let path = request.url().strip_prefix(&self.prefix).map(str::to_owned);
        let path = path.as_deref();
        if let Some(spec) = path.and_then(|p| p.strip_prefix("texture/")) {
            let Some(cells) = request.body(128).filter(|b| b.len().is_multiple_of(2)) else {
                return reject(request, 400, "Invalid texture cells");
            };
            let tiles = cells.as_chunks::<2>().0;
            if let Some(id) = spec.strip_prefix("cancel/").and_then(|s| s.parse().ok()) {
                self.images.take(id);
            } else if let Some(id) = self.texture(spec, tiles) {
                if !request.respond(200, &[], id.to_string().as_bytes()) {
                    for i in 0..tiles.len().max(1) {
                        self.images.take(id + i as u32);
                    }
                }
                return;
            }
            // The editor decodes unsupported files with its normal asset loader.
            request.respond(204, &[], b"");
            return;
        }
        if path == Some("files") {
            return self.files.serve(request);
        }
        if path == Some("legacy") {
            return self.legacy.serve(request);
        }
        if path == Some("update") {
            return crate::update::serve(request);
        }
        if path == Some("services") {
            return self.services.serve(request);
        }
        if path == Some("project") {
            if request.body(0).is_none() {
                return reject(request, 400, "Unexpected project request data");
            }
            let Some(bytes) = self.project.lock().unwrap().take() else {
                return reject(request, 404, "No startup project");
            };
            request.respond(200, &[
                ("Content-Type", "application/json; charset=utf-8"),
                ("Cache-Control", "no-store"),
                ("Cross-Origin-Resource-Policy", "same-origin"),
            ], &bytes);
            return;
        }
        if let Some((worker, rest)) = path.and_then(|p| p.split_once('/')) {
            let port = match worker {
                "sim" => &self.simulation,
                "program" => &self.program,
                "replay" => &self.replay,
                _ => return reject(request, 404, "Unknown worker"),
            };
            let Some((cmd, id)) = rest.split_once('/') else {
                return reject(request, 404, "Unknown worker request");
            };
            return port.serve(request, cmd, id.to_owned());
        }
        let sequence = match path {
            Some("capture") if self.bench => 0,
            Some("timings") if self.bench => u64::MAX,
            Some(number)
                if number
                    .parse::<u64>()
                    .is_ok_and(|n| (1..u64::MAX).contains(&n)) =>
            {
                number.parse().unwrap()
            }
            _ => return reject(request, 404, "Unknown request"),
        };
        let pixels = request.header("X-OIP-Picture").and_then(|head| self.services.picture(head));
        let Some(data) = request.body(MAX_BATCH) else {
            return reject(request, 413, "Invalid command length");
        };
        if let Err(mpsc::SendError(job)) = self.send.send(Job {
            request: Reply::Http(request),
            sequence,
            data,
            pixels,
        }) {
            job.request.error(503, "Renderer stopped");
        } else {
            self.ready.notify();
        }
    }

    fn texture(&self, spec: &str, tiles: &[[u8; 2]]) -> Option<u32> {
        let (size, rest) = spec.split_once('/')?;
        let (channel, path) = rest.split_at_checked(1)?;
        let roughness = match channel {
            "r" if tiles.is_empty() => true,
            "c" if tiles.is_empty() => false,
            "t" if !tiles.is_empty() => false,
            _ => return None,
        };
        if !path.ends_with(".webp")
            || !["/textures/", "/models/", "/part-assets/"]
                .iter()
                .any(|p| path.starts_with(p))
        {
            return None;
        }
        let dist = self.dist.as_deref()?;
        let file = asset_path(dist, path)?;
        if file.metadata().ok()?.len() > 4 * 1024 * 1024 {
            return None;
        }
        self.images.prepare(
            &std::fs::read(file).ok()?,
            size.parse().ok()?,
            roughness,
            tiles,
        )
    }

    fn asset(&self, request: Request) {
        let Some(dist) = self.dist.as_deref() else {
            return reject(request, 404, "Unknown asset");
        };
        let Some(path) = asset_path(dist, request.url()) else {
            return reject(request, 404, "Unknown asset");
        };
        let Ok(file) = File::open(&path) else {
            return reject(request, 404, "Asset not found");
        };
        let mime = match path.extension().and_then(|v| v.to_str()) {
            Some("html") => "text/html; charset=utf-8",
            Some("js") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("wasm") => "application/wasm",
            Some("json" | "webmanifest") => "application/json",
            Some("woff2") => "font/woff2",
            Some("svg") => "image/svg+xml",
            Some("glb") => "model/gltf-binary",
            Some("jpg") => "image/jpeg",
            Some("png") => "image/png",
            Some("webp") => "image/webp",
            _ => "application/octet-stream",
        };
        request.respond_file(&[
            ("Content-Type", mime),
            ("Cache-Control", "no-store"),
            ("Cross-Origin-Opener-Policy", "same-origin"),
            ("Cross-Origin-Embedder-Policy", "require-corp"),
            ("Cross-Origin-Resource-Policy", "same-origin"),
            ("Content-Security-Policy", "frame-ancestors 'none'"),
        ], file);
    }
}

fn asset_path(root: &Path, url: &str) -> Option<PathBuf> {
    let path = url.split('?').next()?.strip_prefix('/')?;
    let path = if path == "app/" {
        "app/index.html"
    } else {
        path
    };
    if !path
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"_-./".contains(&b))
        || path
            .split('/')
            .any(|s| s.is_empty() || s.starts_with('.') || s.ends_with('.'))
    {
        return None;
    }
    let file = root.join(path).canonicalize().ok()?;
    (file.starts_with(root) && file.is_file()).then_some(file)
}

/// Dev-server upstream for Vite HMR. Ignored in packaged releases and benchmarks,
/// and restricted to loopback HTTP origins on non-privileged ports.
pub(crate) fn dev_upstream(
    raw: Option<&str>,
    bench: bool,
    packaged: bool,
) -> Result<Option<SocketAddr>> {
    if bench || packaged {
        return Ok(None);
    }
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let rest = raw
        .strip_prefix("http://")
        .map(|s| s.strip_suffix('/').unwrap_or(s))
        .filter(|s| !s.contains(['/', '?', '#', '@']))
        .ok_or_else(|| {
            format!("OIP_DEV_URL must be an http://127.0.0.1:<port> or http://localhost:<port> origin, not {raw}")
        })?;
    let (host, port) = rest.rsplit_once(':').ok_or_else(|| {
        format!("OIP_DEV_URL must include an explicit loopback port, not {raw}")
    })?;
    if !host.eq_ignore_ascii_case("127.0.0.1") && !host.eq_ignore_ascii_case("localhost") {
        return Err(format!("OIP_DEV_URL only allows loopback hosts, not {host}"));
    }
    let port: u16 = port
        .parse()
        .ok()
        .filter(|&p| p >= 1024 && p != 28173)
        .ok_or_else(|| format!("OIP_DEV_URL requires a loopback port >= 1024 (not 28173), not {port}"))?;
    Ok(Some(SocketAddr::from((Ipv4Addr::LOCALHOST, port))))
}

impl Reply {
    fn error(self, status: u16, message: &str) {
        match self {
            Self::Http(request) => reject(request, status, message),
            Self::Local(respond) => respond(Err(message.into())),
        }
    }
}

fn reply(port: Reply, result: Result<Vec<u8>>) {
    let request = match port {
        Reply::Http(request) => request,
        Reply::Local(respond) => {
            respond(result);
            return;
        }
    };
    match result {
        Ok(bytes) => {
            request.respond(200, &[("Content-Type", "application/octet-stream"), ("Cache-Control", "no-store")], &bytes);
        }
        Err(message) => {
            if matches!(
                message.as_str(),
                "Stale native publication" | "Pending native retry"
            ) {
                return reject(request, 409, &message);
            }
            eprintln!("Native viewport: {message}");
            reject(request, 400, &message);
        }
    }
}

fn render(
    target: Target,
    jobs: mpsc::Receiver<Job>,
    wake: Wait,
    bench: Option<PathBuf>,
    motion: String,
    images: Arc<Images>,
) {
    crate::platform::boost_thread_priority();
    // The copy is submitted in scene order. Waiting for GPU timestamps or
    // offscreen pixel readbacks here would stall unrelated draws and picks.
    let (readbacks, reads) = mpsc::sync_channel::<(Reply, Readback)>(16);
    let reads = Arc::new(Mutex::new(reads));
    // A large picture takes a few milliseconds to copy, and several cameras have theirs at the same time.
    for _ in 0..READERS {
        let reads = Arc::clone(&reads);
        thread::spawn(move || {
            loop {
                let next = reads.lock().unwrap().recv();
                let Ok((request, read)) = next else { return };
                reply(request, read());
            }
        });
    }
    let open = |software| {
        crate::ring::Ring::open(&motion)
            .and_then(|ring| Viewport::new(target.clone(), bench.as_deref(), software).map(|v| (v, ring)))
    };
    #[cfg(unix)]
    crate::chromium::overlay_unix::register_wake(target.hwnd, wake.commands.clone());
    let mut viewport = open(true);
    let mut next = 1;
    // A synchronous pick can overtake a large asynchronous geometry upload
    // on a different connection. Keep the original order without blocking HTTP.
    let mut pending = BTreeMap::<u64, Job>::new();
    let mut preparing = false;
    loop {
        // Never advance past a missing edit or a synchronous pick in flight.
        let motion_wait = if pending.is_empty() {
            viewport.as_ref().ok().and_then(|(v, ring)| v.motion_wait(ring))
        } else {
            None
        };
        // Let edits settle before preparing a large pick index. Check the job
        // queue between slices and never compete with independent playback.
        let idle = pending.is_empty()
            && motion_wait.is_none()
            && viewport.as_ref().is_ok_and(|(v, _)| v.pick_bounds_pending());
        let wait = if idle {
            if preparing {
                Duration::ZERO
            } else {
                Duration::from_millis(6)
            }
        } else {
            motion_wait.unwrap_or(Duration::from_secs(5))
        };
        preparing = false;
        // Only listen for new ring publications while idle and waiting for one.
        // When a frame is already due or queued, sleep cleanly until refresh.next.
        let signal = viewport.as_ref().ok().and_then(|(v, ring)| {
            (motion_wait.is_some() && v.wants_motion_signal(ring)).then_some(&ring.ready)
        });
        let job = match wake.receive(&jobs, wait, signal) {
            Ok(job) => job,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(_) => {
                if idle && let Ok((v, _)) = &mut viewport {
                    v.prepare_pick_bounds();
                    preparing = true;
                    continue;
                }
                if motion_wait.is_some()
                    && let Ok((v, ring)) = &mut viewport
                {
                    v.present_motion(ring);
                    continue;
                }
                for (_, job) in std::mem::take(&mut pending) {
                    job.request.error(409, "Missing earlier native update");
                }
                continue;
            }
        };
        if job.sequence == u64::MAX {
            reply(job.request, viewport.as_mut().map_err(|e| e.clone()).and_then(|(v, ring)| v.timings(ring)));
            continue;
        }
        if job.sequence == 0 {
            reply(
                job.request,
                viewport.as_mut().map_err(|e| e.clone()).and_then(|(v, _)| {
                    v.capture(&bench.as_ref().unwrap().join("viewport.png"))?;
                    Ok(Vec::new())
                }),
            );
            continue;
        }
        // A read shares the ID of one display-only submission. It may arrive
        // on either side of that submission and never advances the edit queue.
        if job.data.starts_with(&44u32.to_le_bytes()) && matches!(job.request, Reply::Local(_)) {
            let result = if (next == job.sequence || next == job.sequence + 1) && pending.is_empty()
            {
                viewport
                    .as_mut()
                    .map_err(|e| e.clone())
                    .and_then(|(v, _)| v.read(&job.data[4..]).map_err(|e| v.fault(e)))
            } else {
                Err("Ordered pick required".into())
            };
            reply(job.request, result);
            continue;
        }
        if job.sequence == 1 {
            pending.clear();
            images.page_started();
            next = 1;
        }
        if job.sequence < next || job.sequence - next > 32 || pending.contains_key(&job.sequence) {
            job.request.error(409, "Unexpected native update sequence");
            continue;
        }
        pending.insert(job.sequence, job);
        while let Some(job) = pending.remove(&next) {
            next += 1;
            if job.data == 25u32.to_le_bytes() {
                match viewport
                    .as_mut()
                    .map_err(|e| e.clone())
                    .and_then(|(v, _)| v.stats())
                {
                    Err(message) => job.request.error(400, &message),
                    Ok(read) => {
                        use mpsc::TrySendError::{Disconnected, Full};
                        if let Err(Full((request, _)) | Disconnected((request, _))) =
                            readbacks.try_send((job.request, Box::new(read)))
                        {
                            request.error(503, "Statistics busy");
                        }
                    }
                }
                continue;
            }
            if job.data.starts_with(&1u32.to_le_bytes())
                && viewport.as_ref().map_or(true, |(v, _)| v.device_lost())
            {
                // Windows makes no device on an adapter until the last holder of
                // the removed one lets go. That is this viewport, which also has
                // to leave the window, and the layers of the editor. Until then,
                // or while a driver is replaced, only the software one is left.
                drop(viewport);
                crate::chromium::release();
                let deadline = Instant::now() + Duration::from_secs(10);
                viewport = open(false);
                while viewport.is_err() && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(50));
                    viewport = open(false);
                }
                if viewport.is_err() { viewport = open(true); }
            }
            let result = viewport
                .as_mut()
                .map_err(|e| e.clone())
                .and_then(|(v, ring)| v.process(&job.data, ring, &images).map_err(|e| v.fault(e)));
            match result {
                Ok(Outcome::Ready(bytes)) => reply(job.request, Ok(bytes)),
                Ok(Outcome::Deferred(read)) => {
                    use mpsc::TrySendError::{Disconnected, Full};
                    // The page has few connections, so one that waits for no pixels goes back to it now.
                    let to = match job.pixels {
                        Some(take) => {
                            reply(job.request, Ok(Vec::new()));
                            Reply::Local(take)
                        }
                        None => job.request,
                    };
                    if let Err(Full((request, _)) | Disconnected((request, _))) = readbacks.try_send((to, read)) {
                        request.error(503, "Readback queue busy");
                    }
                }
                Err(message) => reply(job.request, Err(message)),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_serves_files_under_dist() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .canonicalize()
            .unwrap();
        assert_eq!(
            asset_path(&root, "/src/lib.rs?v=1"),
            Some(root.join("src/lib.rs"))
        );
        for path in [
            "/",
            "//server",
            "/C:/file",
            "/.git",
            "/../native/Cargo.toml",
            "/src/../Cargo.toml",
            "/%2e%2e/file",
            "/src\\lib.rs",
            "/Cargo.toml:stream",
        ] {
            assert!(asset_path(&root, path).is_none(), "{path}");
        }
    }

    #[test]
    fn dev_upstream_accepts_loopback_and_blocks_packaged_bench_or_remote() {
        let expected = Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 5173)));
        assert_eq!(dev_upstream(Some("http://127.0.0.1:5173"), false, false).unwrap(), expected);
        assert_eq!(dev_upstream(Some("http://localhost:5173/"), false, false).unwrap(), expected);
        assert_eq!(dev_upstream(None, false, false).unwrap(), None);
        assert_eq!(dev_upstream(Some("http://127.0.0.1:5173"), true, false).unwrap(), None);
        assert_eq!(dev_upstream(Some("http://127.0.0.1:5173"), false, true).unwrap(), None);
        for bad in [
            "https://127.0.0.1:5173",
            "http://example.com:5173",
            "http://127.0.0.1:28173",
            "http://127.0.0.1:80",
            "http://127.0.0.1:5173/app",
            "http://user@127.0.0.1:5173",
            "http://127.0.0.1",
        ] {
            assert!(dev_upstream(Some(bad), false, false).is_err(), "{bad}");
        }
    }
}
