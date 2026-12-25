//! Product geometry and handling shared by the editor, guided conveyors
//! and the contact host. Keep intermediate values in double precision.
mod assembly;
mod decks;
mod geometry;
mod grips;
mod handling;
mod label;
mod lifecycle;
mod outlets;
mod rigs;
mod scale;
mod sensing;
mod spawn;
mod station;
mod tote;
mod wrap;
use std::cell::RefCell;

pub mod host;

thread_local! {
    static DATA: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn cargo_data(n: usize) -> *mut f64 {
    DATA.with_borrow_mut(|v| {
        v.resize(n, 0.);
        v.as_mut_ptr()
    })
}

fn run<T>(f: impl FnOnce(&mut [f64]) -> T) -> T {
    DATA.with_borrow_mut(|v| f(v))
}
