//! A baseline JPEG as RTP carries it (RFC 2435): the quantization tables and the compressed picture, without headers.
//! The receiver assumes the example Huffman tables of the JPEG standard. An encoder that computes its own, as
//! Chromium's does, has its codes replaced here. Only the codes change, so no detail is lost.

/// A picture ready to be cut into packets.
#[derive(Debug, PartialEq)]
pub(super) struct Scan {
    pub width: usize,
    pub height: usize,
    /// Luminance, then chrominance, in the order of a DQT segment.
    pub tables: [u8; 128],
    pub data: Vec<u8>,
}

/// The longest side the RTP header can state.
const MAX_SIDE: usize = 255 * 8;

type Spec = (&'static [u8; 16], &'static [u8]);

// Tables K.3 to K.6 of the JPEG standard: how many codes have each length, and their symbols in order.
const DC_LUMA: Spec = (&[0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], &DC);
const DC_CHROMA: Spec = (&[0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], &DC);
const DC: [u8; 12] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_LUMA: Spec = (
    &[0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d],
    &[
        0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71,
        0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72,
        0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37,
        0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
        0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83,
        0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3,
        0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
        0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
        0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    ],
);
const AC_CHROMA: Spec = (
    &[0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77],
    &[
        0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22,
        0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1,
        0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36,
        0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
        0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a,
        0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a,
        0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba,
        0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
        0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    ],
);

/// The codes of one table: for each length, the first code, how many there are and where their symbols start.
#[derive(Clone, Default)]
struct Codes {
    rows: [(u32, u32, usize); 16],
    symbols: Vec<u8>,
}

impl Codes {
    fn new(counts: &[u8], symbols: &[u8]) -> Self {
        let (mut code, mut at) = (0, 0);
        let mut rows = [(0, 0, 0); 16];
        for (row, &n) in rows.iter_mut().zip(counts) {
            *row = (code, n.into(), at);
            code = (code + u32::from(n)) << 1;
            at += usize::from(n);
        }
        Self { rows, symbols: symbols.to_vec() }
    }

    /// The code and its length in bits, by symbol. A length of 0 is a symbol without a code.
    fn by_symbol(&self) -> [(u32, u32); 256] {
        let mut out = [(0, 0); 256];
        for (len, &(first, n, at)) in (1..).zip(&self.rows) {
            for k in 0..n {
                out[usize::from(self.symbols[at + k as usize])] = (first + k, len);
            }
        }
        out
    }
}

struct Reader<'a> {
    data: &'a [u8],
    at: usize,
    hold: u32,
    bits: u32,
}

impl Reader<'_> {
    fn take(&mut self, n: u32) -> Option<u32> {
        while self.bits < n {
            let byte = *self.data.get(self.at)?;
            self.at += 1;
            if byte == 0xff {
                // A byte of 255 is followed by a zero. Anything else is a marker, so the picture is over.
                if *self.data.get(self.at)? != 0 {
                    return None;
                }
                self.at += 1;
            }
            self.hold = self.hold << 8 | u32::from(byte);
            self.bits += 8;
        }
        self.bits -= n;
        Some(self.hold >> self.bits & ((1 << n) - 1))
    }

    fn symbol(&mut self, codes: &Codes) -> Option<u8> {
        let mut code = 0;
        for &(first, n, at) in &codes.rows {
            code = code << 1 | self.take(1)?;
            if code >= first && code - first < n {
                return codes.symbols.get(at + (code - first) as usize).copied();
            }
        }
        None
    }
}

#[derive(Default)]
struct Writer {
    data: Vec<u8>,
    hold: u32,
    bits: u32,
}

impl Writer {
    /// At most 16 bits at a time.
    fn put(&mut self, value: u32, n: u32) {
        self.hold = self.hold << n | value;
        self.bits += n;
        while self.bits >= 8 {
            self.bits -= 8;
            let byte = (self.hold >> self.bits) as u8;
            self.data.push(byte);
            if byte == 0xff {
                self.data.push(0);
            }
        }
        self.hold &= (1 << self.bits) - 1;
    }

    fn finish(mut self) -> Vec<u8> {
        let spare = (8 - self.bits % 8) % 8;
        self.put((1 << spare) - 1, spare);
        self.data
    }
}

