//! Web and native use the same GPU buffers and shader. Only the surface and
//! presentation loop belong to the caller.
mod ambient;
mod body_poses;
mod bundles;
mod capture;
#[cfg(all(target_arch = "wasm32", feature = "webgl"))]
mod clip_depth;
mod direct;
pub mod drag;
mod edits;
mod floor;
mod maps;
pub mod motion;
mod picking;
pub mod rollers;
mod scatter;
pub mod scene;
mod shadows;
mod stats;
#[cfg(test)]
mod tests;
mod tools;
#[cfg(target_arch = "wasm32")]
mod web;

use scene::{Instance, Scene, Upload, Vertex};
use stats::Timestamps;
use std::mem::size_of;
use wgpu::{BufferUsages as Usage, util::DeviceExt};

const DIRECT: bool = cfg!(feature = "webgl");
const VIEW_DEPTH: wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;
const DEPTH: wgpu::TextureFormat = wgpu::TextureFormat::Depth24Plus;
const COMMAND_BYTES: u64 = 20;

// Begin the frame interval on its first recorded pass, including a cache refresh.
type Stamp<'a> = Option<(&'a wgpu::QuerySet, u32)>;
fn start_pass<'a>(stamp: &mut Stamp<'a>) -> Option<wgpu::RenderPassTimestampWrites<'a>> {
    stamp
        .take()
        .map(|(query_set, i)| wgpu::RenderPassTimestampWrites {
            query_set,
            beginning_of_pass_write_index: Some(i),
            end_of_pass_write_index: None,
        })
}

pub async fn open_device(
    instance: &wgpu::Instance,
    surface: Option<&wgpu::Surface<'_>>,
) -> Result<(wgpu::Adapter, wgpu::Device, wgpu::Queue), String> {
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions {
            #[cfg(not(target_arch = "wasm32"))]
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: surface,
            ..Default::default()
        })
        .await
        .map_err(|e| e.to_string())?;
    let (device, queue) = adapter
        .request_device(&wgpu::DeviceDescriptor {
            label: Some("Factory"),
            required_features: adapter.features() & wgpu::Features::TIMESTAMP_QUERY,
            required_limits: if DIRECT {
                wgpu::Limits::downlevel_webgl2_defaults().using_resolution(adapter.limits())
            } else {
                wgpu::Limits::default()
            },
            ..Default::default()
        })
        .await
        .map_err(|e| e.to_string())?;
    Ok((adapter, device, queue))
}

/// A hidden or busy surface can skip a frame without losing the device.
pub fn acquire_surface_texture(
    surface: &wgpu::Surface<'_>,
    device: &wgpu::Device,
    config: &wgpu::SurfaceConfiguration,
) -> Result<Option<wgpu::SurfaceTexture>, String> {
    use wgpu::CurrentSurfaceTexture::*;
    let frame = match surface.get_current_texture() {
        Outdated | Lost => {
            surface.configure(device, config);
            surface.get_current_texture()
        }
        frame => frame,
    };
    match frame {
        Success(texture) | Suboptimal(texture) => Ok(Some(texture)),
        Timeout | Occluded => Ok(None),
        Outdated | Lost | Validation => Err(format!("Cannot acquire surface texture: {frame:?}")),
    }
}

async fn factory_shader(device: &wgpu::Device, _queue: &wgpu::Queue) -> wgpu::ShaderModule {
    let source = if DIRECT {
        let depth = include_str!("native_depth.wgsl");
        #[cfg(all(target_arch = "wasm32", feature = "webgl"))]
        let depth = if clip_depth::preserved(device, _queue).await {
            depth
        } else {
            include_str!("fragment_depth.wgsl")
        };
        [
            depth,
            concat!(
                include_str!("lighting.wgsl"),
                include_str!("floor/room.wgsl"),
                include_str!("factory.wgsl"),
                "\n",
                include_str!("floor.wgsl"),
                "\n",
                include_str!("direct.wgsl"),
                "\n",
                include_str!("tools.wgsl")
            ),
        ]
        .concat()
        .into()
    } else {
        concat!(
            include_str!("native_depth.wgsl"),
            include_str!("lighting.wgsl"),
            include_str!("floor/room.wgsl"),
            include_str!("factory.wgsl"),
            "\n",
            include_str!("floor.wgsl"),
            "\n",
            include_str!("indirect.wgsl"),
            "\n",
            include_str!("tools.wgsl")
        )
        .into()
    };
    device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("Factory"),
        source: wgpu::ShaderSource::Wgsl(source),
    })
}

pub fn texture(
    device: &wgpu::Device,
    format: wgpu::TextureFormat,
    width: u32,
    height: u32,
) -> wgpu::Texture {
    attachment(device, format, width, height, 1, false)
}

fn attachment(
    device: &wgpu::Device,
    format: wgpu::TextureFormat,
    width: u32,
    height: u32,
    samples: u32,
    sample_depth: bool,
) -> wgpu::Texture {
    let mut usage = wgpu::TextureUsages::empty();
    if sample_depth {
        usage |= wgpu::TextureUsages::TEXTURE_BINDING;
    }
    if samples == 1 && format != VIEW_DEPTH {
        usage |= if format == DEPTH {
            if shadows::supported(width) {
                wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST
            } else {
                wgpu::TextureUsages::TEXTURE_BINDING
            }
        } else {
            wgpu::TextureUsages::COPY_SRC
        };
    }
    target_texture(device, format, width, height, samples, usage)
}

