//! One arena per component plan. The host binds names and publishes outputs
//! in attachment order so subsequent parts observe earlier cargo requests.
use std::cell::RefCell;

mod checkpoint;
mod execute;
mod logic;
pub use logic::LogicImage;
mod machines;

// Instruction codes from core/parts/componentDefinition.ts.
const PRESENCE: u8 = 1;
const DISTANCE: u8 = 2;
const JOINT: u8 = 4;
const TRANSFER: u8 = 6;
const CURTAIN: u8 = 7;
const COLOR: u8 = 8;
const CYLINDER: u8 = 9;
const SOURCE: u8 = 11;
const LOGIC: u8 = 13;
const LAMP_BANK: u8 = 14;
pub const LOAD_CELL: u8 = 15;
pub const POSITION_DRIVE: u8 = 16;
pub const SERVO_DRIVE: u8 = 20;
pub const MAGAZINE: u8 = 21;
pub const ZONE_SENSOR: u8 = 22;
pub const ZONE_MARK: u8 = 23;
pub const ZONE_DRESS: u8 = 24;
pub const ZONE_JOIN: u8 = 25;
pub const ZONE_PRODUCT: u8 = 26;
pub const TEXT_MATCH: u8 = 27;
pub const TEXT_SOURCE: u8 = 28;
pub const ROW_POSE: u8 = 29;
pub const VEHICLE: u8 = 30;
pub const CARGO_MARK: u8 = 17;
pub const CARGO_MASS: u8 = 18;
pub const CONTACT: u8 = 19;

const SELECTED: u32 = 1;
const LIT: u32 = 2;
const WRITE: u32 = 4;
const HIGH: u32 = 8;
const MUTING: u32 = 16;
pub const AGAIN: u32 = 32;
const FPM: f64 = 0.00508;

/// An undriven axis holds inside its limits. A PLC REAL can round a travel limit
/// slightly outward, so arrival allows the precision a REAL loses.
pub fn position_drive(at: f64, target: f64, lo: f64, hi: f64, speed: f64, dt: f64) -> (f64, u32) {
    let at = crate::math::limit(at, lo, hi);
    if !target.is_finite() {
        return (at, 0);
    }
    let goal = crate::math::limit(target, lo, hi);
    // Rounding can leave the last step a hair short of the goal.
    let step = speed * dt;
    let next = if (goal - at).abs() <= step * 1.001 {
        goal
    } else {
        crate::math::approach(at, goal, step)
    };
    let flags = if next != goal {
        AGAIN
    } else if (target - goal).abs() <= 1e-6 * target.abs().max(1.) {
        HIGH
    } else {
        0
    };
    (next, flags)
}

/// A missing mark reads as NaN. It can be initialized, while a mark of
/// another type must be preserved. Reads always sample before writes.
pub fn cargo_flags(kind: u8, sample: f64, writable: bool, enable: bool, value: f64) -> u32 {
    let accepts = |x: f64| match kind {
        0 => x.is_finite(),      // REAL
        1 => x == 0. || x == 1., // BOOL
        2 => x == f64::from(x as i16),
        3 => x == f64::from(x as i32),
        4 => (0.01..=2000.).contains(&x),
        _ => false,
    };
    if enable && !(writable && accepts(value)) {
        return SELECTED;
    }
    SELECTED | if accepts(sample) { HIGH } else { 0 } | if enable { WRITE } else { 0 }
}

/// A hand test overrides the lamps while the Inspector keeps the commanded value.
fn lamp_pattern(test: &mut f64, press: f64, raw: u32, mask: u32, dt: f64) -> (u32, u32) {
    if press > 0. {
        *test = press;
    }
    *test = (*test - dt).max(0.);
    let value = raw & mask;
    (value, if *test == 0. { value } else { mask })
}