/// The part of a baseline 4:2:0 JPEG that RTP sends, or why it cannot be sent. Chromium writes 4:2:0 below quality 1.
pub(super) fn scan(jpeg: &[u8]) -> Result<Scan, &'static str> {
    const CUT: &str = "The JPEG is cut short";
    const KIND: &str = "Only baseline JPEG with 4:2:0 colour is sent";
    if !jpeg.starts_with(&[0xff, 0xd8]) {
        return Err("Not a JPEG");
    }
    let mut quant = [[0u8; 64]; 4];
    let mut huffman: [[Codes; 4]; 2] = Default::default();
    // width, height and per component its id, sampling and quantization table
    let mut frame = None;
    let mut at = 2;
    loop {
        let head = jpeg.get(at..at + 4).ok_or(CUT)?;
        if head[0] != 0xff {
            return Err("Damaged JPEG");
        }
        let len = usize::from(u16::from_be_bytes([head[2], head[3]]));
        let mut body = jpeg.get(at + 4..at + 2 + len).ok_or(CUT)?;
        at += 2 + len;
        match head[1] {
            0xdb => {
                while let Some((&id, rest)) = body.split_first() {
                    // the high half is not 0 for 16-bit tables
                    let table = quant.get_mut(usize::from(id)).ok_or(KIND)?;
                    table.copy_from_slice(rest.get(..64).ok_or(CUT)?);
                    body = &rest[64..];
                }
            }
            0xc4 => {
                while let Some((&id, rest)) = body.split_first() {
                    let counts = rest.get(..16).ok_or(CUT)?;
                    let n: usize = counts.iter().map(|&n| usize::from(n)).sum();
                    let symbols = rest.get(16..16 + n).ok_or(CUT)?;
                    let table = huffman.get_mut(usize::from(id >> 4)).and_then(|t| t.get_mut(usize::from(id & 15)));
                    *table.ok_or(KIND)? = Codes::new(counts, symbols);
                    body = &rest[16 + n..];
                }
            }
            0xc0 => {
                let [8, h1, h0, w1, w0, 3, parts @ ..] = body else { return Err(KIND) };
                let parts: [[u8; 3]; 3] = std::array::from_fn(|i| std::array::from_fn(|k| parts.get(i * 3 + k).copied().unwrap_or(0)));
                frame = Some((u16::from_be_bytes([*w1, *w0]), u16::from_be_bytes([*h1, *h0]), parts));
            }
            // other ways to code a picture, and restart markers
            0xc1..=0xcf => return Err(KIND),
            0xdd if body != [0, 0] => return Err(KIND),
            0xda => {
                let (width, height, parts) = frame.ok_or("Damaged JPEG")?;
                let (width, height) = (usize::from(width), usize::from(height));
                if width == 0 || height == 0 || width > MAX_SIDE || height > MAX_SIDE {
                    return Err("RTP carries JPEG pictures of up to 2040 pixels a side only");
                }
                if parts.map(|p| p[1]) != [0x22, 0x11, 0x11] {
                    return Err(KIND);
                }
                let table = |i: usize| quant.get(usize::from(parts[i][2])).ok_or(KIND);
                if table(1)? != table(2)? {
                    return Err(KIND);
                }
                let mut tables = [0; 128];
                tables[..64].copy_from_slice(table(0)?);
                tables[64..].copy_from_slice(table(1)?);
                let [3, chosen @ ..] = body else { return Err(KIND) };
                let mut from = Vec::with_capacity(3);
                for (i, part) in parts.iter().enumerate() {
                    let [id, use_] = *chosen.get(i * 2..i * 2 + 2).ok_or(CUT)? else { return Err(CUT) };
                    if id != part[0] {
                        return Err(KIND);
                    }
                    let pick = |class: usize, n: u8| huffman[class].get(usize::from(n)).ok_or(KIND);
                    from.push((pick(0, use_ >> 4)?, pick(1, use_ & 15)?));
                }
                let data = recode(&jpeg[at..], width.div_ceil(16) * height.div_ceil(16), &from).ok_or("Damaged JPEG")?;
                return Ok(Scan { width, height, tables, data });
            }
            _ => {}
        }
    }
}

/// Writes the same symbols with the standard codes. Each of the `count` groups of 16 by 16 pixels has four blocks of
/// brightness, then one of each colour.
fn recode(data: &[u8], count: usize, from: &[(&Codes, &Codes)]) -> Option<Vec<u8>> {
    let to = [(DC_LUMA, AC_LUMA), (DC_CHROMA, AC_CHROMA)]
        .map(|(dc, ac)| [dc, ac].map(|(counts, symbols)| Codes::new(counts, symbols).by_symbol()));
    let mut input = Reader { data, at: 0, hold: 0, bits: 0 };
    let mut out = Writer { data: Vec::with_capacity(data.len() * 9 / 8), ..Writer::default() };
    // A symbol says how many bits of value follow it. The bits are copied.
    let mut copy = |codes: &Codes, to: &[(u32, u32); 256]| {
        let symbol = input.symbol(codes)?;
        let (code, len) = to[usize::from(symbol)];
        if len == 0 {
            return None;
        }
        out.put(code, len);
        let extra = u32::from(symbol & 15);
        out.put(input.take(extra)?, extra);
        Some(symbol)
    };
    for _ in 0..count {
        for part in [0, 0, 0, 0, 1, 2] {
            let (dc, ac) = from[part];
            let [to_dc, to_ac] = &to[part.min(1)];
            copy(dc, to_dc)?;
            let mut k = 1;
            while k < 64 {
                let symbol = copy(ac, to_ac)?;
                match symbol {
                    0 => break,
                    _ => k += usize::from(symbol >> 4) + 1,
                }
            }
        }
    }
    Some(out.finish())
}
