//! The GenICam description: the features of the camera, by the names of the Standard Features Naming Convention, and
//! the registers behind them. A client reads it from the camera and builds its settings from it.
use crate::device::{BLACK_LEVEL, EXPOSURE_US, FPS, GAIN_DB, GAMMA, REGION_MIN, REGION_STEP, Settings, reg, std_reg};
use crate::image::PixelFormat;
use std::fmt::Write;

struct Xml {
    /// the features of each category, in order
    categories: Vec<(&'static str, Vec<&'static str>)>,
    nodes: String,
}

/// The limit of an integer: a number, or the register that holds it now.
enum Limit {
    Is(u32),
    At(u32),
}

impl Xml {
    fn category(&mut self, name: &'static str) {
        self.categories.push((name, Vec::new()));
    }

    fn listed(&mut self, name: &'static str) {
        self.categories.last_mut().expect("a category").1.push(name);
    }

    fn register(&mut self, name: &str, at: u32, access: &str) {
        let _ = writeln!(self.nodes,
            "<IntReg Name=\"{name}\"><Address>0x{at:X}</Address><Length>4</Length><AccessMode>{access}</AccessMode><pPort>Device</pPort>\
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
        self.listed(name);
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
        self.listed(name);
        self.register(&format!("{name}Reg"), at, "RO");
        let _ = writeln!(self.nodes, "<Integer Name=\"{name}\"><pValue>{name}Reg</pValue></Integer>");
    }

    fn float(&mut self, name: &'static str, at: u32, range: Option<(f32, f32)>, unit: &str) {
        self.listed(name);
        let (access, limits, cache) = match range {
            Some((lo, hi)) => ("RW", format!("<Min>{lo}</Min><Max>{hi}</Max>"), ""),
            None => ("RO", String::new(), "<Cachable>NoCache</Cachable>"),
        };
        let unit = if unit.is_empty() { String::new() } else { format!("<Unit>{unit}</Unit>") };
        let _ = writeln!(self.nodes,
            "<Float Name=\"{name}\"><pValue>{name}Reg</pValue>{limits}{unit}</Float>\
             <FloatReg Name=\"{name}Reg\"><Address>0x{at:X}</Address><Length>4</Length><AccessMode>{access}</AccessMode><pPort>Device</pPort>\
             {cache}<Endianess>BigEndian</Endianess></FloatReg>");
    }

    fn choice(&mut self, name: &'static str, at: Option<u32>, entries: &[(&str, u32)], held: bool) {
        self.listed(name);
        let value = match at {
            Some(at) => {
                self.register(&format!("{name}Reg"), at, "RW");
                format!("<pValue>{name}Reg</pValue>")
            }
            // the only entry
            None => format!("<Value>{}</Value>", entries[0].1),
        };
        let locked = if held { "<pIsLocked>TLParamsLocked</pIsLocked>" } else { "" };
        let entries: String = entries.iter().map(|(entry, v)| format!("<EnumEntry Name=\"{entry}\"><Value>{v}</Value></EnumEntry>")).collect();
        let _ = writeln!(self.nodes, "<Enumeration Name=\"{name}\">{locked}{entries}{value}</Enumeration>");
    }

    fn switch(&mut self, name: &'static str, at: u32) {
        self.listed(name);
        self.register(&format!("{name}Reg"), at, "RW");
        let _ = writeln!(self.nodes, "<Boolean Name=\"{name}\"><pValue>{name}Reg</pValue><OnValue>1</OnValue><OffValue>0</OffValue></Boolean>");
    }

    fn command(&mut self, name: &'static str, at: u32, value: u32) {
        self.listed(name);
        self.register(&format!("{name}Reg"), at, "WO");
        let _ = writeln!(self.nodes, "<Command Name=\"{name}\"><pValue>{name}Reg</pValue><CommandValue>{value}</CommandValue></Command>");
    }
}

pub fn describe(s: &Settings) -> String {
    use Limit::*;
    let mut x = Xml { categories: Vec::new(), nodes: String::new() };

    x.category("DeviceControl");
    x.string("DeviceVendorName", 0x48, 32, "RO");
    x.string("DeviceModelName", 0x68, 32, "RO");
    x.string("DeviceVersion", 0x88, 32, "RO");
    x.string("DeviceSerialNumber", 0xd8, 16, "RO");
    x.string("DeviceUserID", 0xe8, 16, "RW");
    x.choice("DeviceScanType", None, &[(if s.depth { "Areascan3D" } else { "Areascan" }, 0)], false);

    x.category("ImageFormatControl");
    x.fact("SensorWidth", reg::SENSOR_WIDTH);
    x.fact("SensorHeight", reg::SENSOR_HEIGHT);
    x.fact("WidthMax", reg::SENSOR_WIDTH);
    x.fact("HeightMax", reg::SENSOR_HEIGHT);
    x.integer("Width", reg::WIDTH, (REGION_MIN, At(reg::WIDTH_LIMIT), REGION_STEP), true);
    x.integer("Height", reg::HEIGHT, (REGION_MIN, At(reg::HEIGHT_LIMIT), REGION_STEP), true);
    x.integer("OffsetX", reg::OFFSET_X, (0, At(reg::OFFSET_X_LIMIT), REGION_STEP), true);
    x.integer("OffsetY", reg::OFFSET_Y, (0, At(reg::OFFSET_Y_LIMIT), REGION_STEP), true);
    let formats: Vec<_> = PixelFormat::offered(s.depth).iter().map(|f| (f.name(), *f as u32)).collect();
    x.choice("PixelFormat", Some(reg::FORMAT), &formats, true);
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
    x.choice("TriggerSource", None, &[("Software", 0)], false);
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
    x.integer("GevSCPHostPort", std_reg::STREAM_PORT, (0, Is(65535), 1), false);
    x.integer("GevSCPD", std_reg::PACKET_DELAY, (0, Is(1_000_000), 1), false);
    x.integer("GevSCDA", std_reg::STREAM_IP, (0, Is(u32::MAX), 1), false);
    // The size is the low half of its register, beside the flags. In big-endian registers bit 31 is the lowest.
    x.listed("GevSCPSPacketSize");
    let _ = writeln!(x.nodes,
        "<Integer Name=\"GevSCPSPacketSize\"><pIsLocked>TLParamsLocked</pIsLocked><pValue>GevSCPSPacketSizeReg</pValue><Min>576</Min><Max>65532</Max><Inc>4</Inc></Integer>\
         <MaskedIntReg Name=\"GevSCPSPacketSizeReg\"><Address>0x{:X}</Address><Length>4</Length><AccessMode>RW</AccessMode><pPort>Device</pPort>\
         <Cachable>NoCache</Cachable><LSB>31</LSB><MSB>16</MSB><Sign>Unsigned</Sign><Endianess>BigEndian</Endianess></MaskedIntReg>",
        std_reg::PACKET_SIZE);
    // A client sets this around a stream, and the features above are then read-only to it.
    x.register("TLParamsLockedReg", reg::LOCKED, "RW");
    x.nodes.push_str("<Integer Name=\"TLParamsLocked\"><Visibility>Invisible</Visibility><pValue>TLParamsLockedReg</pValue><Min>0</Min><Max>1</Max></Integer>\n");

    let mut out = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <RegisterDescription ModelName=\"SimulatedCamera\" VendorName=\"OpenIndustryProject\" ToolTip=\"A camera in a simulated scene\" \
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
    use std::collections::HashSet;

    fn between<'a>(xml: &'a str, start: &str, end: &str) -> Vec<&'a str> {
        xml.split(start).skip(1).map(|s| &s[..s.find(end).unwrap()]).collect()
    }

    /// The reference parser refuses a description with a name twice or one that leads nowhere.
    #[test]
    fn every_name_is_there_once() {
        for depth in [false, true] {
            let format = PixelFormat::offered(depth)[0];
            let xml = describe(&Settings {
                width: 640, height: 480, depth, format, fps: 15.0, exposure_us: 1e4, gain_db: 0.0, black_level: 0.0, gamma: 1.0,
                reverse_x: false, reverse_y: false, trigger: false,
            });
            let mut names = HashSet::new();
            for tag in xml.split('<').filter(|t| t.contains(" Name=\"") && !t.starts_with("EnumEntry")) {
                assert!(names.insert(between(tag, " Name=\"", "\"")[0]), "{tag}");
            }
            for link in ["pFeature", "pValue", "pMax", "pPort", "pIsLocked"] {
                for name in between(&xml, &format!("<{link}>"), "<") {
                    assert!(names.contains(name), "{link} {name}");
                }
            }
        }
    }
}
