use crate::{COMMAND_BYTES, Renderer};
use wgpu::BufferUsages as Usage;

// A single readback per measurement window keeps the presentation path asynchronous.
const STAMPS: u32 = 256;
pub(crate) struct Timestamps {
    queries: wgpu::QuerySet,
    next: u32,
    size: u32,
}
impl Timestamps {
    pub fn new(device: &wgpu::Device) -> Option<Self> {
        device
            .features()
            .contains(wgpu::Features::TIMESTAMP_QUERY)
            .then(|| Self {
                queries: device.create_query_set(&wgpu::QuerySetDescriptor {
                    label: Some("Frame times"),
                    ty: wgpu::QueryType::Timestamp,
                    count: STAMPS,
                }),
                next: 0,
                size: 0,
            })
    }
    pub fn begin(&mut self) -> (&wgpu::QuerySet, u32) {
        let index = self.next;
        self.next = (index + 2) % STAMPS;
        self.size = STAMPS.min(self.size + 2);
        (&self.queries, index)
    }
}

pub struct Stats {
    pub counts: Vec<u32>,
    pub triangles: u64,
    pub gpu_ms: Vec<f64>,
}

impl crate::Targets {
    pub(super) fn texture_bytes(&self, samples: u32) -> u64 {
        // Color and the floating-point depth target each use four bytes per sample.
        let bytes = 4 * self.size.width as u64 * self.size.height as u64;
        bytes * samples as u64 * if self.color.is_some() { 2 } else { 1 }
            + self.ambient.as_ref().map_or(0, |image| image.bytes())
    }
}

impl Renderer {
    /// Resident texture estimate excludes the presentation surface and driver padding.
    pub fn texture_bytes(&self) -> u64 {
        let shadow = self.assets.shadow.texture().width() as u64;
        let mask = self.tools.as_ref().is_some_and(|t| t.mask_allocated());
        self.targets.texture_bytes(self.scene.samples)
            + self
                .feeds
                .iter()
                .map(|f| f.texture_bytes(self.scene.samples))
                .sum::<u64>()
            + self.depth.as_ref().map_or(0, |d| d.texture_bytes())
            + self.assets.floor.as_ref().map_or(0, |f| f.texture_bytes())
            + mask as u64 * self.targets.size.width as u64 * self.targets.size.height as u64 * 4
            + shadow * shadow * 4
            + self.tables.shadows.texture_bytes()
            + u64::from(self.assets.rollers.texture().height())
                * u64::from(self.assets.rollers.texture().width())
                * 4
            + self.assets.maps.bytes()
    }

    pub fn draw_calls(&self) -> usize {
        self.frame_draws
    }

    pub async fn read(&self, source: &wgpu::Buffer) -> Result<Vec<u8>, String> {
        Self::read_buffer(&self.device, source).await
    }

    pub(crate) async fn read_buffer(
        _device: &wgpu::Device,
        source: &wgpu::Buffer,
    ) -> Result<Vec<u8>, String> {
        let (send, receive) = futures_channel::oneshot::channel();
        source.slice(..).map_async(wgpu::MapMode::Read, move |r| {
            let _ = send.send(r);
        });
        #[cfg(not(target_arch = "wasm32"))]
        _device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|e| e.to_string())?;
        #[cfg(all(target_arch = "wasm32", feature = "webgl"))]
        crate::web::wait_for_map(_device, receive).await?;
        #[cfg(not(all(target_arch = "wasm32", feature = "webgl")))]
        receive
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        let bytes = source
            .slice(..)
            .get_mapped_range()
            .map(|view| view.to_vec());
        source.unmap();
        bytes.map_err(|e| e.to_string())
    }

    pub fn submit(&self, encoder: wgpu::CommandEncoder) {
        self.queue.submit([encoder.finish()]);
    }

    pub async fn stats(&mut self) -> Result<Stats, String> {
        self.queued_stats(true).await
    }

    /// Record the resolve now. The readback owns its buffers so drawing and
    /// picking can continue while the host waits for the GPU.
    pub fn queued_stats(
        &mut self,
        counts: bool,
    ) -> impl Future<Output = Result<Stats, String>> + use<> {
        let mut encoder = self.device.create_command_encoder(&Default::default());
        let mut stamp_size = 0;
        let culling = self.tables.culling.as_ref().filter(|_| counts);
        let commands = culling.map_or(0, |c| c.indirect.size());
        let draws = self.scene.draws.len();
        let distant: Vec<_> = culling
            .into_iter()
            .flat_map(|c| c.ends.iter().enumerate())
            .filter_map(|(i, e)| e.distant().then_some((i, e.command as usize)))
            .collect();
        let direct_triangles = if counts && crate::DIRECT {
            self.tables.spans.triangles(&self.scene)
        } else {
            0
        };
        let direct_counts = (counts && crate::DIRECT).then(|| self.tables.spans.counts().collect());
        let result = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Statistics"),
            size: commands + STAMPS as u64 * 8,
            usage: Usage::COPY_DST | Usage::MAP_READ,
            mapped_at_creation: false,
        });
        if let Some(culling) = culling {
            encoder.copy_buffer_to_buffer(&culling.indirect, 0, &result, 0, commands);
        }
        if let Some(t) = &mut self.timestamps
            && t.size > 0
        {
            stamp_size = t.size as u64 * 8;
            let resolve = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("GPU timestamps"),
                size: stamp_size,
                usage: Usage::QUERY_RESOLVE | Usage::COPY_SRC,
                mapped_at_creation: false,
            });
            encoder.resolve_query_set(&t.queries, 0..t.size, &resolve, 0);
            encoder.copy_buffer_to_buffer(&resolve, 0, &result, commands, stamp_size);
            t.size = 0;
            t.next = 0;
        }
        self.submit(encoder);
        let device = self.device.clone();
        let period = self.queue.get_timestamp_period() as f64 / 1_000_000.;
        async move {
            let bytes = Self::read_buffer(&device, &result).await?;
            let mut triangles = direct_triangles;
            let mut counts: Vec<u32> = direct_counts.unwrap_or_else(|| {
                bytes[..commands as usize]
                    .as_chunks::<{ COMMAND_BYTES as usize }>()
                    .0
                    .iter()
                    .enumerate()
                    .filter_map(|(i, record)| {
                        let indices = u32::from_le_bytes(record[..4].try_into().unwrap());
                        let rows = u32::from_le_bytes(record[4..8].try_into().unwrap());
                        triangles += u64::from(indices / 3) * u64::from(rows);
                        (i < draws).then_some(rows)
                    })
                    .collect()
            });
            // An unsplit fitting submits each row to exactly one detail level.
            for (i, command) in distant {
                let offset = command * COMMAND_BYTES as usize + 4;
                counts[i] += u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap());
            }
            let gpu_ms = bytes[commands as usize..(commands + stamp_size) as usize]
                .as_chunks::<16>()
                .0
                .iter()
                .filter_map(|s| {
                    let start = u64::from_le_bytes(s[..8].try_into().unwrap());
                    let end = u64::from_le_bytes(s[8..].try_into().unwrap());
                    end.checked_sub(start).map(|ns| ns as f64 * period)
                })
                .collect();
            Ok(Stats {
                counts,
                triangles,
                gpu_ms,
            })
        }
    }
}
