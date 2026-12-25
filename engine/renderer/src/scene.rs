//! OIR2 tables have the same layout on disk and in the renderer. All fields
//! are little-endian 32-bit words, including the column-major matrices.
use bytemuck::{Pod, Zeroable};
use std::{borrow::Cow, mem::size_of};

mod compile;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct Vertex {
    pub position: [f32; 3],
    pub normal: [f32; 3],
    pub uv: [f32; 2],
    pub light_uv: [f32; 2],
    pub tint: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct Draw {
    pub first_index: u32,
    pub index_count: u32,
    pub first_instance: u32,
    pub instance_count: u32,
    pub sphere: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct Instance {
    pub model: [f32; 16],
    pub color: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct Surface {
    pub albedo: u32,
    pub light_map: u32,
    pub flags: u32,
    pub light: f32,
}

// Query volumes use the same transforms and picking tree as drawn geometry.
pub(crate) const FLOOR: u32 = 2;
// A printed code, one texel to the module. A physical finish uses this bit for metalness.
pub(crate) const MODULES: u32 = 1 << 13;
pub(crate) const PHYSICAL: u32 = 1 << 26;
pub(crate) const SHELL: u32 = 1 << 28;
pub(crate) const QUERY_ONLY: u32 = 1 << 29;
pub(crate) const GLOW: u32 = 1 << 30;
// Per-instance shading data. None of these values selects a render pass.
const FINISH: u32 = GLOW | (0xffff << 10);
pub(crate) const FILM: u32 = 1 << 31;

pub(super) fn finite_pair(v: u32) -> bool {
    v & 0x7c00 != 0x7c00 && v & 0x7c00_0000 != 0x7c00_0000
}
impl Surface {
    pub(crate) fn shell(&self) -> bool {
        self.flags & (PHYSICAL | SHELL) == SHELL
    }
    pub(crate) fn building(&self) -> bool {
        self.flags & FLOOR != 0 || self.shell()
    }
    pub(crate) fn equipment(&self) -> bool {
        !self.building() && self.flags & (128 | 512 | QUERY_ONLY) == 0
    }
    fn belt(&self) -> bool {
        self.flags & (256 | (3 << 27)) == (256 | (1 << 28))
    }

    fn maps(&self) -> u32 {
        if self.belt() {
            self.albedo & 255
        } else {
            self.albedo
        }
    }

    // Match surface_at after applying per-instance UV motion. A belt
    // speed or roller angle can differ even when all fragments match.
    pub(super) fn fragment(&self) -> [u32; 4] {
        if self.flags & 256 == 0 {
            [
                self.albedo,
                self.light_map,
                self.flags,
                self.light.to_bits(),
            ]
        } else {
            [self.maps(), 0, self.flags, 1_f32.to_bits()]
        }
    }

    pub(super) fn scrolling(&self) -> bool {
        self.belt() && self.albedo >> 8 != 0
    }

    pub(super) fn valid(&self, layers: u32) -> bool {
        if self.flags & FILM != 0 {
            return self.flags == (FILM | 128)
                && self.albedo == 0
                && self.light_map == 0
                && matches!(self.light, 0. | 1.);
        }
        if self.flags & QUERY_ONLY != 0 {
            return self.flags & !(QUERY_ONLY | 32 | 64) == 0
                && self.albedo == 0
                && self.light_map == 0
                && self.light == 0.;
        }
        if self.flags & (1 << 26) != 0 {
            // On tiled UVs the world-space bit selects a scrolling albedo.
            // Its three unused map indices store a signed Q8.16 rate.
            let maps = self.maps();
            // All bound maps use the same atlas page.
            if (self.flags & !GLOW) >> 29 != 0
                || maps
                    .to_le_bytes()
                    .iter()
                    .any(|&index| u32::from(index) >= layers)
            {
                return false;
            }
        } else if self.shell() {
            return self.flags & !(SHELL | (7 << 10) | 4 | 16 | 32 | 64 | 128) == 0
                && (1..=5).contains(&((self.flags >> 10) & 7))
                && self.albedo < layers
                && self.light_map < layers
                && self.light.is_finite();
        } else if self.albedo >= layers || self.flags & !(1023 | MODULES | GLOW) != 0 {
            return false;
        }
        if self.flags & 256 == 0 {
            return self.light_map < layers && self.light.is_finite();
        }
        // A tiled surface stores two pairs of finite half floats in place of baked lighting.
        let roller = self.flags & (3 << 27) == 1 << 27 && self.light_map >> 16 == 0x8000;
        self.albedo & 255 != 0
            && finite_pair(self.light_map)
            && if roller {
                self.light.to_bits() < crate::rollers::MAX
            } else {
                finite_pair(self.light.to_bits())
            }
    }
}

/// Keep the mesh and texture bytes in the incoming packet until the GPU
/// has accepted them. Only poses and draw metadata survive setup.
#[derive(Debug)]
pub struct Upload<'a> {
    pub vertices: Cow<'a, [Vertex]>,
    pub indices: Cow<'a, [u32]>,
    pub texels: &'a [u8],
    pub(crate) resolution: u32,
    pub scene: Scene,
}

#[derive(Debug)]
pub struct Scene {
    pub samples: u32,
    pub shot: [f32; 8],
    pub dimension: u32,
    pub layers: u32,
    pub surfaces: Vec<Surface>,
    /// Reversed view depth. The shadow projection keeps forward depth.
    pub camera: [f32; 16],
    pub shadow: Option<[f32; 16]>,
    pub draws: Vec<Draw>,
    pub instances: Vec<Instance>,
}

const HEADER_BYTES: usize = 32 * 4;
// Bound allocations, including benchmark copies, before reserving any rows.
pub(crate) const MAX_BUFFER_BYTES: usize = 128 * 1024 * 1024;

fn table_bytes<T>(count: usize) -> Result<usize, String> {
    count
        .checked_mul(size_of::<T>())
        .filter(|&n| n <= MAX_BUFFER_BYTES)
        .ok_or_else(|| "OIR2 table exceeds 128 MiB".to_owned())
}

fn allocate<T>(count: usize) -> Result<Vec<T>, String> {
    table_bytes::<T>(count)?;
    let mut rows = Vec::new();
    rows.try_reserve_exact(count).map_err(|e| e.to_string())?;
    Ok(rows)
}

// A scene can start at any byte offset in a network or Wasm buffer.
fn read<T: Pod>(bytes: &[u8]) -> T {
    let row = bytemuck::pod_read_unaligned(bytes);
    #[cfg(target_endian = "big")]
    let row = {
        let mut swapped = row;
        for word in bytemuck::bytes_of_mut(&mut swapped).as_chunks_mut::<4>().0 {
            word.reverse();
        }
        swapped
    };
    row
}

pub(crate) fn table<T: Pod>(input: &mut &[u8], count: usize) -> Result<Vec<T>, String> {
    let mut rows = allocate(count)?;
    let (bytes, rest) = input.split_at(count * size_of::<T>());
    rows.extend(bytes.chunks_exact(size_of::<T>()).map(read::<T>));
    *input = rest;
    Ok(rows)
}

fn static_table<'a, T: Pod>(input: &mut &'a [u8], count: usize) -> Result<Cow<'a, [T]>, String> {
    #[cfg(target_endian = "little")]
    {
        let (bytes, rest) = input.split_at(count * size_of::<T>());
        if let Ok(rows) = bytemuck::try_cast_slice(bytes) {
            *input = rest;
            return Ok(Cow::Borrowed(rows));
        }
    }
    table(input, count).map(Cow::Owned)
}