#[derive(Clone, Default)]
struct Row {
    kind: u8,
    nc: bool,
    range: f64,
    // Stroke, palette tolerance or feed interval according to the opcode.
    parameter: f64,
    palette: Vec<u32>,
    sample: f64,
    count: f64,
    time: f64,
    timer: Option<usize>,
    logic: Option<Box<logic::Logic>>,
}

#[derive(Clone, Default)]
pub struct Plan {
    rows: Vec<Row>,
    timers: Vec<usize>,
    due: Vec<u32>,
    machines: Vec<machines::Machine>,
    free: Vec<usize>,
    // Scratch for a single physical operation. The turntable returns five values.
    physical: [f64; 6],
    image: Vec<f64>,
}

thread_local! {
    static PLAN: RefCell<Plan> = RefCell::new(Plan::default());
}

impl Plan {
    pub fn physical_result(&self) -> &[f64; 6] {
        &self.physical
    }
    pub fn due(&self) -> &[u32] {
        &self.due
    }
    fn schedule(&mut self, row: usize, enabled: bool) {
        match (self.rows[row].timer, enabled) {
            (None, true) => {
                self.rows[row].timer = Some(self.timers.len());
                self.timers.push(row);
            }
            (Some(index), false) => {
                self.timers.swap_remove(index);
                if let Some(&moved) = self.timers.get(index) {
                    self.rows[moved].timer = Some(index);
                }
                self.rows[row].timer = None;
            }
            _ => {}
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn device_result() -> *const f64 {
    PLAN.with_borrow(|p| p.physical.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn device_result_words() -> usize {
    PLAN.with_borrow(|p| p.physical.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn component_bind(
    row: usize,
    kind: u8,
    nc: bool,
    range: f64,
    parameter: f64,
    count: f64,
    time: f64,
) {
    PLAN.with_borrow_mut(|p| p.component_bind(row, kind, nc, range, parameter, count, time))
}

impl Plan {
    #[expect(clippy::too_many_arguments, reason = "Matches the Wasm binding")]
    pub fn component_bind(
        &mut self,
        row: usize,
        kind: u8,
        nc: bool,
        range: f64,
        parameter: f64,
        count: f64,
        time: f64,
    ) {
        if row >= self.rows.len() {
            self.rows.resize_with(row + 1, Row::default);
        }
        self.rows[row] = Row {
            kind,
            nc,
            range,
            parameter,
            count,
            time,
            sample: f64::NAN,
            ..Row::default()
        };
        if kind == SOURCE && time > 0. {
            self.schedule(row, true);
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn component_release(row: usize) {
    PLAN.with_borrow_mut(|p| p.component_release(row))
}

impl Plan {
    pub fn component_release(&mut self, row: usize) {
        self.schedule(row, false);
        self.rows[row] = Row::default();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn component_snapshot(row: usize) -> f64 {
    PLAN.with_borrow_mut(|p| p.component_snapshot(row))
}

impl Plan {
    pub fn component_snapshot(&mut self, row: usize) -> f64 {
        let r = &self.rows[row];
        self.physical[0] = r.count;
        self.physical[1] = r.time;
        r.sample
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn add_color(row: usize, rgb: u32) {
    PLAN.with_borrow_mut(|p| p.add_color(row, rgb))
}

impl Plan {
    pub fn add_color(&mut self, row: usize, rgb: u32) {
        self.rows[row].palette.push(rgb);
    }
}

impl Row {
    fn measure(&self, hit: bool, distance: f64, marked: bool, rgb: [f64; 3]) -> f64 {
        if !hit || distance.is_nan() || distance > self.range || (self.kind == PRESENCE && !marked)
        {
            return -1.;
        }
        if self.kind == DISTANCE {
            return distance;
        }
        if self.kind != COLOR {
            return 0.;
        }
        let mut code = 0;
        let mut best = f64::INFINITY;
        for (i, &color) in self.palette.iter().enumerate() {
            let mut d: f64 = 0.;
            for (channel, shift) in rgb.into_iter().zip([16, 8, 0]) {
                d = d.max((channel * 255. - ((color >> shift) & 255) as f64).abs());
            }
            if d <= self.parameter && d < best {
                best = d;
                code = i + 1;
            }
        }
        code as f64
    }
}

// Mode 0 only probes a sleeping part, 1 selects changes, 2 forces publication.
// NaN means a controlled row has no beam sample. A miss is -1, distinct from
// a hit at zero distance or with an unknown color.
#[unsafe(no_mangle)]
pub extern "C" fn component_beam(
    row: usize,
    mode: u32,
    control: i32,
    muting: bool,
    hit: bool,
    distance: f64,
    marked: bool,
    red: f64,
    green: f64,
    blue: f64,
) -> u32 {
    PLAN.with_borrow_mut(|p| {
        p.component_beam(
            row, mode, control, muting, hit, distance, marked, red, green, blue,
        )
    })
}

impl Plan {
    #[expect(clippy::too_many_arguments, reason = "Matches the Wasm binding")]
    pub fn component_beam(
        &mut self,
        row: usize,
        mode: u32,
        control: i32,
        muting: bool,
        hit: bool,
        distance: f64,
        marked: bool,
        red: f64,
        green: f64,
        blue: f64,
    ) -> u32 {
        let r = &mut self.rows[row];
        let watched = control >= 0;
        let sample = if watched {
            f64::NAN
        } else {
            r.measure(hit, distance, marked, [red, green, blue])
        };
        if mode != 2 && (sample == r.sample || (watched && r.sample.is_nan())) {
            return 0;
        }
        if mode == 0 {
            return SELECTED;
        }
        r.sample = sample;
        let hit = sample >= 0.;
        if r.kind == CURTAIN {
            let clear = if watched { control != 0 } else { !hit };
            return SELECTED
                | WRITE
                | if clear { LIT | HIGH } else { 0 }
                | if muting { MUTING } else { 0 };
        }
        let lit = if watched { (control != 0) != r.nc } else { hit };
        self.physical[0] = if hit {
            sample
        } else if r.kind == DISTANCE {
            r.range
        } else {
            0.
        };
        SELECTED
            | if lit { LIT } else { 0 }
            | if watched { 0 } else { WRITE }
            | if lit != r.nc { HIGH } else { 0 }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn component_actuator(
    row: usize,
    position: f64,
    on: bool,
    speed: f64,
    fpm: bool,
    fx: f64,
    fz: f64,
) -> u32 {
    PLAN.with_borrow_mut(|p| p.component_actuator(row, position, on, speed, fpm, fx, fz))
}

impl Plan {
    #[expect(clippy::too_many_arguments, reason = "Matches the Wasm binding")]
    pub fn component_actuator(
        &mut self,
        row: usize,
        position: f64,
        on: bool,
        speed: f64,
        fpm: bool,
        fx: f64,
        fz: f64,
    ) -> u32 {
        let r = &self.rows[row];
        let (value, flags) = actuator(r.kind, r.parameter, r.nc, position, on);
        self.physical[0] = value;
        if r.kind == TRANSFER {
            let speed = if fpm { speed * FPM } else { speed };
            let (x, z) = if on {
                (fz * speed, -fx * speed)
            } else {
                (fx * speed, fz * speed)
            };
            self.physical[1] = speed;
            let valid = x.is_finite() && z.is_finite();
            self.physical[2] = if valid { x } else { 0. };
            self.physical[3] = if valid { z } else { 0. };
        }
        flags
    }
}

fn actuator(kind: u8, stroke: f64, nc: bool, position: f64, on: bool) -> (f64, u32) {
    let value = if matches!(kind, JOINT | CYLINDER) {
        position * stroke
    } else {
        position
    };
    (
        value,
        (if position <= 1e-4 { LIT } else { 0 }) | if on != nc { HIGH } else { 0 },
    )
}

/// Commands that depend only on the latched signal image and actuator motion.
pub(crate) fn fixed_command(
    kind: u8,
    stroke: f64,
    nc: bool,
    position: f64,
    on: bool,
) -> Option<(f64, u32)> {
    let (value, flags) = match kind {
        JOINT | CYLINDER | execute::GATE => actuator(kind, stroke, nc, position, on),
        execute::INDICATOR | execute::GRIPPER => (
            0.,
            if component_enabled(position, on) {
                LIT
            } else {
                0
            },
        ),
        _ => return None,
    };
    Some((value, flags | SELECTED))
}

#[unsafe(no_mangle)]
pub extern "C" fn component_enabled(extension: f64, command: bool) -> bool {
    extension == 1. && command
}

#[unsafe(no_mangle)]
pub extern "C" fn advance_sources(dt: f64) -> usize {
    PLAN.with_borrow_mut(|p| p.advance_sources(dt))
}

impl Plan {
    pub fn advance_sources(&mut self, dt: f64) -> usize {
        self.due.clear();
        for &row in &self.timers {
            let r = &mut self.rows[row];
            r.time -= dt;
            if r.time <= dt * 1e-9 {
                self.due.push(row as u32);
            }
        }
        self.due.len()
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn sources_due() -> *const u32 {
    PLAN.with_borrow(|p| p.due.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn component_source(row: usize, extension: f64, command: bool, dt: f64) -> bool {
    PLAN.with_borrow_mut(|p| p.component_source(row, extension, command, dt))
}

impl Plan {
    pub fn component_source(&mut self, row: usize, extension: f64, command: bool, dt: f64) -> bool {
        let enabled = component_enabled(extension, command);
        self.schedule(row, enabled);
        let r = &mut self.rows[row];
        let release = enabled && r.time <= dt * 1e-9;
        if release {
            r.count += 1.;
            r.time += r.parameter.max(dt);
        } else if !enabled {
            r.time = 0.;
        }
        self.physical[0] = r.count;
        release
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn component_sink(
    row: usize,
    blocked: bool,
    occupied: bool,
    count: f64,
    age: f64,
) -> bool {
    PLAN.with_borrow_mut(|p| p.component_sink(row, blocked, occupied, count, age))
}

impl Plan {
    pub fn component_sink(
        &mut self,
        row: usize,
        blocked: bool,
        occupied: bool,
        count: f64,
        age: f64,
    ) -> bool {
        let r = &mut self.rows[row];
        let remove = occupied && !blocked;
        if remove {
            r.count += count;
            r.time += age;
        }
        self.physical[0] = r.count;
        self.physical[1] = r.time;
        remove
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sources_keep_remainders_and_release_slots() {
        for row in 0..2 {
            component_bind(row, SOURCE, false, 0., 0.25, 0., 0.);
            assert!(component_source(row, 1., true, 0.1));
        }
        assert_eq!(advance_sources(0.1), 0);
        component_release(0);
        assert_eq!(advance_sources(0.1), 0);
        assert_eq!(advance_sources(0.1), 1);
        assert!(component_source(1, 1., true, 0.1));
        assert_eq!(advance_sources(0.1), 0);
        assert_eq!(advance_sources(0.1), 1);
        assert!(!component_source(1, 0.99, true, 0.1));
        assert_eq!(advance_sources(1.), 0);
        assert!(component_source(1, 1., true, 0.1));
        component_release(1);
    }

    #[test]
    fn probing_does_not_consume_a_color_change() {
        component_bind(0, COLOR, false, 1., 5., 0., 0.);
        add_color(0, 0xff0000);
        let beam = |mode, red| component_beam(0, mode, -1, false, true, 0.1, true, red, 0., 0.);
        assert_ne!(beam(1, 0.) & LIT, 0);
        assert_eq!(component_snapshot(0), 0.);
        assert_eq!(beam(0, 1.), SELECTED);
        assert_ne!(beam(1, 1.) & LIT, 0);
        assert_eq!(component_snapshot(0), 1.);
        assert_eq!(beam(1, 1.), 0);
    }
}
