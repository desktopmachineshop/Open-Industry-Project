//! Addresses lent to an adapter, for cameras that need one each. Only an administrator may add an address, so a helper
//! with those rights adds them after the system has asked the person. It takes them off again when [`Lent`] is dropped
//! or this process ends, however it ends. Nothing is stored: a restart of the computer also takes them off.
use crate::nic::{self, Adapter};
use std::{
    fs, io,
    net::Ipv4Addr,
    path::PathBuf,
    sync::atomic::{AtomicU32, Ordering},
    thread,
    time::{Duration, Instant},
};

/// How long the person has to answer the question of the system.
const ANSWER: Duration = Duration::from_secs(120);
const LOOK: Duration = Duration::from_millis(200);
/// Addresses that are looked for at a time.
const BATCH: usize = 32;

pub struct Lent {
    /// The helper goes on while this file is there.
    marker: PathBuf,
    helper: Helper,
}

impl Drop for Lent {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.marker);
        // An address that is still on its way out must not look like one to use again.
        let end = Instant::now() + Duration::from_secs(5);
        while self.helper.running() && Instant::now() < end {
            thread::sleep(LOOK);
        }
    }
}

/// `count` addresses for cameras on `adapter`: its own, the others that it has already, and then unused ones of its
/// network, which come second and have to be lent. Those begin at `first`, or near the end of the network.
pub fn choose(adapter: &Adapter, all: &[Adapter], first: Option<Ipv4Addr>, count: usize) -> Result<(Vec<Ipv4Addr>, Vec<Ipv4Addr>), String> {
    let mut have = vec![adapter.ip];
    // Every address of the loopback network is there without being added, except on macOS.
    if adapter.ip.is_loopback() && !cfg!(target_os = "macos") {
        have.extend((u32::from(adapter.ip) + 1..).map(Ipv4Addr::from).take(count - 1));
    }
    let device = |a: &Adapter| a.name.split(':').next().unwrap_or_default().to_string();
    have.extend(all.iter().filter(|a| a.ip != adapter.ip && device(a) == device(adapter) && adapter.reaches(a.ip)).map(|a| a.ip));
    have.truncate(count);
    let need = count - have.len();
    if need == 0 {
        return Ok((have, Vec::new()));
    }
    let (net, last) = (u32::from(adapter.ip) & u32::from(adapter.mask), u32::from(adapter.ip) | !u32::from(adapter.mask));
    let mut candidates: Box<dyn Iterator<Item = u32>> = match first.map(u32::from) {
        Some(first) if first > net && first < last => Box::new(first..last),
        Some(_) => return Err(format!("The first extra address must be on the network of {}", adapter.ip)),
        // Routers are often at the very end, and automatic addresses tend to start low.
        None => Box::new((net + 1..last.saturating_sub(4)).rev()),
    };
    let mut lend = Vec::new();
    // Not a whole large network, which would take long and look like a scan.
    for _ in 0..(need / BATCH + 8) {
        let batch: Vec<_> = candidates.by_ref().map(Ipv4Addr::from).filter(|ip| all.iter().all(|a| a.ip != *ip)).take(BATCH).collect();
        let used = in_use(adapter, &batch).map_err(|e| e.to_string())?;
        lend.extend(batch.iter().zip(used).filter(|(_, used)| !used).map(|(ip, _)| *ip));
        if lend.len() >= need {
            lend.truncate(need);
            return Ok((have, lend));
        }
        if batch.len() < BATCH {
            break;
        }
    }
    Err(format!("The network of {} has too few unused addresses for {count} cameras", adapter.ip))
}

/// Which of `ips` another device answers for. One that is switched off does not show.
#[cfg(unix)]
fn in_use(adapter: &Adapter, ips: &[Ipv4Addr]) -> io::Result<Vec<bool>> {
    // The system asks who has an address before it sends anything there. Port 9 discards what it gets.
    let socket = std::net::UdpSocket::bind((adapter.ip, 0))?;
    for ip in ips {
        let _ = socket.send_to(&[0], (*ip, 9));
    }
    thread::sleep(Duration::from_millis(1200));
    #[cfg(target_os = "linux")]
    let known = fs::read_to_string("/proc/net/arp")?.lines().skip(1).filter_map(|line| {
        let mut cells = line.split_whitespace();
        // The flags say whether there was an answer.
        let (ip, flags) = (cells.next()?, cells.nth(1)?);
        (flags != "0x0").then(|| ip.parse().ok())?
    }).collect::<Vec<Ipv4Addr>>();
    #[cfg(target_os = "macos")]
    let known = {
        let table = std::process::Command::new("/usr/sbin/arp").arg("-an").output()?;
        String::from_utf8_lossy(&table.stdout).lines().filter(|line| !line.contains("incomplete")).filter_map(|line| {
            line.split_once('(')?.1.split_once(')')?.0.parse().ok()
        }).collect::<Vec<Ipv4Addr>>()
    };
    Ok(ips.iter().map(|ip| known.contains(ip)).collect())
}

