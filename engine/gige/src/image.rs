//! What a sensor makes of a rendered picture: region, mirroring, exposure, gain, black level, gamma and pixel format.

/// The exposure time at which a picture has the brightness of the 3D view, at 0 dB.
pub const NEUTRAL_EXPOSURE_US: f32 = 10_000.0;

/// The pixel formats by their Pixel Format Naming Convention numbers. Values wider than 8 bits are little-endian.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
#[allow(non_camel_case_types)] // the names of the convention
pub enum PixelFormat {
    Mono8 = 0x0108_0001,
    Mono10 = 0x0110_0003,
    Mono12 = 0x0110_0005,
    Mono16 = 0x0110_0007,
    BayerRG8 = 0x0108_0009,
    RGB8 = 0x0218_0014,
    BGR8 = 0x0218_0015,
    /// Distance along the view axis in millimetres. 0 is no return.
    Coord3D_C16 = 0x0110_00B8,
}

impl PixelFormat {
    pub const COLOR: [Self; 7] = [Self::Mono8, Self::Mono10, Self::Mono12, Self::Mono16, Self::BayerRG8, Self::RGB8, Self::BGR8];
    /// Mono16 carries the same millimetres, for software that does not know Coord3D_C16.
    pub const DEPTH: [Self; 2] = [Self::Mono16, Self::Coord3D_C16];

    pub fn offered(depth: bool) -> &'static [Self] {
        if depth { &Self::DEPTH } else { &Self::COLOR }
    }

    pub fn from_number(n: u32, depth: bool) -> Option<Self> {
        Self::offered(depth).iter().copied().find(|f| *f as u32 == n)
    }

    pub fn from_name(name: &str, depth: bool) -> Option<Self> {
        Self::offered(depth).iter().copied().find(|f| f.name() == name)
    }

    fn is_mono(self) -> bool {
        !matches!(self, Self::BayerRG8 | Self::RGB8 | Self::BGR8)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Mono8 => "Mono8",
            Self::Mono10 => "Mono10",
            Self::Mono12 => "Mono12",
            Self::Mono16 => "Mono16",
            Self::BayerRG8 => "BayerRG8",
            Self::RGB8 => "RGB8",
            Self::BGR8 => "BGR8",
            Self::Coord3D_C16 => "Coord3D_C16",
        }
    }

    /// The number itself holds the bits of a pixel.
    pub fn bytes(self) -> usize {
        (self as u32 >> 16 & 0xff) as usize / 8
    }
}

pub enum Pixels {
    Rgba(Vec<u8>),
    Depth(Vec<u16>),
}

/// A whole picture of the sensor, rows from top to bottom.
pub struct Picture {
    pub width: u32,
    pub height: u32,
    pub pixels: Pixels,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Shot {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub reverse_x: bool,
    pub reverse_y: bool,
    pub format: PixelFormat,
    pub exposure_us: f32,
    pub gain_db: f32,
    /// percent of full scale
    pub black_level: f32,
    pub gamma: f32,
}

fn to_linear(v: f32) -> f32 {
    if v <= 0.040_45 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
}

fn from_linear(v: f32) -> f32 {
    if v <= 0.003_130_8 { v * 12.92 } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 }
}

impl Shot {
    /// The 16-bit output for light `v`, where 1 is white in the 3D view.
    ///
    /// Exposure and gain scale light, so they act before the display curve. The neutral settings give the rendered
    /// picture back unchanged.
    fn respond(&self, v: f32) -> u16 {
        let light = v * self.exposure_us / NEUTRAL_EXPOSURE_US * 10f32.powf(self.gain_db / 20.0);
        let signal = (from_linear(light.min(1.0)) + self.black_level / 100.0).clamp(0.0, 1.0);
        (signal.powf(self.gamma) * 65535.0).round() as u16
    }

    pub fn size(&self) -> usize {
        self.width as usize * self.height as usize * self.format.bytes()
    }

