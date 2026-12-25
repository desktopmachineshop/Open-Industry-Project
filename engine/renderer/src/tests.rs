use crate::scene::{Draw, Instance, Surface, Upload, Vertex};
use bytemuck::Zeroable;
use std::borrow::Cow;

const IDENTITY: [f32; 16] = [
    1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.,
];

#[test]
fn saved_camera_depth_converts_once() {
    let mut bytes = packet();
    let expected = [
        1., 0., 0., 0., 0., 1., 0., 0., 0., 0., -1., 0., 0., 0., 1., 1.,
    ];
    let converted = Upload::parse(&bytes).unwrap().scene.camera;
    assert_eq!(converted, expected);
    assert_eq!(crate::observer(&converted), [0., 0., -1., 0.]);
    bytes[28..32].copy_from_slice(&4_u32.to_le_bytes());
    bytes[32..96].copy_from_slice(bytemuck::cast_slice(&converted));
    assert_eq!(Upload::parse(&bytes).unwrap().scene.camera, converted);
}

pub(super) fn packet() -> Vec<u8> {
    let mut bytes = bytemuck::cast_slice(&[0x3252494f_u32, 3, 3, 1, 1, 1, 1, 0]).to_vec();
    bytes.extend_from_slice(bytemuck::cast_slice(&IDENTITY));
    bytes.extend_from_slice(bytemuck::cast_slice(&[
        0_f32, 0., 1., 0., 0., 0., 200., 100.,
    ]));
    bytes.extend_from_slice(bytemuck::cast_slice(&[Vertex::zeroed(); 3]));
    bytes.extend_from_slice(bytemuck::cast_slice(&[0_u32, 1, 2]));
    bytes.extend_from_slice(bytemuck::bytes_of(&Draw {
        first_index: 0,
        index_count: 3,
        first_instance: 0,
        instance_count: 1,
        sphere: [0., 0., 0., 1.],
    }));
    bytes.extend_from_slice(bytemuck::bytes_of(&Instance {
        model: IDENTITY,
        color: [1.; 4],
    }));
    bytes.extend_from_slice(bytemuck::bytes_of(&Surface::zeroed()));
    bytes.extend_from_slice(&[255u8; 4]);
    bytes
}

#[test]
fn belt_offsets_are_atomic_and_cannot_overwrite_lighting() {
    let mut scene = Upload::parse(&packet()).unwrap().scene;
    assert!(scene.fabric(&[0], &[0]).is_err());
    scene.layers = 2;
    let fabric = Surface {
        flags: 256,
        albedo: 1,
        light_map: 0x3c00_3c00,
        light: 0.,
    };
    scene.surfaces = vec![fabric, fabric];
    assert!(scene.fabric(&[0, 1], &[1, 0x7c00]).is_err());
    assert!(scene.fabric(&[1, 0], &[3, 4]).is_err());
    assert!(scene.fabric(&[0, 2], &[1, 2]).is_err());
    assert_eq!(scene.surfaces, vec![fabric, fabric]);
    scene.fabric(&[0, 1], &[0x3800, 0x3400]).unwrap();
    assert_eq!(scene.surfaces[0].light.to_bits(), 0x3800);
    assert_eq!(scene.surfaces[1].light.to_bits(), 0x3400);
}

#[test]
fn scrolling_uv_keeps_its_own_albedo_layer() {
    let flags = 256 | (1 << 26) | (1 << 28);
    let belt = Surface {
        flags,
        albedo: ((-65536_i32 as u32) << 8) | 1,
        light_map: 0x3c003c00,
        light: 0.,
    };
    assert!(belt.valid(2));
    assert!(belt.scrolling());
    assert!(!Surface { albedo: 1, ..belt }.scrolling());
    assert!(
        !Surface {
            flags: flags ^ (1 << 28),
            ..belt
        }
        .scrolling()
    );
    assert!(!belt.valid(1));
    assert!(
        !Surface {
            flags: flags | (1 << 27),
            ..belt
        }
        .valid(2)
    );
    assert!(
        !Surface {
            flags: flags ^ (1 << 28),
            ..belt
        }
        .valid(2)
    );
    assert!(
        !Surface {
            albedo: belt.albedo & !255,
            ..belt
        }
        .valid(2)
    );
}

#[test]
fn a_printed_code_is_matte_and_needs_its_layer() {
    let label = Surface {
        flags: 32 | 16 | 256 | crate::scene::MODULES,
        albedo: 1,
        light_map: 0x3400_3400,
        light: 0.,
    };
    assert!(label.valid(2));
    assert!(!label.valid(1));
    for other in [1 << 10, 1 << 12, 1 << 14] {
        let flags = label.flags | other;
        assert!(!Surface { flags, ..label }.valid(2));
    }
}

