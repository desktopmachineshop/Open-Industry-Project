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

    /// Write packet `n` into `out`, which it replaces. False when the block has no such packet.
    pub fn write(&self, n: u32, out: &mut Vec<u8>) -> bool {
        let last = self.packets() - 1;
        if n > last {
            return false;
        }
        let kind: u8 = if n == 0 { 1 } else if n == last { 2 } else { 3 };
        out.clear();
        out.extend_from_slice(&[0, 0]);
        out.extend_from_slice(&self.id.to_be_bytes());
        out.extend_from_slice(&((kind as u32) << 24 | n).to_be_bytes());
        match kind {
            1 => {
                // Payload type 1 is an image.
                out.extend_from_slice(&[0, 0, 0, 1]);
                out.extend_from_slice(&self.time.to_be_bytes());
                for v in [self.format as u32, self.width, self.height, self.x, self.y, 0] {
                    out.extend_from_slice(&v.to_be_bytes());
                }
            }
            2 => {
                out.extend_from_slice(&[0, 0, 0, 1]);
                out.extend_from_slice(&self.height.to_be_bytes());
            }
            _ => {
                let from = (n as usize - 1) * self.step;
                out.extend_from_slice(&self.data[from..(from + self.step).min(self.data.len())]);
            }
        }
        true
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
        let (mut p, mut whole) = (Vec::new(), Vec::new());
        assert!(block.write(0, &mut p));
        assert_eq!(p[..8], [0, 0, 0, 7, 1, 0, 0, 0]);
        assert_eq!(p[8..12], [0, 0, 0, 1]);
        assert_eq!(p[12..20], (1u64 << 40).to_be_bytes());
        assert_eq!(p[20..24], 0x0108_0001u32.to_be_bytes());
        assert_eq!(p.len(), 44);
        for n in 1..=3 {
            assert!(block.write(n, &mut p));
            assert_eq!(p[4..8], (3 << 24 | n).to_be_bytes());
            whole.extend_from_slice(&p[8..]);
        }
        assert_eq!(whole, data);
        assert!(block.write(4, &mut p));
        assert_eq!(p[4..], [2, 0, 0, 4, 0, 0, 0, 1, 0, 0, 0, 50]);
        assert!(!block.write(5, &mut p));
    }
}
