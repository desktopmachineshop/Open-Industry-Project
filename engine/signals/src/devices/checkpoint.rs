//! In-memory checkpoint for another instance of the same compiled plan.
//! The fresh bindings supply configuration, palettes and input slots.
use super::{PLAN, Plan, SOURCE, machines::MACHINE_WORDS};

#[unsafe(no_mangle)]
pub extern "C" fn device_capture(rows: usize) -> usize {
    PLAN.with_borrow_mut(|p| {
        p.image = p.save_image(&p.image, rows);
        p.image.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn device_buffer(n: usize) -> *mut f64 {
    PLAN.with_borrow_mut(|p| {
        p.image.resize(n, 0.);
        p.image.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn device_restore() -> bool {
    PLAN.with_borrow_mut(Plan::restore)
}

impl Plan {
    /// Live edits recycle slots. A fresh plan allocates rows and machines in
    /// declaration order, including the row indices held by source timers.
    pub fn save_image(&self, order: &[f64], rows: usize) -> Vec<f64> {
        let Some((rows, slots)) = order.split_at_checked(rows) else {
            return Vec::new();
        };
        let mut data = Vec::with_capacity(
            2 + rows.len() * 4 + slots.len() * MACHINE_WORDS + self.timers.len(),
        );
        data.extend([rows.len() as f64, slots.len() as f64]);
        let mut timers = vec![f64::NAN; self.timers.len()];
        for (i, &row) in rows.iter().enumerate() {
            let Some(r) = self.rows.get(row as usize) else {
                return Vec::new();
            };
            data.extend([r.kind as f64, r.sample, r.count, r.time]);
            if let Some(t) = r.timer {
                timers[t] = i as f64;
            }
        }
        for &slot in slots {
            let Some(m) = self.machines.get(slot as usize) else {
                return Vec::new();
            };
            data.extend(m.snapshot());
        }
        for &row in rows {
            if let Some(logic) = &self.rows[row as usize].logic {
                data.push(logic.fields().len() as f64);
                data.extend(logic.fields());
            }
        }
        data.extend(timers);
        data
    }

    pub fn load_image(&mut self, data: &[f64]) -> bool {
        self.image.clear();
        self.image.extend_from_slice(data);
        self.restore()
    }

    fn restore(&mut self) -> bool {
        let end_rows = 2 + self.rows.len() * 4;
        let end_machines = end_rows + self.machines.len() * MACHINE_WORDS;
        if self.image.len() < end_machines
            || self.image[0] != self.rows.len() as f64
            || self.image[1] != self.machines.len() as f64
        {
            return false;
        }
        for (row, data) in self
            .rows
            .iter_mut()
            .zip(self.image[2..end_rows].as_chunks::<4>().0)
        {
            if data[0] != row.kind as f64 {
                return false;
            }
            row.sample = data[1];
            row.count = data[2];
            row.time = data[3];
            row.timer = None;
        }
        for (machine, data) in self.machines.iter_mut().zip(
            self.image[end_rows..end_machines]
                .as_chunks::<MACHINE_WORDS>()
                .0,
        ) {
            if data.last() != machine.snapshot().last() {
                return false;
            }
            machine.restore(data);
        }
        let mut rest = &self.image[end_machines..];
        for row in &mut self.rows {
            if let Some(logic) = &mut row.logic {
                let n = logic.fields().len();
                if rest.len() <= n || rest[0] != n as f64 {
                    return false;
                }
                logic.restore(&rest[1..1 + n]);
                rest = &rest[1 + n..];
            }
        }
        // Preserve queue order and reverse indices for swap_remove.
        self.timers.clear();
        self.due.clear();
        for &value in rest {
            let index = value as usize;
            let Some(row) = self.rows.get_mut(index) else {
                return false;
            };
            if value != index as f64 || row.kind != SOURCE || row.timer.is_some() {
                return false;
            }
            row.timer = Some(self.timers.len());
            self.timers.push(index);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::super::{machines::*, *};

    #[test]
    fn checkpoint_keeps_source_order_beam_samples_and_machine_state() {
        let bind = || {
            PLAN.set(Plan::default());
            for row in 0..2 {
                component_bind(row, SOURCE, false, 0., 0.25, 0., 0.);
            }
            component_bind(2, PRESENCE, false, 0., 0., 0., 0.);
            for kind in 0..4 {
                machine_create(kind, 0.);
            }
        };
        let beam = || component_beam(2, 1, -1, false, true, 0.1, true, 0., 0., 0.);
        bind();
        assert_ne!(beam(), 0);
        for row in [1, 0] {
            assert!(component_source(row, 1., true, 0.1));
        }
        assert_eq!(advance_sources(0.1), 0);
        tower(0, true, true, 0, 7, 0.1);
        scanner(1, 1, 0, true, false, 0.1);
        scanner_code(1, 42.);
        scanner_line(1, 7., false, 0.1);
        flex(2, 0xa402, true, 1., false, true, false, 2., 0.5);
        for _ in 0..3 {
            turntable(3, 0., 90., true, 90., 1., false, 0.1);
        }
        PLAN.with_borrow_mut(|p| p.image = vec![0., 1., 2., 0., 1., 2., 3.]);
        super::device_capture(3);
        let image = PLAN.with_borrow(|p| p.image.clone());
        bind();
        assert!(!super::device_restore());
        PLAN.with_borrow_mut(|p| p.image = image);
        assert!(super::device_restore());
        assert_eq!(beam(), 0);
        assert_eq!(advance_sources(0.1), 0);
        assert_eq!(advance_sources(0.1), 2);
        PLAN.with_borrow(|p| {
            assert_eq!(p.due, [1, 0]);
            assert_eq!(p.rows[1].count, 1.);
            assert!(p.machines[0].snapshot()[0] > 0.);
            assert_eq!(&p.machines[1].snapshot()[..4], &[1., 0.25, 42., 7.]);
            let turn = p.machines[3].snapshot();
            assert!(turn[0] > 0. && turn[1] > 0.);
            assert_eq!(&turn[2..4], &[2., 1.]);
        });
        assert!(!flex_changed(2, 0xa402, true));
        component_release(1);
        assert_eq!(advance_sources(0.), 1);
    }

    #[test]
    fn reorder_source_timers_and_machine_slots_for_a_fresh_plan() {
        let mut plan = super::Plan::default();
        for i in 0..3 {
            plan.component_bind(i, SOURCE, false, 0., 1., i as f64, 0.5);
            plan.machine_create(3, 10. * i as f64);
        }
        plan.component_release(1);
        plan.machine_release(1);
        let data = plan.save_image(&[2., 0., 2., 0.], 2);
        let mut copy = super::Plan::default();
        for i in 0..2 {
            copy.component_bind(i, SOURCE, false, 0., 1., 0., 0.);
            copy.machine_create(3, 0.);
        }
        assert!(copy.load_image(&data));
        assert_eq!(copy.rows[0].count, 2.);
        assert_eq!(copy.timers, [1, 0]);
        assert_eq!(copy.machines[0].snapshot(), plan.machines[2].snapshot());
    }
}