fn target_texture(
    device: &wgpu::Device,
    format: wgpu::TextureFormat,
    width: u32,
    height: u32,
    samples: u32,
    usage: wgpu::TextureUsages,
) -> wgpu::Texture {
    let usage = usage | wgpu::TextureUsages::RENDER_ATTACHMENT;
    device.create_texture(&wgpu::TextureDescriptor {
        label: Some("Factory attachment"),
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: samples,
        dimension: wgpu::TextureDimension::D2,
        texture_binding_view_dimension: None,
        format,
        usage,
        view_formats: &[],
    })
}

fn group(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    buffers: &[(u32, &wgpu::Buffer)],
) -> wgpu::BindGroup {
    let entries: Vec<_> = buffers
        .iter()
        .map(|&(binding, b)| wgpu::BindGroupEntry {
            binding,
            resource: b.as_entire_binding(),
        })
        .collect();
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("Factory tables"),
        layout,
        entries: &entries,
    })
}

struct Targets {
    size: wgpu::Extent3d,
    color: Option<wgpu::TextureView>,
    depth: wgpu::TextureView,
    ambient: Option<ambient::Image>,
    format: wgpu::TextureFormat,
}

impl Targets {
    fn new(
        device: &wgpu::Device,
        format: wgpu::TextureFormat,
        width: u32,
        height: u32,
        samples: u32,
        ambient: Option<&ambient::Passes>,
    ) -> Self {
        let view = |format| {
            attachment(
                device,
                format,
                width,
                height,
                samples,
                format == VIEW_DEPTH && ambient.is_some(),
            )
            .create_view(&Default::default())
        };
        let depth = view(VIEW_DEPTH);
        Self {
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            color: (samples > 1).then(|| view(format)),
            ambient: ambient.map(|passes| passes.image(device, &depth)),
            depth,
            format,
        }
    }
}

struct Assets {
    vertices: wgpu::Buffer,
    indices: wgpu::Buffer,
    light: wgpu::Buffer,
    camera: wgpu::Buffer,
    shadow: wgpu::TextureView,
    compare: wgpu::Sampler,
    maps: maps::Maps,
    floor: Option<floor::Floor>,
    ambient: Option<ambient::Passes>,
    rollers: wgpu::TextureView,
    sampler: wgpu::Sampler,
    surface_passes: bundles::Pipelines,
    shadow_passes: bundles::Pipelines,
    compute: Option<wgpu::ComputePipeline>,
}

struct Culling {
    coarse: Option<wgpu::Buffer>,
    sections: wgpu::Buffer,
    ends: Vec<picking::sections::Ends>,
    groups: wgpu::Buffer,
    template: wgpu::Buffer,
    indirect: wgpu::Buffer,
    inputs: wgpu::BindGroup,
    shadow_inputs: wgpu::BindGroup,
    reflected: Option<(wgpu::BindGroup, wgpu::Buffer)>,
}

struct Tables {
    equipment: usize,
    scrolling: usize,
    culling: Option<Culling>,
    visible: wgpu::Buffer,
    appearances: wgpu::Buffer,
    instances: wgpu::Buffer,
    spans: direct::Spans,
    bundle: bundles::Bundle,
    shadows: shadows::Shadows,
    mirror: Option<bundles::Bundle>,
    reduced: floor::Reduced,
}

