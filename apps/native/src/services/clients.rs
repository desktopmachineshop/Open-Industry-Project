//! PLC links by tag name (EtherNet/IP, ADS and OPC UA), the OPC UA servers of the simulated PLCs and the camera on
//! the network.
//! The editor decides which tags travel and what they mean (src/editor/links/externalPlc.ts). These modules
//! only make the calls of each protocol.
//!
//! Each call runs on a thread of its own and answers on the event stream. Chromium opens six connections to
//! a host, so a few controllers that don't answer would hold up every other request.
mod ads;
mod eip;
mod gige;
mod opcua;
mod opcua_server;

use super::*;
use std::{panic::AssertUnwindSafe, path::Path};

/// The link that lists the variables of a PLC while a run holds the controller's own (src/editor/links/linkHosts.ts).
const BROWSE_LINK: u64 = 32;
/// The editor opens the link again when it hears this.
const NOT_CONNECTED: &str = "not connected";
const CANCELLED: &str = "Link cancelled";

/// What a link owns outside this process: a session, handles on a controller, a port.
trait Client: Send + Sync {
    /// Let go of it. A call that is still running returns soon after.
    fn close(&self);
}

/// An open client counts as following the run. Its cycle is made by the page, which a minimized window would slow down.
type Slot<T> = (u64, Option<(Arc<T>, Follower)>);

/// The clients of one protocol by link number, with the attempt that each belongs to.
struct Links<T>(Mutex<HashMap<u64, Slot<T>>>);

impl<T> Default for Links<T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<T: Client> Links<T> {
    /// Begin attempt `generation`. The client that had the link is still open.
    fn reserve(&self, link: u64, generation: u64) -> Option<Arc<T>> {
        self.0.lock().unwrap().insert(link, (generation, None)).and_then(|(_, client)| client).map(|(client, _)| client)
    }

    fn current(&self, link: u64, generation: u64) -> bool {
        self.0.lock().unwrap().get(&link).is_some_and(|slot| slot.0 == generation)
    }

    /// Keep the client that attempt `generation` opened, or close it if the link has moved on.
    fn fill(&self, link: u64, generation: u64, client: Arc<T>) -> bool {
        let follower = Follower::new();
        if let Some(slot) = self.0.lock().unwrap().get_mut(&link).filter(|slot| slot.0 == generation) {
            slot.1 = Some((client, follower));
            return true;
        }
        client.close();
        false
    }

    fn get(&self, link: u64) -> Option<Arc<T>> {
        self.0.lock().unwrap().get(&link).and_then(|slot| slot.1.as_ref().map(|(client, _)| client.clone()))
    }

    fn remove(&self, link: u64) -> Option<Arc<T>> {
        self.0.lock().unwrap().remove(&link).and_then(|slot| slot.1).map(|(client, _)| client)
    }

    fn clear(&self) {
        let slots = std::mem::take(&mut *self.0.lock().unwrap());
        // One controller that does not answer must not hold up the rest.
        thread::scope(|scope| {
            for (client, _) in slots.into_values().filter_map(|slot| slot.1) {
                scope.spawn(move || client.close());
            }
        });
    }
}

#[derive(Default)]
pub(super) struct Clients {
    eip: Links<eip::Link>,
    ads: Links<ads::Link>,
    opcua: Links<opcua::Link>,
    servers: Links<opcua_server::Server>,
    gige: Links<gige::Cameras>,
}

impl Clients {
    pub(super) fn clear(&self) {
        thread::scope(|scope| {
            scope.spawn(|| self.eip.clear());
            scope.spawn(|| self.ads.clear());
            scope.spawn(|| self.opcua.clear());
            scope.spawn(|| self.servers.clear());
            scope.spawn(|| self.gige.clear());
        });
    }
}