impl Instance {
    pub(crate) fn valid(&self) -> bool {
        self.model.iter().chain(&self.color).all(|v| v.is_finite())
            && self.model[3] == 0.0
            && self.model[7] == 0.0
            && self.model[11] == 0.0
            && self.model[15] == 1.0
    }
}

fn texture_bytes(dimension: u32, layers: u32) -> Result<usize, String> {
    if !dimension.is_power_of_two() || dimension > 1024 || layers == 0 || layers > 256 {
        return Err("Invalid OIR2 texture layout".into());
    }
    let bytes = (4 * dimension as usize * dimension as usize - 1) / 3 * 4;
    table_bytes::<u8>(bytes * layers as usize)
}

impl<'a> Upload<'a> {
    /// Reserve the final pyramid on the GPU. Only the supplied levels are
    /// visible until each finer level has arrived for every material.
    pub fn with_resolution(mut self, dimension: u32) -> Result<Self, String> {
        texture_bytes(dimension, self.scene.layers)?;
        if dimension < self.scene.dimension {
            return Err("Resolution is smaller than the opening scene".into());
        }
        self.resolution = dimension;
        Ok(self)
    }

    pub fn parse(bytes: &'a [u8]) -> Result<Self, String> {
        Self::parse_edit(bytes, &[])
    }