    /// What the curve depends on.
    fn curve_of(&self) -> CurveOf {
        ([self.exposure_us, self.gain_db, self.black_level, self.gamma].map(f32::to_bits), self.format.is_mono())
    }

    pub fn curve(&self) -> Curve {
        let color = std::array::from_fn(|i| to_byte(self.respond(to_linear(i as f32 / 255.0))));
        let gray: Vec<u16> = if self.format.is_mono() { (0..=u16::MAX).map(|i| self.respond(i as f32 / 65535.0)).collect() } else { Vec::new() };
        Curve { of: self.curve_of(), color, byte: gray.iter().map(|v| to_byte(*v)).collect(), gray }
    }

    /// The bytes this camera sends for `picture`, or why it cannot. `curve` is one of [`Self::curve`].
    pub fn expose(&self, picture: &Picture, curve: &Curve) -> Result<Vec<u8>, String> {
        let (pw, ph) = (picture.width as usize, picture.height as usize);
        if self.x + self.width > picture.width || self.y + self.height > picture.height {
            return Err("the picture does not have the size of the sensor".into());
        }
        let width = self.width as usize;
        let (x, y) = (self.x as usize, self.y as usize);
        // The region is a region of the mirrored picture.
        let left = if self.reverse_x { pw - x - width } else { x };
        // The pixels of row `row` of the region, as they are in the picture.
        let place = |row: usize| {
            let line = if self.reverse_y { ph - 1 - y - row } else { y + row };
            line * pw + left..line * pw + left + width
        };
        let mut out = vec![0; self.size()];
        let lines = out.chunks_exact_mut(width * self.format.bytes()).enumerate();
        let rgba = match &picture.pixels {
            Pixels::Depth(mm) => {
                if mm.len() != pw * ph {
                    return Err("the picture is not whole".into());
                }
                for (row, line) in lines {
                    let from = &mm[place(row)];
                    if self.reverse_x { words(from.iter().rev().copied(), line) } else { words(from.iter().copied(), line) }
                }
                return Ok(out);
            }
            Pixels::Rgba(rgba) => rgba.as_chunks::<4>().0,
        };
        if rgba.len() != pw * ph {
            return Err("the picture is not whole".into());
        }
        let light = light();
        for (row, line) in lines {
            let from = &rgba[place(row)];
            if self.reverse_x { self.line(row, from.iter().rev(), curve, light, line) } else { self.line(row, from.iter(), curve, light, line) }
        }
        Ok(out)
    }

    /// Convert a row. The format is chosen once a row, and each loop then does one thing for every pixel.
    fn line<'a>(&self, row: usize, from: impl Iterator<Item = &'a [u8; 4]>, curve: &Curve, light: &Light, out: &mut [u8]) {
        let color = |v: u8| curve.color[v as usize];
        // A monochrome sensor adds the light of the colours, not their display values.
        let gray = |p: &[u8; 4]| ((light[0][p[0] as usize] + light[1][p[1] as usize] + light[2][p[2] as usize] + (1 << 14)) >> 15) as usize;
        match self.format {
            PixelFormat::Mono8 => from.zip(out).for_each(|(p, o)| *o = curve.byte[gray(p)]),
            PixelFormat::Mono10 => words(from.map(|p| curve.gray[gray(p)] >> 6), out),
            PixelFormat::Mono12 => words(from.map(|p| curve.gray[gray(p)] >> 4), out),
            PixelFormat::Mono16 | PixelFormat::Coord3D_C16 => words(from.map(|p| curve.gray[gray(p)]), out),
            // The filter is fixed to the output, so the first pixel sent is always red.
            PixelFormat::BayerRG8 => from.zip(out).enumerate().for_each(|(x, (p, o))| *o = color(p[(x & 1) + (row & 1)])),
            PixelFormat::RGB8 => from.zip(out.as_chunks_mut::<3>().0).for_each(|(p, o)| *o = [color(p[0]), color(p[1]), color(p[2])]),
            PixelFormat::BGR8 => from.zip(out.as_chunks_mut::<3>().0).for_each(|(p, o)| *o = [color(p[2]), color(p[1]), color(p[0])]),
        }
    }
}