async fn textured_triangle(material: Surface) -> (crate::Renderer, wgpu::Texture) {
    let gpu = wgpu::Instance::default();
    let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
    let bytes = packet();
    let mut upload = Upload::parse(&bytes).unwrap();
    let mut texels = [255_u8; 40];
    for i in [20, 28] {
        texels[i..i + 8].copy_from_slice(&[255, 0, 0, 255, 0, 255, 0, 255]);
    }
    upload.resolution = 2;
    upload.scene.dimension = 2;
    upload.scene.layers = 2;
    upload.texels = &texels;
    upload.scene.surfaces[0] = material;
    for (v, position) in upload.vertices.to_mut().iter_mut().zip([
        [-0.8, -0.8, 0.5],
        [0.8, -0.8, 0.5],
        [0., 0.8, 0.5],
    ]) {
        v.position = position;
        v.normal = [0., 0., 1.];
        v.uv = [0.25, 0.5];
    }
    let format = wgpu::TextureFormat::Bgra8Unorm;
    let r = crate::Renderer::configured(
        device.clone(),
        queue,
        format,
        upload,
        64,
        64,
        crate::Settings {
            shadow_size: 1024,
            reflections: false,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let target = crate::texture(&device, format, 64, 64);
    (r, target)
}

#[test]
#[cfg(all(not(target_arch = "wasm32"), feature = "webgl"))]
#[ignore = "needs a GPU adapter"]
fn repeated_finishes_preserve_texture_motion_and_individual_edits() {
    pollster::block_on(async {
        let mut surface = Surface {
            flags: 32 | 256 | (1 << 26) | (1 << 28),
            albedo: (65536 << 8) | 1,
            light_map: 0x3c00_3c00,
            light: 0.,
        };
        let (mut r, target) = textured_triangle(surface).await;
        let view = target.create_view(&Default::default());
        let mut frames = Vec::new();
        for time in [0., 0.5] {
            r.set_motion_time(time);
            r.draw(&view, IDENTITY, true);
            frames.push(r.pixels(&target).await.unwrap());
        }
        assert!(frames[0] != frames[1]);
        // Exercise the real repeated draw threshold with spare hidden slots.
        r.grow(&[0, 1023]).unwrap();
        for (i, time) in [0., 0.5].into_iter().enumerate() {
            r.set_motion_time(time);
            r.draw(&view, IDENTITY, true);
            assert_eq!(r.tables.bundle.uniform_bytes, 16);
            assert!(r.pixels(&target).await.unwrap() == frames[i]);
        }
        surface.flags |= crate::scene::GLOW;
        r.materials(&[0], bytemuck::cast_slice(&[surface])).unwrap();
        r.draw(&view, IDENTITY, true);
        assert_eq!(r.tables.bundle.uniform_bytes, 0);
        assert!(r.pixels(&target).await.unwrap() != frames[1]);
        surface.flags &= !crate::scene::GLOW;
        r.materials(&[0], bytemuck::cast_slice(&[surface])).unwrap();
        r.draw(&view, IDENTITY, true);
        assert_eq!(r.tables.bundle.uniform_bytes, 16);
        assert!(r.pixels(&target).await.unwrap() == frames[1]);
    });
}

#[test]
#[ignore = "needs a GPU adapter"]
fn shared_roller_rotation_matches_inline_sampling_after_growth_and_reversal() {
    pollster::block_on(async {
        let inline = Surface {
            flags: 4 | 256 | (1 << 26) | (1 << 27),
            albedo: 1,
            light_map: 0x3c00,
            light: 0.,
        };
        let (mut r, target) = textured_triangle(inline).await;
        let view = target.create_view(&Default::default());
        let mut drives = vec![0; 1031];
        let mut previous = Vec::new();
        for (index, phase) in [(0, 0), (1030, 0x3c00_bc00), (1, 0xbc00_bc00), (1024, 0)] {
            let reference = Surface {
                light: f32::from_bits(phase),
                ..inline
            };
            r.materials(&[0], bytemuck::cast_slice(&[reference]))
                .unwrap();
            r.draw(&view, IDENTITY, true);
            let expected = r.pixels(&target).await.unwrap();
            assert!(previous != expected);
            let linked = Surface {
                light_map: 0x8000_3c00,
                light: f32::from_bits(index),
                ..inline
            };
            r.materials(&[0], bytemuck::cast_slice(&[linked])).unwrap();
            drives[index as usize] = phase;
            r.rollers(&drives[..=index as usize]).unwrap();
            assert!(r.rollers(&[0x7c00]).is_err());
            r.draw(&view, IDENTITY, true);
            assert!(
                r.pixels(&target).await.unwrap() == expected,
                "drive {index}"
            );
            previous = expected;
        }
    });
}

#[test]
#[ignore = "needs a GPU adapter"]
fn belt_scroll_uses_simulation_time_and_can_seek() {
    pollster::block_on(async {
        let (mut r, target) = textured_triangle(Surface {
            flags: 4 | 256 | (1 << 26) | (1 << 28),
            albedo: ((-65536_i32 as u32) << 8) | 1,
            light_map: 0x3c003c00,
            light: 0.,
        })
        .await;
        let view = target.create_view(&Default::default());
        let center = 4 * (32 * 64 + 32);
        for (time, channel) in [(0., 0), (0.5, 1), (0.5, 1), (1., 0), (0.5, 1), (0., 0)] {
            r.set_motion_time(time);
            r.draw(&view, IDENTITY, true);
            let image = r.pixels(&target).await.unwrap();
            assert!(image[center + channel] > image[center + 1 - channel] + 50);
        }
        assert_eq!(r.tables.scrolling, 1);
        let belt = r.scene().surfaces[0];
        let stopped = Surface { albedo: 1, ..belt };
        r.grow(&[0, 1]).unwrap();
        assert_eq!(r.tables.scrolling, 2);
        assert!(
            r.materials(&[0, 2], bytemuck::cast_slice(&[stopped, stopped]))
                .is_err()
        );
        assert_eq!(r.tables.scrolling, 2);
        r.materials(&[0, 1], bytemuck::cast_slice(&[stopped, stopped]))
            .unwrap();
        assert_eq!(r.tables.scrolling, 0);
        r.materials(&[0], bytemuck::cast_slice(&[belt])).unwrap();
        assert_eq!(r.tables.scrolling, 1);
    });
}

#[test]
fn validate_before_allocation_or_upload() {
    let bytes = packet();
    for end in 0..bytes.len() {
        assert!(Upload::parse(&bytes[..end]).is_err());
    }
    let bad = |word: usize, value: u32| {
        let mut bytes = bytes.clone();
        bytes[word * 4..word * 4 + 4].copy_from_slice(&value.to_le_bytes());
        assert!(Upload::parse(&bytes).is_err(), "word {word}");
    };
    bad(1, u32::MAX);
    bad(5, 3);
    bad(7, 8);
    bad(10, f32::NAN.to_bits());
    bad(32, f32::INFINITY.to_bits());
    bad(65, 3);
    bad(68, 3);
    bad(70, 1);
    bad(75, (-1f32).to_bits());
    bad(91, 0);
    bad(96, 1);
    bad(98, 256);
    bad(98, 512);
    let aligned = Upload::parse(&bytes).unwrap();
    assert!(matches!(aligned.vertices, Cow::Borrowed(_)));
    let mut odd = vec![0u8];
    odd.extend_from_slice(&bytes);
    let unaligned = Upload::parse(&odd[1..]).unwrap();
    assert_eq!(aligned.vertices, unaligned.vertices);
    assert_eq!(aligned.indices, unaligned.indices);
}

#[test]
fn physical_finish_edits_preserve_the_pass() {
    let bytes = packet();
    let mut scene = Upload::parse(&bytes).unwrap().scene;
    let opaque = (1 << 26) | 32 | 8;
    scene.surfaces[0].flags = opaque;
    let polished = opaque | (255 << 10) | (10 << 18);
    scene.materials(&[0], &[0, 0, polished, 0]).unwrap();
    assert_eq!(scene.surfaces[0].flags, polished);
    for flag in [1, 4, 8, 32, 128, 256, 1 << 26, crate::scene::QUERY_ONLY] {
        assert!(scene.materials(&[0], &[0, 0, opaque ^ flag, 0]).is_err());
        assert_eq!(scene.surfaces[0].flags, polished);
    }
}

#[test]
fn finite_pose_and_texture_columns_are_required() {
    let mut bytes = packet();
    for i in 76..96 {
        let old = bytes[4 * i..4 * i + 4].to_vec();
        for value in [f32::NAN, f32::NEG_INFINITY, f32::INFINITY] {
            bytes[4 * i..4 * i + 4].copy_from_slice(&value.to_le_bytes());
            assert!(Upload::parse(&bytes).is_err());
        }
        bytes[4 * i..4 * i + 4].copy_from_slice(&old);
    }
    bytes[24..28].copy_from_slice(&2u32.to_le_bytes());
    bytes.extend_from_slice(&[255u8; 4]);
    bytes[384..400].copy_from_slice(bytemuck::cast_slice(&[1u32, 0x3c00_bc00, 256, 0x3800_3400]));
    assert!(Upload::parse(&bytes).is_ok());
    for offset in [388, 390, 396, 398] {
        let mut corrupt = bytes.clone();
        corrupt[offset..offset + 2].copy_from_slice(&0x7c00u16.to_le_bytes());
        assert!(Upload::parse(&corrupt).is_err());
    }
}

#[test]
fn update_is_atomic_and_last_write_wins() {
    let bytes = packet();
    let mut scene = Upload::parse(&bytes).unwrap().scene;
    let original = scene.instances[0];
    let mut edits = [original; 2];
    edits[0].model[12] = 2.;
    edits[1].model[12] = 3.;
    assert!(scene.update(&[0, 1], bytemuck::cast_slice(&edits)).is_err());
    assert!(scene.update(&[0], &[1.; 19]).is_err());
    assert_eq!(original, scene.instances[0]);
    scene.update(&[0, 0], bytemuck::cast_slice(&edits)).unwrap();
    assert_eq!(edits[1], scene.instances[0]);
    edits[1].model[2] = f32::NAN;
    assert!(scene.update(&[0, 0], bytemuck::cast_slice(&edits)).is_err());
    assert_eq!(3., scene.instances[0].model[12]);
}

#[test]
fn cull_nonuniform_shear_near_plane_and_vacant_rows() {
    let bytes = packet();
    let mut scene = Upload::parse(&bytes).unwrap().tiled(4).unwrap().scene;
    assert_eq!(scene.visible_counts(true), [1]);
    assert_eq!(scene.visible_counts(false), [4]);
    scene.instances[0].model[14] = -1.1;
    assert_eq!(scene.visible_counts(true), [0]);
    scene.instances[0].model[2] = 1.;
    assert_eq!(scene.visible_counts(true), [1]);
    scene.instances[0].model[12] = 2.01;
    assert_eq!(scene.visible_counts(true), [0]);
    scene.instances[0].model[0] = 1.1;
    assert_eq!(scene.visible_counts(true), [1]);
    scene.instances[0].color[3] = 0.;
    assert_eq!(scene.visible_counts(true), [0]);
    assert_eq!(scene.visible_counts(false), [3]);
    assert!(Upload::parse(&bytes).unwrap().tiled(u32::MAX).is_err());
    assert!(Upload::parse(&bytes).unwrap().tiled(0).is_err());
}

#[test]
fn motion_validates_layout_and_seeks_with_last_value_per_row() {
    use crate::motion::Motion;
    let bytes = packet();
    let mut scene = Upload::parse(&bytes).unwrap().scene;
    let mut clip =
        bytemuck::cast_slice(&[u32::from_le_bytes(*b"OIM1"), 1, scene.layout_key(), 3]).to_vec();
    for i in 1..=3 {
        let mut pose = scene.instances[0];
        pose.model[12] = i as f32;
        clip.extend_from_slice(bytemuck::cast_slice(&[
            (i as f32 * 0.25).to_bits(),
            1_u32,
            0_u32,
        ]));
        clip.extend_from_slice(bytemuck::bytes_of(&pose));
    }
    for end in 0..clip.len() {
        assert!(Motion::parse(&clip[..end], &scene).is_err())
    }
    for (offset, word) in [
        (8, 0),
        (12, u32::MAX),
        (16, f32::NAN.to_bits()),
        (20, 2),
        (24, 1),
        (28, f32::INFINITY.to_bits()),
        (108, 0),
    ] {
        let mut malformed = clip.clone();
        malformed[offset..offset + 4].copy_from_slice(&word.to_le_bytes());
        assert!(Motion::parse(&malformed, &scene).is_err())
    }
    let mut recording = Motion::parse(&clip, &scene).unwrap();
    assert_eq!(recording.times(), [0.25, 0.5, 0.75]);
    for (time, pos) in [(0.25, 1.), (0.8, 3.), (0.55, 2.), (0.5, 2.), (0., 0.)] {
        recording.apply(&mut scene, time).unwrap();
        assert_eq!(scene.instances[0].model[12], pos);
    }
    assert!(recording.apply(&mut scene, f32::NAN).is_err())
}

#[test]
fn growth_keeps_draw_order_and_materials_even_when_groups_share_a_draw() {
    let bytes = packet();
    let mut scene = Upload::parse(&bytes).unwrap().tiled(3).unwrap().scene;
    scene.draws[0].instance_count = 2;
    scene.draws.push(Draw {
        first_instance: 2,
        instance_count: 1,
        ..scene.draws[0]
    });
    scene.surfaces[1].flags = 2;
    scene.surfaces[2].flags = 8;
    let before = scene.layout_key();
    for invalid in [
        &[][..],
        &[0],
        &[3, 1],
        &[0, 0],
        &[0, 1, 0, 1],
        &[2, 1, 0, 1],
        &[1, u32::MAX],
    ] {
        assert!(scene.grow(invalid).is_err());
        assert_eq!(scene.layout_key(), before);
    }
    let active = scene.instances.clone();
    scene.grow(&[0, 1, 1, 2, 2, 1]).unwrap();
    assert_eq!(scene.draws[0].instance_count, 5);
    assert_eq!(scene.draws[1].first_instance, 5);
    assert_eq!(scene.draws[1].instance_count, 2);
    assert_eq!(scene.instances.len(), 7);
    assert_eq!(
        scene.surfaces.iter().map(|s| s.flags).collect::<Vec<_>>(),
        [0, 0, 2, 2, 2, 8, 8]
    );
    assert_eq!(scene.visible_counts(false), [2, 1]);
    for (old, new) in [0, 2, 5].into_iter().enumerate() {
        assert_eq!(scene.instances[new], active[old]);
    }
    for row in [1, 3, 4, 6] {
        assert_eq!(
            scene.instances[row],
            Instance {
                model: IDENTITY,
                color: [0.; 4]
            }
        );
    }
    scene
        .update(&[3], bytemuck::cast_slice(&active[..1]))
        .unwrap();
    assert_eq!(scene.visible_counts(false), [3, 1]);
}

#[test]
fn staged_maps_check_the_final_allocation() {
    let bytes = packet();
    let source = || Upload::parse(&bytes).unwrap();
    assert_eq!(source().with_resolution(512).unwrap().resolution, 512);
    for dim in [0, 3, 2048, u32::MAX] {
        assert!(source().with_resolution(dim).is_err());
    }
    let mut scene = source();
    scene.scene.layers = 256;
    assert!(scene.with_resolution(1024).is_err());
}

#[test]
fn mesh_chunks_append_with_local_indices_and_change_only_their_own_rows() {
    let bytes = packet();
    let mut scene = Upload::parse(&bytes).unwrap().scene;
    let mut add = Upload::parse(&bytes).unwrap().scene;
    add.instances[0].model[12] = -3.;
    add.surfaces[0].flags = 32;
    scene.check_chunk(&add, false).unwrap();
    scene.append(add, 3, false);
    assert_eq!(scene.draws.len(), 2);
    assert_eq!(scene.draws[1].first_index, 3);
    assert_eq!(scene.draws[1].first_instance, 1);
    assert_eq!(scene.instances[1].model[12], -3.);
    let old = scene.surfaces.clone();
    assert!(
        scene
            .materials(&[0, 1], &[0, 0, 0, 1, 1, 0, 32, 0])
            .is_err()
    );
    assert_eq!(scene.surfaces, old);
    assert!(scene.materials(&[1], &[0, 0, 128, 0]).is_err());
    assert!(scene.materials(&[0, 0], &[0; 8]).is_err());
    scene.materials(&[1], &[0, 0, 32, 2_f32.to_bits()]).unwrap();
    assert_eq!(scene.surfaces[1].light, 2.);
    assert_eq!(scene.surfaces[0], old[0]);
    scene.grow(&[0, 12]).unwrap();
    assert_eq!(scene.instances[13].model[12], -3.);
    assert_eq!(scene.surfaces[13].light, 2.);
    let clean = Upload::parse(&bytes).unwrap().scene;
    scene.append(clean, 0, true);
    assert_eq!(scene.draws.len(), 1);
    assert_eq!(scene.surfaces.len(), 1);
    assert_eq!(scene.instances[0].model, IDENTITY);
}

#[test]
fn query_volumes_are_pickable_but_never_drawn() {
    let mut bytes = packet();
    let flags = bytes.len() - 12;
    bytes[flags..flags + 4].copy_from_slice(&(crate::scene::QUERY_ONLY | 32).to_le_bytes());
    let mut upload = Upload::parse(&bytes).unwrap();
    let v = upload.vertices.to_mut();
    v[0].position = [-1., -1., 0.];
    v[1].position = [1., -1., 0.];
    v[2].position = [0., 1., 0.];
    let mut index = crate::picking::Index::default();
    index.add(&upload);
    let scene = &mut upload.scene;
    scene.grow(&[0, 1]).unwrap();
    index.layout(scene);
    assert_eq!(scene.visible_counts(false), [0]);
    assert_eq!(
        index
            .cast(scene, [0., 0., 1.], [0., 0., -1.], f32::INFINITY)
            .len(),
        1
    );
    scene.instances[0].color[3] = 0.;
    index.moved(&[0]);
    assert!(
        index
            .cast(scene, [0., 0., 1.], [0., 0., -1.], f32::INFINITY)
            .is_empty()
    );
    bytes[flags..flags + 4].copy_from_slice(&(crate::scene::QUERY_ONLY | 8).to_le_bytes());
    assert!(Upload::parse(&bytes).is_err());
}

#[test]
fn ray_cast_tracks_changed_poses_and_non_uniform_scale() {
    let bytes = packet();
    let mut upload = Upload::parse(&bytes).unwrap();
    let v = upload.vertices.to_mut();
    v[0].position = [-1., -1., 0.];
    v[1].position = [1., -1., 0.];
    v[2].position = [0., 1., 0.];
    upload.scene.draws[0].sphere[3] = 1.5;
    let mut picking = crate::picking::Index::default();
    picking.add(&upload);
    let scene = &mut upload.scene;
    picking.layout(scene);
    let cast = |picking: &mut crate::picking::Index, scene: &crate::scene::Scene| {
        picking.cast(scene, [0., 0., 3.], [0., 0., -2.], f32::INFINITY)
    };
    let hit = cast(&mut picking, scene).pop().unwrap();
    assert_eq!(hit.row, 0);
    assert_eq!(hit.distance, 3.);
    assert_eq!(hit.normal, [0., 0., 1.]);
    scene.grow(&[0, 2]).unwrap();
    picking.layout(scene);
    assert_eq!(cast(&mut picking, scene).len(), 1);
    scene.instances[2] = scene.instances[0];
    scene.instances[2].model[0] = 5.;
    scene.instances[2].model[5] = 0.1;
    scene.instances[2].model[10] = 0.5;
    scene.instances[2].model[14] = 1.;
    picking.moved(&[2]);
    let hits = cast(&mut picking, scene);
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].row, 2);
    assert_eq!(hits[0].distance, 2.);
    scene.instances[2].model[12] = 3.;
    picking.moved(&[2]);
    scene.surfaces[0].flags = 64;
    assert!(cast(&mut picking, scene).is_empty());
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn editor_pixels() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let bytes = packet();
        for samples in [1, 4] {
            let mut upload = Upload::parse(&bytes).unwrap();
            upload.scene.samples = samples;
            for (vertex, position) in upload.vertices.to_mut().iter_mut().zip([
                [-0.5, -0.5, 0.5],
                [0.5, -0.5, 0.5],
                [0., 0.5, 0.5],
            ]) {
                vertex.position = position;
                vertex.normal = [0., 0., 1.];
            }
            let format = wgpu::TextureFormat::Bgra8Unorm;
            let mut r = crate::Renderer::configured(
                device.clone(),
                queue.clone(),
                format,
                upload,
                96,
                80,
                crate::Settings {
                    shadow_size: 1024,
                    reflections: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let target = crate::texture(&device, format, 96, 80);
            let view = target.create_view(&Default::default());
            r.draw(&view, IDENTITY, true);
            let base = r.pixels(&target).await.unwrap();
            assert!(base.as_chunks::<4>().0.iter().any(|p| p[0] > 30));
            // The lower half of the triangle is in front of the ground.
            // There is no floor mesh in this scene.
            r.set_environment(0., 0);
            r.draw(&view, IDENTITY, true);
            let center = 4 * (40 * 96 + 48);
            let dark = r.pixels(&target).await.unwrap()[center];
            r.materials(&[0], &[0, 0, crate::scene::GLOW, 0]).unwrap();
            r.draw(&view, IDENTITY, true);
            let lit = r.pixels(&target).await.unwrap()[center];
            assert!(lit > dark + 80);
            r.materials(&[0], &[0; 4]).unwrap();
            r.set_environment(1., 0);
            let mut tilted = IDENTITY;
            tilted[9] = 0.5;
            tilted[10] = 0.5;
            tilted[13] = -0.25;
            tilted[14] = 0.2;
            r.draw(&view, tilted, true);
            let off = r.pixels(&target).await.unwrap();
            r.set_grid(0.2, 4.);
            r.draw(&view, tilted, true);
            let on = r.pixels(&target).await.unwrap();
            let changes = |x: usize, y: usize| {
                let i = (96 * y + x) * 4;
                off[i..i + 3] != on[i..i + 3]
            };
            assert!((0..80).filter(|&y| changes(48, y)).count() > 20);
            assert!((45..55).all(|y| !changes(48, y)));
            assert!(off == r.capture(tilted, 96, 80).unwrap().await.unwrap());
            r.set_grid(0., 0.);
            assert!(r.highlight(&[1, 0]).is_err());
            assert!(r.highlight(&[0, 0, 0, 1]).is_err());
            assert!(r.overlay(&[0, 0, 0]).is_err());
            r.highlight(&[0, 0xff0000ff]).unwrap();
            r.overlay(
                &[-0.9f32, 0.95, -0.7, 0.95, -0.9, 0.6]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .flat_map(|p| [p[0].to_bits(), p[1].to_bits(), 0xff00ff00])
                    .collect::<Vec<_>>(),
            )
            .unwrap();
            r.draw(&view, IDENTITY, true);
            let painted = r.pixels(&target).await.unwrap();
            assert!(
                painted
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .filter(|p| **p == [255, 0, 0, 255])
                    .count()
                    > 50
            );
            assert!(
                painted
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .filter(|p| **p == [0, 255, 0, 255])
                    .count()
                    > 10
            );
            assert!(r.preview(IDENTITY, 96, 80, &[0, 0]).is_err());
            assert!(r.preview(IDENTITY, 96, 80, &[1]).is_err());
            let preview = r.preview(IDENTITY, 96, 80, &[0]).unwrap();
            let feed = r.capture(IDENTITY, 96, 80).unwrap();
            r.draw(&view, IDENTITY, true);
            let thumbnail = preview.await.unwrap();
            assert!(thumbnail.as_chunks::<4>().0.iter().any(|p| p[3] == 0));
            assert!(
                thumbnail
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .any(|p| p[0] > 30 && p[3] == 255)
            );
            assert!(base == feed.await.unwrap());
            assert!(painted == r.pixels(&target).await.unwrap());
            let mut eyes = Vec::new();
            for i in 0..2 {
                let mut vp = IDENTITY;
                vp[12] = if i == 0 { -0.3 } else { 0.3 };
                eyes.extend(vp);
                eyes.extend([48. * i as f32, 0., 48., 80.]);
            }
            r.draw_eyes(&view, &eyes).unwrap();
            let stereo = r.pixels(&target).await.unwrap();
            let sample = |x: usize| stereo[(40 * 96 + x) * 4];
            assert!(sample(16) > 30 && sample(80) > 30);
            assert_eq!(sample(32), 0);
            assert_eq!(sample(64), 0);
            eyes[18] = 100.;
            assert!(r.draw_eyes(&view, &eyes).is_err());
            r.draw(&view, IDENTITY, true);
            assert!(painted == r.pixels(&target).await.unwrap());
            r.grow(&[0, 3]).unwrap();
            r.highlight(&[0, 0xffff0000]).unwrap();
            r.resize(64, 64);
            let small = crate::texture(&device, format, 64, 64);
            r.draw(&small.create_view(&Default::default()), IDENTITY, true);
            let pixels = r.pixels(&small).await.unwrap();
            assert!(pixels.as_chunks::<4>().0.contains(&[0, 0, 255, 255]));
            // The last instance occupies a different picking page from the first.
            r.grow(&[3, 32]).unwrap();
            let pose = Instance {
                model: IDENTITY,
                color: [1.; 4],
            };
            r.update(&[35], bytemuck::cast_slice(&[pose])).unwrap();
            let cast = |r: &mut crate::Renderer, x| r.ray([x, 0., 2.], [0., 0., -1.]);
            assert_eq!(cast(&mut r, 0.).len(), 2);
            assert!(cast(&mut r, 3.).is_empty());
            let mut shifted = [Vertex::zeroed(); 3];
            for (vertex, pos) in
                shifted
                    .iter_mut()
                    .zip([[2.5, -0.5, 0.5], [3.5, -0.5, 0.5], [3., 0.5, 0.5]])
            {
                vertex.position = pos;
                vertex.normal = [0., 0., 1.];
            }
            r.deform(0, bytemuck::cast_slice(&shifted), [3., 0., 0.5, 1.])
                .unwrap();
            assert!(cast(&mut r, 0.).is_empty());
            assert_eq!(cast(&mut r, 3.).len(), 2);
            // Moving the rows carries the deformed mesh, for picking and drawing alike.
            assert!(r.translate_rows(&[999], &[[0.; 3]]).is_err());
            assert!(r.translate_rows(&[0], &[]).is_err());
            let rows: Vec<u32> = (0..r.scene.instances.len() as u32).collect();
            r.translate_rows(&rows, &vec![[-3., 0., 0.]; rows.len()]).unwrap();
            assert_eq!(cast(&mut r, 0.).len(), 2);
            assert!(cast(&mut r, 3.).is_empty());
            r.translate_rows(&rows, &vec![[0.; 3]; rows.len()]).unwrap();
            assert_eq!(cast(&mut r, 3.).len(), 2);
            let shell = [[-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0., 0.5, 0.5]];
            assert!(r.shells(&[0, 999], &shell).is_err());
            assert!(r.shells(&[0], &shell[..2]).is_err());
            assert!(r.shells(&[0], &[[f32::NAN; 3]; 3]).is_err());
            assert_eq!(cast(&mut r, 3.).len(), 2);
            let mut world = oip_contact::Factory::new(false);
            let surface = world
                .insert_parcel(oip_contact::Parcel {
                    pose: oip_contact::Pose::translation(3., 0., 0.),
                    velocity: oip_contact::Vector::ZERO,
                    spin: oip_contact::Vector::ZERO,
                    mass: 1.,
                    friction: 0.5,
                    layer: 1,
                    radius: 0.003,
                    vertices: shell.map(oip_contact::Vector::from_array).to_vec(),
                    triangles: vec![[0, 1, 2]],
                })
                .unwrap();
            r.shells(&[0], world.sample_frame().unwrap().parcels.vertices())
                .unwrap();
            assert_eq!(cast(&mut r, 3.).len(), 2);
            world.set_pose(surface, oip_contact::Pose::IDENTITY);
            r.shells(&[0], world.sample_frame().unwrap().parcels.vertices())
                .unwrap();
            assert!(cast(&mut r, 3.).is_empty());
            assert_eq!(cast(&mut r, 0.).len(), 2);
            let view = small.create_view(&Default::default());
            r.draw(&view, IDENTITY, true);
            let batch = r.pixels(&small).await.unwrap();
            for (v, pos) in shifted.iter_mut().zip(shell) {
                v.position = pos;
                v.tint = u32::MAX;
            }
            r.deform(0, bytemuck::cast_slice(&shifted), [0., 0., 0.5, 1.])
                .unwrap();
            r.draw(&view, IDENTITY, true);
            assert!(batch == r.pixels(&small).await.unwrap());
        }
    });
}