    pub(crate) fn parse_edit(bytes: &'a [u8], prior: &[Draw]) -> Result<Self, String> {
        if bytes.len() < HEADER_BYTES || &bytes[..4] != b"OIR2" {
            return Err("Invalid OIR2 header".into());
        }
        let counts: [u32; 4] = read(&bytes[4..20]);
        let [nv, ni, nd, ns] = counts.map(|n| n as usize);
        if nd == 0 || nd > ns || (nv == 0) != (ni == 0) || !ni.is_multiple_of(3) {
            return Err("Expected nonempty OIR2 triangle batches".into());
        }
        let [dimension, layers, flags]: [u32; 3] = read(&bytes[20..32]);
        let placements = flags & compile::PLACEMENTS != 0;
        if flags & !(7 | compile::LOCAL_MESHES | compile::PLACEMENTS) != 0
            || (placements && (flags & compile::LOCAL_MESHES == 0 || dimension != 1))
            || (nv == 0 && (!placements || prior.is_empty()))
        {
            return Err("Invalid OIR2 flags".into());
        }
        let total = texture_bytes(dimension, layers)?;
        // Six capped buffers fit in usize even on wasm32. Check the entire
        // length before allocating so a short packet cannot request large tables.
        let header = HEADER_BYTES + (flags & 1) as usize * 64;
        let fixed = header
            + table_bytes::<Vertex>(nv)?
            + table_bytes::<u32>(ni)?
            + table_bytes::<Draw>(nd)?
            + total;
        let expanded = table_bytes::<Instance>(ns)? + table_bytes::<Surface>(ns)?;
        let row_bytes = bytes
            .len()
            .checked_sub(fixed)
            .ok_or("Truncated OIR2 tables")?;
        let valid_rows = if placements {
            row_bytes.is_multiple_of(4) && (20 * nd..=84 * ns).contains(&row_bytes)
        } else {
            row_bytes == expanded
        };
        if !valid_rows {
            return Err("OIR2 length does not match table sizes".into());
        }
        let mut camera: [f32; 16] = read(&bytes[32..96]);
        // OIR2 captures without bit 2 store a forward-depth camera.
        if flags & 4 == 0 {
            for column in camera.as_chunks_mut::<4>().0 {
                column[2] = column[3] - column[2];
            }
        }
        let shot: [f32; 8] = read(&bytes[96..HEADER_BYTES]);
        if shot[6] <= 0.0 || shot[7] <= 0.0 || !camera.iter().chain(&shot).all(|v| v.is_finite()) {
            return Err("Non-finite camera matrix".into());
        }
        let shadow = (flags & 1 == 1).then(|| read::<[f32; 16]>(&bytes[HEADER_BYTES..header]));
        if shadow.is_some_and(|v| !v.iter().all(|x| x.is_finite())) {
            return Err("Invalid shadow camera".into());
        }
        let mut input = &bytes[header..];
        let vertices = static_table::<Vertex>(&mut input, nv)?;
        if vertices.iter().any(|v| {
            !v.position
                .iter()
                .chain(&v.normal)
                .chain(&v.uv)
                .chain(&v.light_uv)
                .all(|x| x.is_finite())
        }) {
            return Err("Non-finite vertex".into());
        }
        let mut indices = static_table::<u32>(&mut input, ni)?;
        let mut draws = table::<Draw>(&mut input, nd)?;
        if flags & compile::LOCAL_MESHES != 0 {
            compile::batches(
                &vertices,
                &mut indices,
                &mut draws,
                if placements { prior } else { &[] },
            )?;
        } else if indices.iter().any(|&i| i as usize >= nv) {
            return Err("Triangle index out of bounds".into());
        }
        let mut next = 0;
        for (i, d) in draws.iter().enumerate() {
            if (!placements || d.resident().is_none())
                && (d.index_count == 0
                    || !d.first_index.is_multiple_of(3)
                    || !d.index_count.is_multiple_of(3)
                    || d.first_index
                        .checked_add(d.index_count)
                        .is_none_or(|end| end as usize > ni))
            {
                return Err(format!("Invalid triangle range in draw {i}"));
            }
            if !d.sphere.iter().all(|x| x.is_finite()) || d.sphere[3] < 0.0 {
                return Err(format!("Invalid bounding sphere in draw {i}"));
            }
            if d.first_instance != next
                || d.instance_count == 0
                || d.instance_count > counts[3] - next
            {
                return Err(format!("Invalid instance range in draw {i}"));
            }
            next += d.instance_count;
        }
        if next != counts[3] {
            return Err("Draws do not cover all instances".into());
        }
        let (instances, surfaces) = if placements {
            let (rows, rest) = input.split_at(row_bytes);
            input = rest;
            compile::placements(rows, &draws, ns)?
        } else {
            (
                table::<Instance>(&mut input, ns)?,
                table::<Surface>(&mut input, ns)?,
            )
        };
        if let Some(i) = instances.iter().position(|instance| !instance.valid()) {
            return Err(format!("Invalid instance {i}"));
        }
        if surfaces.iter().any(|s| !s.valid(layers)) {
            return Err("Invalid material layer".into());
        }
        for draw in &draws {
            let start = draw.first_instance as usize;
            let end = start + draw.instance_count as usize;
            let flags = surfaces[start].flags;
            if surfaces[start..end].iter().any(|s| {
                (s.flags ^ flags) & (FLOOR | 128 | 512 | QUERY_ONLY) != 0
                    || s.shell() != surfaces[start].shell()
                    || (s.flags & 512 != 0 && s.flags & (4 | 128 | 8) != (4 | 128))
            }) {
                return Err("Invalid surface flags or mixed opacity in draw".into());
            }
        }
        let scene = Scene {
            samples: if flags & 2 == 2 { 4 } else { 1 },
            camera,
            shadow,
            draws,
            instances,
            surfaces,
            dimension,
            layers,
            shot,
        };
        Ok(Self {
            vertices,
            indices,
            texels: input,
            resolution: dimension,
            scene,
        })
    }