impl Assets {
    fn surface(
        &self,
        geometry: &bundles::Geometry<'_>,
        pipelines: &bundles::Pipelines,
    ) -> bundles::Bundle {
        geometry.record(
            pipelines,
            &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: self.camera.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: geometry.instances.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: geometry.appearances.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 7,
                    resource: wgpu::BindingResource::TextureView(self.maps.view(0)),
                },
                wgpu::BindGroupEntry {
                    binding: 8,
                    resource: wgpu::BindingResource::Sampler(&self.sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 9,
                    resource: wgpu::BindingResource::TextureView(&self.shadow),
                },
                wgpu::BindGroupEntry {
                    binding: 10,
                    resource: wgpu::BindingResource::Sampler(&self.compare),
                },
                wgpu::BindGroupEntry {
                    binding: 12,
                    resource: wgpu::BindingResource::TextureView(&self.rollers),
                },
            ],
            Some(&self.maps),
            self.floor.as_ref(),
            self.ambient.is_some(),
        )
    }

    fn shadow(&self, geometry: &bundles::Geometry<'_>) -> shadows::Shadows {
        geometry.shadows(
            &self.shadow_passes,
            &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: self.light.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: geometry.instances.as_entire_binding(),
                },
            ],
            self.shadow.texture().width(),
        )
    }

    fn tables(&self, device: &wgpu::Device, scene: &Scene, picking: &picking::Index) -> Tables {
        let Self {
            camera,
            light,
            compute,
            vertices,
            indices,
            ..
        } = self;
        let data = |label, contents: &[u8], usage| {
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some(label),
                contents,
                usage,
            })
        };
        let usage = if DIRECT {
            Usage::VERTEX
        } else {
            Usage::STORAGE | Usage::VERTEX
        };
        let instances = data(
            "Instances",
            bytemuck::cast_slice(&scene.instances),
            usage | Usage::COPY_DST,
        );
        let appearances = data(
            "Surface layers",
            bytemuck::cast_slice(&scene.surfaces),
            usage | Usage::COPY_DST,
        );
        let reduced = self
            .floor
            .as_ref()
            .map(|_| floor::Reduced::new(device, scene, picking))
            .unwrap_or_default();
        let layout = compute.as_ref().map(|_| picking.sections(scene));
        let capacity = layout
            .as_ref()
            .map_or(scene.instances.len() as u64, |m| m.rows as u64);
        let visible = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Visible rows"),
            size: capacity * 4,
            usage: Usage::VERTEX | usage | Usage::COPY_DST,
            mapped_at_creation: false,
        });
        let culling = compute.as_ref().zip(layout).map(|(compute, layout)| {
            let sections = data(
                "Mesh sections",
                bytemuck::cast_slice(&layout.ends),
                Usage::STORAGE | Usage::COPY_DST,
            );
            let groups = data(
                "Draw bounds",
                bytemuck::cast_slice(&layout.draws),
                Usage::STORAGE | Usage::COPY_DST,
            );
            let mut row_to_draw = Vec::with_capacity(scene.instances.len());
            for (i, d) in scene.draws.iter().enumerate() {
                row_to_draw.extend(std::iter::repeat_n(i as u32, d.instance_count as usize));
            }
            let lookup = data(
                "Draw per instance",
                bytemuck::cast_slice(&row_to_draw),
                Usage::STORAGE,
            );
            let template = data(
                "Initial draw counts",
                bytemuck::cast_slice(&layout.commands),
                Usage::COPY_SRC,
            );
            let indirect = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("Indexed commands"),
                size: template.size(),
                usage: Usage::INDIRECT | Usage::STORAGE | Usage::COPY_DST | Usage::COPY_SRC,
                mapped_at_creation: false,
            });
            let culling = |camera| {
                group(
                    device,
                    &compute.get_bind_group_layout(0),
                    &[
                        (0, camera),
                        (1, &instances),
                        (2, &groups),
                        (3, &lookup),
                        (4, &indirect),
                        (5, &visible),
                        (6, &appearances),
                        (13, &sections),
                    ],
                )
            };
            let inputs = culling(camera);
            let shadow_inputs = culling(light);
            let reflected = self.floor.as_ref().map(|f| {
                let layout = f.compute.as_ref().unwrap().get_bind_group_layout(0);
                let inputs = group(
                    device,
                    &layout,
                    &[
                        (0, camera),
                        (1, &instances),
                        (2, &groups),
                        (3, &lookup),
                        (4, &indirect),
                        (5, &visible),
                        (6, &appearances),
                    ],
                );
                let commands: Vec<_> = scene
                    .draws
                    .iter()
                    .enumerate()
                    .map(|(i, d)| match &reduced.ranges[i] {
                        Some(r) => [r.end - r.start, 0, r.start, 0, 0],
                        None => [d.index_count, 0, d.first_index, 0, 0],
                    })
                    .collect();
                let template = data(
                    "Reflection counts",
                    bytemuck::cast_slice(&commands),
                    Usage::COPY_SRC | Usage::COPY_DST,
                );
                (inputs, template)
            });
            Culling {
                coarse: (!layout.coarse.is_empty()).then(|| {
                    data(
                        "Distant hardware",
                        bytemuck::cast_slice(&layout.coarse),
                        Usage::INDEX,
                    )
                }),
                reflected,
                ends: layout.ends,
                sections,
                groups,
                template,
                indirect,
                inputs,
                shadow_inputs,
            }
        });
        let spans = if DIRECT {
            direct::Spans::new(scene)
        } else {
            direct::Spans::default()
        };
        let geometry = bundles::Geometry {
            primary: &self.surface_passes,
            reduced: &reduced,
            spans: &spans,
            device,
            scene,
            vertices,
            indices,
            visible: &visible,
            culling: culling.as_ref(),
            instances: &instances,
            appearances: &appearances,
        };
        let shadows = self.shadow(&geometry);
        let bundle = self.surface(&geometry, &self.surface_passes);
        let mirror = self
            .floor
            .as_ref()
            .map(|f| self.surface(&geometry, &f.passes));
        Tables {
            equipment: scene
                .surfaces
                .iter()
                .zip(&scene.instances)
                .filter(|(surface, row)| surface.equipment() && row.color[3] > 0.)
                .count(),
            scrolling: scene.surfaces.iter().filter(|s| s.scrolling()).count(),
            spans,
            culling,
            visible,
            appearances,
            instances,
            bundle,
            shadows,
            reduced,
            mirror,
        }
    }
}

#[derive(Clone, Copy)]
pub struct Settings {
    pub shadow_size: u32,
    pub reflections: bool,
    pub ambient_occlusion: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            shadow_size: 2048,
            reflections: false,
            ambient_occlusion: false,
        }
    }
}

pub struct Renderer {
    pub device: wgpu::Device,
    queue: wgpu::Queue,
    scene: Scene,
    geometry: edits::Size,
    picking: picking::Index,
    assets: Assets,
    tables: Tables,
    shadow_dirty: bool,
    pending: scatter::Pending,
    bodies: body_poses::BodyPoses,
    links: body_poses::BodyPoses,
    targets: Targets,
    feeds: Vec<capture::Feed>,
    depth: Option<capture::Depth>,
    motion_time: f32,
    grid: [f32; 2],
    environment: Environment,
    tools: Option<tools::Tools>,
    manual_srgb: bool,
    timestamps: Option<Timestamps>,
    frame_draws: usize,
}

#[derive(Clone, Copy)]
struct Eye {
    viewport: [u32; 4],
    first: bool,
    last: bool,
}