#[cfg(windows)]
fn in_use(adapter: &Adapter, ips: &[Ipv4Addr]) -> io::Result<Vec<bool>> {
    use windows_sys::Win32::{Foundation::NO_ERROR, NetworkManagement::IpHelper::SendARP};
    let from = u32::from_ne_bytes(adapter.ip.octets());
    let ask = move |ip: Ipv4Addr| {
        let (mut mac, mut len) = ([0u32; 2], 6);
        // SAFETY: The buffer has room for the six bytes that `len` allows.
        unsafe { SendARP(u32::from_ne_bytes(ip.octets()), from, mac.as_mut_ptr().cast(), &mut len) == NO_ERROR }
    };
    // Each one without an answer takes seconds.
    let asked: Vec<_> = ips.iter().copied().map(|ip| thread::spawn(move || ask(ip))).collect();
    Ok(asked.into_iter().map(|t| t.join().unwrap_or(true)).collect())
}

/// Add `ips` to `adapter`. This returns when they are there, which takes as long as the person needs to answer.
pub fn lend(adapter: &Adapter, ips: &[Ipv4Addr]) -> Result<Lent, String> {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    // One that a killed process left behind must not be in the way of another with its number.
    let time = std::time::UNIX_EPOCH.elapsed().map_or(0, |t| t.as_millis());
    let marker = std::env::temp_dir().join(format!("oip-cameras-{}-{time}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    fs::File::create_new(&marker).map_err(|e| e.to_string())?;
    let helper = Helper::start(adapter, ips, &marker).inspect_err(|_| {
        let _ = fs::remove_file(&marker);
    })?;
    let mut lent = Lent { marker, helper };
    let end = Instant::now() + ANSWER;
    loop {
        let running = lent.helper.running();
        let there = nic::adapters().map_err(|e| e.to_string())?;
        if running && ips.iter().all(|ip| there.iter().any(|a| a.ip == *ip)) {
            return Ok(lent);
        }
        if !running {
            return Err(lent.helper.failure());
        }
        if Instant::now() > end {
            return Err("Nobody gave permission to add the addresses".into());
        }
        thread::sleep(LOOK);
    }
}

const REFUSED: &str = "The extra addresses need the permission of an administrator, which was not given";

#[cfg(unix)]
struct Helper(std::process::Child);

/// Arguments: the marker, the process that lends, the adapter and the addresses.
#[cfg(unix)]
const SCRIPT: &str = r#"
marker=$1; pid=$2; dev=$3; shift 3
change() {
    if [ "$(uname)" = Darwin ]; then
        if [ "$1" = add ]; then ifconfig "$dev" alias "$2" 255.255.255.255; else ifconfig "$dev" -alias "$2"; fi
    else
        ip address "$1" "$2/32" dev "$dev"
    fi
}
added=
trap 'for a in $added; do change del "$a"; done' EXIT
trap 'exit 1' HUP INT TERM
for a; do change add "$a" || exit 1; added="$added $a"; done
while [ -e "$marker" ] && kill -0 "$pid" 2>/dev/null; do sleep 0.3; done
"#;

#[cfg(unix)]
impl Helper {
    fn start(adapter: &Adapter, ips: &[Ipv4Addr], marker: &std::path::Path) -> Result<Self, String> {
        use std::process::{Command, Stdio};
        let device = adapter.name.split(':').next().unwrap_or_default().to_string();
        let mut words = vec!["/bin/sh".to_string(), "-c".into(), SCRIPT.into(), "oip-cameras".into()];
        words.extend([marker.to_string_lossy().into_owned(), std::process::id().to_string(), device]);
        words.extend(ips.iter().map(Ipv4Addr::to_string));
        // SAFETY: The call only reads who runs this process.
        let mut command = if unsafe { libc::geteuid() } == 0 {
            Command::new(words.remove(0))
        } else if cfg!(target_os = "macos") {
            let line = words.iter().map(|w| format!("'{}'", w.replace('\'', r"'\''"))).collect::<Vec<_>>().join(" ");
            words = vec!["-e".into(), "on run argv".into(), "-e".into(), "do shell script (item 1 of argv) with administrator privileges".into(),
                "-e".into(), "end run".into(), line];
            Command::new("/usr/bin/osascript")
        } else {
            Command::new("pkexec")
        };
        let child = command.args(words).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn();
        child.map(Self).map_err(|e| if e.kind() == io::ErrorKind::NotFound {
            "This system has no pkexec to ask for the permission to add addresses. Add them to the adapter yourself, for example with ip address add".into()
        } else {
            e.to_string()
        })
    }

    fn running(&mut self) -> bool {
        matches!(self.0.try_wait(), Ok(None))
    }

    /// Why the helper ended before its time.
    fn failure(&mut self) -> String {
        let mut said = String::new();
        if let Some(mut out) = self.0.stderr.take() {
            let _ = io::Read::read_to_string(&mut out, &mut said);
        }
        let code = self.0.wait().ok().and_then(|s| s.code());
        // 126 and 127 are the answers of pkexec, and -128 is that of osascript.
        if matches!(code, Some(126 | 127)) || said.contains("(-128)") {
            return REFUSED.into();
        }
        format!("The extra addresses could not be added: {}", said.trim())
    }
}

#[cfg(windows)]
struct Helper(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
const HELPER: &str = "--lend-camera-addresses";

#[cfg(windows)]
impl Helper {
    fn start(adapter: &Adapter, ips: &[Ipv4Addr], marker: &std::path::Path) -> Result<Self, String> {
        use std::os::windows::{ffi::OsStrExt, io::FromRawHandle};
        use windows_sys::Win32::{
            Foundation::ERROR_CANCELLED,
            System::Com::{COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx},
            UI::{Shell::{SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW}, WindowsAndMessaging::SW_HIDE},
        };
        let wide = |s: &std::ffi::OsStr| s.encode_wide().chain([0]).collect::<Vec<u16>>();
        let program = wide(std::env::current_exe().map_err(|e| e.to_string())?.as_os_str());
        let ips = ips.iter().map(Ipv4Addr::to_string).collect::<Vec<_>>().join(" ");
        let words = format!("{HELPER} \"{}\" {} {} {ips}", marker.display(), std::process::id(), adapter.index);
        let words = wide(words.as_ref());
        let verb = wide("runas".as_ref());
        // SAFETY: The strings outlive the call, and the handle it gives has this one owner.
        unsafe {
            // A thread that has it already is just as good.
            CoInitializeEx(std::ptr::null(), (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32);
            let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
            info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
            info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
            (info.lpVerb, info.lpFile, info.lpParameters) = (verb.as_ptr(), program.as_ptr(), words.as_ptr());
            info.nShow = SW_HIDE;
            if ShellExecuteExW(&mut info) == 0 {
                let e = io::Error::last_os_error();
                return Err(if e.raw_os_error() == Some(ERROR_CANCELLED as i32) { REFUSED.into() } else { e.to_string() });
            }
            if info.hProcess.is_null() {
                return Err("The helper that adds addresses did not start".into());
            }
            Ok(Self(std::os::windows::io::OwnedHandle::from_raw_handle(info.hProcess)))
        }
    }

    fn running(&mut self) -> bool {
        running(&self.0)
    }

    /// Why the helper ended before its time.
    fn failure(&mut self) -> String {
        use std::os::windows::io::AsRawHandle;
        let mut code = 0;
        // SAFETY: The handle is open, and `code` is written.
        unsafe { windows_sys::Win32::System::Threading::GetExitCodeProcess(self.0.as_raw_handle(), &mut code) };
        format!("The extra addresses could not be added: {}", io::Error::from_raw_os_error(code as i32))
    }
}

#[cfg(windows)]
fn running(process: &std::os::windows::io::OwnedHandle) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{Foundation::WAIT_TIMEOUT, System::Threading::WaitForSingleObject};
    // SAFETY: The handle is open.
    unsafe { WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_TIMEOUT }
}

/// The part of the program that runs with the rights of an administrator. A program that lends addresses on Windows
/// calls this first, and ends with the exit code if there is one.
#[cfg(windows)]
pub fn helper() -> Option<i32> {
    let words: Vec<String> = std::env::args().skip(1).collect();
    let [flag, marker, pid, index, ips @ ..] = &words[..] else { return None };
    if flag != HELPER {
        return None;
    }
    let (Ok(pid), Ok(index)) = (pid.parse(), index.parse()) else { return Some(87) };
    let Ok(ips) = ips.iter().map(|ip| ip.parse()).collect::<Result<Vec<Ipv4Addr>, _>>() else { return Some(87) };
    Some(hold(marker.as_ref(), pid, index, &ips) as i32)
}

/// Add the addresses, wait for the marker or the process to go, and take them off. The answer is an error of Windows.
#[cfg(windows)]
fn hold(marker: &std::path::Path, pid: u32, index: u32, ips: &[Ipv4Addr]) -> u32 {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::{GetLastError, NO_ERROR},
        NetworkManagement::IpHelper::{CreateUnicastIpAddressEntry, DeleteUnicastIpAddressEntry, InitializeUnicastIpAddressEntry, MIB_UNICASTIPADDRESS_ROW},
        Networking::WinSock::{AF_INET, IpDadStatePreferred},
        System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE},
    };
    // SAFETY: The handle is new and has one owner.
    let lender = unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return GetLastError();
        }
        OwnedHandle::from_raw_handle(handle)
    };
    let mut added: Vec<MIB_UNICASTIPADDRESS_ROW> = Vec::new();
    let mut result = NO_ERROR;
    for ip in ips {
        // SAFETY: Windows fills the row, and the fields set after that are plain numbers.
        unsafe {
            let mut row = std::mem::zeroed();
            InitializeUnicastIpAddressEntry(&mut row);
            row.InterfaceIndex = index;
            row.Address.Ipv4.sin_family = AF_INET;
            row.Address.Ipv4.sin_addr.S_un.S_addr = u32::from_ne_bytes(ip.octets());
            row.OnLinkPrefixLength = 32;
            // Other programs go on using the first address, and this one is ready at once.
            row.SkipAsSource = true;
            row.DadState = IpDadStatePreferred;
            result = CreateUnicastIpAddressEntry(&row);
            if result != NO_ERROR {
                break;
            }
            added.push(row);
        }
    }
    while result == NO_ERROR && marker.exists() && running(&lender) {
        thread::sleep(LOOK);
    }
    for row in &added {
        // SAFETY: The row is one that was added above.
        unsafe { DeleteUnicastIpAddressEntry(row) };
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapter(ip: [u8; 4]) -> Adapter {
        Adapter { name: "test0".into(), ip: ip.into(), mask: [255, 255, 255, 0].into(), mac: [0; 6], mtu: 1500, index: 0 }
    }

    #[test]
    fn addresses_that_are_there_come_first() {
        let all = [adapter([10, 0, 0, 5]), adapter([10, 0, 0, 6]), adapter([10, 9, 0, 6]), Adapter { name: "other0".into(), ..adapter([10, 0, 0, 7]) }];
        let ips = |list: &[[u8; 4]]| list.iter().map(|ip| Ipv4Addr::from(*ip)).collect::<Vec<_>>();
        assert_eq!(choose(&all[0], &all, None, 1).unwrap(), (ips(&[[10, 0, 0, 5]]), Vec::new()));
        assert_eq!(choose(&all[0], &all, None, 2).unwrap(), (ips(&[[10, 0, 0, 5], [10, 0, 0, 6]]), Vec::new()));
        assert!(choose(&all[0], &all, Some([10, 1, 0, 1].into()), 3).unwrap_err().contains("must be on the network"));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn loopback_has_addresses_enough() {
        let lo = Adapter { mask: [255, 0, 0, 0].into(), ..adapter([127, 0, 0, 1]) };
        let (have, lend) = choose(&lo, &[], None, 3).unwrap();
        assert_eq!((have.last().unwrap().octets(), have.len(), lend.len()), ([127, 0, 0, 3], 3, 0));
    }

    /// Changes the network of the computer, so it runs only when asked to, as an administrator:
    /// `cargo test --release -- --ignored`
    #[test]
    #[ignore]
    fn lent_addresses_come_and_go() {
        let all = nic::adapters().unwrap();
        let adapter = all.iter().find(|a| !a.ip.is_loopback()).expect("no adapter");
        // From a network that is only for examples.
        let ips = [[192, 0, 2, 77], [192, 0, 2, 78]].map(Ipv4Addr::from);
        let there = || {
            let all = nic::adapters().unwrap();
            ips.iter().filter(|ip| all.iter().any(|a| a.ip == **ip)).count()
        };
        // The program of the tests has no helper, so on Windows it is a thread.
        #[cfg(windows)]
        {
            let marker = std::env::temp_dir().join(format!("oip-cameras-test-{}", std::process::id()));
            fs::write(&marker, "").unwrap();
            let (held, index) = (marker.clone(), adapter.index);
            let helper = thread::spawn(move || hold(&held, std::process::id(), index, &ips));
            thread::sleep(Duration::from_secs(2));
            assert_eq!(there(), 2);
            fs::remove_file(marker).unwrap();
            assert_eq!(helper.join().unwrap(), 0);
        }
        #[cfg(unix)]
        {
            let lent = lend(adapter, &ips).unwrap();
            assert_eq!(there(), 2);
            drop(lent);
        }
        assert_eq!(there(), 0);
    }
}