fn error(text: impl Into<String>) -> Value {
    json!({ "error": text.into() })
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// A value for a number type. The editor has put it in range already.
fn number(value: &Value) -> f64 {
    value.as_f64().unwrap_or(if value == true { 1.0 } else { 0.0 })
}

fn truth(value: &Value) -> bool {
    value.as_bool().unwrap_or_else(|| number(value) != 0.0)
}

/// A library that stays loaded until the app ends.
fn load_library(path: &Path) -> Result<&'static libloading::Library, String> {
    // SAFETY: These are libplctag from our own package and the TwinCAT library that the user installed.
    let loaded = unsafe {
        #[cfg(windows)]
        {
            use libloading::os::windows::{LOAD_WITH_ALTERED_SEARCH_PATH, Library};
            // Its own folder comes first for the libraries it needs.
            Library::load_with_flags(path, LOAD_WITH_ALTERED_SEARCH_PATH).map(libloading::Library::from)
        }
        #[cfg(not(windows))]
        libloading::Library::new(path)
    };
    loaded.map(|library| &*Box::leak(Box::new(library))).map_err(|e| {
        let source = std::error::Error::source(&e).map(|s| format!(": {s}")).unwrap_or_default();
        format!("{e}{source}")
    })
}

/// A struct of the functions of a native library, and a way to fill it.
macro_rules! functions {
    ($abi:literal, $($name:ident = $symbol:literal: ($($arg:ty),*) $(-> $ret:ty)?;)*) => {
        #[allow(clippy::type_complexity)]
        struct Api { $($name: unsafe extern $abi fn($($arg),*) $(-> $ret)?,)* }
        impl Api {
            /// # Safety
            /// The library must have these functions with these signatures.
            unsafe fn from_library(library: &'static libloading::Library) -> Result<Self, String> {
                Ok(Self { $($name: *unsafe { library.get($symbol) }.map_err(|e| e.to_string())?,)* })
            }
        }
    };
}
use functions;

