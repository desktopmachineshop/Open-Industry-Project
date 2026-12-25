//! The GenICam description: the features of the camera, by the names of the Standard Features Naming Convention, and
//! the registers behind them. A client reads it from the camera and builds its settings from it.
use crate::device::{BLACK_LEVEL, CHANNEL_STEP, CHANNELS, Feed, OWN_STEP, EXPOSURE_US, FPS, GAIN_DB, GAMMA, REGION_MIN, REGION_STEP, reg, std_reg};
use crate::image::PixelFormat;
use std::fmt::Write;

struct Xml {
    /// the features of each category, in order
    categories: Vec<(&'static str, Vec<&'static str>)>,
    nodes: String,
    /// whether a selector says which camera a register is for
    many: bool,
    /// the features of a camera, and of its stream channel
    of_source: Vec<&'static str>,
    of_stream: Vec<&'static str>,
}

/// The limit of an integer: a number, or the register that holds it now.
enum Limit {
    Is(u32),
    At(u32),
}

impl Xml {
    /// The address of a register. The selector adds the block of its camera.
    fn address(&self, at: u32) -> String {
        let step = if at >= reg::START { OWN_STEP } else { CHANNEL_STEP };
        let index = if self.many && at >= CHANNELS { format!("<pIndex Offset=\"0x{step:X}\">CameraIndex</pIndex>") } else { String::new() };
        format!("<Address>0x{at:X}</Address>{index}")
    }

    /// List a feature that is behind register `at`.
    fn feature(&mut self, name: &'static str, at: u32) {
        self.listed(name);
        if at >= reg::START {
            self.of_source.push(name);
        } else if at >= CHANNELS {
            self.of_stream.push(name);
        }
    }

    fn category(&mut self, name: &'static str) {
        self.categories.push((name, Vec::new()));
    }

    fn listed(&mut self, name: &'static str) {
        self.categories.last_mut().expect("a category").1.push(name);
    }

    fn register(&mut self, name: &str, at: u32, access: &str) {
        let address = self.address(at);
        let _ = writeln!(self.nodes,
            "<IntReg Name=\"{name}\">{address}<Length>4</Length><AccessMode>{access}</AccessMode><pPort>Device</pPort>\
             {}<Sign>Unsigned</Sign><Endianess>BigEndian</Endianess></IntReg>",
            // The camera changes these by itself.
            if access == "RO" { "<Cachable>NoCache</Cachable>" } else { "" });
    }

    fn string(&mut self, name: &'static str, at: u32, len: u32, access: &str) {
        self.listed(name);
        let _ = writeln!(self.nodes,
            "<StringReg Name=\"{name}\"><Address>0x{at:X}</Address><Length>{len}</Length><AccessMode>{access}</AccessMode><pPort>Device</pPort></StringReg>");
    }

    /// A number that the client may write, except while pictures are on their way if `held`.
    fn integer(&mut self, name: &'static str, at: u32, (min, max, inc): (u32, Limit, u32), held: bool) {
        self.feature(name, at);
        self.register(&format!("{name}Reg"), at, "RW");
        let max = match max {
            Limit::Is(n) => format!("<Max>{n}</Max>"),
            Limit::At(at) => {
                self.register(&format!("{name}LimitReg"), at, "RO");
                format!("<pMax>{name}LimitReg</pMax>")
            }
        };
        let locked = if held { "<pIsLocked>TLParamsLocked</pIsLocked>" } else { "" };
        let _ = writeln!(self.nodes, "<Integer Name=\"{name}\">{locked}<pValue>{name}Reg</pValue><Min>{min}</Min>{max}<Inc>{inc}</Inc></Integer>");
    }

    fn fact(&mut self, name: &'static str, at: u32) {
        self.feature(name, at);
        self.register(&format!("{name}Reg"), at, "RO");
        let _ = writeln!(self.nodes, "<Integer Name=\"{name}\"><pValue>{name}Reg</pValue></Integer>");
    }

    fn float(&mut self, name: &'static str, at: u32, range: Option<(f32, f32)>, unit: &str) {
        self.feature(name, at);
        let address = self.address(at);
        let (access, limits, cache) = match range {
            Some((lo, hi)) => ("RW", format!("<Min>{lo}</Min><Max>{hi}</Max>"), ""),
            None => ("RO", String::new(), "<Cachable>NoCache</Cachable>"),
        };
        let unit = if unit.is_empty() { String::new() } else { format!("<Unit>{unit}</Unit>") };
        let _ = writeln!(self.nodes,
            "<Float Name=\"{name}\"><pValue>{name}Reg</pValue>{limits}{unit}</Float>\
             <FloatReg Name=\"{name}Reg\">{address}<Length>4</Length><AccessMode>{access}</AccessMode><pPort>Device</pPort>\
             {cache}<Endianess>BigEndian</Endianess></FloatReg>");
    }

