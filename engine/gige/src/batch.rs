//! Many packets of a picture in one call. A call for each packet takes most of the time of a fast stream.
use crate::gvsp::Block;
use std::{
    net::{SocketAddr, UdpSocket},
    ops::Range,
};

/// The packets of a call. A picture that is not wanted any more ends with the call that is going on.
pub const MOST: u32 = 64;

/// Send `range` of the packets of `block`, at most [`MOST`]. A packet that cannot leave is lost, as on a network.
pub fn send(socket: &UdpSocket, to: SocketAddr, block: &Block, range: Range<u32>) {
    #[cfg(any(target_os = "linux", windows))]
    if together(socket, to, block, range.clone()) {
        return;
    }
    let mut packet = Vec::with_capacity(block.step + 8);
    for (head, data) in range.map_while(|n| block.packet(n)) {
        packet.clear();
        packet.extend_from_slice(head.as_slice());
        packet.extend_from_slice(data);
        let _ = socket.send_to(&packet, to);
    }
}

/// Linux takes a list of packets, each in two pieces.
#[cfg(target_os = "linux")]
fn together(socket: &UdpSocket, to: SocketAddr, block: &Block, range: Range<u32>) -> bool {
    use std::os::fd::AsRawFd;
    let SocketAddr::V4(to) = to else { return false };
    let packets: Vec<_> = range.map_while(|n| block.packet(n)).collect();
    let mut pieces: Vec<[libc::iovec; 2]> = packets.iter().map(|(head, data)| {
        [head.as_slice(), data].map(|s| libc::iovec { iov_base: s.as_ptr().cast_mut().cast(), iov_len: s.len() })
    }).collect();
    // SAFETY: Zeros are a valid address, and the fields are set after that.
    let mut address: libc::sockaddr_in = unsafe { std::mem::zeroed() };
    address.sin_family = libc::AF_INET as _;
    address.sin_port = to.port().to_be();
    address.sin_addr.s_addr = u32::from(*to.ip()).to_be();
    let mut list: Vec<libc::mmsghdr> = pieces.iter_mut().map(|pieces| {
        // SAFETY: Zeros are a valid message, with no pieces.
        let mut message: libc::mmsghdr = unsafe { std::mem::zeroed() };
        message.msg_hdr.msg_name = (&raw mut address).cast();
        message.msg_hdr.msg_namelen = size_of::<libc::sockaddr_in>() as u32;
        message.msg_hdr.msg_iov = pieces.as_mut_ptr();
        message.msg_hdr.msg_iovlen = 2;
        message
    }).collect();
    let mut at = 0;
    while at < list.len() {
        // SAFETY: Each message points at the address and at its pieces, which point into `packets` and `block`. All
        // of them outlive the call, and the system only reads them.
        let sent = unsafe { libc::sendmmsg(socket.as_raw_fd(), list[at..].as_mut_ptr(), (list.len() - at) as u32, 0) };
        // An error is about the first packet of the list.
        at += sent.max(1) as usize;
    }
    true
}

/// Windows cuts a long buffer into packets of one size, of which the last may be shorter. The leader and the trailer
/// have sizes of their own and go alone. Before Windows 10 2004 it cannot, and says so.
#[cfg(windows)]
fn together(socket: &UdpSocket, to: SocketAddr, block: &Block, range: Range<u32>) -> bool {
    use std::sync::atomic::{AtomicBool, Ordering};
    static UNKNOWN: AtomicBool = AtomicBool::new(false);
    if UNKNOWN.load(Ordering::Relaxed) || range.len() < 3 {
        return false;
    }
    let size = block.step + 8;
    // A call takes less than 64 kB.
    let mut buffer = Vec::with_capacity(60_000);
    let flush = |buffer: &mut Vec<u8>| {
        let sent = buffer.is_empty() || cut(socket, to, buffer, size);
        if !sent {
            // The whole buffer is sent again piece by piece, so nothing is lost with it.
            UNKNOWN.store(true, Ordering::Relaxed);
            buffer.chunks(size).for_each(|packet| { let _ = socket.send_to(packet, to); });
        }
        buffer.clear();
    };
    for (head, data) in range.map_while(|n| block.packet(n)) {
        let len = head.as_slice().len() + data.len();
        let alone = data.is_empty();
        if alone || buffer.len() + len > buffer.capacity() {
            flush(&mut buffer);
        }
        if alone {
            let _ = socket.send_to(head.as_slice(), to);
            continue;
        }
        buffer.extend_from_slice(head.as_slice());
        buffer.extend_from_slice(data);
    }
    flush(&mut buffer);
    true
}

