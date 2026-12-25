//! Offscreen cameras share the live factory's meshes, poses, materials, shadow map and pipelines.
use crate::{Renderer, Targets, VIEW_DEPTH, attachment, observer, texture};
use std::mem::swap;

pub(crate) struct Feed {
    target: wgpu::Texture,
    attachments: Targets,
}

impl Feed {
    pub fn texture_bytes(&self, samples: u32) -> u64 {
        let pixels = self.target.width() as u64 * self.target.height() as u64;
        4 * pixels + self.attachments.texture_bytes(samples)
    }
}

/// The picture sizes that stay allocated. Cameras of different sizes take turns, and each one would otherwise
/// allocate its textures again for every picture.
const KEPT: usize = 4;
/// More than this is kept only for the newest size.
const KEPT_BYTES: u64 = 256 << 20;

/// Put the target that was just used first and drop the oldest ones over the limits.
fn keep<T>(kept: &mut Vec<T>, used: T, bytes: impl Fn(&T) -> u64) {
    kept.insert(0, used);
    let mut total = 0;
    let fits = kept
        .iter()
        .take(KEPT)
        .take_while(|t| {
            total += bytes(t);
            total <= KEPT_BYTES
        })
        .count();
    kept.truncate(fits.max(1));
}

struct DepthTarget {
    color: wgpu::Texture,
    z: wgpu::TextureView,
}

impl DepthTarget {
    fn texture_bytes(&self) -> u64 {
        // Rgba8Unorm packed depth + Depth32Float z-buffer at 1 sample per pixel.
        8 * self.color.width() as u64 * self.color.height() as u64
    }
}

pub(crate) struct Depth {
    passes: crate::bundles::Pipelines,
    bundle: Option<crate::bundles::Bundle>,
    targets: Vec<DepthTarget>,
}

impl Depth {
    pub fn texture_bytes(&self) -> u64 {
        self.targets.iter().map(DepthTarget::texture_bytes).sum()
    }

    pub fn invalidate(&mut self) {
        self.bundle = None;
    }
}

struct Rng {
    state: u64,
    spare: Option<f64>,
}

impl Rng {
    fn new(seed: u32) -> Self {
        Self {
            state: (seed as u64).wrapping_add(0x9e37_79b9_7f4a_7c15),
            spare: None,
        }
    }

    fn unit(&mut self) -> f64 {
        self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^= z >> 31;
        // Strictly in (0, 1] so ln(u1) is always finite.
        ((z >> 11) as f64 + 1.0) * (1.0 / ((1u64 << 53) as f64))
    }

    fn gauss(&mut self) -> f64 {
        if let Some(v) = self.spare.take() {
            return v;
        }
        let r = (-2.0 * self.unit().ln()).sqrt();
        let theta = std::f64::consts::TAU * self.unit();
        self.spare = Some(r * theta.sin());
        r * theta.cos()
    }
}

/// Unpack 1/16-mm big-endian RGB+A depth pixels into whole millimetres (0 = no return).
pub(crate) fn unpack_depth(raw: &[u8], far: f32, noise: f32, seed: u32) -> Vec<u16> {
    let far_mm = (far as f64 * 1000.0).min(u16::MAX as f64);
    let mut rng = Rng::new(seed);
    let mut out = Vec::with_capacity(raw.len() / 4);
    for px in raw.as_chunks::<4>().0 {
        if px[3] == 0 {
            out.push(0);
            continue;
        }
        let q = ((px[0] as u32) << 16) | ((px[1] as u32) << 8) | (px[2] as u32);
        let mut mm = q as f64 * (1.0 / 16.0);
        if noise > 0.0 {
            mm *= 1.0 + noise as f64 * rng.gauss();
        }
        let rounded = mm.round();
        out.push(if rounded >= 1.0 && rounded <= far_mm {
            rounded as u16
        } else {
            0
        });
    }
    out
}

impl Renderer {
    pub fn pixels(
        &self,
        target: &wgpu::Texture,
    ) -> impl Future<Output = Result<Vec<u8>, String>> + use<> {
        Self::read_pixels(&self.device, &self.queue, target)
    }

