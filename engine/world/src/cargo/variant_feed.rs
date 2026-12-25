//! The feed controller stores the clock and random stream per placement.
//! Each due row selects an immutable palette entry and mark record.
use super::{Feed, Release, Tags};
use serde::Deserialize;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    seed: u32,
    rate: f64,
    fixed: bool,
    #[serde(default)]
    colors: Vec<[f64; 3]>,
    #[serde(default)]
    marks: Vec<Tags>,
    #[serde(default)]
    shuffle: bool,
    #[serde(default)]
    turn: f64,
    #[serde(default)]
    spread: f64,
    #[serde(default)]
    random_size: bool,
    #[serde(default)]
    tumble: bool,
    area: Option<Area>,
    ids: Option<Serial>,
}

/// The number each item gets, as text. The first of a run gets `start`.
#[derive(Clone, Deserialize)]
struct Serial {
    attribute: String,
    prefix: String,
    start: u64,
    digits: usize,
}

/// A release of several items at once, or over an area.
#[derive(Deserialize)]
struct Area {
    length: f64,
    width: f64,
    items: f64,
    scatter: bool,
}

/// The queue of a component spawner that makes several items at once, over an
/// area or at a random orientation. The component decides when a release starts.
#[derive(Clone, Deserialize)]
pub(super) struct Batch {
    pub floor: f64,
    pub centred: bool,
    pub variation: Variation,
}

impl Batch {
    pub(super) fn bind(&mut self, half: &[f64; 3]) {
        let d = &mut self.variation.data;
        // Every start signal begins a release of its own.
        d[6] = 1.;
        d[27..30].copy_from_slice(half);
    }
}

const HEADER: usize = 35;
const STRIDE: usize = 12;

#[derive(Clone, Deserialize)]
#[serde(from = "Settings")]
pub(super) struct Variation {
    data: [f64; HEADER + 8 * STRIDE],
    colors: Vec<[f64; 3]>,
    marks: Vec<Option<Arc<Tags>>>,
    ids: Option<Serial>,
}

impl From<Settings> for Variation {
    fn from(settings: Settings) -> Self {
        let mut data = [0.; HEADER + 8 * STRIDE];
        data[4] = settings.rate;
        data[5] = settings.fixed.into();
        data[8] = settings.shuffle.into();
        data[9] = settings.colors.len() as f64;
        data[10] = settings.marks.len() as f64;
        data[11] = settings.turn;
        data[12] = settings.spread;
        data[13] = settings.random_size.into();
        data[14] = 1.;
        data[15] = settings.seed.into();
        data[22] = settings.tumble.into();
        if let Some(area) = settings.area {
            data[23] = area.items;
            data[24] = area.length;
            data[25] = area.width;
            data[26] = area.scatter.into();
        }
        Self {
            data,
            colors: settings.colors,
            marks: settings
                .marks
                .into_iter()
                .map(|m| (!m.is_empty()).then(|| Arc::new(m)))
                .collect(),
            ids: settings.ids,
        }
    }
}

impl Feed {
    pub(super) fn bind_variation(&mut self) -> Result<(), String> {
        let Some(v) = &mut self.variation else {
            return Ok(());
        };
        let spec = Arc::make_mut(&mut self.source.spec);
        let pallet = self.pallet.unwrap_or(spec.kind == 1);
        if v.data[13] != 0. {
            let supported = match (spec.soft, &spec.shell) {
                (false, None) => true,
                (true, Some(shell)) => shell.has_box_topology(),
                _ => false,
            };
            if spec.kind != 0
                || spec.product != "oip.box"
                || !supported
                || !spec.sensor.is_empty()
                || spec.pieces.len() != 1
                || spec.pieces[0].geometry.len() != 6
                || spec.pieces[0].geometry[1] != 0.
            {
                return Err(format!(
                    "{} needs a box with standard geometry for random sizing",
                    self.source.id
                ));
            }
            spec.sampled_box = true;
        }
        v.data[3] = pallet.into();
        v.data[27..30].copy_from_slice(&spec.half);
        v.data[6] = self.rearm.into();
        v.data[7] = self.keep_spacing.into();
        Ok(())
    }
}

impl Variation {
    pub(super) fn advance(
        &mut self,
        dt: f64,
        used: bool,
        enabled: bool,
    ) -> Result<(usize, f64), String> {
        let d = &mut self.data;
        d[0] = dt;
        d[1] = used.into();
        d[2] = enabled.into();
        if !oip_signals::builtin::step(6, d) {
            return Err("Invalid feed state".into());
        }
        Ok((d[21] as usize, d[19]))
    }

    /// Whether each item waits for its space to be clear.
    pub(super) fn waits(&self) -> bool {
        self.data[23] > 0.
    }

    /// Say how many of the items offered this step were placed.
    pub(super) fn placed(&mut self, count: usize) {
        self.data[30] = count as f64;
    }

    /// Every item made so far.
    pub(super) fn total(&self) -> f64 {
        self.data[19] + self.data[30]
    }

    /// Where the item leaves the spawner, from its usual point.
    pub(super) fn shift(&self, index: usize) -> [f64; 2] {
        let at = HEADER + index * STRIDE;
        [self.data[at + 10], self.data[at + 11]]
    }

    pub(super) fn select(&self, index: usize, item: &mut Release) {
        let at = HEADER + index * STRIDE;
        let row = &self.data[at..at + STRIDE];
        if let Some(&rgb) = self.colors.get(row[0] as usize) {
            item.color = rgb;
        }
        // A label adds to the attributes the product starts with.
        if let Some(Some(label)) = self.marks.get(row[1] as usize) {
            match &mut item.marks {
                Some(marks) => {
                    Arc::make_mut(marks).extend(label.iter().map(|(k, v)| (k.clone(), v.clone())))
                }
                none => *none = Some(Arc::clone(label)),
            }
        }
        if let Some(ids) = &self.ids {
            // Items that wait for room are counted once placed. The others
            // of this step are already in the total.
            let offered = if self.waits() { 0. } else { self.data[21] };
            let n = ids.start + (self.data[19] - offered) as u64 + index as u64;
            let id = format!("{}{n:0width$}", ids.prefix, width = ids.digits);
            let marks = item.marks.get_or_insert_default();
            Arc::make_mut(marks).insert(ids.attribute.clone(), id.into());
        }
        item.yaw = row[2];
        if self.data[13] != 0. {
            item.half = [row[3] * 0.5, row[4] * 0.5, row[5] * 0.5];
            item.floor = -item.half[1];
        }
        if self.data[22] != 0. {
            item.tumble = Some([row[6], row[7], row[8], row[9]]);
        }
    }
}