impl Renderer {
    pub async fn new(
        device: wgpu::Device,
        queue: wgpu::Queue,
        format: wgpu::TextureFormat,
        upload: Upload<'_>,
        width: u32,
        height: u32,
    ) -> Result<Self, String> {
        Self::configured(
            device,
            queue,
            format,
            upload,
            width,
            height,
            Settings::default(),
        )
        .await
    }

    pub async fn configured(
        device: wgpu::Device,
        queue: wgpu::Queue,
        format: wgpu::TextureFormat,
        upload: Upload<'_>,
        width: u32,
        height: u32,
        options: Settings,
    ) -> Result<Self, String> {
        Self::from_device(
            device,
            queue,
            format,
            upload,
            (width, height),
            options,
            None,
        )
        .await
    }

    // A replacement scene on the same device keeps the compiled factory
    // shader and its WebGL depth test result.
    async fn from_device(
        device: wgpu::Device,
        queue: wgpu::Queue,
        format: wgpu::TextureFormat,
        upload: Upload<'_>,
        (width, height): (u32, u32),
        options: Settings,
        shader: Option<wgpu::ShaderModule>,
    ) -> Result<Self, String> {
        let Settings {
            shadow_size,
            reflections,
            ambient_occlusion,
        } = options;
        if !shadow_size.is_power_of_two() || shadow_size > 8192 {
            return Err("Invalid shadow map size".into());
        }
        let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = match shader {
            Some(shader) => shader,
            None => factory_shader(&device, &queue).await,
        };
        let maps = maps::Maps::new(&device, &queue, &upload);
        let geometry = edits::Size::of(&upload);
        let mut picking = picking::Index::default();
        picking.add(&upload);
        picking.layout(&upload.scene);
        let scene = upload.scene;
        let data = |label, contents: &[u8], usage| {
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some(label),
                contents,
                usage,
            })
        };
        // A mapped WebGPU buffer needs a Wasm staging allocation the size
        // of the mesh. Queue writes accept a view of the incoming packet.
        let mesh = |label, contents: &[u8], usage| {
            let buffer = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: contents.len() as u64,
                usage: usage | Usage::COPY_DST | Usage::COPY_SRC,
                mapped_at_creation: false,
            });
            queue.write_buffer(&buffer, 0, contents);
            buffer
        };
        let vertices = mesh(
            "Vertices",
            bytemuck::cast_slice(upload.vertices.as_ref()),
            Usage::VERTEX,
        );
        let indices = mesh(
            "Indices",
            bytemuck::cast_slice(upload.indices.as_ref()),
            Usage::INDEX,
        );
        let mut globals = [0u32; 48];
        if let Some(vp) = scene.shadow {
            globals[18] = 1;
            globals[32..].copy_from_slice(bytemuck::cast_slice(&vp));
        }
        let camera = data(
            "Camera",
            bytemuck::cast_slice(&globals),
            Usage::UNIFORM | Usage::COPY_DST,
        );
        globals[..16].copy_from_slice(bytemuck::cast_slice(&scene.shadow.unwrap_or_default()));
        globals[16] = 2;
        let light = data(
            "Shadow camera",
            bytemuck::cast_slice(&globals),
            Usage::UNIFORM | Usage::COPY_DST,
        );
        let compute = (!DIRECT).then(|| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("Frustum culling"),
                layout: None,
                module: &shader,
                entry_point: Some("compact"),
                compilation_options: Default::default(),
                cache: None,
            })
        });
        let dim = if scene.shadow.is_some() {
            shadow_size.min(device.limits().max_texture_dimension_2d)
        } else {
            1
        };
        let shadow = texture(&device, DEPTH, dim, dim).create_view(&Default::default());
        let compare = device.create_sampler(&wgpu::SamplerDescriptor {
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            compare: Some(wgpu::CompareFunction::LessEqual),
            ..Default::default()
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        let assets = Assets {
            ambient: (ambient_occlusion && !DIRECT && scene.samples == 4)
                .then(|| ambient::Passes::new(&device, format, &camera)),
            rollers: rollers::texture(&device, 1),
            vertices,
            indices,
            camera,
            light,
            shadow,
            compare,
            sampler,
            compute,
            floor: reflections.then(|| floor::Floor::new(&device, &shader)),
            surface_passes: bundles::Pipelines::new(
                &device,
                &shader,
                &scene,
                &maps,
                &picking,
                Some(format),
                reflections,
            ),
            shadow_passes: bundles::Pipelines::new(
                &device, &shader, &scene, &maps, &picking, None, false,
            ),
            maps,
        };
        let tables = assets.tables(&device, &scene, &picking);
        let targets = Targets::new(
            &device,
            format,
            width,
            height,
            scene.samples,
            assets.ambient.as_ref(),
        );
        let timestamps = Timestamps::new(&device);
        if let Some(error) = validation.pop().await {
            return Err(error.to_string());
        }
        Ok(Self {
            shadow_dirty: scene.shadow.is_some(),
            pending: scatter::Pending::default(),
            bodies: Default::default(),
            links: Default::default(),
            assets,
            geometry,
            picking,
            tables,
            device,
            queue,
            scene,
            targets,
            feeds: Vec::new(),
            depth: None,
            motion_time: 0.,
            grid: [0.; 2],
            environment: Environment::default(),
            tools: None,
            manual_srgb: !format.has_srgb_suffix(),
            timestamps,
            frame_draws: 0,
        })
    }

    /// Rebind the texture view once all layers of a sharper level are ready.
    pub fn refine(&mut self, size: u32, layer: u32, data: &[u8]) -> Result<bool, String> {
        if !self.assets.maps.refine(&self.queue, size, layer, data)? {
            return Ok(false);
        }
        if let Some(floor) = &mut self.assets.floor {
            floor.page_refined();
        }
        self.assets.surface_passes.sync(
            &self.device,
            &self.scene,
            &self.assets.maps,
            &self.picking,
        );
        self.record_draws();
        self.scene.dimension = size;
        Ok(true)
    }

    fn record_draws(&mut self) {
        self.rebuild(false);
    }

    pub(crate) fn bundle_geometry(&self) -> bundles::Geometry<'_> {
        bundles::Geometry {
            primary: &self.assets.surface_passes,
            reduced: &self.tables.reduced,
            spans: &self.tables.spans,
            device: &self.device,
            scene: &self.scene,
            vertices: &self.assets.vertices,
            indices: &self.assets.indices,
            visible: &self.tables.visible,
            culling: self.tables.culling.as_ref(),
            instances: &self.tables.instances,
            appearances: &self.tables.appearances,
        }
    }

    fn rebuild(&mut self, visibility_only: bool) {
        let geometry = bundles::Geometry {
            primary: &self.assets.surface_passes,
            reduced: &self.tables.reduced,
            spans: &self.tables.spans,
            device: &self.device,
            scene: &self.scene,
            vertices: &self.assets.vertices,
            indices: &self.assets.indices,
            visible: &self.tables.visible,
            culling: self.tables.culling.as_ref(),
            instances: &self.tables.instances,
            appearances: &self.tables.appearances,
        };
        if visibility_only {
            geometry.recut(&mut self.tables.bundle, &self.assets.maps);
            return;
        }
        self.tables.bundle = self.assets.surface(&geometry, &self.assets.surface_passes);
        self.tables.mirror = self
            .assets
            .floor
            .as_ref()
            .map(|f| self.assets.surface(&geometry, &f.passes));
        if let Some(depth) = &mut self.depth {
            depth.invalidate();
        }
        if DIRECT && self.tables.spans.rows_changed {
            self.tables.shadows = self.assets.shadow(&geometry);
            self.tables.spans.rows_changed = false;
        }
        self.tables.spans.material_changed = false;
    }

    pub fn grow(&mut self, inserts: &[u32]) -> Result<(), String> {
        self.scene.grow(inserts)?;
        self.picking.layout(&self.scene);
        if let Some(t) = &mut self.tools {
            t.invalidate();
        }
        if let Some(depth) = &mut self.depth {
            depth.invalidate();
        }
        self.tables = self.assets.tables(&self.device, &self.scene, &self.picking);
        // The replacement buffer already includes all changes in the CPU mirror.
        self.pending.replace_tables(false);
        self.bodies = Default::default();
        self.links = Default::default();
        Ok(())
    }

    pub fn scene(&self) -> &Scene {
        &self.scene
    }

    pub fn check_counts(&self, counts: &[u32], cull: bool) -> Result<u32, String> {
        let expected = if !DIRECT && cull {
            self.scene.sample_counts(
                self.targets.size.width,
                self.targets.size.height,
                &self.picking,
                self.tables
                    .culling
                    .as_ref()
                    .map_or(&[], |c| c.ends.as_slice()),
            )
        } else {
            self.scene.visible_counts(cull)
        };
        if DIRECT {
            let spans = &self.tables.spans;
            if spans.counts().ne(counts.iter().copied())
                || !spans.covers(&self.scene, &self.picking, cull)
            {
                return Err("Submitted instance ranges do not cover the scene".into());
            }
            return Ok(expected.iter().sum());
        }
        if let Some((group, (cpu, gpu))) = expected
            .iter()
            .zip(counts)
            .enumerate()
            .find(|(_, (a, b))| a != b)
        {
            return Err(format!(
                "Draw {group} has {gpu} visible instances. Expected {cpu}."
            ));
        }
        if counts.len() != expected.len() {
            return Err("Missing GPU counts".into());
        }
        Ok(counts.iter().sum())
    }

    /// Simulation seconds since the last UV rebase. Captures use the same clock.
    pub fn set_motion_time(&mut self, seconds: f32) {
        if seconds.is_finite() {
            if self.tables.scrolling != 0 && self.motion_time != seconds {
                self.invalidate_mirror();
            }
            self.motion_time = seconds;
        }
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        if let Some(t) = &mut self.tools {
            t.resize();
        }
        self.targets = Targets::new(
            &self.device,
            self.targets.format,
            width,
            height,
            self.scene.samples,
            self.assets.ambient.as_ref(),
        );
        self.invalidate_mirror();
    }

    pub fn fabric(&mut self, rows: &[u32], offsets: &[u32]) -> Result<(), String> {
        self.scene.fabric(rows, offsets)?;
        if !rows.is_empty() {
            self.invalidate_mirror();
        }
        self.upload_materials(rows);
        Ok(())
    }

    fn upload_materials(&self, rows: &[u32]) {
        // A few unchanged surfaces between belts cost less than a separate queue write.
        let mut i = 0;
        while i < rows.len() {
            let first = rows[i] as usize;
            i += 1;
            while i < rows.len() && rows[i] - rows[i - 1] <= 16 {
                i += 1;
            }
            let end = rows[i - 1] as usize + 1;
            self.queue.write_buffer(
                &self.tables.appearances,
                (first * size_of::<scene::Surface>()) as u64,
                bytemuck::cast_slice(&self.scene.surfaces[first..end]),
            );
        }
    }

    pub fn update(&mut self, rows: &[u32], values: &[f32]) -> Result<(), String> {
        let changes = self.scene.update(rows, values)?;
        self.tables.equipment = self
            .tables
            .equipment
            .checked_add_signed(changes.equipment_delta)
            .expect("Visible equipment count must match the instance table");
        if let Some(floor) = &mut self.assets.floor {
            floor.dirty |= changes.enclosure;
            if changes.equipment {
                floor.invalidate_image();
            }
        }
        self.bodies.invalidate();
        self.upload_rows(rows);
        Ok(())
    }

    pub fn bind_motion(
        &mut self,
        links: bool,
        ends: &[u32],
        slots: &[u32],
        local: &[f64],
    ) -> Result<(), String> {
        let bindings = if links {
            &mut self.links
        } else {
            &mut self.bodies
        };
        bindings.bind(self.scene.instances.len(), ends, slots, local)
    }

    /// Each visual adjustment gives the input pose index, uniform scale,
    /// compression along local Y and the fixed rim coordinate.
    pub fn link_poses(
        &mut self,
        rows: &[u32],
        poses: &[oip_motion::rig::Pose],
        adjustments: &[[f64; 4]],
    ) -> Result<(), String> {
        self.links
            .links(&mut self.scene.instances, rows, poses, adjustments)?;
        let mut bindings = std::mem::take(&mut self.links);
        self.upload_motion(&mut bindings);
        self.links = bindings;
        Ok(())
    }

    pub fn body_poses(
        &mut self,
        rows: &[u32],
        columns: oip_motion::Columns<'_>,
    ) -> Result<(), String> {
        self.bodies
            .apply(&mut self.scene.instances, rows, columns)?;
        self.upload_bodies();
        Ok(())
    }

    /// Place whole rows without changing their rotation, scale or mesh.
    pub fn translate_rows(&mut self, rows: &[u32], positions: &[[f32; 3]]) -> Result<(), String> {
        let count = self.scene.instances.len();
        if rows.len() != positions.len()
            || rows.iter().any(|&row| row as usize >= count)
            || !positions.iter().flatten().all(|x| x.is_finite())
        {
            return Err("Invalid row translation".into());
        }
        for (&row, p) in rows.iter().zip(positions) {
            self.scene.instances[row as usize].model[12..15].copy_from_slice(p);
        }
        self.upload_changes(rows, scatter::Change::Translation);
        Ok(())
    }

    /// Borrow one solver sample. Each renderer handles skipped samples independently.
    pub fn body_snapshot(&mut self, sample: oip_motion::Sample<'_>) -> Result<(), String> {
        self.bodies.snapshot(&mut self.scene.instances, sample)?;
        self.upload_bodies();
        Ok(())
    }

    fn upload_bodies(&mut self) {
        let mut bodies = std::mem::take(&mut self.bodies);
        self.upload_motion(&mut bodies);
        self.bodies = bodies;
    }

    fn upload_motion(&mut self, motion: &mut body_poses::BodyPoses) {
        if DIRECT {
            // WebGL writes full rows. Group adjacent pieces from different links.
            motion.moved.append(&mut motion.translated);
            if !motion.moved.is_sorted() {
                motion.moved.sort_unstable();
            }
        } else {
            self.upload_changes(&motion.translated, scatter::Change::Translation);
        }
        self.upload_changes(&motion.moved, scatter::Change::Transform);
    }

    fn upload_rows(&mut self, rows: &[u32]) {
        self.upload_changes(rows, scatter::Change::Full);
    }

    fn upload_changes(&mut self, rows: &[u32], change: scatter::Change) {
        if rows.is_empty() {
            return;
        }
        if !matches!(change, scatter::Change::Full) {
            self.invalidate_mirror();
        }
        self.picking.moved(rows);
        if DIRECT {
            for &row in rows {
                self.tables
                    .spans
                    .update(&self.scene, row, self.picking.draw_for(row));
            }
        }
        if self.scene.shadow.is_some()
            && rows
                .iter()
                .any(|&r| self.scene.surfaces[r as usize].flags & 8 != 0)
        {
            self.tables.shadows.moved(&self.scene, &self.picking, rows);
            self.shadow_dirty = true;
        }
        if !DIRECT
            && self
                .pending
                .enqueue(rows, self.scene.instances.len(), change)
        {
            return;
        }
        // A sorted run is one upload. Repeated or out-of-order edits still use
        // the final value of every row after the complete batch validates.
        let mut i = 0;
        while i < rows.len() {
            let first = rows[i] as usize;
            i += 1;
            while i < rows.len()
                && (1..=if DIRECT { 4 } else { 1 }).contains(&rows[i].wrapping_sub(rows[i - 1]))
            {
                i += 1;
            }
            let end = rows[i - 1] as usize + 1;
            self.queue.write_buffer(
                &self.tables.instances,
                (first * size_of::<Instance>()) as u64,
                bytemuck::cast_slice(&self.scene.instances[first..end]),
            );
        }
    }

    pub fn set_environment(&mut self, brightness: f32, background: u32) {
        if brightness != self.environment.brightness {
            self.invalidate_mirror();
        }
        let linear = |shift: u32| {
            let v = ((background >> shift) & 255) as f64 / 255.0;
            if v <= 0.04045 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        };
        let channel = |shift: u32| {
            if self.manual_srgb {
                ((background >> shift) & 255) as f64 / 255.0
            } else {
                linear(shift)
            }
        };
        let sky = [linear(16) as f32, linear(8) as f32, linear(0) as f32];
        if sky != self.environment.sky
            && let Some(floor) = &mut self.assets.floor
        {
            floor.dirty = true;
        }
        self.environment = Environment {
            brightness: if brightness.is_finite() {
                brightness.clamp(0., 3.)
            } else {
                1.
            },
            clear: wgpu::Color {
                r: channel(16),
                g: channel(8),
                b: channel(0),
                a: 1.,
            },
            sky,
        };
    }

    /// View projections map near to one and far to zero. Build that row
    /// before rounding to f32 to keep both clip distances accurate.
    pub fn draw(&mut self, view: &wgpu::TextureView, vp: [f32; 16], cull: bool) {
        self.render(view, vp, cull, None, None);
    }

    /// One or two eye matrices followed by their top-left pixel viewports.
    /// Both eyes read the same scene, shadow map and instance buffers.
    pub fn draw_eyes(&mut self, view: &wgpu::TextureView, eyes: &[f32]) -> Result<(), String> {
        if !matches!(eyes.len(), 20 | 40) || !eyes.iter().all(|v| v.is_finite()) {
            return Err("Invalid eye matrices".into());
        }
        let size = self.targets.size;
        for row in eyes.as_chunks::<20>().0 {
            let [x, y, w, h] = std::array::from_fn(|i| row[16 + i]);
            if x < 0.
                || y < 0.
                || w < 1.
                || h < 1.
                || x + w > size.width as f32
                || y + h > size.height as f32
                || row[16..].iter().any(|v| v.fract() != 0.)
            {
                return Err("Invalid eye viewport".into());
            }
        }
        for (i, row) in eyes.as_chunks::<20>().0.iter().enumerate() {
            let eye = Eye {
                viewport: std::array::from_fn(|k| row[16 + k] as u32),
                first: i == 0,
                last: (i + 1) * 20 == eyes.len(),
            };
            self.render(view, row[..16].try_into().unwrap(), true, None, Some(eye));
        }
        Ok(())
    }

    fn render(
        &mut self,
        view: &wgpu::TextureView,
        vp: [f32; 16],
        cull: bool,
        capture: Option<&[u32]>,
        eye: Option<Eye>,
    ) {
        let observer = observer(&vp);
        let perspective = capture.is_none() && eye.is_none() && observer[3] != 0.;
        let floor = if perspective {
            self.plan_floor(vp, observer)
        } else {
            floor::Plan::default()
        };
        let changed = self.assets.surface_passes.materials_dirty
            && self.assets.surface_passes.sync(
                &self.device,
                &self.scene,
                &self.assets.maps,
                &self.picking,
            );
        if DIRECT && self.shadow_dirty {
            self.tables
                .spans
                .project_shadow(&mut self.picking, &self.scene, cull);
        }
        let clipped = DIRECT
            && self.tables.spans.project(
                &mut self.picking,
                &self.scene,
                (capture.is_none() && eye.is_none() && cull).then_some(&vp),
            );
        if changed
            || floor.rebind
            || (DIRECT && (self.tables.spans.rows_changed || self.tables.spans.material_changed))
        {
            self.record_draws();
        } else if clipped {
            self.rebuild(true);
        }
        let first = eye.is_none_or(|e| e.first);
        let last = eye.is_none_or(|e| e.last);
        if capture.is_none() {
            if first {
                self.frame_draws = 0;
            }
            self.frame_draws += self.tables.bundle.draw_count;
            if eye.is_none() {
                self.frame_draws += self.tools.as_ref().map_or(0, |tools| tools.draw_calls())
                    + (self.grid[0] > 0.) as usize;
            }
        }
        let portrait = capture.is_some_and(|rows| !rows.is_empty());
        self.scene.camera = vp;
        let mut camera = [0u32; 32];
        camera[..16].copy_from_slice(bytemuck::cast_slice(&vp));
        camera[16] = cull as u32 | (capture.is_some() as u32) << 2 | (portrait as u32) << 3;
        camera[17] = self.manual_srgb as u32;
        camera[18] = (!portrait && self.scene.shadow.is_some()) as u32;
        camera[19] = self.grid[0].to_bits();
        camera[27] = self.grid[1].to_bits();
        camera[20..24].copy_from_slice(bytemuck::cast_slice(&observer));
        camera[24] = self.environment.brightness.to_bits();
        // Surface filters need pixel scale even when the floor is hidden.
        let size = self.targets.size;
        camera[28] = (eye.map_or(size.width, |e| e.viewport[2]) as f32).to_bits();
        camera[29] = (eye.map_or(size.height, |e| e.viewport[3]) as f32).to_bits();
        if floor.mode != 0. || (!DIRECT && cull && eye.is_none() && capture.is_none()) {
            camera[30] = (self.scene.samples as f32).to_bits();
        }
        camera[31] = self.motion_time.to_bits();
        camera[25] = floor.height.to_bits();
        camera[26] = floor.mode.to_bits();
        self.queue
            .write_buffer(&self.assets.camera, 0, bytemuck::bytes_of(&camera));
        if let Some(rows) = capture.filter(|_| portrait) {
            self.prepare_preview(rows);
        }
        let mut encoder = self.device.create_command_encoder(&Default::default());
        let stamps = self
            .timestamps
            .as_mut()
            .filter(|_| capture.is_none())
            .map(Timestamps::begin)
            .map(|(q, i)| (q.clone(), i));
        let stamps = stamps.as_ref().map(|(q, i)| (q, *i));
        let mut start = stamps;
        if !DIRECT
            && self.pending.flush(
                &self.device,
                &self.queue,
                &mut encoder,
                &self.tables.instances,
                &self.scene.instances,
                stamps,
            )
        {
            start = None;
        }
        if floor.capture {
            self.cache_warehouse(&mut encoder, &mut start);
        }
        let count = (self.scene.instances.len() as u32).div_ceil(64);
        let compact = |encoder: &mut wgpu::CommandEncoder, shadow: bool, start: &mut Stamp<'_>| {
            let Some(culling) = &self.tables.culling else {
                return;
            };
            let inputs = if shadow {
                &culling.shadow_inputs
            } else {
                &culling.inputs
            };
            encoder.copy_buffer_to_buffer(
                &culling.template,
                0,
                &culling.indirect,
                0,
                culling.template.size(),
            );
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("Cull"),
                timestamp_writes: start.take().map(|(q, i)| wgpu::ComputePassTimestampWrites {
                    query_set: q,
                    beginning_of_pass_write_index: Some(i),
                    end_of_pass_write_index: None,
                }),
            });
            pass.set_pipeline(self.assets.compute.as_ref().unwrap());
            pass.set_bind_group(0, inputs, &[]);
            pass.dispatch_workgroups(count, 1, 1);
        };
        if !portrait && self.shadow_dirty {
            compact(&mut encoder, true, &mut start);
            let shadow_draws = self.tables.shadows.render(
                &self.device,
                &mut encoder,
                &self.assets.shadow,
                &mut start,
            );
            if capture.is_none() {
                self.frame_draws += shadow_draws;
            }
        }
        if floor.mirror {
            self.frame_draws += self.reflect_equipment(&mut encoder, &mut start);
        }
        if !portrait {
            compact(&mut encoder, false, &mut start);
            self.shadow_dirty = false;
        }
        if eye.is_none()
            && let Some(t) = &mut self.tools
        {
            t.mask(
                &mut encoder,
                &self.device,
                &self.assets,
                &self.tables.instances,
                self.targets.size,
            );
        }
        {
            let ambient = self
                .assets
                .ambient
                .as_ref()
                .zip(self.targets.ambient.as_ref())
                .filter(|_| perspective);
            let finish = stamps.map(|(q, i)| wgpu::RenderPassTimestampWrites {
                query_set: q,
                beginning_of_pass_write_index: start.map(|_| i),
                end_of_pass_write_index: Some(i + 1),
            });
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("Factory"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: self.targets.color.as_ref().unwrap_or(view),
                    depth_slice: None,
                    resolve_target: self
                        .targets
                        .color
                        .as_ref()
                        .filter(|_| last && ambient.is_none())
                        .map(|_| view),
                    ops: wgpu::Operations {
                        load: if !first {
                            wgpu::LoadOp::Load
                        } else if portrait {
                            wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
                        } else {
                            wgpu::LoadOp::Clear(self.environment.clear)
                        },
                        store: if last && self.targets.color.is_some() && ambient.is_none() {
                            wgpu::StoreOp::Discard
                        } else {
                            wgpu::StoreOp::Store
                        },
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &self.targets.depth,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.0),
                        store: if ambient.is_some() {
                            wgpu::StoreOp::Store
                        } else {
                            wgpu::StoreOp::Discard
                        },
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: if ambient.is_some() {
                    start_pass(&mut start)
                } else {
                    finish
                },
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if let Some(Eye {
                viewport: [x, y, w, h],
                ..
            }) = eye
            {
                // The viewport clips each eye. Keep the full scissor because
                // WebGL also applies it when resolving the stereo MSAA buffer.
                pass.set_viewport(x as f32, y as f32, w as f32, h as f32, 0., 1.);
            }
            pass.execute_bundles(std::iter::once(&self.tables.bundle.commands));
            if let Some((passes, image)) = ambient {
                drop(pass);
                pass = passes.compose(&mut encoder, image, &self.targets, view, stamps);
                self.frame_draws += 2;
            }
            if let Some(glass) = &self.tables.bundle.transparent {
                pass.execute_bundles(std::iter::once(glass));
            }
            if self.grid[0] > 0.
                && eye.is_none()
                && let Some(t) = &self.tools
            {
                t.draw_grid(&mut pass);
            }
            if eye.is_none()
                && let Some(t) = &self.tools
            {
                t.paint(&mut pass);
            }
        }
        self.queue.submit([encoder.finish()]);
    }
}

struct Environment {
    brightness: f32,
    clear: wgpu::Color,
    sky: [f32; 3],
}

impl Default for Environment {
    fn default() -> Self {
        Self {
            brightness: 1.,
            clear: wgpu::Color::BLACK,
            sky: [0.; 3],
        }
    }
}

// The three projection planes at x=0, y=0 and w=0 intersect at the eye.
// Parallel projections carry a direction with w=0 instead.
fn observer(m: &[f32; 16]) -> [f32; 4] {
    use picking::{cross, dot};
    let row = |i| [m[i], m[i + 4], m[i + 8]];
    let (x, y, w) = (row(0), row(1), row(3));
    let (a, b, c) = (cross(y, w), cross(w, x), cross(x, y));
    let d = dot(w, c);
    if d.abs() < 1e-10 {
        let z = row(2);
        let t = 1. / dot(z, z).sqrt().max(1e-15);
        [z[0] * t, z[1] * t, z[2] * t, 0.]
    } else {
        let value = |i: usize| -(a[i] * m[12] + b[i] * m[13] + c[i] * m[15]) / d;
        [value(0), value(1), value(2), 1.]
    }
}
