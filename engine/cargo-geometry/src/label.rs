//! Where a printed code lies on a box.
use super::{geometry::*, run};

/// The flat part of a face, as a share of the box. The carton's edges are
/// rounded over the rest (cargo_box_mesh in the scene-mesh crate).
const FLAT: f64 = 0.97;

/// Each face as its axes seen from outside: right, up and out, each an axis
/// and a sign. In the order top, bottom, front, back, right, left.
const FACES: [[(usize, f64); 3]; 6] = [
    [(0, 1.), (2, -1.), (1, 1.)],
    [(0, 1.), (2, 1.), (1, -1.)],
    [(0, 1.), (1, 1.), (2, 1.)],
    [(0, -1.), (1, 1.), (2, -1.)],
    [(2, -1.), (1, 1.), (0, 1.)],
    [(2, 1.), (1, 1.), (0, -1.)],
];

/// A label in the box's own frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Label {
    pub center: V,
    pub right: V,
    pub up: V,
    pub out: V,
    pub size: [f64; 2],
}

/// Place a label of `size` at `at` from the middle of a face, turned
/// counter-clockwise by the angle with this sine and cosine. A label over the
/// edge moves back onto the flat part, and a larger one shrinks to it.
pub fn label(half: V, face: usize, at: [f64; 2], size: [f64; 2], [sin, cos]: [f64; 2]) -> Label {
    let [right, up, out] = FACES[face.min(5)];
    let room = [half[right.0] * FLAT, half[up.0] * FLAT];
    let [w, h] = size;
    let reach = [
        (cos.abs() * w + sin.abs() * h) / 2.,
        (sin.abs() * w + cos.abs() * h) / 2.,
    ];
    let shrink = (room[0] / reach[0]).min(room[1] / reach[1]).min(1.);
    let mut spot = [0.; 2];
    for i in 0..2 {
        let free = (room[i] - reach[i] * shrink).max(0.);
        spot[i] = at[i].clamp(-free, free);
    }
    let on_face = |s: f64, t: f64| {
        let mut v = [0.; 3];
        v[right.0] = s * right.1;
        v[up.0] = t * up.1;
        v
    };
    let mut center = on_face(spot[0], spot[1]);
    center[out.0] = half[out.0] * out.1;
    let mut normal = [0.; 3];
    normal[out.0] = out.1;
    Label {
        center,
        right: on_face(cos, sin),
        up: on_face(-sin, cos),
        out: normal,
        size: [w * shrink, h * shrink],
    }
}

/// Reads the box's half size, the place on the face, the label's size and the
/// sine and cosine of its turn. Leaves the centre, the three axes and the size.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn label_place(face: usize) {
    run(|d| {
        let l = label(
            [d[0], d[1], d[2]],
            face,
            [d[3], d[4]],
            [d[5], d[6]],
            [d[7], d[8]],
        );
        for (row, v) in d
            .as_chunks_mut::<3>()
            .0
            .iter_mut()
            .zip([l.center, l.right, l.up, l.out])
        {
            *row = v;
        }
        d[12..14].copy_from_slice(&l.size);
    });
}

/// A reading head's zone. Its turn from the world is the yaw's cosine and
/// sine, or `inv` for a zone that is not level.
#[derive(Clone, Copy)]
pub struct ReadZone {
    pub center: V,
    pub half: V,
    pub yaw: [f64; 2],
    pub inv: Option<Q>,
}

/// The straight line from a head to the middle of a label.
#[derive(Clone, Copy, Debug)]
pub struct Sight {
    pub origin: V,
    pub dir: V,
    pub range: f64,
}

/// The cosine of the largest angle between a label's face and the line to the
/// head at which it can still be read: 60 degrees.
const READABLE: f64 = 0.5;

/// The line along which the head sees a label on an item, if the label is in
/// the zone and faces the head. The head is in the middle of the zone's top.
pub fn sight(zone: &ReadZone, item: Pose, label: &Label) -> Option<Sight> {
    let at = add(item.p, apply(item.q, label.center));
    let d = sub(at, zone.center);
    let [c, s] = zone.yaw;
    let local = match zone.inv {
        Some(q) => apply(q, d),
        None => [d[0] * c - d[2] * s, d[1], d[0] * s + d[2] * c],
    };
    if (0..3).any(|i| local[i].abs() > zone.half[i]) {
        return None;
    }
    let mut up = [0., zone.half[1], 0.];
    if let Some([x, y, z, w]) = zone.inv {
        up = apply([-x, -y, -z, w], up);
    }
    let origin = add(zone.center, up);
    let to = sub(at, origin);
    let range = norm2(to).sqrt();
    let out = apply(item.q, label.out);
    let toward: f64 = (0..3).map(|i| -to[i] * out[i]).sum();
    (range > 0. && toward >= READABLE * range).then(|| Sight {
        origin,
        dir: to.map(|v| v / range),
        range,
    })
}