    fn choice(&mut self, name: &'static str, at: Option<u32>, entries: &[(&str, u32)], held: bool) {
        let entries: String = entries.iter().map(|(entry, v)| format!("<EnumEntry Name=\"{entry}\"><Value>{v}</Value></EnumEntry>")).collect();
        self.choice_of(name, at, &entries, held);
    }

    fn choice_of(&mut self, name: &'static str, at: Option<u32>, entries: &str, held: bool) {
        match at {
            Some(at) => self.feature(name, at),
            None => self.listed(name),
        }
        let value = match at {
            Some(at) => {
                self.register(&format!("{name}Reg"), at, "RW");
                format!("<pValue>{name}Reg</pValue>")
            }
            // the only entry
            None => entries[entries.find("<Value>").expect("an entry")..=entries.find("</Value>").expect("an entry") + 7].to_string(),
        };
        let locked = if held { "<pIsLocked>TLParamsLocked</pIsLocked>" } else { "" };
        let _ = writeln!(self.nodes, "<Enumeration Name=\"{name}\">{locked}{entries}{value}</Enumeration>");
    }

    fn switch(&mut self, name: &'static str, at: u32) {
        self.feature(name, at);
        self.register(&format!("{name}Reg"), at, "RW");
        let _ = writeln!(self.nodes, "<Boolean Name=\"{name}\"><pValue>{name}Reg</pValue><OnValue>1</OnValue><OffValue>0</OffValue></Boolean>");
    }

    fn command(&mut self, name: &'static str, at: u32, value: u32) {
        self.feature(name, at);
        self.register(&format!("{name}Reg"), at, "WO");
        let _ = writeln!(self.nodes, "<Command Name=\"{name}\"><pValue>{name}Reg</pValue><CommandValue>{value}</CommandValue></Command>");
    }
}

fn escape(text: &str) -> String {
    text.chars().filter(|c| !c.is_control()).fold(String::new(), |out, c| match c {
        '&' => out + "&amp;",
        '<' => out + "&lt;",
        '>' => out + "&gt;",
        _ => out + c.encode_utf8(&mut [0; 4]),
    })
}