#[test]
fn film_requires_translucency_and_has_no_texture_layers() {
    let mut bytes = packet();
    let offset = bytes.len() - 12;
    let film = crate::scene::FILM;
    let mut accepts = |flags: u32, value: f32| {
        bytes[offset..offset + 4].copy_from_slice(&flags.to_le_bytes());
        bytes[offset + 4..offset + 8].copy_from_slice(&value.to_le_bytes());
        Upload::parse(&bytes).is_ok()
    };
    assert!(accepts(film | 128, 1.));
    assert!(accepts(film | 128, 0.));
    assert!(!accepts(film | 128, 0.5));
    assert!(!accepts(film, 1.));
    assert!(!accepts(film | 128 | 256, 1.));
}

#[test]
#[ignore = "requires a local GPU"]
fn stretch_wrap_pixels() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let bytes = packet();
        let mut upload = Upload::parse(&bytes).unwrap();
        let flags = crate::scene::FILM | 128;
        upload.scene.surfaces[0].flags = flags;
        upload.scene.instances[0].color = [0.9, 0.9, 1., 0.4];
        for (v, position) in upload.vertices.to_mut().iter_mut().zip([
            [-1., -0.5, 0.5],
            [1., -0.5, 0.5],
            [0., 0.5, 0.5],
        ]) {
            v.position = position;
            v.normal = [0., 0., 1.];
            v.light_uv = [position[0] * 0.5 + 0.5, 0.];
            v.uv = [v.light_uv[0], 1.];
        }
        let format = wgpu::TextureFormat::Bgra8Unorm;
        let mut r = crate::Renderer::configured(
            device.clone(),
            queue,
            format,
            upload,
            256,
            512,
            crate::Settings {
                shadow_size: 1024,
                reflections: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let target = crate::texture(&device, format, 256, 512);
        let view = target.create_view(&Default::default());
        let mut vp = IDENTITY;
        vp[5] = 2.;
        r.set_environment(1., 0);
        r.draw(&view, vp, true);
        let web = r.pixels(&target).await.unwrap();
        r.materials(&[0], &[0, 0, flags, 1_f32.to_bits()]).unwrap();
        r.draw(&view, vp, true);
        let sleeve = r.pixels(&target).await.unwrap();
        let red = |image: &[u8], y: usize| image[4 * (y * 256 + 128)];
        assert!(red(&web, 256) > 15);
        assert!(red(&sleeve, 508) > red(&web, 508));
        let rows = (125..360).map(|y| red(&sleeve, y)).collect::<Vec<_>>();
        assert!(rows.iter().max().unwrap() - rows.iter().min().unwrap() > 5);
    });
}