fn words(from: impl Iterator<Item = u16>, out: &mut [u8]) {
    from.zip(out.as_chunks_mut::<2>().0).for_each(|(v, o)| *o = v.to_le_bytes());
}

type CurveOf = ([u32; 4], bool);

/// The output for each brightness at one setting of the sensor. It takes longer to make than a small picture, so a
/// stream keeps it for as long as it fits.
pub struct Curve {
    of: CurveOf,
    /// for each display value of a colour
    color: [u8; 256],
    /// For each amount of light, in 16 and in 8 bits. Empty for a colour format.
    gray: Vec<u16>,
    byte: Vec<u8>,
}

impl Curve {
    pub fn fits(&self, shot: &Shot) -> bool {
        self.of == shot.curve_of()
    }
}

/// The light of each display value of red, green and blue, by its share of the brightness. The three add up to
/// 65535 << 15 for white.
type Light = [[u32; 256]; 3];

fn light() -> &'static Light {
    static LIGHT: std::sync::OnceLock<Light> = std::sync::OnceLock::new();
    LIGHT.get_or_init(|| [0.2126, 0.7152, 0.0722].map(|share: f64| {
        std::array::from_fn(|i| (to_linear(i as f32 / 255.0) as f64 * share * 65535.0 * 32768.0) as u32)
    }))
}