    pub fn tiled(mut self, copies: u32) -> Result<Self, String> {
        if copies != 1 {
            self.scene = self.scene.tiled(copies)?;
        }
        Ok(self)
    }
}

#[derive(Default, Debug)]
pub struct MaterialChanges {
    pub texture_changed: bool,
    pub(super) enclosure: bool,
    pub(super) equipment: bool,
    pub(super) fragment_changed: bool,
    pub scrolling_delta: isize,
}

#[derive(Default, Debug)]
pub struct RowChanges {
    pub(super) enclosure: bool,
    pub(super) equipment: bool,
    pub(super) equipment_delta: isize,
}

impl Scene {
    /// A chunk refers to the resident texture array. Geometry and row indices start at zero
    /// in each chunk. First validate all limits so callers can discard an invalid edit.
    pub(crate) fn check_chunk(&self, addition: &Scene, clear: bool) -> Result<(), String> {
        let base = if clear { 0 } else { self.instances.len() };
        table_bytes::<Instance>(base + addition.instances.len())?;
        if addition.samples != self.samples
            || addition.layers > self.layers
            || addition.dimension != 1
        {
            return Err("Incompatible scene chunk".into());
        }
        Ok(())
    }

    pub(crate) fn append(&mut self, mut add: Scene, first_index: u32, clear: bool) {
        if clear {
            debug_assert_eq!(first_index, 0);
            self.instances = add.instances;
            self.surfaces = add.surfaces;
            self.draws = add.draws;
            return;
        }
        for d in &mut add.draws {
            d.first_index = match d.resident() {
                Some(i) => self.draws[i].first_index,
                None => d.first_index + first_index,
            };
            d.first_instance += self.instances.len() as u32;
        }
        self.draws.extend(add.draws);
        self.instances.extend(add.instances);
        self.surfaces.extend(add.surfaces);
    }