    pub(crate) fn read_pixels(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        target: &wgpu::Texture,
    ) -> impl Future<Output = Result<Vec<u8>, String>> + use<> {
        let width = target.width() * 4;
        let padded = width.next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        let bytes = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Captured pixels"),
            size: padded as u64 * target.height() as u64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            target.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &bytes,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: None,
                },
            },
            target.size(),
        );
        queue.submit([encoder.finish()]);
        let device = device.clone();
        let bgra = matches!(
            target.format(),
            wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb
        );
        async move {
            let mut raw = Self::read_buffer(&device, &bytes).await?;
            if padded != width {
                let w = width as usize;
                let stride = padded as usize;
                for y in 1..raw.len() / stride {
                    raw.copy_within(y * stride..y * stride + w, y * w);
                }
                raw.truncate(raw.len() / stride * w);
            }
            if bgra {
                for px in raw.as_chunks_mut::<4>().0 {
                    px.swap(0, 2);
                }
            }
            Ok(raw)
        }
    }

    // A thumbnail draws only its own rows. Reuse the main draw bundles and let
    // the next camera pass repopulate the visible list with its normal cull.
    pub(super) fn prepare_preview(&self, rows: &[u32]) {
        let Some(culling) = &self.tables.culling else {
            let mut included = vec![0u32; self.scene.instances.len()];
            for &row in rows {
                included[row as usize] = 1;
            }
            self.queue
                .write_buffer(&self.tables.visible, 0, bytemuck::cast_slice(&included));
            return;
        };
        let mut commands = Vec::with_capacity(self.scene.draws.len());
        let mut i = 0;
        for d in &self.scene.draws {
            let start = i;
            while i < rows.len() && rows[i] < d.first_instance + d.instance_count {
                i += 1;
            }
            if i > start {
                self.queue.write_buffer(
                    &self.tables.visible,
                    d.first_instance as u64 * 4,
                    bytemuck::cast_slice(&rows[start..i]),
                );
            }
            commands.push([d.index_count, (i - start) as u32, d.first_index, 0, 0]);
        }
        self.queue
            .write_buffer(&culling.indirect, 0, bytemuck::cast_slice(&commands));
    }

    pub fn capture(
        &mut self,
        vp: [f32; 16],
        width: u32,
        height: u32,
    ) -> Result<impl Future<Output = Result<Vec<u8>, String>> + use<>, String> {
        self.preview(vp, width, height, &[])
    }

    pub fn preview(
        &mut self,
        vp: [f32; 16],
        width: u32,
        height: u32,
        rows: &[u32],
    ) -> Result<impl Future<Output = Result<Vec<u8>, String>> + use<>, String> {
        if rows
            .last()
            .is_some_and(|&i| i as usize >= self.scene.instances.len())
            || rows.windows(2).any(|pair| pair[0] >= pair[1])
        {
            return Err("Expected sorted, distinct preview rows in this scene".into());
        }
        let max = self.device.limits().max_texture_dimension_2d.min(4096);
        if width == 0
            || height == 0
            || width > max
            || height > max
            || !vp.iter().all(|v| v.is_finite())
        {
            return Err("Invalid camera or capture size".into());
        }
        let format = self.targets.format;
        let kept = self
            .feeds
            .iter()
            .position(|f| f.target.width() == width && f.target.height() == height);
        let mut feed = kept.map(|i| self.feeds.remove(i)).unwrap_or_else(|| Feed {
            target: texture(&self.device, format, width, height),
            attachments: Targets::new(
                &self.device,
                format,
                width,
                height,
                self.scene.samples,
                None,
            ),
        });
        let tools = self.tools.take();
        let grid = std::mem::take(&mut self.grid);
        let camera = self.scene.camera;
        swap(&mut self.targets, &mut feed.attachments);
        self.render(
            &feed.target.create_view(&Default::default()),
            vp,
            true,
            Some(rows),
            None,
        );
        swap(&mut self.targets, &mut feed.attachments);
        self.scene.camera = camera;
        self.grid = grid;
        self.tools = tools;
        let out = self.pixels(&feed.target);
        let samples = self.scene.samples;
        keep(&mut self.feeds, feed, |f| f.texture_bytes(samples));
        Ok(out)
    }

    /// Render a single-sample depth frame (whole millimetres along view axis, 0 for no return).
    pub fn capture_depth(
        &mut self,
        vp: [f32; 16],
        width: u32,
        height: u32,
        far: f32,
        noise: f32,
        seed: u32,
    ) -> Result<impl Future<Output = Result<Vec<u16>, String>> + use<>, String> {
        let max = self.device.limits().max_texture_dimension_2d.min(4096);
        if width == 0
            || height == 0
            || width > max
            || height > max
            || !vp.iter().all(|v| v.is_finite())
            || !far.is_finite()
            || far <= 0.
            || !noise.is_finite()
            || !(0.0..=0.1).contains(&noise)
        {
            return Err("Invalid depth camera or capture size".into());
        }
        let changed = self.assets.surface_passes.materials_dirty
            && self.assets.surface_passes.sync(
                &self.device,
                &self.scene,
                &self.assets.maps,
                &self.picking,
            );
        if changed
            || (crate::DIRECT
                && (self.tables.spans.rows_changed || self.tables.spans.material_changed))
        {
            self.record_draws();
        }
        let mut depth = self.depth.take().unwrap_or_else(|| Depth {
            passes: crate::bundles::Pipelines::depth(
                &self.device,
                &self.assets.surface_passes.shader,
            ),
            bundle: None,
            targets: Vec::new(),
        });
        let kept = depth
            .targets
            .iter()
            .position(|t| t.color.width() == width && t.color.height() == height);
        let target = match kept {
            Some(i) => depth.targets.remove(i),
            None => DepthTarget {
                color: texture(&self.device, wgpu::TextureFormat::Rgba8Unorm, width, height),
                z: attachment(&self.device, VIEW_DEPTH, width, height, 1, false)
                    .create_view(&Default::default()),
            },
        };
        if depth.bundle.is_none() {
            let geometry = self.bundle_geometry();
            depth.bundle = Some(self.assets.surface(&geometry, &depth.passes));
        }

        let obs = observer(&vp);
        let mut camera = [0u32; 32];
        camera[..16].copy_from_slice(bytemuck::cast_slice(&vp));
        // Frustum cull on and hide editor indicators (bit 2).
        camera[16] = 1 | (1 << 2);
        camera[20..24].copy_from_slice(bytemuck::cast_slice(&obs));
        camera[28] = (width as f32).to_bits();
        camera[29] = (height as f32).to_bits();
        camera[31] = self.motion_time.to_bits();
        self.queue
            .write_buffer(&self.assets.camera, 0, bytemuck::bytes_of(&camera));

        let mut encoder = self.device.create_command_encoder(&Default::default());
        if !crate::DIRECT {
            self.pending.flush(
                &self.device,
                &self.queue,
                &mut encoder,
                &self.tables.instances,
                &self.scene.instances,
                None,
            );
        }
        if let Some(culling) = &self.tables.culling {
            let count = (self.scene.instances.len() as u32).div_ceil(64);
            encoder.copy_buffer_to_buffer(
                &culling.template,
                0,
                &culling.indirect,
                0,
                culling.template.size(),
            );
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("Depth cull"),
                timestamp_writes: None,
            });
            pass.set_pipeline(self.assets.compute.as_ref().unwrap());
            pass.set_bind_group(0, &culling.inputs, &[]);
            pass.dispatch_workgroups(count, 1, 1);
        }
        {
            let target_view = target.color.create_view(&Default::default());
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("Depth camera"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &target.z,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.0),
                        store: wgpu::StoreOp::Discard,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.execute_bundles(std::iter::once(&depth.bundle.as_ref().unwrap().commands));
        }
        self.queue.submit([encoder.finish()]);
        let raw = self.pixels(&target.color);
        keep(&mut depth.targets, target, DepthTarget::texture_bytes);
        self.depth = Some(depth);
        Ok(async move {
            let bytes = raw.await?;
            Ok(unpack_depth(&bytes, far, noise, seed))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{KEPT, KEPT_BYTES, keep, unpack_depth};

    #[test]
    fn a_few_sizes_stay_allocated() {
        let mut kept = Vec::new();
        for size in 1..=KEPT as u64 + 2 {
            keep(&mut kept, size, |_| 1);
        }
        assert_eq!(kept, [6, 5, 4, 3]);
        // A large size pushes out the ones that do not fit beside it, and is itself always kept.
        keep(&mut kept, KEPT_BYTES - 6, |b| *b);
        assert_eq!(kept, [KEPT_BYTES - 6, 6]);
        keep(&mut kept, KEPT_BYTES * 2, |b| *b);
        assert_eq!(kept, [KEPT_BYTES * 2]);
    }

    fn pack_mm(mm: f64, a: u8) -> [u8; 4] {
        let q = (mm * 16.0).round() as u32;
        [
            ((q >> 16) & 255) as u8,
            ((q >> 8) & 255) as u8,
            (q & 255) as u8,
            a,
        ]
    }

    #[test]
    fn unpack_depth_reads_mm_and_zeroes_misses_and_far() {
        let mut raw = Vec::new();
        for px in [
            pack_mm(1500.0, 255),
            pack_mm(0.0, 0),
            pack_mm(51000.0, 255),
            pack_mm(70000.0, 255),
            pack_mm(1.0, 255),
            pack_mm(1234.625, 255),
        ] {
            raw.extend_from_slice(&px);
        }
        assert_eq!(
            unpack_depth(&raw, 50.0, 0.0, 1),
            vec![1500, 0, 0, 0, 1, 1235]
        );
        assert_eq!(
            unpack_depth(&raw, 100.0, 0.0, 1),
            vec![1500, 0, 51000, 0, 1, 1235]
        );
    }

    #[test]
    fn unpack_depth_applies_relative_gaussian_noise() {
        let px = pack_mm(2000.0, 255);
        let mut raw = Vec::with_capacity(4000 * 4);
        for _ in 0..4000 {
            raw.extend_from_slice(&px);
        }
        let mm = unpack_depth(&raw, 50.0, 0.01, 42);
        let mean = mm.iter().map(|&v| v as f64).sum::<f64>() / mm.len() as f64;
        let sd =
            (mm.iter().map(|&v| (v as f64 - mean).powi(2)).sum::<f64>() / mm.len() as f64).sqrt();
        assert!((mean - 2000.0).abs() < 2.0, "mean={mean}");
        assert!(sd > 17.0 && sd < 23.0, "sd={sd}");
    }
}