/// With one camera there is nothing to select, and the description is that of a plain camera.
pub fn describe(feeds: &[Feed]) -> String {
    use Limit::*;
    let many = feeds.len() > 1;
    let mut x = Xml { categories: Vec::new(), nodes: String::new(), many, of_source: Vec::new(), of_stream: Vec::new() };
    let (depth, pictures) = (feeds.iter().any(|f| f.settings.depth), feeds.iter().any(|f| !f.settings.depth));

    x.category("DeviceControl");
    x.string("DeviceVendorName", 0x48, 32, "RO");
    x.string("DeviceModelName", 0x68, 32, "RO");
    x.string("DeviceVersion", 0x88, 32, "RO");
    x.string("DeviceSerialNumber", 0xd8, 16, "RO");
    x.string("DeviceUserID", 0xe8, 16, "RW");
    x.choice("DeviceScanType", None, &[(if !pictures { "Areascan3D" } else { "Areascan" }, 0)], false);

    x.category("ImageFormatControl");
    if many {
        x.nodes.push_str("<IntReg Name=\"SourceCount\"><Address>0x904</Address><Length>4</Length><AccessMode>RO</AccessMode><pPort>Device</pPort><Sign>Unsigned</Sign><Endianess>BigEndian</Endianess></IntReg>\n");
        x.listed("SourceCount");
        x.listed("SourceSelector");
    }
    x.fact("SensorWidth", reg::SENSOR_WIDTH);
    x.fact("SensorHeight", reg::SENSOR_HEIGHT);
    x.fact("WidthMax", reg::SENSOR_WIDTH);
    x.fact("HeightMax", reg::SENSOR_HEIGHT);
    x.integer("Width", reg::WIDTH, (REGION_MIN, At(reg::WIDTH_LIMIT), REGION_STEP), true);
    x.integer("Height", reg::HEIGHT, (REGION_MIN, At(reg::HEIGHT_LIMIT), REGION_STEP), true);
    x.integer("OffsetX", reg::OFFSET_X, (0, At(reg::OFFSET_X_LIMIT), REGION_STEP), true);
    x.integer("OffsetY", reg::OFFSET_Y, (0, At(reg::OFFSET_Y_LIMIT), REGION_STEP), true);
    let mut formats = String::new();
    for (of_depth, there) in [(false, pictures), (true, depth)] {
        // Each kind of camera has formats of its own.
        let only = if !(depth && pictures) { "" } else if of_depth { "<pIsAvailable>SourceIsDepth</pIsAvailable>" } else { "<pIsAvailable>SourceIsPicture</pIsAvailable>" };
        for f in PixelFormat::offered(of_depth).iter().filter(|_| there) {
            let _ = write!(formats, "<EnumEntry Name=\"{}\">{only}<Value>{}</Value></EnumEntry>", f.name(), *f as u32);
        }
    }
    x.choice_of("PixelFormat", Some(reg::FORMAT), &formats, true);
    if depth && pictures {
        x.register("SourceIsDepth", reg::IS_DEPTH, "RO");
        x.register("SourceIsPicture", reg::IS_PICTURE, "RO");
    }
    x.switch("ReverseX", reg::REVERSE_X);
    x.switch("ReverseY", reg::REVERSE_Y);

    x.category("AcquisitionControl");
    x.choice("AcquisitionMode", Some(reg::MODE), &[("Continuous", 0), ("SingleFrame", 1), ("MultiFrame", 2)], true);
    x.command("AcquisitionStart", reg::START, 1);
    x.command("AcquisitionStop", reg::STOP, 1);
    x.integer("AcquisitionFrameCount", reg::FRAME_COUNT, (1, Is(65535), 1), true);
    x.float("AcquisitionFrameRate", reg::FPS, Some(FPS), "Hz");
    x.float("ResultingFrameRate", reg::RESULTING_FPS, None, "Hz");
    x.choice("ExposureMode", None, &[("Timed", 1)], false);
    x.float("ExposureTime", reg::EXPOSURE, Some(EXPOSURE_US), "us");
    x.choice("TriggerSelector", None, &[("FrameStart", 0)], false);
    x.choice("TriggerMode", Some(reg::TRIGGER), &[("Off", 0), ("On", 1)], false);
    x.choice("TriggerSource", Some(reg::TRIGGER_SOURCE), &[("Software", 0), ("Line1", 1)], false);
    x.command("TriggerSoftware", reg::TRIGGER_SOFTWARE, 1);

    x.category("AnalogControl");
    x.choice("GainSelector", None, &[("All", 0)], false);
    x.float("Gain", reg::GAIN, Some(GAIN_DB), "dB");
    x.choice("BlackLevelSelector", None, &[("All", 0)], false);
    x.float("BlackLevel", reg::BLACK_LEVEL, Some(BLACK_LEVEL), "%");
    x.float("Gamma", reg::GAMMA, Some(GAMMA), "");

    x.category("TransportLayerControl");
    x.fact("PayloadSize", reg::PAYLOAD);
    x.fact("GevCurrentIPAddress", 0x24);
    x.fact("GevCurrentSubnetMask", 0x34);
    x.integer("GevHeartbeatTimeout", std_reg::HEARTBEAT, (500, Is(600_000), 1), false);
    x.fact("GevTimestampTickFrequency", 0x940);
    x.choice("GevCCP", Some(std_reg::CONTROL), &[("OpenAccess", 0), ("ExclusiveAccess", 1), ("ControlAccess", 2)], false);
    if many {
        x.listed("GevStreamChannelSelector");
    }
    x.integer("GevSCPHostPort", std_reg::STREAM_PORT, (0, Is(65535), 1), false);
    x.integer("GevSCPD", std_reg::PACKET_DELAY, (0, Is(1_000_000), 1), false);
    x.integer("GevSCDA", std_reg::STREAM_IP, (0, Is(u32::MAX), 1), false);
    // The size is the low half of its register, beside the flags. In big-endian registers bit 31 is the lowest.
    x.feature("GevSCPSPacketSize", std_reg::PACKET_SIZE);
    let address = x.address(std_reg::PACKET_SIZE);
    let _ = writeln!(x.nodes,
        "<Integer Name=\"GevSCPSPacketSize\"><pIsLocked>TLParamsLocked</pIsLocked><pValue>GevSCPSPacketSizeReg</pValue><Min>576</Min><Max>65532</Max><Inc>4</Inc></Integer>\
         <MaskedIntReg Name=\"GevSCPSPacketSizeReg\">{address}<Length>4</Length><AccessMode>RW</AccessMode><pPort>Device</pPort>\
         <Cachable>NoCache</Cachable><LSB>31</LSB><MSB>16</MSB><Sign>Unsigned</Sign><Endianess>BigEndian</Endianess></MaskedIntReg>");
    // A client sets this around a stream, and the features above are then read-only to it.
    x.register("TLParamsLockedReg", reg::LOCKED, "RW");
    x.nodes.push_str("<Integer Name=\"TLParamsLocked\"><Visibility>Invisible</Visibility><pValue>TLParamsLockedReg</pValue><Min>0</Min><Max>1</Max></Integer>\n");

    if many {
        // Camera n is on stream channel n, so both selectors are one: software that sets either gets the right camera.
        let selected = |names: &[&str]| names.iter().map(|n| format!("<pSelected>{n}</pSelected>")).collect::<String>();
        let entries: String = feeds.iter().enumerate()
            .map(|(n, f)| format!("<EnumEntry Name=\"Source{n}\"><DisplayName>{}</DisplayName><Value>{n}</Value></EnumEntry>", escape(&f.name)))
            .collect();
        let _ = writeln!(x.nodes,
            "<Integer Name=\"CameraIndex\"><Visibility>Invisible</Visibility><Value>0</Value><Min>0</Min><Max>{last}</Max></Integer>\
             <Enumeration Name=\"SourceSelector\">{entries}<pValue>CameraIndex</pValue>{}</Enumeration>\
             <Integer Name=\"GevStreamChannelSelector\"><pValue>CameraIndex</pValue><Min>0</Min><Max>{last}</Max><Inc>1</Inc>{}</Integer>",
            selected(&x.of_source), selected(&x.of_stream), last = feeds.len() - 1);
    }

    let mut out = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <RegisterDescription ModelName=\"SimulatedCamera\" VendorName=\"OpenIndustryProject\" ToolTip=\"Cameras in a simulated scene\" \
         StandardNameSpace=\"GEV\" SchemaMajorVersion=\"1\" SchemaMinorVersion=\"1\" SchemaSubMinorVersion=\"0\" \
         MajorVersion=\"1\" MinorVersion=\"0\" SubMinorVersion=\"0\" \
         ProductGuid=\"6f0c1a52-9d1b-4c7e-8d64-0c5a0f6f9a11\" VersionGuid=\"6f0c1a52-9d1b-4c7e-8d64-0c5a0f6f9a12\" \
         xmlns=\"http://www.genicam.org/GenApi/Version_1_1\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" \
         xsi:schemaLocation=\"http://www.genicam.org/GenApi/Version_1_1 http://www.genicam.org/GenApi/GenApiSchema_Version_1_1.xsd\">\n");
    out.push_str("<Category Name=\"Root\">");
    for (name, _) in &x.categories {
        let _ = write!(out, "<pFeature>{name}</pFeature>");
    }
    out.push_str("</Category>\n");
    for (name, features) in &x.categories {
        let _ = write!(out, "<Category Name=\"{name}\">");
        for feature in features {
            let _ = write!(out, "<pFeature>{feature}</pFeature>");
        }
        out.push_str("</Category>\n");
    }
    out.push_str(&x.nodes);
    out.push_str("<Port Name=\"Device\"/>\n</RegisterDescription>\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Settings;
    use std::collections::HashSet;

    fn between<'a>(xml: &'a str, start: &str, end: &str) -> Vec<&'a str> {
        xml.split(start).skip(1).map(|s| &s[..s.find(end).unwrap()]).collect()
    }

    /// The reference parser refuses a description with a name twice or one that leads nowhere.
    #[test]
    fn every_name_is_there_once() {
        let feed = |depth| Feed { key: 0, name: "Left & <right>".into(), settings: Settings {
            width: 640, height: 480, depth, format: PixelFormat::offered(depth)[0], fps: 15.0, exposure_us: 1e4, gain_db: 0.0,
            black_level: 0.0, gamma: 1.0, reverse_x: false, reverse_y: false, trigger: false, line: false,
        } };
        for feeds in [vec![feed(false)], vec![feed(true)], vec![feed(false), feed(true)], vec![feed(false); 512]] {
            let xml = describe(&feeds);
            assert_eq!(xml.contains("SourceSelector"), feeds.len() > 1);
            let mut names = HashSet::new();
            for tag in xml.split('<').filter(|t| t.contains(" Name=\"") && !t.starts_with("EnumEntry")) {
                assert!(names.insert(between(tag, " Name=\"", "\"")[0]), "{tag}");
            }
            for link in ["pFeature>", "pValue>", "pMax>", "pPort>", "pIsLocked>", "pIsAvailable>", "pSelected>", "pIndex Offset=\"0x100\">", "pIndex Offset=\"0x40\">"] {
                for name in between(&xml, &format!("<{link}"), "<") {
                    assert!(names.contains(name), "{link} {name}");
                }
            }
        }
    }
}
