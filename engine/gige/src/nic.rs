//! The network adapters of this computer. A camera has the address of one of them.
use std::net::Ipv4Addr;

#[derive(Clone, Debug, PartialEq)]
pub struct Adapter {
    pub name: String,
    pub ip: Ipv4Addr,
    pub mask: Ipv4Addr,
    /// all zero for an adapter without one, such as loopback
    pub mac: [u8; 6],
    pub mtu: u32,
    /// the number of the adapter on Windows, and zero elsewhere
    pub index: u32,
}

impl Adapter {
    /// This adapter with another address. Cameras must not share a hardware address, by which some software tells them
    /// apart, so this makes one of the locally administered kind.
    pub fn with(&self, ip: Ipv4Addr) -> Self {
        let mut other = Self { ip, ..self.clone() };
        if ip != self.ip && self.mac != [0; 6] {
            let [_, b, c, d] = ip.octets();
            other.mac = [self.mac[0] | 2, self.mac[1], self.mac[2], b, c, d];
        }
        other
    }

    /// The name without that of an alias, such as eth0 for eth0:1.
    pub fn device(&self) -> &str {
        self.name.split(':').next().unwrap_or_default()
    }

    /// The network of this address.
    pub fn network(&self) -> Ipv4Addr {
        (u32::from(self.ip) & u32::from(self.mask)).into()
    }

    /// Whether `ip` is on this adapter's own network.
    pub fn reaches(&self, ip: Ipv4Addr) -> bool {
        self.network() == Ipv4Addr::from(u32::from(ip) & u32::from(self.mask))
    }
}

/// The adapters that are up and have an IPv4 address, loopback included.
#[cfg(unix)]
pub fn adapters() -> std::io::Result<Vec<Adapter>> {
    use std::{collections::HashMap, ffi::CStr};
    let mut first = std::ptr::null_mut();
    // SAFETY: The call fills `first` with a list that is freed below.
    if unsafe { libc::getifaddrs(&mut first) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut out = Vec::new();
    let mut links: HashMap<String, ([u8; 6], u32)> = HashMap::new();
    let mut at = first;
    while !at.is_null() {
        // SAFETY: `at` is an entry of the list, which stands until it is freed. Each address is read as its family says.
        unsafe {
            let entry = &*at;
            at = entry.ifa_next;
            if entry.ifa_addr.is_null() || entry.ifa_flags & libc::IFF_UP as u32 == 0 {
                continue;
            }
            let name = CStr::from_ptr(entry.ifa_name).to_string_lossy().into_owned();
            match (*entry.ifa_addr).sa_family as i32 {
                libc::AF_INET if !entry.ifa_netmask.is_null() => {
                    let ip = |a: *const libc::sockaddr| Ipv4Addr::from(u32::from_be((*a.cast::<libc::sockaddr_in>()).sin_addr.s_addr));
                    out.push(Adapter { name, ip: ip(entry.ifa_addr), mask: ip(entry.ifa_netmask), mac: [0; 6], mtu: 1500, index: 0 });
                }
                #[cfg(target_os = "linux")]
                libc::AF_PACKET => {
                    let link = &*entry.ifa_addr.cast::<libc::sockaddr_ll>();
                    let mac = std::array::from_fn(|i| link.sll_addr[i]);
                    let mtu = std::fs::read_to_string(format!("/sys/class/net/{name}/mtu")).ok();
                    links.insert(name, (mac, mtu.and_then(|s| s.trim().parse().ok()).unwrap_or(1500)));
                }
                #[cfg(target_os = "macos")]
                libc::AF_LINK => {
                    let link = &*entry.ifa_addr.cast::<libc::sockaddr_dl>();
                    let mut mac = [0; 6];
                    if link.sdl_alen == 6 {
                        let from = entry.ifa_addr.cast::<u8>().add(std::mem::offset_of!(libc::sockaddr_dl, sdl_data) + link.sdl_nlen as usize);
                        std::ptr::copy_nonoverlapping(from, mac.as_mut_ptr(), 6);
                    }
                    let mtu = if entry.ifa_data.is_null() { 1500 } else { (*entry.ifa_data.cast::<libc::if_data>()).ifi_mtu };
                    links.insert(name, (mac, mtu));
                }
                _ => {}
            }
        }
    }
    // SAFETY: Freed once, and nothing above keeps a reference into it.
    unsafe { libc::freeifaddrs(first) };
    for adapter in &mut out {
        // An alias such as eth0:1 has the hardware of eth0.
        if let Some((mac, mtu)) = links.get(adapter.device()) {
            (adapter.mac, adapter.mtu) = (*mac, *mtu);
        }
    }
    Ok(out)
}

/// The adapters that are up and have an IPv4 address, loopback included.
#[cfg(windows)]
pub fn adapters() -> std::io::Result<Vec<Adapter>> {
    use windows_sys::Win32::{
        Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR},
        NetworkManagement::{
            IpHelper::{GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST, GetAdaptersAddresses, IP_ADAPTER_ADDRESSES_LH},
            Ndis::IfOperStatusUp,
        },
        Networking::WinSock::{AF_INET, SOCKADDR_IN},
    };
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size = 16 << 10;
    let mut buffer: Vec<u64> = Vec::new();
    let mut result = ERROR_BUFFER_OVERFLOW;
    // The list can grow between the calls.
    for _ in 0..4 {
        buffer.resize((size as usize).div_ceil(8), 0);
        // SAFETY: The buffer has `size` bytes and the alignment of the entries.
        result = unsafe { GetAdaptersAddresses(AF_INET as u32, flags, std::ptr::null(), buffer.as_mut_ptr().cast(), &mut size) };
        if result != ERROR_BUFFER_OVERFLOW {
            break;
        }
    }
    if result != NO_ERROR {
        return Err(std::io::Error::from_raw_os_error(result as i32));
    }
    let mut out = Vec::new();
    let mut at = buffer.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    while !at.is_null() {
        // SAFETY: Windows linked the entries inside `buffer`, which stands until the end of this function.
        unsafe {
            let entry = &*at;
            at = entry.Next;
            if entry.OperStatus != IfOperStatusUp {
                continue;
            }
            let len = (0..).take_while(|i| *entry.FriendlyName.add(*i) != 0).count();
            let name = String::from_utf16_lossy(std::slice::from_raw_parts(entry.FriendlyName, len));
            let mac = if entry.PhysicalAddressLength == 6 { std::array::from_fn(|i| entry.PhysicalAddress[i]) } else { [0; 6] };
            let mut unicast = entry.FirstUnicastAddress;
            while !unicast.is_null() {
                let address = &*unicast;
                unicast = address.Next;
                let socket = address.Address.lpSockaddr;
                if socket.is_null() || (*socket).sa_family != AF_INET {
                    continue;
                }
                let ip = Ipv4Addr::from(u32::from_be((*socket.cast::<SOCKADDR_IN>()).sin_addr.S_un.S_addr));
                let mask = u32::MAX.checked_shl(32 - (address.OnLinkPrefixLength as u32).min(32)).unwrap_or(0);
                // Loopback says that it has no limit.
                out.push(Adapter { name: name.clone(), ip, mask: mask.into(), mac, mtu: entry.Mtu.min(65_535), index: entry.Anonymous1.Anonymous.IfIndex });
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_is_listed_and_reaches_only_itself() {
        let all = adapters().unwrap();
        let lo = all.iter().find(|a| a.ip == Ipv4Addr::LOCALHOST).expect("no loopback");
        assert!(lo.reaches([127, 0, 0, 5].into()) && !lo.reaches([10, 0, 0, 1].into()));
        assert!(lo.mtu >= 1500);
    }
}