impl Page {
    /// Take a call from the page. What it changes about the links is done when this returns, so the calls of a
    /// link keep their order. The answer follows as an `answer` event with the number of the call.
    pub(super) fn client_command(self: &Arc<Self>, op: &str, data: &Value) -> Value {
        let (call, options) = (data["call"].as_str().unwrap_or("").to_string(), data["options"].clone());
        let answer = data["n"].clone();
        let link = options.get("link").map_or(Some(0), Value::as_u64);
        // One link has all cameras, since they share the port of the protocol.
        let last = match op {
            "opcuaServer" => BROWSE_LINK - 1,
            "gige" => 0,
            _ => BROWSE_LINK,
        };
        let Some(link) = link.filter(|n| *n <= last) else {
            self.emit("answer", json!({"n":answer,"value":error("not a link number (0-31)")}));
            return Value::Null;
        };
        // Close what the link had, off this thread, before anything new opens.
        let mut old: Vec<Arc<dyn Client>> = Vec::new();
        let mut generation = 0;
        macro_rules! take {
            ($links:ident) => {
                if call == "close" {
                    old.extend(self.clients.$links.remove(link).map(|c| c as _));
                } else if call == "open" {
                    generation = self.next.fetch_add(1, Ordering::Relaxed);
                    old.extend(self.clients.$links.reserve(link, generation).map(|c| c as _));
                }
            };
        }
        match op {
            "eip" => take!(eip),
            "ads" => take!(ads),
            "opcua" => take!(opcua),
            "gige" => take!(gige),
            _ => take!(servers),
        }
        let run = {
            let (page, op) = (self.clone(), op.to_string());
            move || {
                let value = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    old.iter().for_each(|client| client.close());
                    match (op.as_str(), call.as_str()) {
                        (_, "close") => Value::Null,
                        ("eip", _) => page.eip_call(&call, link, generation, &options),
                        ("ads", _) => page.ads_call(&call, link, generation, &options),
                        ("opcua", _) => page.opcua_call(&call, link, generation, &options),
                        ("gige", _) => page.gige_call(&call, link, generation, &options),
                        _ => page.opcua_server_call(&call, link, generation, &options),
                    }
                }))
                .unwrap_or_else(|_| error("the native service failed"));
                page.emit("answer", json!({"n":answer,"value":value}));
            }
        };
        // A server's values take no time and must stay in order.
        if op == "opcuaServer" && matches!(data["call"].as_str(), Some("define" | "update")) {
            run();
        } else if thread::Builder::new().name("PLC call".into()).spawn(run).is_err() {
            // Without an answer the page's session would end only with the page.
            self.open.store(false, Ordering::Release);
        }
        Value::Null
    }

    /// Ask the person about `question` and open the client. The page hears `Err` as the answer.
    fn open_client<T: Client>(
        self: &Arc<Self>,
        links: fn(&Clients) -> &Links<T>,
        (link, generation): (u64, u64),
        question: &str,
        open: impl FnOnce() -> Result<(Arc<T>, Value), Value>,
    ) -> Value {
        let links = links(&self.clients);
        let current = || self.open.load(Ordering::Acquire) && links.current(link, generation);
        if let Some(refused) = self.approve(question, current) {
            return refused;
        }
        match open() {
            Ok((client, answer)) => if links.fill(link, generation, client) { answer } else { error(CANCELLED) },
            Err(answer) => answer,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::tests::{ALONE, PERSON};

    #[derive(Default)]
    struct Fake(AtomicBool);
    impl Client for Fake {
        fn close(&self) {
            self.0.store(true, Ordering::Release);
        }
    }

    /// The answer to call `n`, passing over other events.
    pub(super) fn answer(rx: &mpsc::Receiver<Value>, n: u64) -> Value {
        loop {
            let event = rx.recv_timeout(Duration::from_secs(20)).expect("no answer");
            if event[0] == "answer" && event[1]["n"] == n {
                return event[1]["value"].clone();
            }
        }
    }

    pub(super) fn call(page: &Arc<Page>, rx: &mpsc::Receiver<Value>, op: &str, call: &str, options: Value) -> Value {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        page.client_command(op, &json!({"call":call,"n":n,"options":options}));
        answer(rx, n)
    }

    #[test]
    fn a_link_that_moved_on_closes_a_late_client() {
        let links = Links::<Fake>::default();
        links.reserve(3, 1);
        links.reserve(3, 2);
        let late = Arc::new(Fake::default());
        assert!(!links.fill(3, 1, late.clone()));
        assert!(late.0.load(Ordering::Acquire));
        let kept = Arc::new(Fake::default());
        assert!(links.fill(3, 2, kept.clone()));
        assert!(links.get(3).is_some());
        links.clear();
        assert!(kept.0.load(Ordering::Acquire) && links.get(3).is_none());
    }

    #[test]
    fn each_protocol_checks_its_link_numbers_and_says_when_it_has_no_link() {
        let (page, rx) = Page::new("test");
        for op in ["eip", "ads", "opcua"] {
            assert_eq!(call(&page, &rx, op, "exchange", json!({"link":32}))["error"], NOT_CONNECTED);
            assert_eq!(call(&page, &rx, op, "exchange", json!({"link":33}))["error"], "not a link number (0-31)");
        }
        assert_eq!(call(&page, &rx, "opcuaServer", "define", json!({"link":32}))["error"], "not a link number (0-31)");
    }

    #[test]
    fn a_no_is_an_answer_and_a_closed_link_is_not_asked_about() {
        let _alone = ALONE.lock().unwrap();
        *PERSON.lock().unwrap() = (false, 0);
        let (page, rx) = Page::new("test");
        for (op, options) in [
            ("eip", json!({"gateway":"127.0.0.1","path":"1,0"})),
            ("ads", json!({"netId":"","port":851})),
            ("opcua", json!({"endpoint":"opc.tcp://127.0.0.1:4840"})),
            ("opcuaServer", json!({"port":4843,"network":false})),
        ] {
            let refused = call(&page, &rx, op, "open", options);
            // ADS needs Windows, and elsewhere it says so without asking the person.
            if op == "ads" && !cfg!(windows) {
                assert_eq!(refused["error"], ads::WINDOWS_ONLY);
                continue;
            }
            assert_eq!(refused["denied"], true, "{op}: {refused}");
        }
        let asked = if cfg!(windows) { 4 } else { 3 };
        assert_eq!(PERSON.lock().unwrap().1, asked);
        let open = |link| json!({"call":"open","n":link,"options":{"link":link,"gateway":"127.0.0.1","path":""}});
        {
            // Another question is on screen while this link opens and closes.
            let _dialog = DIALOG.lock().unwrap();
            page.client_command("eip", &open(5));
            page.client_command("eip", &json!({"call":"close","n":6,"options":{"link":5}}));
        }
        assert_eq!(answer(&rx, 5)["error"], CANCELLED);
        assert_eq!(PERSON.lock().unwrap().1, asked);
    }
}