    /// A row stays in its render pass. An opacity or sidedness change moves it to another batch.
    pub fn materials(&mut self, rows: &[u32], words: &[u32]) -> Result<MaterialChanges, String> {
        if rows.len().checked_mul(4) != Some(words.len()) || rows.windows(2).any(|p| p[0] >= p[1]) {
            return Err("Expected sorted material rows and four words per row".into());
        }
        let values: &[Surface] = bytemuck::cast_slice(words);
        for (&row, next) in rows.iter().zip(values) {
            let old = self
                .surfaces
                .get(row as usize)
                .ok_or("Invalid material row")?;
            if (next.flags ^ old.flags) & !FINISH != 0 || !next.valid(self.layers) {
                return Err("Invalid material or render pass change".into());
            }
            if old.flags & 7 == 4
                && old.albedo == 0
                && old.light_map == 0
                && (next.albedo != 0 || next.light_map != 0)
            {
                return Err("A flat draw cannot bind a texture".into());
            }
        }
        let mut changes = MaterialChanges::default();
        for (&row, &value) in rows.iter().zip(values) {
            let old = std::mem::replace(&mut self.surfaces[row as usize], value);
            changes.equipment |= old.equipment() && old != value;
            changes.enclosure |= (old.shell() && old != value)
                || (old.flags & FLOOR != 0 && old.light != value.light);
            changes.texture_changed |= (old.albedo ^ value.albedo) & 255 != 0;
            if crate::DIRECT {
                changes.fragment_changed |= old.fragment() != value.fragment();
            }
            changes.scrolling_delta += value.scrolling() as isize - old.scrolling() as isize;
        }
        Ok(changes)
    }

    /// Each pair inserts hidden copies immediately after a row in the old
    /// layout. A group can share a draw with other materials. Copy its own
    /// surface, and keep every draw in the same order and render pass.
    pub fn grow(&mut self, inserts: &[u32]) -> Result<(), String> {
        let (pairs, tail) = inserts.as_chunks::<2>();
        if !tail.is_empty() || pairs.is_empty() {
            return Err("Expected instance growth pairs".into());
        }
        let mut total = self.instances.len();
        let mut last = None;
        for &[row, count] in pairs {
            if count == 0 || row as usize >= self.instances.len() || last.is_some_and(|v| v >= row)
            {
                return Err("Invalid instance growth range".into());
            }
            total = total
                .checked_add(count as usize)
                .ok_or("Too many instances")?;
            last = Some(row);
        }
        let mut instances = allocate::<Instance>(total)?;
        let mut surfaces = allocate::<Surface>(total)?;
        let mut additions = pairs.iter().peekable();
        let hidden = Instance {
            model: [
                1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.,
            ],
            color: [0.; 4],
        };
        for draw in &mut self.draws {
            let mut start = draw.first_instance as usize;
            let end = start + draw.instance_count as usize;
            draw.first_instance = instances.len() as u32;
            while let Some(&&[row, count]) = additions.peek() {
                if row as usize >= end {
                    break;
                }
                let next = row as usize + 1;
                instances.extend_from_slice(&self.instances[start..next]);
                surfaces.extend_from_slice(&self.surfaces[start..next]);
                instances.resize(instances.len() + count as usize, hidden);
                surfaces.resize(instances.len(), self.surfaces[row as usize]);
                start = next;
                additions.next();
            }
            instances.extend_from_slice(&self.instances[start..end]);
            surfaces.extend_from_slice(&self.surfaces[start..end]);
            draw.instance_count = instances.len() as u32 - draw.first_instance;
        }
        self.instances = instances;
        self.surfaces = surfaces;
        Ok(())
    }

