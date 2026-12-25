//! A browser instance has its own thread locals. Native worlds share a
//! thread, so lend each command its owner's state for the synchronous call.
use super::DATA;
pub use super::{
    assembly::*,
    decks::*,
    geometry::*,
    grips::*,
    handling::*,
    label::*,
    lifecycle::*,
    outlets::{eyes::*, *},
    rigs::*,
    scale::*,
    sensing::*,
    spawn::*,
    station::*,
    tote::*,
    wrap::*,
};
use std::{collections::BTreeMap, mem::swap};

#[derive(Clone, Default)]
pub struct Session {
    data: Vec<f64>,
    grips: Grips,
    line: Line,
    station: Station,
    watches: Vec<Watch>,
    scales: BTreeMap<u32, History>,
    life: Lifecycle,
}

#[derive(Clone, Copy)]
pub enum Group {
    Geometry,
    Grips,
    Line,
    Station,
    Watches,
    Scales,
    Life,
}

impl Session {
    fn exchange(&mut self, group: Group) {
        match group {
            Group::Geometry => {}
            Group::Grips => GRIPS.with_borrow_mut(|v| swap(v, &mut self.grips)),
            Group::Line => LINE.with_borrow_mut(|v| swap(v, &mut self.line)),
            Group::Station => STATION.with_borrow_mut(|v| swap(v, &mut self.station)),
            Group::Watches => WATCHES.with_borrow_mut(|v| swap(v, &mut self.watches)),
            Group::Scales => SCALES.with_borrow_mut(|v| swap(v, &mut self.scales)),
            Group::Life => LIFE.with_borrow_mut(|v| swap(v, &mut self.life)),
        }
    }

    /// Borrow a variable-length answer until the next command.
    pub fn result(&self) -> &[f64] {
        &self.data
    }

    /// Copy the tail of a variable-size result when the host requests a
    /// larger window. Preserve edits the host has made to the prefix.
    pub fn resize(&mut self, window: &mut [f64], keep: usize) {
        self.data.resize(window.len(), 0.);
        if keep < window.len() {
            window[keep..].copy_from_slice(&self.data[keep..]);
        }
    }

    pub fn scalar<T>(&mut self, group: Group, call: impl FnOnce() -> T) -> T {
        self.exchange(group);
        let result = call();
        self.exchange(group);
        result
    }

    pub fn command<T>(&mut self, group: Group, window: &mut [f64], call: impl FnOnce() -> T) -> T {
        self.data.resize(window.len(), 0.);
        self.data.copy_from_slice(window);
        DATA.with_borrow_mut(|v| swap(v, &mut self.data));
        let result = self.scalar(group, call);
        DATA.with_borrow_mut(|v| swap(v, &mut self.data));
        let n = self.data.len().min(window.len());
        window[..n].copy_from_slice(&self.data[..n]);
        window[n..].fill(0.);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_worlds_keep_grip_offsets_and_product_ages() {
        let mut a = Session::default();
        let mut b = Session::default();
        for (s, id) in [(&mut a, 1.), (&mut b, 2.)] {
            let mut record = [0., 0., 0., 0., 0., 0., 1., id, id + 0.25];
            assert_eq!(s.command(Group::Grips, &mut record, || grip_restore()), 1);
            s.scalar(Group::Life, || life_totals(id, id * 3.));
        }
        for (s, id) in [(&mut b, 2.), (&mut a, 1.)] {
            assert_eq!(s.scalar(Group::Life, || life_seconds()), id * 3.);
            let mut frame = [0., 0., 0., 0., 0., 0., 1.];
            assert_eq!(s.command(Group::Grips, &mut frame, || grip_follow(1)), 1);
            let mut poses = [0.; 8];
            s.resize(&mut poses, 7);
            assert_eq!(poses[7], id);
        }
    }
}