/// Reads the zone (centre, half size, then the inverse turn or the yaw's
/// cosine and sine), the item's pose, and the row `label_place` reads. Leaves
/// the origin, the direction and the length of the line.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn label_sight(face: usize, turned: bool) -> bool {
    run(|d| {
        let zone = ReadZone {
            center: vec(d),
            half: vec(&d[3..]),
            yaw: [d[6], d[7]],
            inv: turned.then(|| quat(&d[6..])),
        };
        let l = label(
            vec(&d[17..]),
            face,
            [d[20], d[21]],
            [d[22], d[23]],
            [d[24], d[25]],
        );
        let Some(line) = sight(&zone, Pose::read(&d[10..]), &l) else {
            return false;
        };
        d[..3].copy_from_slice(&line.origin);
        d[3..6].copy_from_slice(&line.dir);
        d[6] = line.range;
        true
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    const HALF: V = [0.3, 0.2, 0.1];
    const LEVEL: [f64; 2] = [0., 1.];

    #[test]
    fn every_face_reads_left_to_right_from_outside() {
        for face in 0..6 {
            let l = label(HALF, face, [0., 0.], [0.02, 0.01], LEVEL);
            let [a, b] = [l.right, l.up];
            let cross = [
                a[1] * b[2] - a[2] * b[1],
                a[2] * b[0] - a[0] * b[2],
                a[0] * b[1] - a[1] * b[0],
            ];
            assert_eq!(cross, l.out, "face {face}");
            // The label touches the face and stays upright on the four sides.
            for i in 0..3 {
                assert_eq!(l.center[i], HALF[i] * l.out[i]);
            }
            if face > 1 {
                assert_eq!(l.up, [0., 1., 0.]);
            }
        }
    }

    #[test]
    fn a_label_goes_where_it_is_put() {
        let top = label(HALF, 0, [0.1, 0.05], [0.04, 0.02], LEVEL);
        assert_eq!(top.center, [0.1, 0.2, -0.05]);
        let right = label(HALF, 4, [0.05, 0.1], [0.04, 0.02], LEVEL);
        assert_eq!(right.center, [0.3, 0.1, -0.05]);
        // A quarter turn counter-clockwise points the text up the face.
        let turned = label(HALF, 2, [0., 0.], [0.04, 0.02], [1., 0.]);
        assert_eq!((turned.right, turned.up), ([0., 1., 0.], [-1., 0., 0.]));
    }

    #[test]
    fn a_label_stays_on_the_flat_part() {
        // The flat part of the top is 0.582 by 0.194.
        let edge = label(HALF, 0, [1., -1.], [0.1, 0.05], LEVEL);
        let near = |a: f64, b: f64| assert!((a - b).abs() < 1e-12, "{a} {b}");
        near(edge.center[0], 0.291 - 0.05);
        near(edge.center[2], 0.097 - 0.025);
        assert_eq!(edge.size, [0.1, 0.05]);
        let large = label(HALF, 0, [0.1, 0.], [0.4, 0.4], LEVEL);
        near(large.size[0], 0.194);
        near(large.size[1], 0.194);
        near(large.center[0], 0.1);
        // Turned a quarter, the long side has the short side of the face.
        let turned = label(HALF, 0, [0., 0.], [0.4, 0.1], [1., 0.]);
        near(turned.size[0], 0.194);
        near(turned.size[1], 0.0485);
    }

    #[test]
    fn a_head_sees_a_label_that_faces_it_inside_its_zone() {
        let level = [0., 0., 0., 1.];
        // The head is 0.6 m over the floor of the zone.
        let mut zone = ReadZone {
            center: [5., 1.3, 0.],
            half: [0.5, 0.3, 0.25],
            yaw: [1., 0.],
            inv: None,
        };
        let top = label(HALF, 0, [0., 0.], [0.1, 0.1], LEVEL);
        let at = |x: f64, z: f64, q: Q| Pose {
            p: [5. + x, 1.2, z],
            q,
        };
        let line = sight(&zone, at(0., 0., level), &top).unwrap();
        assert_eq!((line.origin, line.dir), ([5., 1.6, 0.], [0., -1., 0.]));
        assert!((line.range - 0.2).abs() < 1e-12);

        // The label is 0.2 m below the head, so 60 degrees is 0.3464 m aside.
        assert!(sight(&zone, at(0.346, 0., level), &top).is_some());
        assert!(sight(&zone, at(0.347, 0., level), &top).is_none());
        // It leaves the zone at 0.25 m along the travel.
        assert!(sight(&zone, at(0., 0.249, level), &top).is_some());
        assert!(sight(&zone, at(0., 0.251, level), &top).is_none());

        // On a side it does not face the head, unless the item lies on its back.
        let front = label(HALF, 2, [0., 0.], [0.1, 0.1], LEVEL);
        assert!(sight(&zone, at(0., 0., level), &front).is_none());
        let half = std::f64::consts::FRAC_1_SQRT_2;
        assert!(sight(&zone, at(0., 0., [-half, 0., 0., half]), &front).is_some());
        assert!(sight(&zone, at(0., 0., [half, 0., 0., half]), &front).is_none());

        // A zone turned a quarter about the vertical has its depth along x.
        for (yaw, inv) in [([0., 1.], None), ([1., 0.], Some([0., -half, 0., half]))] {
            (zone.yaw, zone.inv) = (yaw, inv);
            assert!(sight(&zone, at(0.249, 0., level), &top).is_some());
            assert!(sight(&zone, at(0.251, 0., level), &top).is_none());
            assert!(sight(&zone, at(0., 0.34, level), &top).is_some());
        }
    }
}