#[test]
#[ignore = "requires a local GPU"]
fn texture_pages_keep_their_own_layer_zero_and_one() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let bytes = packet();
        let triangle = |x: f32| {
            let mut packet = Upload::parse(&bytes).unwrap();
            for (v, position) in packet.vertices.to_mut().iter_mut().zip([
                [-0.4, -0.4, 0.5],
                [0.4, -0.4, 0.5],
                [0., 0.4, 0.5],
            ]) {
                v.position = position;
                v.normal = [0., 0., 1.];
            }
            packet.scene.instances[0].model[12] = x;
            packet.scene.surfaces[0].flags = 4;
            packet.scene.surfaces[0].albedo = 1;
            packet.scene.layers = 2;
            packet
        };
        let format = wgpu::TextureFormat::Bgra8Unorm;
        let mut r = crate::Renderer::configured(
            device.clone(),
            queue,
            format,
            Upload::parse(&bytes).unwrap(),
            80,
            64,
            crate::Settings {
                shadow_size: 1024,
                reflections: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let target = crate::texture(&device, format, 80, 64);
        let view = target.create_view(&Default::default());
        let white = [255; 4];
        r.texture_layer(1, 1, &[255, 0, 0, 255]).unwrap();
        r.texture_layer(1, 2, &white).unwrap();
        assert!(r.texture_layer(1, 257, &white).is_err());
        assert!(r.texture_layer(1, 512, &white).is_err());
        r.texture_layer(1, 256, &white).unwrap();
        assert!(r.geometry_pages(triangle(0.), true, &[1]).is_err());
        r.texture_layer(1, 257, &[0, 255, 0, 255]).unwrap();
        assert!(r.geometry_pages(triangle(0.), true, &[0, 1]).is_err());
        r.geometry(triangle(-0.5), true).unwrap();
        r.geometry_pages(triangle(0.5), false, &[1]).unwrap();
        assert!(r.materials(&[1], &[2, 0, 4, 0]).is_err());
        assert!(r.geometry_pages(triangle(0.), true, &[2]).is_err());
        r.draw(&view, IDENTITY, true);
        let pixels = r.pixels(&target).await.unwrap();
        let left = 4 * (32 * 80 + 20);
        let right = 4 * (32 * 80 + 60);
        assert!(pixels[left] > pixels[left + 1] + 50);
        assert!(pixels[right + 1] > pixels[right] + 50);

        // Replacing texels and rebinding a material can each turn a solid draw into a cutout.
        let hole = [255, 0, 0, 0];
        r.texture_layer(1, 1, &hole).unwrap();
        r.draw(&view, IDENTITY, true);
        let hidden = r.pixels(&target).await.unwrap();
        assert_ne!(&pixels[left..left + 4], &hidden[left..left + 4]);
        assert_eq!(&pixels[right..right + 4], &hidden[right..right + 4]);
        r.texture_layer(1, 1, &[255, 0, 0, 255]).unwrap();
        r.texture_layer(1, 2, &hole).unwrap();
        r.draw(&view, IDENTITY, true);
        assert!(pixels == r.pixels(&target).await.unwrap());
        r.materials(&[0], &[2, 0, 4, 0]).unwrap();
        r.draw(&view, IDENTITY, true);
        assert!(hidden == r.pixels(&target).await.unwrap());
        r.materials(&[0], &[1, 0, 4, 0]).unwrap();
        r.grow(&[0, 3]).unwrap();
        r.draw(&view, IDENTITY, true);
        assert!(pixels == r.pixels(&target).await.unwrap());
        r.geometry_pages(triangle(-0.5), true, &[1]).unwrap();
        r.draw(&view, IDENTITY, true);
        let pixels = r.pixels(&target).await.unwrap();
        assert!(pixels[left + 1] > pixels[left] + 50);
        assert_eq!(r.release_texture_pages(), 2);
        let before = r.texture_bytes();
        r.geometry(triangle(0.), true).unwrap();
        assert_eq!(r.release_texture_pages(), 1);
        assert!(r.texture_bytes() < before);
        assert!(r.geometry_pages(triangle(0.), false, &[1]).is_err());
        r.texture_layer(1, 256, &white).unwrap();
        r.texture_layer(1, 257, &white).unwrap();
        r.geometry_pages(triangle(0.), false, &[1]).unwrap();

        // A higher-resolution page has independent mip chains and the same
        // local layer ids. Adding it must preserve earlier draws.
        let green = [0, 255, 0, 255].repeat(5);
        assert!(r.texture_layer(0, 512, &[]).is_err());
        assert!(r.texture_layer(2, 512, &white).is_err());
        r.texture_layer(2, 512, &[255; 20]).unwrap();
        assert!(r.texture_layer(1, 513, &white).is_err());
        r.texture_layer(2, 513, &green).unwrap();
        r.geometry(triangle(-0.5), true).unwrap();
        r.geometry_pages(triangle(0.5), false, &[2]).unwrap();
        r.draw(&view, IDENTITY, true);
        let tiered = r.pixels(&target).await.unwrap();
        assert!(tiered[left] > tiered[left + 1] + 50);
        assert!(tiered[right + 1] > tiered[right] + 50);
    });
}

#[test]
#[ignore = "requires a local GPU"]
fn project_churn_keeps_pending_readbacks_and_releases_old_selection() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let bytes = packet();
        let shape = |x: f32| {
            let mut upload = Upload::parse(&bytes).unwrap();
            for (v, position) in upload.vertices.to_mut().iter_mut().zip([
                [-0.3, -0.4, 0.5],
                [0.3, -0.4, 0.5],
                [0., 0.4, 0.5],
            ]) {
                v.position = position;
                v.normal = [0., 0., 1.];
            }
            upload.scene.instances[0].model[12] = x;
            upload.scene.surfaces[0].flags = 4;
            upload
        };
        let format = wgpu::TextureFormat::Bgra8Unorm;
        let mut r = crate::Renderer::configured(
            device.clone(),
            queue,
            format,
            shape(-0.5),
            80,
            64,
            crate::Settings {
                shadow_size: 1024,
                reflections: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let target = crate::texture(&device, format, 80, 64);
        let view = target.create_view(&Default::default());
        let left = r.capture(IDENTITY, 80, 64).unwrap().await.unwrap();
        let thumbnail = r.preview(IDENTITY, 80, 64, &[0]).unwrap().await.unwrap();
        r.highlight(&[0, 0xff0000ff]).unwrap();
        r.draw(&view, IDENTITY, true);
        let outlined = r.pixels(&target).await.unwrap();
        assert!(left != outlined);
        let baseline = r.buffer_bytes();
        let pairs: Vec<u32> = (0..4096).flat_map(|i| [i, 0xff0000ff]).collect();
        for _ in 0..4 {
            // The submission may still refer to old buffers after several replacements.
            let pending = r.capture(IDENTITY, 80, 64).unwrap();
            let card = r.preview(IDENTITY, 80, 64, &[0]).unwrap();
            r.grow(&[0, 4095]).unwrap();
            r.highlight(&pairs).unwrap();
            r.draw(&view, IDENTITY, true);
            assert!(r.buffer_bytes() > baseline + 4095 * 80);
            assert!(outlined == r.pixels(&target).await.unwrap());
            r.geometry(shape(0.5), false).unwrap();
            let both = r.capture(IDENTITY, 80, 64).unwrap();
            let isolated = r.preview(IDENTITY, 80, 64, &[0]).unwrap();
            r.geometry(shape(-0.5), true).unwrap();
            assert!(r.highlight(&[4096, 0xff0000ff]).is_err());
            r.draw(&view, IDENTITY, true);
            assert!(left == r.pixels(&target).await.unwrap());
            assert!(left == pending.await.unwrap());
            assert!(thumbnail == card.await.unwrap());
            assert!(thumbnail == isolated.await.unwrap());
            let frame = both.await.unwrap();
            assert!(frame[4 * (32 * 80 + 20)] > 100 && frame[4 * (32 * 80 + 60)] > 100);
            assert_eq!(frame[4 * (32 * 80 + 40)], 0);
            assert!(r.buffer_bytes() <= baseline + 512);
            r.highlight(&[0, 0xff0000ff]).unwrap();
            r.draw(&view, IDENTITY, true);
            assert!(outlined == r.pixels(&target).await.unwrap());
        }
    });
}