    /// Match the draw ranges, opening poses and materials. This identifies
    /// the row layout for local captures, not an asset signature.
    pub fn layout_key(&self) -> u32 {
        let tables: [&[u32]; 3] = [
            bytemuck::cast_slice(&self.draws),
            bytemuck::cast_slice(&self.instances),
            bytemuck::cast_slice(&self.surfaces),
        ];
        tables
            .into_iter()
            .flatten()
            .fold(2166136261, |key, word| (key ^ word).wrapping_mul(16777619))
    }

    /// Replace only the packed UV offsets of conveyor surfaces. Check the entire
    /// batch first so a malformed update cannot leave the CPU and GPU out of sync.
    pub fn fabric(&mut self, rows: &[u32], offsets: &[u32]) -> Result<(), String> {
        if rows.len() != offsets.len() || rows.windows(2).any(|p| p[0] >= p[1]) {
            return Err("Expected sorted conveyor rows with one offset each".into());
        }
        for (&row, &value) in rows.iter().zip(offsets) {
            let Some(&surface) = self.surfaces.get(row as usize) else {
                return Err("Invalid conveyor row".into());
            };
            let next = Surface {
                light: f32::from_bits(value),
                ..surface
            };
            if next.flags & 256 == 0 || !next.valid(self.layers) {
                return Err("Invalid conveyor offset".into());
            }
        }
        for (&row, &value) in rows.iter().zip(offsets) {
            self.surfaces[row as usize].light = f32::from_bits(value);
        }
        Ok(())
    }

    /// Validate the entire edit first. Repeated rows take the last supplied value.
    pub fn update(&mut self, rows: &[u32], values: &[f32]) -> Result<RowChanges, String> {
        if rows.len().checked_mul(20) != Some(values.len()) {
            return Err("Expected 20 floats per changed instance".into());
        }
        let changed: &[Instance] = bytemuck::cast_slice(values);
        for (&row, value) in rows.iter().zip(changed) {
            if row as usize >= self.instances.len() || !value.valid() {
                return Err(format!("Invalid instance update at row {row}"));
            }
        }
        let mut changes = RowChanges::default();
        for (&row, &value) in rows.iter().zip(changed) {
            let i = row as usize;
            let prev = &mut self.instances[i];
            let surface = self.surfaces[i];
            if surface.building() {
                // Cutaways only change the sign. A removed piece has zero opacity.
                changes.enclosure |= prev.model != value.model
                    || prev.color[..3] != value.color[..3]
                    || prev.color[3].abs() != value.color[3].abs();
            } else if surface.equipment() {
                let shown = value.color[3] > 0.;
                let was_shown = prev.color[3] > 0.;
                changes.equipment_delta += shown as isize - was_shown as isize;
                if !changes.equipment && (shown || was_shown) {
                    changes.equipment = *prev != value;
                }
            }
            *prev = value;
        }
        Ok(changes)
    }