fn to_byte(v: u16) -> u8 {
    ((v as u32 + 128) / 257) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    impl Shot {
        fn sent(&self, picture: &Picture) -> Result<Vec<u8>, String> {
            self.expose(picture, &self.curve())
        }
    }

    fn shot(format: PixelFormat) -> Shot {
        Shot {
            x: 0, y: 0, width: 2, height: 2, reverse_x: false, reverse_y: false, format,
            exposure_us: NEUTRAL_EXPOSURE_US, gain_db: 0.0, black_level: 0.0, gamma: 1.0,
        }
    }

    fn picture() -> Picture {
        #[rustfmt::skip]
        let rgba = vec![
            255, 0, 0, 255,   0, 200, 0, 255,
            0, 100, 0, 255,   0, 0, 50, 255,
        ];
        Picture { width: 2, height: 2, pixels: Pixels::Rgba(rgba) }
    }

    fn gray(v: u8) -> Picture {
        Picture { width: 2, height: 2, pixels: Pixels::Rgba([v, v, v, 255].repeat(4)) }
    }

    #[test]
    fn neutral_settings_keep_every_value_of_the_render() {
        for v in 0..=255 {
            assert_eq!(shot(PixelFormat::RGB8).sent(&gray(v)).unwrap(), vec![v; 12]);
            assert_eq!(shot(PixelFormat::Mono8).sent(&gray(v)).unwrap(), vec![v; 4]);
        }
    }

    #[test]
    fn formats_order_their_bytes() {
        assert_eq!(shot(PixelFormat::RGB8).sent(&picture()).unwrap(), [255, 0, 0, 0, 200, 0, 0, 100, 0, 0, 0, 50]);
        assert_eq!(shot(PixelFormat::BGR8).sent(&picture()).unwrap(), [0, 0, 255, 0, 200, 0, 0, 100, 0, 50, 0, 0]);
        assert_eq!(shot(PixelFormat::BayerRG8).sent(&picture()).unwrap(), [255, 200, 100, 50]);
        let white = |f| shot(f).sent(&gray(255)).unwrap()[..2].to_vec();
        assert_eq!(white(PixelFormat::Mono10), 1023u16.to_le_bytes());
        assert_eq!(white(PixelFormat::Mono12), 4095u16.to_le_bytes());
        assert_eq!(white(PixelFormat::Mono16), 65535u16.to_le_bytes());
    }

    #[test]
    fn exposure_and_gain_scale_light() {
        let value = |s: Shot| to_linear(s.sent(&gray(100)).unwrap()[0] as f32 / 255.0);
        let base = value(shot(PixelFormat::Mono8));
        let longer = value(Shot { exposure_us: 2.0 * NEUTRAL_EXPOSURE_US, ..shot(PixelFormat::Mono8) });
        let louder = value(Shot { gain_db: 6.0206, ..shot(PixelFormat::Mono8) });
        assert!((longer / base - 2.0).abs() < 0.03, "{}", longer / base);
        assert!((louder / base - 2.0).abs() < 0.03, "{}", louder / base);
        let burnt = Shot { exposure_us: 1e6, ..shot(PixelFormat::Mono8) };
        assert_eq!(burnt.sent(&gray(100)).unwrap(), [255; 4]);
        let dark = Shot { black_level: 10.0, ..shot(PixelFormat::Mono8) };
        assert_eq!(dark.sent(&gray(0)).unwrap(), [26; 4]);
    }

    /// The rule for a monochrome sensor, a pixel at a time and in floating point.
    #[test]
    fn grey_is_the_light_of_the_colours() {
        let shot = Shot { exposure_us: 14_000.0, gain_db: 1.5, black_level: 2.0, gamma: 0.8, ..shot(PixelFormat::Mono16) };
        let mut state = 7u32;
        let rgba: Vec<u8> = (0..64 * 64 * 4).map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 24) as u8
        }).collect();
        let picture = Picture { width: 64, height: 64, pixels: Pixels::Rgba(rgba.clone()) };
        let sent = Shot { width: 64, height: 64, ..shot.clone() }.sent(&picture).unwrap();
        for (p, v) in rgba.as_chunks::<4>().0.iter().zip(sent.as_chunks::<2>().0) {
            let light = |i: usize| to_linear(p[i] as f32 / 255.0);
            let light = 0.2126 * light(0) + 0.7152 * light(1) + 0.0722 * light(2);
            // The light is counted in steps of 1/65535, which are several steps of the output where it is dark.
            let range = shot.respond(light - 1.0 / 65535.0)..=shot.respond(light + 1.0 / 65535.0);
            assert!(range.contains(&u16::from_le_bytes(*v)), "{p:?}: {range:?} {v:?}");
        }
    }

    #[test]
    fn a_curve_is_used_again_only_while_it_fits() {
        let curve = shot(PixelFormat::Mono8).curve();
        assert!(curve.fits(&shot(PixelFormat::Mono12)) && curve.fits(&Shot { x: 1, ..shot(PixelFormat::Mono8) }));
        assert!(!curve.fits(&shot(PixelFormat::RGB8)) && !curve.fits(&Shot { gamma: 0.5, ..shot(PixelFormat::Mono8) }));
    }

    #[test]
    fn a_region_is_cut_from_the_mirrored_picture() {
        let one = Shot { x: 1, y: 0, width: 1, height: 1, ..shot(PixelFormat::RGB8) };
        assert_eq!(one.sent(&picture()).unwrap(), [0, 200, 0]);
        assert_eq!(Shot { reverse_x: true, ..one.clone() }.sent(&picture()).unwrap(), [255, 0, 0]);
        assert_eq!(Shot { reverse_y: true, ..one.clone() }.sent(&picture()).unwrap(), [0, 0, 50]);
        assert!(Shot { width: 2, ..one }.sent(&picture()).is_err());
    }

    #[test]
    fn depth_is_millimetres_whatever_the_exposure() {
        let picture = Picture { width: 2, height: 2, pixels: Pixels::Depth(vec![0, 800, 1200, 65535]) };
        let shot = Shot { exposure_us: 50.0, gain_db: 12.0, ..shot(PixelFormat::Coord3D_C16) };
        let sent = shot.sent(&picture).unwrap();
        assert_eq!(sent.as_chunks::<2>().0.iter().map(|b| u16::from_le_bytes(*b)).collect::<Vec<_>>(), [0, 800, 1200, 65535]);
    }
}