#[cfg(windows)]
fn cut(socket: &UdpSocket, to: SocketAddr, buffer: &[u8], size: usize) -> bool {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{
        AF_INET, CMSGHDR, IPPROTO_UDP, SOCKADDR_IN, UDP_SEND_MSG_SIZE, WSABUF, WSAEINVAL, WSAEMSGSIZE, WSAENOPROTOOPT, WSAEOPNOTSUPP, WSAMSG, WSASendMsg,
    };
    let SocketAddr::V4(to) = to else { return false };
    /// The header and its number, with the padding that the system expects.
    #[repr(C)]
    struct Control {
        head: CMSGHDR,
        size: u32,
        _end: u32,
    }
    let mut control = Control {
        head: CMSGHDR { cmsg_len: size_of::<CMSGHDR>() + 4, cmsg_level: IPPROTO_UDP, cmsg_type: UDP_SEND_MSG_SIZE },
        size: size as u32,
        _end: 0,
    };
    let mut data = WSABUF { len: buffer.len() as u32, buf: buffer.as_ptr().cast_mut() };
    // SAFETY: Zeros are a valid address, and the fields are set after that. The message points at values that outlive
    // the call, which only reads them and writes `sent`.
    unsafe {
        let mut address: SOCKADDR_IN = std::mem::zeroed();
        address.sin_family = AF_INET;
        address.sin_port = to.port().to_be();
        address.sin_addr.S_un.S_addr = u32::from_ne_bytes(to.ip().octets());
        let message = WSAMSG {
            name: (&raw mut address).cast(),
            namelen: size_of::<SOCKADDR_IN>() as i32,
            lpBuffers: &mut data,
            dwBufferCount: 1,
            Control: WSABUF { len: size_of::<Control>() as u32, buf: (&raw mut control).cast() },
            dwFlags: 0,
        };
        let mut sent = 0;
        if WSASendMsg(socket.as_raw_socket() as _, &message, 0, &mut sent, std::ptr::null_mut(), None) == 0 {
            return true;
        }
    }
    // Another error is about the network, and a call for each packet would meet it too.
    let error = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
    ![WSAEINVAL, WSAEOPNOTSUPP, WSAENOPROTOOPT, WSAEMSGSIZE].contains(&error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::PixelFormat;
    use std::time::Duration;

    #[test]
    fn packets_sent_together_arrive_one_by_one_and_in_order() {
        let (from, to) = (UdpSocket::bind("127.0.0.1:0").unwrap(), UdpSocket::bind("127.0.0.1:0").unwrap());
        to.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let data: Vec<u8> = (0..100_000u32).map(|i| (i / 3) as u8).collect();
        let block = Block { id: 3, time: 5, format: PixelFormat::Mono8, x: 0, y: 0, width: 400, height: 250, data, step: 1464 };
        let expected = |n| block.packet(n).map(|(head, data)| [head.as_slice(), data].concat()).unwrap();
        #[cfg(windows)]
        assert!(cut(&from, to.local_addr().unwrap(), &[expected(1), expected(2)].concat(), 1472), "this Windows does not cut a buffer");
        #[cfg(windows)]
        for n in 1..3 {
            let mut p = [0; 2000];
            let len = to.recv(&mut p).unwrap();
            assert_eq!(p[..len], expected(n)[..]);
        }
        let mut n = 0;
        while n < block.packets() {
            let end = (n + MOST).min(block.packets());
            send(&from, to.local_addr().unwrap(), &block, n..end);
            for n in n..end {
                let mut p = [0; 2000];
                let len = to.recv(&mut p).unwrap();
                assert!(p[..len] == expected(n)[..], "packet {n} of {len} bytes");
            }
            n = end;
        }
    }
}
