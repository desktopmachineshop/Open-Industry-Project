//! One picture as stream packets: a leader, the payload and a trailer.
use crate::image::PixelFormat;

/// The IP, UDP and GVSP headers, which the packet size of a channel counts.
pub const HEADERS: usize = 20 + 8 + 8;

pub struct Block {
    /// 1 to 65535. 0 is reserved.
    pub id: u16,
    /// nanoseconds
    pub time: u64,
    pub format: PixelFormat,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
    /// the payload bytes of a packet
    pub step: usize,
}

impl Block {
    pub fn packets(&self) -> u32 {
        self.data.len().div_ceil(self.step) as u32 + 2
    }

    /// Packet `n` as its head and its share of the picture, or nothing when the block has no such packet.
    pub fn packet(&self, n: u32) -> Option<(Head, &[u8])> {
        let last = self.packets() - 1;
        let mut head = Head { bytes: [0; 44], len: 0 };
        let kind: u8 = match n {
            0 => 1,
            _ if n == last => 2,
            _ if n < last => 3,
            _ => return None,
        };
        head.add(&[0, 0]);
        head.add(&self.id.to_be_bytes());
        head.add(&((kind as u32) << 24 | n).to_be_bytes());
        let mut data = &[][..];
        match kind {
            1 => {
                // Payload type 1 is an image.
                head.add(&[0, 0, 0, 1]);
                head.add(&self.time.to_be_bytes());
                for v in [self.format as u32, self.width, self.height, self.x, self.y, 0] {
                    head.add(&v.to_be_bytes());
                }
            }
            2 => {
                head.add(&[0, 0, 0, 1]);
                head.add(&self.height.to_be_bytes());
            }
            _ => {
                let from = (n as usize - 1) * self.step;
                data = &self.data[from..(from + self.step).min(self.data.len())];
            }
        }
        Some((head, data))
    }
}

/// What comes before the picture in a packet. The one of a leader is the longest.
#[derive(Clone, Copy)]
pub struct Head {
    bytes: [u8; 44],
    len: usize,
}

impl Head {
    fn add(&mut self, bytes: &[u8]) {
        self.bytes[self.len..self.len + bytes.len()].copy_from_slice(bytes);
        self.len += bytes.len();
    }

    pub fn as_slice(&self) -> &[u8] {
        &self.bytes[..self.len]
    }
}

/// The answer to a request for a packet that is not kept any more.
pub fn unavailable(block: u16, n: u32) -> [u8; 8] {
    let mut out = [0; 8];
    out[..2].copy_from_slice(&0x800Cu16.to_be_bytes());
    out[2..4].copy_from_slice(&block.to_be_bytes());
    out[4..].copy_from_slice(&(3 << 24 | n & 0xff_ffff).to_be_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packets_carry_the_whole_picture_once() {
        let data: Vec<u8> = (0..=255).cycle().take(2500).collect();
        let block = Block { id: 7, time: 1 << 40, format: PixelFormat::Mono8, x: 4, y: 8, width: 50, height: 50, data: data.clone(), step: 1000 };
        assert_eq!(block.packets(), 5);
        let packet = |n| block.packet(n).map(|(head, data)| [head.as_slice(), data].concat());
        let p = packet(0).unwrap();
        assert_eq!(p[..8], [0, 0, 0, 7, 1, 0, 0, 0]);
        assert_eq!(p[8..12], [0, 0, 0, 1]);
        assert_eq!(p[12..20], (1u64 << 40).to_be_bytes());
        assert_eq!(p[20..24], 0x0108_0001u32.to_be_bytes());
        assert_eq!(p.len(), 44);
        let mut whole = Vec::new();
        for n in 1..=3 {
            let p = packet(n).unwrap();
            assert_eq!(p[4..8], (3 << 24 | n).to_be_bytes());
            whole.extend_from_slice(&p[8..]);
        }
        assert_eq!(whole, data);
        assert_eq!(packet(4).unwrap()[4..], [2, 0, 0, 4, 0, 0, 0, 1, 0, 0, 0, 50]);
        assert!(packet(5).is_none());
    }
}