    /// Share the geometry and repeat each draw's instances in a square XZ grid.
    pub fn tiled(self, copies: u32) -> Result<Self, String> {
        if copies == 0 {
            return Err("Expected at least one scene copy".into());
        }
        let count = self
            .instances
            .len()
            .checked_mul(copies as usize)
            .ok_or("Too many scene copies")?;
        let mut instances = allocate::<Instance>(count)?;
        let mut surfaces = allocate::<Surface>(count)?;
        let mut draws = allocate::<Draw>(self.draws.len())?;
        let width = f64::from(copies).sqrt().ceil() as u32;
        for &draw in &self.draws {
            let first = draw.first_instance as usize;
            let batch = &self.instances[first..first + draw.instance_count as usize];
            draws.push(Draw {
                first_instance: instances.len() as u32,
                instance_count: draw.instance_count * copies,
                ..draw
            });
            for tile in 0..copies {
                let x = (tile % width) as f32 * 20.0;
                let z = (tile / width) as f32 * 20.0;
                surfaces.extend_from_slice(&self.surfaces[first..first + batch.len()]);
                for &original in batch {
                    let mut instance = original;
                    instance.model[12] += x;
                    instance.model[14] += z;
                    instances.push(instance);
                }
            }
        }
        Ok(Self {
            draws,
            instances,
            surfaces,
            ..self
        })
    }

    pub fn visible_counts(&self, cull: bool) -> Vec<u32> {
        self.counts(cull, None, &[])
    }

    pub(crate) fn sample_counts(
        &self,
        width: u32,
        height: u32,
        index: &crate::picking::Index,
        sections: &[crate::picking::sections::Ends],
    ) -> Vec<u32> {
        self.counts(true, Some(([width as f64, height as f64], index)), sections)
    }

    // Check submitted WebGL runs against each local mesh box in double
    // precision. This is independent of the page bounds used during drawing.
    pub(super) fn in_view(
        &self,
        index: &crate::picking::Index,
        draw: usize,
    ) -> impl Fn(u32) -> bool + '_ {
        let planes = planes(&self.camera);
        let (lo, hi) = index.limits(draw);
        let center = std::array::from_fn(|k| if k < 3 { (hi[k] + lo[k]) * 0.5 } else { 0. });
        let half = index.half_size(draw, center).map(f64::from);
        move |row| {
            visible(
                &planes,
                center,
                &self.instances[row as usize].model,
                Some(half),
            )
        }
    }

    fn counts(
        &self,
        cull: bool,
        sample: Option<([f64; 2], &crate::picking::Index)>,
        sections: &[crate::picking::sections::Ends],
    ) -> Vec<u32> {
        let planes = planes(&self.camera);
        self.draws
            .iter()
            .enumerate()
            .map(|(i, draw)| {
                let first = draw.first_instance as usize;
                if self.surfaces[first].flags & QUERY_ONLY != 0 {
                    return 0;
                }
                let coverage = sample.map(|(size, index)| {
                    let half = index.half_size(i, draw.sphere).map(f64::from);
                    let (bound, extents, axis) = match sections.get(i).and_then(|s| s.fitting()) {
                        Some((bound, axis, extents)) => (bound, extents.map(f64::from), Some(axis)),
                        None => (draw.sphere, half, None),
                    };
                    let covers = move |model: &[f32; 16]| {
                        covers_sample(
                            &self.camera,
                            model,
                            bound,
                            size,
                            self.samples,
                            extents,
                            axis,
                        )
                    };
                    (half, covers)
                });
                let half = coverage.map(|(half, _)| half);
                self.instances[first..first + draw.instance_count as usize]
                    .iter()
                    .filter(|row| {
                        row.color[3] > 0.
                            && (!cull || visible(&planes, draw.sphere, &row.model, half))
                            && coverage.is_none_or(|(_, covers)| covers(&row.model))
                    })
                    .count() as u32
            })
            .collect()
    }
}

type Plane = [f64; 4];