#[test]
fn sample_coverage_tracks_zoom_shear_and_perspective() {
    let bytes = packet();
    let mut upload = Upload::parse(&bytes).unwrap();
    upload.vertices.to_mut()[0].position = [-1., 0., 0.];
    upload.vertices.to_mut()[1].position = [0., 1., 0.];
    upload.vertices.to_mut()[2].position = [0., 0., 1.];
    let mut index = crate::picking::Index::default();
    index.add(&upload);
    let mut scene = upload.scene;
    let mut pose = IDENTITY;
    pose[0] = 0.001;
    pose[5] = 0.001;
    pose[10] = 0.001;
    pose[14] = 0.5;
    scene.instances[0].model = pose;
    // Centred on a corner between four pixels.
    assert_eq!(scene.visible_counts(true), [1]);
    assert_eq!(scene.sample_counts(100, 100, &index, &[]), [0]);
    assert_eq!(scene.sample_counts(101, 101, &index, &[]), [1]);
    scene.camera[0] = 12.;
    scene.camera[5] = 12.;
    assert_eq!(scene.sample_counts(100, 100, &index, &[]), [1]);
    scene.camera = IDENTITY;
    pose[12] = -0.01;
    pose[13] = 0.01;
    scene.instances[0].model = pose;
    scene.samples = 4;
    assert_eq!(scene.sample_counts(100, 100, &index, &[]), [0]);
    for (a, b) in [(3., 1.), (7., 3.), (1., 5.), (5., 7.)] {
        pose[12] = a / 400.;
        pose[13] = -b / 400.;
        scene.instances[0].model = pose;
        assert_eq!(scene.sample_counts(100, 100, &index, &[]), [1]);
    }
    pose[12] = 0.;
    pose[4] = 0.02;
    scene.instances[0].model = pose;
    assert_eq!(scene.sample_counts(100, 100, &index, &[]), [1]);
    pose[4] = 0.;
    pose[10] = 1.;
    pose[13] = 0.;
    scene.instances[0].model = pose;
    scene.camera[11] = 1.;
    scene.camera[15] = 0.;
    assert_eq!(scene.sample_counts(100, 100, &index, &[]), [1]);
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn thin_mesh_at_view_edges_follows_shear_and_deformation() {
    pollster::block_on(async {
        let (_, device, queue) = crate::open_device(&wgpu::Instance::default(), None)
            .await
            .unwrap();
        let bytes = packet();
        let mut upload = Upload::parse(&bytes).unwrap();
        let vertices = upload.vertices.to_mut();
        vertices[0].position = [-0.04, -0.8, 0.];
        vertices[1].position = [0.04, -0.8, 0.];
        vertices[2].position = [0., 0.8, 0.];
        let mut wider = vertices.to_vec();
        for v in &mut wider {
            v.position[0] *= 4.;
        }
        let s = &mut upload.scene;
        s.instances = [-1.08, -1.01, 1.01, 1.08, 1.2]
            .map(|x| {
                let mut model = IDENTITY;
                model[12] = x;
                model[14] = 0.5;
                Instance {
                    model,
                    color: [1.; 4],
                }
            })
            .to_vec();
        // The last strip crosses the right edge at one end.
        s.instances[4].model[4] = 0.4;
        s.surfaces[0].flags = 4;
        s.surfaces.resize(5, s.surfaces[0]);
        s.draws[0].instance_count = 5;
        assert_eq!(s.visible_counts(true), [5]);
        let format = wgpu::TextureFormat::Bgra8Unorm;
        let target = crate::texture(&device, format, 128, 128);
        let view = target.create_view(&Default::default());
        let mut r = crate::Renderer::new(device, queue, format, upload, 128, 128)
            .await
            .unwrap();
        for expected in [3, 5] {
            if expected == 5 {
                r.deform(0, bytemuck::cast_slice(&wider), [0., 0., 0., 1.])
                    .unwrap();
            }
            r.draw(&view, IDENTITY, false);
            let all = r.pixels(&target).await.unwrap();
            for x in [0, 127] {
                assert!((0..128).any(|y| all[4 * (y * 128 + x)] > 15));
            }
            r.draw(&view, IDENTITY, true);
            assert!(all == r.pixels(&target).await.unwrap());
            let counts = r.stats().await.unwrap().counts;
            let visible = r.check_counts(&counts, true).unwrap();
            assert_eq!(visible, if crate::DIRECT { 5 } else { expected });
        }
    })
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn tiny_triangles_match_unculled_pixels() {
    pollster::block_on(async {
        let (_, device, queue) = crate::open_device(&wgpu::Instance::default(), None)
            .await
            .unwrap();
        let bytes = packet();
        let format = wgpu::TextureFormat::Bgra8Unorm;
        for (samples, fitted, thin) in [
            (1, false, false),
            (4, false, false),
            (1, true, false),
            (4, true, false),
            (1, true, true),
            (4, true, true),
        ] {
            let mut upload = Upload::parse(&bytes).unwrap();
            upload.scene.samples = samples;
            for (v, p) in upload.vertices.to_mut().iter_mut().zip([
                [-0.5, -0.5, 0.],
                [0.5, -0.5, 0.],
                [0., 0.5, 0.],
            ]) {
                v.position = p;
                // Stretch the same shape back to its original footprint in instance space.
                if thin {
                    v.position[0] *= 0.25;
                }
                v.normal = [0., 0., 1.];
            }
            upload.scene.surfaces[0].flags = 4;
            if fitted {
                upload.indices = Cow::Owned(upload.indices.repeat(48));
                upload.scene.draws[0].index_count = upload.indices.len() as u32;
            }
            let mut vertices = upload.vertices.to_vec();
            let mut instances = vec![];
            for i in 0..256 {
                let mut m = IDENTITY;
                m[0] = if thin { 0.008 } else { 0.002 };
                m[5] = 0.002;
                m[4] = 0.0005;
                if fitted {
                    // A large shear along the normal spreads the sphere across
                    // several pixels while the undeformed face stays small.
                    m[8] = 0.064;
                    m[9] = -0.052;
                }
                m[12] = ((i % 16) as f32 * 5. + (i % 8) as f32 / 8.) / 48. - 0.875;
                m[13] = 0.875 - ((i / 16) as f32 * 5. + ((i / 16) % 8) as f32 / 8.) / 48.;
                m[14] = 0.5;
                instances.push(Instance {
                    model: m,
                    color: [1.; 4],
                });
            }
            upload.scene.draws[0].instance_count = instances.len() as u32;
            upload
                .scene
                .surfaces
                .resize(instances.len(), upload.scene.surfaces[0]);
            upload.scene.instances = instances;
            let mut r = crate::Renderer::new(device.clone(), queue.clone(), format, upload, 96, 96)
                .await
                .unwrap();
            r.set_environment(1., 0);
            let target = crate::texture(&device, format, 96, 96);
            let view = target.create_view(&Default::default());
            r.draw(&view, IDENTITY, false);
            let all = r.pixels(&target).await.unwrap();
            let counts = r.stats().await.unwrap().counts;
            assert_eq!(r.check_counts(&counts, false).unwrap(), 256);
            r.draw(&view, IDENTITY, true);
            let culled = r.pixels(&target).await.unwrap();
            let counts = r.stats().await.unwrap().counts;
            let visible = r.check_counts(&counts, true).unwrap();
            if !crate::DIRECT {
                assert!(visible > 0 && visible < 256);
            }
            assert!(all.as_chunks::<4>().0.iter().any(|p| p[0] > 15));
            assert_eq!(all, culled);
            if fitted && !crate::DIRECT {
                for v in &mut vertices {
                    v.position[2] = 0.25;
                }
                r.deform(0, bytemuck::cast_slice(&vertices), [0., 0., 0., 1.])
                    .unwrap();
                let mut camera = IDENTITY;
                camera[3] = 0.07;
                r.draw(&view, camera, false);
                let all = r.pixels(&target).await.unwrap();
                r.draw(&view, camera, true);
                assert_eq!(all, r.pixels(&target).await.unwrap());
                let counts = r.stats().await.unwrap().counts;
                assert_eq!(r.check_counts(&counts, true).unwrap(), 256);
            }
        }
    })
}

#[cfg(not(target_arch = "wasm32"))]
fn contact_world(
    positions: &[[f32; 3]],
    rotations: &[[f32; 4]],
) -> (oip_contact::Factory, Vec<u32>) {
    use oip_contact::{Body, Factory, Geometry, Motion, Piece, Pose, Rotation, Vector};

    let mut factory = Factory::new(false);
    let ids: Vec<_> = positions
        .iter()
        .zip(rotations)
        .map(|(&p, &q)| {
            factory
                .insert(Body {
                    kind: Motion::Kinematic,
                    pose: Pose::from_parts(Vector::from_array(p), Rotation::from_array(q)),
                    mass: 0.,
                    layer: 1,
                    friction: 0.6,
                    restitution: 0.,
                    pieces: vec![Piece {
                        local: Pose::IDENTITY,
                        shape: Geometry::Box([0.05; 3]),
                        facet: 0,
                    }],
                })
                .unwrap()
        })
        .collect();
    factory.track(ids.iter().copied());
    (factory, ids)
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
fn native_draw_reads_joined_and_commanded_products_in_one_sample() {
    use oip_contact::{Pose, Rotation, Vector};
    let (mut factory, ids) = contact_world(&[[0.; 3], [2., 0., 0.]], &[[0., 0., 0., 1.]; 2]);
    factory.track([ids[0], ids[1], ids[0]].into_iter());
    let members = factory.attachments([0, 2].into_iter());
    members[0].p[0] = -1.;
    members[1].p[0] = 1.;
    let command = oip_motion::Supplied {
        row: 1,
        position: [7., 0., 0.],
        rotation: [0., 0., 0., 1.],
    };
    let mut plan = crate::body_poses::BodyPoses::default();
    let mut draws = [Instance {
        model: IDENTITY,
        color: [1.; 4],
    }; 3];
    let local = IDENTITY.map(f64::from);
    plan.bind(3, &[1, 2, 3], &[0, 1, 2], &[local; 3].concat())
        .unwrap();

    let sample = factory.sample_frame_with(&[command]).unwrap();
    plan.snapshot(&mut draws, sample.bodies).unwrap();
    assert_eq!(draws.map(|d| d.model[12]), [-1., 7., 1.]);
    factory.set_pose(
        ids[0],
        Pose::from_parts(Vector::X * 4., Rotation::from_xyzw(0., 1., 0., 0.)),
    );
    let next = factory.sample_frame_with(&[command]).unwrap();
    plan.snapshot(&mut draws, next.bodies).unwrap();
    assert_eq!(draws.map(|d| d.model[12]), [5., 7., 3.]);
    assert_eq!(plan.moved, [0, 2]);
    plan.snapshot(&mut draws, factory.sample_frame().unwrap().bodies)
        .unwrap();
    assert_eq!(draws.map(|d| d.model[12]), [5., 2., 3.]);
    assert_eq!(plan.translated, [1]);
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
fn native_draw_borrows_solver_rows_across_edits_and_skipped_steps() {
    use oip_contact::{Pose, Rotation, Vector};
    let (mut factory, ids) = contact_world(&[[0.; 3], [2., 0., 0.]], &[[0., 0., 0., 1.]; 2]);
    let mut plan = crate::body_poses::BodyPoses::default();
    let mut poses = [Instance {
        model: IDENTITY,
        color: [1.; 4],
    }; 3];
    let local = IDENTITY.map(f64::from);
    let mut offset = local;
    offset[12] = 0.25;
    plan.bind(3, &[1, 3], &[2, 1, 0], &[local, local, offset].concat())
        .unwrap();
    let first = factory.sample_frame().unwrap();
    assert_eq!(first.bodies.ids(), &ids);
    assert!(first.parcels.vertices().is_empty());
    plan.snapshot(&mut poses, first.bodies).unwrap();
    assert_eq!(poses[0].model[12], 2.25);

    for i in 1..=4 {
        factory.move_link(
            ids[1],
            Pose::from_parts(
                Vector::X * (2. + i as f32),
                Rotation::from_xyzw(0., 1., 0., 0.),
            ),
        );
        factory.step(1. / 120.);
    }
    let next = factory.sample_frame().unwrap();
    plan.snapshot(&mut poses, next.bodies).unwrap();
    assert_eq!(plan.moved, [1, 0]);
    assert_eq!(poses[0].model[12], 5.75);
    assert_eq!(poses[2].model, IDENTITY);
    let expected = poses;
    plan.snapshot(&mut poses, next.bodies).unwrap();
    assert!(plan.moved.is_empty() && plan.translated.is_empty());
    let mut other = factory.fork();
    plan.invalidate();
    other.track(ids.iter().copied().rev());
    assert!(
        plan.snapshot(&mut poses, other.sample_frame().unwrap().bodies)
            .is_err()
    );
    other.track(ids.iter().copied().take(1));
    assert!(
        plan.snapshot(&mut poses, other.sample_frame().unwrap().bodies)
            .is_err()
    );
    assert_eq!(poses, expected);

    poses[0].model = IDENTITY;
    plan.snapshot(&mut poses, factory.sample_frame().unwrap().bodies)
        .unwrap();
    assert_eq!(poses, expected);
    for x in [4., 5.] {
        factory.set_pose(ids[0], Pose::from_parts(Vector::X * x, Rotation::IDENTITY));
        factory.sample().unwrap();
    }
    plan.snapshot(&mut poses, factory.sample_frame().unwrap().bodies)
        .unwrap();
    assert!(plan.moved.is_empty());
    assert_eq!(plan.translated, [2]);
    assert_eq!(poses[2].model[12], 5.);
    let expected = poses;
    let mut branch = factory.fork();
    branch.set_pose(ids[0], Pose::from_parts(Vector::Y, Rotation::IDENTITY));
    branch.sample().unwrap();
    branch.set_pose(ids[1], Pose::IDENTITY);
    plan.snapshot(&mut poses, branch.sample_frame().unwrap().bodies)
        .unwrap();
    assert_eq!(poses[2].model[13], 1.);
    assert_eq!(poses[0].model[12], 0.25);
    plan.snapshot(&mut poses, factory.sample_frame().unwrap().bodies)
        .unwrap();
    assert_eq!(poses, expected);
    factory.remove(ids[0]);
    assert_eq!(factory.sample(), None);
}

#[test]
fn solved_link_rows_feed_sparse_meshes_without_changing_physical_poses() {
    use oip_motion::rig::{self, Link, Pose};
    let arm = Link {
        rest: rig::IDENTITY,
        axis: [0., 1., 0.],
        axis_length: -1.,
        value: 0.5,
        row: 0,
        parent: -1,
        target: -1,
        flags: 0,
        up: [0., 1., 0.],
    };
    let cup = Link {
        row: 1,
        parent: 0,
        value: -0.25,
        ..arm
    };
    let mut poses = [rig::IDENTITY; 2];
    let root = Pose {
        p: [0., 2., 1.],
        ..rig::IDENTITY
    };
    rig::solve(&[arm, cup], &mut poses, &mut [], 1., 0., Some(root));

    let mut meshes = [Instance {
        model: IDENTITY,
        color: [1.; 4],
    }; 3];
    let mut plan = crate::body_poses::BodyPoses::default();
    plan.bind(3, &[1, 2, 3], &[2, 0, 1], &[1.; 9]).unwrap();
    plan.links(&mut meshes, &[0, 2], &poses, &[[1., 2., 0.5, -0.125]])
        .unwrap();
    assert_eq!(&meshes[2].model[12..15], &[0., 2.5, 1.]);
    assert_eq!(meshes[0].model, IDENTITY);
    assert_eq!(&meshes[1].model[12..15], &[0., 2.125, 1.]);
    assert_eq!(poses[1].p, [0., 2.25, 1.]);
    plan.links(&mut meshes, &[0, 2], &poses, &[]).unwrap();
    assert_eq!(&meshes[1].model[12..15], &[0., 2.25, 1.]);
}

#[test]
fn motion_columns_follow_attachments_and_validate_batches_atomically() {
    use oip_motion::Columns;
    let mut plan = crate::body_poses::BodyPoses::default();
    let mut poses = vec![
        Instance {
            model: IDENTITY,
            color: [0.25, 0.5, 1., 0.]
        };
        4
    ];
    let local = IDENTITY.map(f64::from);
    let mut offset = local;
    offset[0] = 2.;
    offset[12] = 0.5;
    let locals = [local, offset, local].concat();
    plan.bind(4, &[2, 2, 3], &[2, 0, 3], &locals).unwrap();
    let before = poses.clone();
    assert!(plan.bind(4, &[2, 2, 3], &[2, 2, 3], &locals).is_err());
    assert!(plan.bind(4, &[3, 2, 3], &[2, 0, 3], &locals).is_err());
    let p = [[1., 2., 3.], [9., 8., 7.]];
    let q = [[0., 1., 0., 0.], [0., 0., 0., 1.]];
    let updates = Columns {
        positions: &p,
        rotations: &q,
    };
    for rows in [&[0, 3], &[1, 0], &[2, 2]] {
        assert!(plan.apply(&mut poses, rows, updates).is_err());
    }
    assert!(
        plan.apply(
            &mut poses,
            &[0, 2],
            Columns {
                positions: &p,
                rotations: &[]
            }
        )
        .is_err()
    );
    assert!(
        plan.apply(
            &mut poses,
            &[0, 2],
            Columns {
                positions: &p,
                rotations: &[q[0], [f32::NAN; 4]]
            }
        )
        .is_err()
    );
    assert_eq!(poses, before);
    plan.apply(&mut poses, &[0, 2], updates).unwrap();
    assert_eq!(poses[0].model[0], -2.);
    assert_eq!(&poses[0].model[12..15], &[0.5, 2., 3.]);
    assert_eq!(poses[1], before[1]);
    assert_eq!(&poses[2].model[12..15], &p[0]);
    assert_eq!(&poses[3].model[12..15], &p[1]);
    assert_eq!(plan.moved, [2, 0]);
    assert_eq!(plan.translated, [3]);
    assert!(poses.iter().all(|p| p.color == before[0].color));
    let link = oip_motion::rig::Pose {
        p: [1., 2., 3.],
        q: [0., 1., 0., 0.],
    };
    let same = poses.clone();
    plan.links(&mut poses, &[0], &[link], &[]).unwrap();
    assert_eq!(poses, same);
    assert!(plan.translated.is_empty() && plan.moved.is_empty());
    let mut shifted = link;
    shifted.p[1] = 5.;
    plan.links(&mut poses, &[0], &[shifted], &[]).unwrap();
    assert_eq!(plan.translated, [2, 0]);
    assert_eq!(&poses[0].model[12..15], &[0.5, 5., 3.]);
    plan.links(&mut poses, &[0], &[shifted], &[[0., 2., 0., 0.]])
        .unwrap();
    assert_eq!(poses[0].model[0], -4.);
    assert_eq!(&poses[0].model[12..15], &[0., 5., 3.]);
    plan.links(&mut poses, &[0], &[shifted], &[[0., 2., 0.25, -0.5]])
        .unwrap();
    assert_eq!(poses[2].model[5], 1.5);
    assert_eq!(&poses[2].model[12..15], &[1., 4.75, 3.]);
    assert_eq!(&poses[0].model[12..15], &[0., 4.75, 3.]);
    let before = poses.clone();
    for invalid in [-1., 0., 0.5, 2., f64::NAN] {
        let visual = [[0., 1., 0., 0.], [invalid, 2., 0., 0.]];
        assert!(
            plan.links(&mut poses, &[0, 2], &[link, shifted], &visual)
                .is_err()
        );
        assert_eq!(poses, before);
    }
    shifted.p[2] = f64::INFINITY;
    assert!(
        plan.links(&mut poses, &[0, 2], &[link, shifted], &[])
            .is_err()
    );
    assert_eq!(poses, before);
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn compact_motion_pixels_match_full_rows_including_paint() {
    pollster::block_on(async {
        let (_, device, queue) = crate::open_device(&wgpu::Instance::default(), None)
            .await
            .unwrap();
        let bytes = packet();
        let mut upload = Upload::parse(&bytes).unwrap();
        for (v, p) in upload.vertices.to_mut().iter_mut().zip([
            [-0.09, -0.09, 0.5],
            [0.09, -0.09, 0.5],
            [0., 0.09, 0.5],
        ]) {
            v.position = p;
            v.normal = [0., 0., 1.];
        }
        let format = wgpu::TextureFormat::Bgra8Unorm;
        let mut r = crate::Renderer::configured(
            device.clone(),
            queue,
            format,
            upload,
            160,
            128,
            crate::Settings {
                shadow_size: 1024,
                reflections: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let target = crate::texture(&device, format, 160, 128);
        let view = target.create_view(&Default::default());
        r.grow(&[0, 47]).unwrap();
        let ids: Vec<_> = (0..48).collect();
        let ends: Vec<_> = (1..=48).collect();
        let locals = IDENTITY.map(f64::from).repeat(ids.len());
        r.bind_motion(false, &ends, &ids, &locals).unwrap();
        let mut poses = vec![
            Instance {
                model: IDENTITY,
                color: [1.; 4]
            };
            ids.len()
        ];
        r.update(&ids, bytemuck::cast_slice(&poses)).unwrap();
        r.draw(&view, IDENTITY, true);
        let before = r.pixels(&target).await.unwrap();
        let positions: Vec<_> = ids
            .iter()
            .map(|&i| {
                [
                    -0.87 + 0.25 * (i % 8) as f32,
                    -0.8 + 0.3 * (i / 8) as f32,
                    0.,
                ]
            })
            .collect();
        r.body_poses(
            &[],
            oip_motion::Columns {
                positions: &positions,
                rotations: &[],
            },
        )
        .unwrap();
        for (p, xyz) in poses.iter_mut().zip(&positions) {
            p.model[12..15].copy_from_slice(xyz);
        }
        poses[17].color = [0., 1., 0., 1.];
        r.update(&[17], bytemuck::cast_slice(&poses[17..18]))
            .unwrap();
        r.draw(&view, IDENTITY, true);
        let compact = r.pixels(&target).await.unwrap();
        assert_ne!(compact, before);
        r.update(&ids, bytemuck::cast_slice(&poses)).unwrap();
        r.draw(&view, IDENTITY, true);
        assert_eq!(compact, r.pixels(&target).await.unwrap());
        let rotations: Vec<_> = (0..ids.len())
            .map(|i| match i / 16 {
                0 => [0., 0., 1., 0.],
                1 => [0., 0., 0., 1.],
                _ => [0., 0., 0.6, 0.8],
            })
            .collect();
        let offset: Vec<_> = positions
            .iter()
            .map(|[x, y, z]| [*x + 0.02, *y, *z])
            .collect();
        r.body_poses(
            &[],
            oip_motion::Columns {
                positions: &offset,
                rotations: &rotations,
            },
        )
        .unwrap();
        let mut expected = r.scene.instances.clone();
        expected[3].color = [1., 0., 0., 1.];
        expected[16].color = [0., 0., 1., 1.];
        for i in [3u32, 16] {
            r.update(
                &[i],
                bytemuck::cast_slice(&expected[i as usize..=i as usize]),
            )
            .unwrap();
        }
        r.draw(&view, IDENTITY, true);
        let rotated = r.pixels(&target).await.unwrap();
        assert_ne!(rotated, compact);
        r.update(&ids, bytemuck::cast_slice(&expected)).unwrap();
        r.draw(&view, IDENTITY, true);
        assert_eq!(rotated, r.pixels(&target).await.unwrap());

        let (mut world, _) = contact_world(&offset, &rotations);
        let frame = world.sample_frame().unwrap();
        for p in &mut expected {
            p.model = IDENTITY;
        }
        r.update(&ids, bytemuck::cast_slice(&expected)).unwrap();
        r.draw(&view, IDENTITY, true);
        assert_ne!(rotated, r.pixels(&target).await.unwrap());
        r.body_snapshot(frame.bodies).unwrap();
        r.draw(&view, IDENTITY, true);
        assert_eq!(rotated, r.pixels(&target).await.unwrap());
        r.grow(&[0, 1]).unwrap();
        assert!(
            r.body_poses(
                &[],
                oip_motion::Columns {
                    positions: &positions,
                    rotations: &[]
                }
            )
            .is_err()
        );
    })
}

// Concentric disks with sloped rims, joined by a shaft. The two ends
// have opposite triangle orders.
fn profiled_shaft() -> (Vec<Vertex>, Vec<u32>) {
    const N: u32 = 24;
    let mut vertices = Vec::new();
    let mut indices = Vec::new();
    let sections = [
        (-1., 0.),
        (-1., 0.022),
        (-0.994, 0.035),
        (-0.99, 0.047),
        (-0.996, 0.061),
        (0.996, 0.061),
        (0.99, 0.047),
        (0.994, 0.035),
        (1., 0.022),
        (1., 0.),
    ];
    for (k, (x, r)) in sections.into_iter().enumerate() {
        let start = vertices.len() as u32;
        for i in 0..N {
            let (s, c) = (i as f32 * std::f32::consts::TAU / N as f32).sin_cos();
            vertices.push(Vertex {
                position: [x, r * s, r * c],
                normal: [0., 0., 1.],
                ..Vertex::zeroed()
            });
            if k == 0 {
                continue;
            }
            let a = start + i;
            let b = start + (i + 1) % N;
            if k > 1 {
                indices.extend([a - N, b - N, a]);
            }
            if r != 0. {
                indices.extend([a, b - N, b]);
            }
        }
    }
    (vertices, indices)
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn detailed_ends_match_all_samples_through_shear_growth_and_deformation() {
    pollster::block_on(async {
        let (_, device, queue) = crate::open_device(&wgpu::Instance::default(), None)
            .await
            .unwrap();
        let bytes = packet();
        let format = wgpu::TextureFormat::Bgra8Unorm;
        let target = crate::texture(&device, format, 192, 128);
        let view = target.create_view(&Default::default());
        for (samples, radial) in [(1, false), (4, false), (1, true), (4, true)] {
            let mut upload = Upload::parse(&bytes).unwrap();
            let mut vertices: Vec<_> = [
                [-1., -0.055, 0.],
                [-0.90, -0.055, 0.],
                [-0.96, 0.055, -0.02],
                [-0.9, -0.03, 0.],
                [0.90, 0., 0.],
                [-0.9, 0.03, 0.],
                [0.9, 0., 0.],
                [1., -0.06, 0.],
                [1., 0.06, 0.02],
            ]
            .into_iter()
            .map(|position| Vertex {
                position,
                normal: [0., 0., 1.],
                ..Vertex::zeroed()
            })
            .collect();
            let mut indices = [0, 1, 2].repeat(64);
            indices.extend([3, 4, 5]);
            indices.extend([6, 7, 8].repeat(64));
            if radial {
                (vertices, indices) = profiled_shaft();
            }
            let triangles = indices.len() as u64 / 3;
            upload.vertices = Cow::Owned(vertices.clone());
            let d = &mut upload.scene.draws[0];
            d.index_count = indices.len() as u32;
            upload.indices = Cow::Owned(indices);
            d.sphere[3] = 1.1;
            d.instance_count = 192;
            upload.scene.samples = samples;
            upload.scene.surfaces = vec![
                Surface {
                    flags: 4,
                    ..Surface::zeroed()
                };
                192
            ];
            upload.scene.instances = (0..192)
                .map(|i| {
                    let mut m = IDENTITY;
                    let phase = (i as f32 * 1.567).sin();
                    m[0] = 0.038;
                    m[1] = phase * 0.047;
                    m[4] = -0.01 * phase;
                    m[5] = 0.064;
                    if radial {
                        m[8] = phase * 0.072;
                        m[9] = (i % 13) as f32 * 0.004;
                        m[10] = 0.08;
                        m[2] = -0.21;
                    }
                    m[12] = ((i % 16) as f32 * 11. + (i % 8) as f32 / 8.) / 96. - 0.875;
                    m[13] = 0.875 - ((i / 16) as f32 * 10. + ((i / 16) % 8) as f32 / 8.) / 64.;
                    m[14] = 0.5;
                    Instance {
                        model: m,
                        color: [1.; 4],
                    }
                })
                .collect();
            let mut r =
                crate::Renderer::new(device.clone(), queue.clone(), format, upload, 192, 128)
                    .await
                    .unwrap();
            r.set_environment(1., 0);
            for step in 0..3 {
                let mut camera = IDENTITY;
                if step == 1 {
                    camera[3] = 0.07;
                    camera[7] = -0.05;
                    r.grow(&[191, 7]).unwrap();
                }
                if step == 2 {
                    for v in &mut vertices[..3] {
                        v.position[0] += 0.75;
                        v.position[1] += 0.62;
                    }
                    r.deform(0, bytemuck::cast_slice(&vertices), [0., 0., 0., 1.1])
                        .unwrap();
                }
                r.draw(&view, camera, false);
                let all = r.pixels(&target).await.unwrap();
                let full = r.stats().await.unwrap();
                r.draw(&view, camera, true);
                let culled = r.pixels(&target).await.unwrap();
                let reduced = r.stats().await.unwrap();
                assert_eq!(r.check_counts(&full.counts, false).unwrap(), 192);
                assert_eq!(full.triangles, 192 * triangles);
                // A thin shaft can miss every sample. Check the ends against
                // the full mesh for just the rows that reach the screen.
                let visible = r.check_counts(&reduced.counts, true).unwrap();
                let unsplit = u64::from(visible) * triangles;
                if !crate::DIRECT && step < 2 {
                    assert!(reduced.triangles < unsplit);
                } else {
                    assert_eq!(reduced.triangles, unsplit);
                }
                assert!(all.as_chunks::<4>().0.iter().any(|p| p[0] > 15));
                assert!(
                    all == culled,
                    "samples {samples}, radial {radial}, step {step}"
                );
            }
        }
    })
}

#[test]
fn translated_offsets_round_once_and_reject_partial_refreshes() {
    use crate::body_poses::BodyPoses;
    use oip_motion::Columns;
    let mut offset = IDENTITY.map(f64::from);
    offset[12] = 0.234567892;
    let mut poses = [Instance {
        model: IDENTITY,
        color: [0.3, 0.4, 0.5, 0.6],
    }; 2];
    let mut plan = BodyPoses::default();
    plan.bind(2, &[1, 2], &[1, 0], &[offset, offset].concat())
        .unwrap();
    let q = [0., 1., 0., 0.];
    let p = [-0.2345679, 4., 5.];
    plan.apply(
        &mut poses,
        &[],
        Columns {
            positions: &[[0.; 3]; 2],
            rotations: &[q; 2],
        },
    )
    .unwrap();
    let before = poses;
    let turn = [0., 0., 0., 1.];
    assert!(
        plan.apply(
            &mut poses,
            &[],
            Columns {
                positions: &[p; 2],
                rotations: &[turn, [f32::NAN; 4]]
            }
        )
        .is_err()
    );
    assert_eq!(poses, before);
    plan.apply(
        &mut poses,
        &[1],
        Columns {
            positions: &[p],
            rotations: &[turn],
        },
    )
    .unwrap();
    plan.apply(
        &mut poses,
        &[],
        Columns {
            positions: &[p; 2],
            rotations: &[],
        },
    )
    .unwrap();
    assert_eq!(plan.translated, [1]);
    let translated = poses;
    plan.apply(
        &mut poses,
        &[],
        Columns {
            positions: &[p; 2],
            rotations: &[q, turn],
        },
    )
    .unwrap();
    assert_eq!(poses, translated);
    assert!(plan.moved.is_empty() && plan.translated.is_empty());
    assert_ne!(poses[0].model[12], 0.);
    assert_eq!(poses[0].model[12], (f64::from(p[0]) + offset[12]) as f32);
    plan.bind(2, &[1, 2], &[0, 1], &[offset, offset].concat())
        .unwrap();
    assert!(
        plan.apply(
            &mut poses,
            &[0],
            Columns {
                positions: &[p],
                rotations: &[]
            }
        )
        .is_err()
    );
}

#[test]
fn scale_bindings_match_general_affine_composition() {
    use crate::body_poses::BodyPoses;
    use oip_motion::Columns;
    let mut compact = BodyPoses::default();
    let mut general = BodyPoses::default();
    let scale = [-2., 1.5, 0.25];
    let mut m = IDENTITY.map(f64::from);
    for i in 0..3 {
        m[i * 5] = scale[i];
    }
    let mut other = m;
    other[2] = 0.75;
    compact.bind(2, &[1], &[0], &scale).unwrap();
    assert!(compact.bind(2, &[1], &[0], &[0.; 2]).is_err());
    assert!(compact.bind(2, &[1], &[0], &[f64::NAN; 3]).is_err());
    general
        .bind(2, &[2], &[0, 1], &[m, other].concat())
        .unwrap();
    let mut a = [Instance {
        model: IDENTITY,
        color: [0.; 4],
    }; 2];
    let mut b = a;
    let q = [0.13, 0.27, -0.2, 0.93];
    let columns = Columns {
        positions: &[[1.1, -2.3, 4.5]],
        rotations: &[q],
    };
    compact.apply(&mut a, &[], columns).unwrap();
    general.apply(&mut b, &[], columns).unwrap();
    assert_eq!(a[0], b[0]);
    assert_ne!(a[0], b[1]);
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
#[ignore = "needs a GPU adapter"]
fn thin_decals_stay_in_front_of_distant_panels() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let bytes = packet();
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let target = crate::texture(&device, format, 64, 64);
        let view = target.create_view(&Default::default());
        // Draw the decal first. With insufficient precision the panel
        // overwrites all or part of the decal in a depth tie.
        for samples in [1, 4] {
            let mut upload = Upload::parse(&bytes).unwrap();
            upload.scene.samples = samples;
            for (v, p) in upload.vertices.to_mut().iter_mut().zip([
                [-1., -1., -0.3],
                [1., -1., 0.3],
                [0., 1., 0.],
            ]) {
                v.position = p;
                v.normal = [0., 0., 1.];
            }
            upload.scene.surfaces[0].flags = 4;
            upload.scene.surfaces.push(upload.scene.surfaces[0]);
            upload.scene.draws[0].sphere[3] = 2.;
            upload.scene.draws.push(Draw {
                first_instance: 1,
                ..upload.scene.draws[0]
            });
            let mut panel = Instance {
                model: IDENTITY,
                color: [0., 0., 1., 1.],
            };
            panel.model[14] = -48.;
            let mut label = panel;
            label.color = [1., 0., 0., 1.];
            upload.scene.instances = vec![label, panel];
            let mut r = crate::Renderer::configured(
                device.clone(),
                queue.clone(),
                format,
                upload,
                64,
                64,
                crate::Settings {
                    shadow_size: 64,
                    reflections: false,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            for near in [0.1f32, 0.001] {
                let z = near / (2000. - near);
                let vp = [
                    48.,
                    0.,
                    0.,
                    0.,
                    0.,
                    48.,
                    0.,
                    0.,
                    0.,
                    0.,
                    z,
                    -1.,
                    0.,
                    0.,
                    2000. * z,
                    0.,
                ];
                for offset in [0.0006, -0.0006] {
                    label.model[14] = panel.model[14] + offset;
                    r.update(&[0], bytemuck::cast_slice(&[label])).unwrap();
                    r.draw(&view, vp, true);
                    let pixels = r.pixels(&target).await.unwrap();
                    for y in 26..38 {
                        for x in 26..38 {
                            let p = 4 * (y * 64 + x);
                            let red = i32::from(pixels[p]) - i32::from(pixels[p + 2]);
                            assert!(
                                if offset > 0. { red > 80 } else { red < -80 },
                                "samples={samples} near={near} offset={offset} at {x},{y}: {red}"
                            );
                        }
                    }
                }
            }
        }
    });
}

#[test]
#[cfg(all(not(target_arch = "wasm32"), not(feature = "webgl")))]
#[ignore = "needs a GPU adapter"]
fn moving_casters_preserve_stationary_shadows() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();
        let bytes = packet();
        let mut upload = Upload::parse(&bytes).unwrap();
        for (v, position) in upload.vertices.to_mut().iter_mut().zip([
            [-0.28, -0.4, 0.4],
            [0.28, -0.4, 0.4],
            [0., 0.4, 0.4],
        ]) {
            v.position = position;
            v.normal = [0., 0., 1.];
        }
        // Offset the light so the receiver is visible behind the casting triangle.
        let mut light = IDENTITY;
        light[8] = -1.;
        let mut caster = upload.scene.instances[0];
        caster.model[12] = -0.28;
        caster.model[14] = -0.1;
        let mut receiver = caster;
        receiver.model[12] = 0.12;
        receiver.model[14] = 0.3;
        let mut item = caster;
        item.model[12] = 0.75;
        const N: u32 = 4096;
        const COUNT: u32 = 3 * 1024;
        upload.indices = upload.indices.repeat((COUNT / 3 + 2) as usize).into();
        let scene = &mut upload.scene;
        scene.shadow = Some(light);
        scene.draws[0].index_count = COUNT;
        scene.draws[0].instance_count = N;
        scene.instances[0] = caster;
        let mut hidden = caster;
        hidden.color[3] = 0.;
        // The rest of the batch casts outside the light volume.
        let mut distant = caster;
        distant.model[12] = 4.;
        scene.instances.resize(N as usize, distant);
        scene.surfaces.resize(N as usize, Surface::zeroed());
        for surface in &mut scene.surfaces {
            surface.flags = 8;
        }
        for (i, pose, flags) in [(0, item, 8), (1, receiver, 16)] {
            scene.draws.push(Draw {
                first_index: COUNT + 3 * i,
                index_count: 3,
                first_instance: N + i,
                instance_count: 1,
                sphere: [0., 0., 0., 1.],
            });
            scene.instances.push(pose);
            scene.surfaces.push(Surface {
                flags,
                ..Surface::zeroed()
            });
        }
        let format = wgpu::TextureFormat::Bgra8Unorm;
        let mut r = crate::Renderer::configured(
            device.clone(),
            queue,
            format,
            upload,
            96,
            80,
            crate::Settings {
                shadow_size: 128,
                reflections: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let target = crate::texture(&device, format, 96, 80);
        let view = target.create_view(&Default::default());
        let first = r.texture_bytes();
        r.draw(&view, IDENTITY, true);
        let reference = r.pixels(&target).await.unwrap();
        assert_eq!(r.texture_bytes(), first);
        let move_item = |r: &mut crate::Renderer, x: f32| {
            let mut next = item;
            next.model[12] = x;
            r.update(&[N], bytemuck::cast_slice(&[next])).unwrap();
            r.draw(&view, IDENTITY, true);
        };
        move_item(&mut r, 0.84);
        assert_eq!(r.texture_bytes(), first + 128 * 128 * 4);
        move_item(&mut r, 0.75);
        assert!(reference == r.pixels(&target).await.unwrap());
        let center = 4 * (40 * 96 + 54);
        r.update(&[0], bytemuck::cast_slice(&[hidden])).unwrap();
        r.draw(&view, IDENTITY, true);
        let unshaded = r.pixels(&target).await.unwrap();
        assert!(
            unshaded[center] > reference[center],
            "receiver stayed at {} after hiding the caster, started at {}",
            unshaded[center],
            reference[center]
        );
        move_item(&mut r, 0.84);
        move_item(&mut r, 0.75);
        assert!(unshaded == r.pixels(&target).await.unwrap());
        r.update(&[0], bytemuck::cast_slice(&[caster])).unwrap();
        r.draw(&view, IDENTITY, true);
        assert!(reference == r.pixels(&target).await.unwrap());
        move_item(&mut r, 0.84);
        move_item(&mut r, 0.75);
        r.sunlight(IDENTITY).unwrap();
        r.draw(&view, IDENTITY, true);
        assert_eq!(unshaded[center], r.pixels(&target).await.unwrap()[center]);
        r.sunlight(light).unwrap();
        r.draw(&view, IDENTITY, true);
        assert!(reference == r.pixels(&target).await.unwrap());
    });
}

#[test]
fn shadow_storage_requires_populated_batches_and_small_maps() {
    let mut scene = Upload::parse(&packet()).unwrap().scene;
    const ROWS: u32 = 4096;
    scene.shadow = Some(IDENTITY);
    scene.draws[0].instance_count = ROWS;
    scene.draws[0].index_count = 3 * 1024;
    let instance = scene.instances[0];
    scene.instances.resize(ROWS as usize, instance);
    scene.surfaces.resize(ROWS as usize, Surface::zeroed());
    let eligible = crate::shadows::eligible;
    assert!(!eligible(&scene, 2048));
    for surface in &mut scene.surfaces {
        surface.flags = 8;
    }
    assert_eq!(eligible(&scene, 2048), !crate::DIRECT);
    assert!(!eligible(&scene, 4096));
    assert!(!eligible(&scene, 8192));
    for instance in &mut scene.instances[1..] {
        instance.color[3] = 0.;
    }
    assert!(!eligible(&scene, 2048));
}

#[test]
#[ignore = "needs a GPU adapter"]
fn depth_capture_measures_view_axis_millimetres_and_skips_cues() {
    pollster::block_on(async {
        let gpu = wgpu::Instance::default();
        let (_, device, queue) = crate::open_device(&gpu, None).await.unwrap();

        // Build an overhead reversed-Z perspective matrix matching engine/scene-mesh/src/camera.rs:
        // eye at (0, 2, 0), looking straight down (-Y), up = (0, 0, -1), right = (1, 0, 0).
        let perspective_down = |eye_y: f32, fov_deg: f32, width: u32, height: u32, near: f32, far: f32| -> [f32; 16] {
            let tan = (fov_deg * std::f32::consts::PI / 360.0).tan();
            let aspect = width as f32 / height as f32;
            let depth = near / (far - near);
            // view maps (x, y, z) -> (x, -z, y - eye_y), so -view.z = eye_y - y (distance down).
            // proj * view (column-major):
            [
                1.0 / (tan * aspect), 0.0, 0.0, 0.0,
                0.0, 0.0, depth, -1.0,
                0.0, -1.0 / tan, 0.0, 0.0,
                0.0, 0.0, depth * (far - eye_y), eye_y,
            ]
        };

        // Unit horizontal quad in XZ plane (y = 0, facing +Y = CCW when viewed from +Y).
        let quad = [
            Vertex { position: [-0.5, 0.0, -0.5], normal: [0.0, 1.0, 0.0], uv: [0.0, 0.0], light_uv: [0.0, 0.0], tint: u32::MAX },
            Vertex { position: [-0.5, 0.0, 0.5], normal: [0.0, 1.0, 0.0], uv: [0.0, 1.0], light_uv: [0.0, 0.0], tint: u32::MAX },
            Vertex { position: [0.5, 0.0, 0.5], normal: [0.0, 1.0, 0.0], uv: [1.0, 1.0], light_uv: [0.0, 0.0], tint: u32::MAX },
            Vertex { position: [0.5, 0.0, -0.5], normal: [0.0, 1.0, 0.0], uv: [1.0, 0.0], light_uv: [0.0, 0.0], tint: u32::MAX },
        ];
        let bytes = packet();
        let mut upload = Upload::parse(&bytes).unwrap();
        upload.vertices = Cow::Owned(quad.to_vec());
        upload.indices = Cow::Owned(vec![0, 1, 2, 0, 2, 3]);
        // 2x2 mip pyramid (16 + 4 bytes/layer): layer 0 solid white, layer 1 alpha 0 on left and 255 on right.
        upload.resolution = 2;
        upload.scene.dimension = 2;
        upload.scene.layers = 2;
        let texels = [
            255u8, 255, 255, 255, 255, 255, 255, 255,
            255, 255, 255, 255, 255, 255, 255, 255,
            255, 255, 255, 255,
            255, 255, 255, 0,   255, 255, 255, 255,
            255, 255, 255, 0,   255, 255, 255, 255,
            255, 255, 255, 128,
        ];
        upload.texels = &texels;

        let placed = |x: f32, y: f32, sx: f32, sz: f32, alpha: f32| Instance {
            model: [
                sx, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, sz, 0.0,
                x, y, 0.0, 1.0,
            ],
            color: [1.0, 1.0, 1.0, alpha],
        };
        let scene = &mut upload.scene;
        scene.draws = (0..5)
            .map(|i| Draw {
                first_index: 0,
                index_count: 6,
                first_instance: i,
                instance_count: 1,
                sphere: [0.0, 0.0, 0.0, 1.0],
            })
            .collect();
        // 0: opaque belt at y = 0.0 (2000 mm from camera at y = 2.0), narrower than full FOV so edges miss.
        // 1: opaque box top at y = 1.2 (800 mm), centred.
        // 2: translucent cue (flags = 128) at y = 1.6 (400 mm), must be ignored by depth camera.
        // 3: editor indicator (flags = 512 | 4 | 128) at y = 1.8 (200 mm), must be ignored.
        // 4: alpha-masked cutout (layer 1) at y = 1.5 (500 mm) covering x in [0.14, 0.34] (left transparent, right opaque).
        scene.instances = vec![
            placed(0.0, 0.0, 2.0, 2.0, 1.0),
            placed(0.0, 1.2, 0.4, 0.4, 1.0),
            placed(0.0, 1.6, 0.6, 0.6, 0.4),
            placed(0.0, 1.8, 0.6, 0.6, 1.0),
            placed(0.24, 1.5, 0.2, 0.4, 1.0),
        ];
        scene.surfaces = vec![
            Surface { flags: 32, ..Surface::zeroed() },
            Surface { flags: 32, ..Surface::zeroed() },
            Surface { flags: 128, ..Surface::zeroed() },
            Surface { flags: 512 | 4 | 128, ..Surface::zeroed() },
            Surface { albedo: 1, flags: 0, ..Surface::zeroed() },
        ];

        let format = wgpu::TextureFormat::Bgra8Unorm;
        let mut r = crate::Renderer::new(device, queue, format, upload, 64, 64)
            .await
            .unwrap();

        assert!(r.capture_depth(IDENTITY, 0, 64, 50.0, 0.0, 1).is_err());
        assert!(r.capture_depth(IDENTITY, 64, 64, 0.0, 0.0, 1).is_err());
        assert!(r.capture_depth(IDENTITY, 64, 64, 50.0, 0.2, 1).is_err());

        let (w, h) = (80u32, 60u32);
        let vp = perspective_down(2.0, 60.0, w, h, 0.05, 50.0);
        let before = r.texture_bytes();
        let frame = r.capture_depth(vp, w, h, 50.0, 0.0, 1).unwrap().await.unwrap();
        assert_eq!(frame.len(), (w * h) as usize);
        assert_eq!(r.texture_bytes(), before + u64::from(w) * u64::from(h) * 8);
        let at = |buf: &[u16], x: u32, y: u32| buf[(y * w + x) as usize];

        // Centre pixel hits the box top at 800 mm (cues and indicators at 400 / 200 mm skipped).
        assert_eq!(at(&frame, 40, 30), 800);
        // Left of box (x = 18 -> world x ≈ -0.64 m at y=0, inside 2 m belt) hits belt at 2000 mm.
        assert_eq!(at(&frame, 18, 30), 2000);
        // Corner pixel (0, 0) lies outside the 2 m belt -> 0 (no return).
        assert_eq!(at(&frame, 0, 0), 0);
        // Alpha-cutout quad at y=1.5 (500 mm) spans world x in [0.14, 0.34]:
        //   pixel x = 58 projects to world x ≈ +0.18 at y=1.5 (transparent left half -> sees belt 2000 mm)
        //   pixel x = 70 projects to world x ≈ +0.30 at y=1.5 (opaque right half -> reads 500 mm)
        assert_eq!(at(&frame, 58, 30), 2000);
        assert_eq!(at(&frame, 70, 30), 500);

        // Repeat capture reuses target allocation.
        let again = r.capture_depth(vp, w, h, 50.0, 0.0, 1).unwrap().await.unwrap();
        assert_eq!(r.texture_bytes(), before + u64::from(w) * u64::from(h) * 8);
        assert_eq!(frame, again);

        // Tighter far plane (1.5 m) keeps the 800 mm box and zeroes the 2000 mm belt.
        let vp_near = perspective_down(2.0, 60.0, w, h, 0.05, 1.5);
        let clipped = r.capture_depth(vp_near, w, h, 1.5, 0.0, 1).unwrap().await.unwrap();
        assert_eq!(at(&clipped, 40, 30), 800);
        assert_eq!(at(&clipped, 18, 30), 0);

        // Moving the box up 0.25 m via pending update is immediately reflected in depth capture.
        let moved_box = placed(0.0, 1.45, 0.4, 0.4, 1.0);
        r.update(&[1], bytemuck::cast_slice(&[moved_box])).unwrap();
        let after_move = r.capture_depth(vp, w, h, 50.0, 0.0, 1).unwrap().await.unwrap();
        assert_eq!(at(&after_move, 40, 30), 550);

        // Relative noise spreads uniform plane readings around the true distance.
        let noisy = r.capture_depth(vp, w, h, 50.0, 0.01, 7).unwrap().await.unwrap();
        let noisy2 = r.capture_depth(vp, w, h, 50.0, 0.01, 8).unwrap().await.unwrap();
        assert_ne!(noisy, noisy2);
        let noisy_ref = noisy.as_slice();
        let box_samples: Vec<f64> = (26..34)
            .flat_map(|y| (36..44).map(move |x| at(noisy_ref, x, y) as f64))
            .collect();
        let mean = box_samples.iter().sum::<f64>() / box_samples.len() as f64;
        assert!((mean - 550.0).abs() < 10.0, "mean={mean}");
    });
}