pub(super) fn planes(camera: &[f32; 16]) -> [Plane; 6] {
    let row = |r: usize| -> Plane { std::array::from_fn(|c| camera[c * 4 + r] as f64) };
    let w = row(3);
    let side = |r: usize, sign: f64| -> Plane {
        let axis = row(r);
        std::array::from_fn(|c| w[c] + sign * axis[c])
    };
    // WebGPU uses 0 <= z <= w.
    [
        side(0, 1.0),
        side(0, -1.0),
        side(1, 1.0),
        side(1, -1.0),
        row(2),
        side(2, -1.0),
    ]
}

fn visible(
    planes: &[Plane; 6],
    sphere: [f32; 4],
    model: &[f32; 16],
    half: Option<[f64; 3]>,
) -> bool {
    let [cx, cy, cz, r] = sphere.map(f64::from);
    let m = model.map(f64::from);
    // The GPU uses the mesh bounds. A scene without a picking index
    // can only estimate visibility from its recorded spheres.
    planes.iter().all(|p| {
        let dot = |i: usize| m[i] * p[0] + m[i + 1] * p[1] + m[i + 2] * p[2] + m[i + 3] * p[3];
        let (x, y, z) = (dot(0), dot(4), dot(8));
        let d = x * cx + y * cy + z * cz + dot(12);
        let extent = match half {
            Some([a, b, c]) => x.abs() * a + y.abs() * b + z.abs() * c,
            None => r * (x * x + y * y + z * z).sqrt(),
        };
        d >= -extent
    })
}

// Independent CPU check for the compute pass, outside the frame loop.
fn covers_sample(
    camera: &[f32; 16],
    model: &[f32; 16],
    sphere: [f32; 4],
    size: [f64; 2],
    samples: u32,
    half: [f64; 3],
    fitting: Option<usize>,
) -> bool {
    let [x, y, z, radius] = sphere.map(f64::from);
    let axis = |i: usize| -> Plane {
        std::array::from_fn(|j| {
            (0..4)
                .map(|k| camera[i + 4 * k] as f64 * model[k + 4 * j] as f64)
                .sum()
        })
    };
    let center = |p: &Plane| p[0] * x + p[1] * y + p[2] * z + p[3];
    let support = |mut p: Plane| {
        let extent = p[0].abs() * half[0] + p[1].abs() * half[1] + p[2].abs() * half[2];
        let Some(i) = fitting else {
            return extent;
        };
        let along = p[i].abs() * half[i];
        p[i] = 0.;
        extent.min(along + radius * (p[0] * p[0] + p[1] * p[1] + p[2] * p[2]).sqrt())
    };
    let depth = axis(3);
    let w = center(&depth);
    let near = w - support(depth);
    if near <= 0. {
        return true;
    }
    let axes = [axis(0), axis(1)];
    let projected = |i: usize, sign: f64| {
        let p = axes[i];
        let c = center(&p) / w;
        let axis = std::array::from_fn(|j| (p[j] - c * depth[j]) * (sign * 0.5 * size[i] / near));
        ((1. + sign * c) * size[i] * 0.5, axis)
    };
    let (px, dx) = projected(0, 1.);
    let (py, dy) = projected(1, -1.);
    let rx = support(dx) + 0.01;
    let ry = support(dy) + 0.01;
    let diagonal = fitting.is_some() && rx < 0.5 && ry < 0.5;
    let hit = |u: f64, v: f64| {
        let x = (px - u) - (px - u).round();
        let y = (py - v) - (py - v).round();
        x.abs() <= rx
            && y.abs() <= ry
            && (!diagonal
                || ((x + y).abs() <= support(std::array::from_fn(|j| dx[j] + dy[j])) + 0.02
                    && (x - y).abs() <= support(std::array::from_fn(|j| dx[j] - dy[j])) + 0.02))
    };
    if samples == 1 {
        return hit(0.5, 0.5);
    }
    [(3., 1.), (7., 3.), (1., 5.), (5., 7.)]
        .iter()
        .any(|(a, b)| hit(a / 8., b / 8.))
}
