# Industrial viewport parity

React owns the tools and panels. [IRenderView](../src/render/api.ts) accepts
project edits, tool state, camera poses and `BoxFrame` samples from Play,
single stepping or replay. The [scene compiler](../src/render/scene/) resolves
part definitions into meshes and [instance tables](webgpu-instancing.md).
A scene uses metres and Y up. The [Rust renderer](../engine/renderer/src/)
owns GPU resources and draws the scene, selection and tool overlays.

## Viewport hosts

The browser uses the same [view loader](../src/render/wgpu/load.ts)
and [canvas session](../src/render/wgpu/session.ts). The loader requests one
WebAssembly build for the selected graphics API. It prefers WebGPU when
available and selects WebGL 2 for immersive VR or a saved WebGL preference.
Use `?webgpu` to request WebGPU even on a headset or `?nowebgpu` to test WebGL 2.
If WebGPU initialization fails, the [view](../src/render/wgpu/view.ts)
tries WebGL 2. If neither loads, Retry preserves the open editor store.
Device recovery restores the table, texture pages and camera.

The [desktop app](native-desktop.md#window-and-input)
links the renderer directly. The page handles input on a transparent canvas.
The [native port](../src/render/wgpu/native.ts) sends the same geometry packets,
texture layers and row edits to a Rust render thread. It presents the viewport
beneath the editor with DirectX 12, Vulkan or Metal. The [motion reader](world-motion.md) can follow
live simulation poses between editor updates.

## Building the viewport

The [engine workspace](../engine/Cargo.toml) builds physics and rendering
from one lockfile. The default Cargo members are headless. With the
`wasm32-unknown-unknown` Rust target installed, run
`npm run build-renderer -- --setup` once to install the matching binding
generator and compile both modules. Use `npm run build-renderer` for later
shader and renderer edits. Include the updated modules, bindings and digests in
[`engine/renderer/web`](../engine/renderer/web/) with the source change.
`npm run build-renderer -- --verify-source` verifies both checked-in modules
against the source and bindings without compiling. Normal TypeScript edits
require no Rust tools. Rebuild the desktop executable separately with
`npm run native:build` when testing that host.
The [desktop comparison](../e2e/verify-native-editor.mjs) checks the staged
renderer against the browser on the same scenes.

## Data flow

* Each mesh uses 44-byte vertices and a shared index range. A draw
  reserves rows for a mesh and compatible surfaces. A row stores a 4 by 4
  transform, linear RGBA and four material words. [Texture pages](industrial-fidelity.md)
  hold up to 256 standard layers or 64 detail layers. The renderer can change the rows, material fields, scrolling
  offsets, vertex data and camera without retransmitting the scene.
* A surface with the `MODULES` flag takes its texture as one texel per module of
  a [printed code](cargo-bodies.md#printed-codes). The shader blends two modules over one
  screen pixel at their edge, so the code stays sharp when it is enlarged. Smaller than one
  pixel to the module it samples like any other texture.
* For selection framing, thumbnails and asset fitting, the [scene compiler](../src/render/scene/bounds.ts)
  collects model matrices and local mesh bounds in batches of 64. The [Rust drawing module](../engine/drawing/src/mesh.rs)
  computes each world axis from the three local intervals in double precision.
  This preserves the transformed corner extrema under reflections, shear and nonuniform scales.
* The view batches changed poses. For fragmented updates, a compute pass
  scatters them on WebGPU. Visibility is compacted by draw before indirect
  rendering. The direct and reflected views project the same local
  [mesh bounds](floor-reflections.md#equipment-visibility) used for picking.
  Each view selects its own rows so the floor can reflect offscreen objects.
  Objects in the main view whose projected bounds miss every
  [WebGPU raster sample](https://www.w3.org/TR/webgpu/#rasterization)
  need no triangles. A long shaft can remain visible while one or both detailed
  ends miss all samples. Each end uses independent support bounds along
  the screen axes and diagonals. The original geometry remains pickable.
  WebGPU and native can reuse [stationary equipment shadows](floor-reflections.md#stationary-shadows-on-webgpu-and-native)
  across cargo updates. The direct view and the floor mirror read the same
  completed shadow map. Moving a cached batch invalidates it through the
  row index used for picking.
  WebGL trims unused rows and splits [large draws](floor-reflections.md#webgl-instance-ranges)
  using the world bounds of picking pages. The camera and light each
  retain their own visible ranges. Batches with the same [material](world-motion.md#repeated-materials-on-webgl)
  use one fragment uniform. Belts and rollers retain individual motion.
  The two paths share the ID and picking rules. Query geometry never draws.
* The main view uses a 32-bit floating-point depth buffer with reversed Z.
  The [camera](../src/render/scene/projection.ts) maps the near plane
  to one and the far plane to zero before rounding the matrix to 32 bits.
  This preserves the separation of thin printed layers and keeps the
  far limit fixed when inspecting a nearby part. WebXR eyes use the
  same convention. The grid follows the same depth test. Shadows and
  reflected equipment have their own projections. Picking uses rays.
* The editor sets bit 3 in the OIR2 flags for mesh-local triangles. It sends
  each shape once in first-use order. The two draw offset fields carry the
  shape ordinal and vertex count. The [shared Rust compiler](../engine/renderer/src/scene/compile.rs)
  checks each triangle against its own mesh, calculates the bounding sphere
  and resolves the index and instance ranges for each pass. Opening a scene,
  appending geometry and compacting the table all use this path. Captures
  with bit 3 clear already contain resolved draws.

  Bit 4 selects compact placements for live edits. A draw can refer to a
  resident mesh by setting the high bit of its mesh ordinal and supplying
  the earlier draw index. A placement run shares a basis and material, or
  repeats a sequence up to 32 rows back within the draw. Each occupied
  row supplies an absolute translation. Spare capacity stays hidden.
  Expansion preserves draw order, selection ties and per-instance paint.
  Compaction starts with fresh mesh indices. Captures remain self-contained.

  A new draw's packet includes its latest poses, visibility, paint and
  fabric offsets. [SceneTable](../src/render/scene/table.ts) queues separate
  row updates only for resident draws, including when a draw grows. A full
  compaction consumes pending edits and invalidates cached drag bindings.

  Bit 2 in the OIR2 flags marks a reversed view matrix. The offline
  readers convert forward-depth captures once on load.
* For large batches of small opaque fittings, the [mesh compiler](../engine/renderer/src/picking/sections.rs)
  joins adjacent curved quads only where they can share a boundary without
  opening a seam. The [indirect pass](../engine/renderer/src/indirect.wgsl)
  can select that index range when the projected cross section has a radius
  below 0.95 pixels on both axes. Picking retains the complete triangle mesh.
  Shadows and floor reflections keep their own visibility decisions.
* Some WebGL drivers round the conversion to GL clip coordinates before
  the depth test. This can lose the separation between a label and a
  panel even with floating-point depth. The [device check](../engine/renderer/src/clip_depth.rs)
  tests one pixel just inside the far plane. A failed test selects a
  [fragment shader](../engine/renderer/src/fragment_depth.wgsl) that
  recovers perspective depth from reciprocal distance. It discards
  fragments beyond the far plane. Other drivers keep hardware depth
  interpolation and early rejection. Structural edits reuse the shader
  on the same device.
* The editor may retain an unchanged canvas on either graphics API.
  [Viewer](../engine/renderer/src/web.rs) checks the camera and culling
  mode before acquiring an image. A visible edit invalidates the last
  presentation, even if a pick flushed the edit before the next view tick.
  An advancing clock invalidates it when a belt has a nonzero shader rate.
  Stereo presentation and explicit offscreen draws always render.
* Commands that reference resized buffers are recorded again. Pipelines
  survive growth. Picking, multi-selection and highlighting resolve the
  [current row of each slot](webgpu-instancing.md#what-happens-during-a-resize).
  Disabled geometry stays out of both picking and outlines.
* The scene compiler tracks changes to part parameters and neighbour geometry.
  A length edit can also move a guard opening or roller grid on an adjacent
  conveyor. The [junction resolver](seam-resolvers.md) retains each local belt
  path and batches the changed neighbours of each host for the Rust geometry
  module. Unaffected instances remain in the table. The asset loader starts
  the enclosure while the selected WebAssembly module downloads.
* [Curved belts and rollers](../engine/world/src/contact_scene/conveyor/curve.rs)
  share a rotation field across the arc and have a linear drive slot for
  each tangent stub. The roller snap face ends 2 mm beyond the arc while
  the physical deck covers at least 85 mm at each end. A
  [spur](../engine/world/src/contact_scene/conveyor/spur.rs) has one
  sheared prism. Its two rails can reach different points on the host
  guard without moving the deck. The editor placement gate checks both
  kinds of seam, including merged guards and a mounted diverter.
* The warehouse renderer and both physics solvers use the same
  [column grid and wall rules](../engine/part-geometry/src/building.rs).
  Opening a dock leaf cuts only its span from the wall. Hiding a wall or floor
  changes the view and leaves its collision boxes in place. The floor slab
  expands to cover the rotated building. `node scripts/verify-world-conveyors.mjs`
  compares the body poses and guided layouts for these scenes.
* The [Rust stock compiler](../engine/world/src/contact_scene/stock.rs)
  matches the stopped editor's box and pallet shape keys, case positions and
  wrap color. A load with filed cargo uses its descendants in scene order
  and generates no extra cases. The same parity check compares the body
  words, beam geometry and first 60 simulation checkpoints on all six
  pallet footprints, tilted loads and fixed product feeds.
* The [station compiler](../engine/world/src/contact_scene/stations.rs)
  derives moving links, contact boxes and beam origins from the same rig
  parameters. Flex side guides precede the roller decks in body order,
  while each deck keeps its own facet slot. The [motion bindings](../engine/world/src/contact_scene/motion.rs)
  keep the pickup zone and joint targets aligned when a robot is scaled
  or a truck's fork spacing changes. The parity cases include bent flex
  sections, scanner fields, pallet magazines, transfer chains, rotating
  decks and taught robot jobs.
* Run `cargo test --manifest-path engine/world/Cargo.toml --lib complete_palletizer_replay -- --ignored`
  to compare the full palletizer with a fresh editor capture. Rust receives
  the shipped catalog and the authored scene. The test checks the complete
  physical layout, then compares every step with the controller disconnected
  and with the program running through button and gate operations.
* The [draw budget check](../e2e/verify-draw-budget.mjs) measures the live
  renderer after the scene assets have settled. The [native editor check](../e2e/verify-native-editor.mjs)
  compares views and verifies simulation checkpoints across hosts.

## Contact shading and highlights

The [material shader](../engine/renderer/src/factory.wgsl) uses the slope of
the receiving surface to bias each of the nine shadow comparisons. The bias
scales with shadow texel size. Large warehouses need more clearance than
small workcells at the same resolution. The direct view also broadens
specular highlights when the interpolated normal changes rapidly across a
pixel. This limits flicker on distant curved metal. The lower-resolution
floor reflection has its own roughness limit.

On desktop WebGPU, **Settings → Graphics → Ambient occlusion** adds soft
shading where equipment, cargo and the floor meet. It is off by default
to limit the GPU cost on dense lines. Reload after changing the preference.
Use `?ao` and `?noao` to compare the same camera without
changing the saved setting. The effect needs the full quality tier with
four-sample MSAA. It skips orthographic views, stereo eyes, thumbnails
and camera feeds.

The [contact shader](../engine/renderer/src/ambient.wgsl) reconstructs
surface orientation from the opaque depth buffer. It examines eight
nearby samples within 22 cm and stores occlusion and distance at half
width and height. The extra texture uses about 0.84 MB at 1120 × 752
and 2.07 MB at 1920 × 1080. The [composite](../engine/renderer/src/ambient.rs)
rejects neighbours at different depths and blends into the multisampled
colour attachment before glass, indicators, the grid and tools. It has
no frame history. The renderer can still skip an unchanged view.

## Coverage

Each check refers to the Rust renderer. The evidence names a representative
test or probe. Browser gates live under `e2e/verify-*.mjs`. Unit tests cover
the scene data that drives the visible behavior.

| Tested | Capability | Evidence |
|---|---|---|
| [x] | Bootstrap, device loss, resize, failed downloads and retry | `wgpu-editor` on WebGPU and WebGL 2 |
| [x] | Project creation, demo, save, reload, replace, reveal and cancellation | `wgpu-editor`, `first-load`, `compare-viewports` |
| [x] | Add, remove, group, live edits, undo and refresh | `wgpu-editor`, `interaction-budget`, `webgpu-duplicate-instant-reveal` |
| [x] | Mesh descriptions, glTF hierarchy, compression, UVs, normals and embedded maps | SDK mesh, asset and glTF tests, gallery thumbnails |
| [x] | Imported models, URDF, USD and procedural geometry | `usd-import`, URDF import checks and rig unit tests |
| [x] | Lighting, PBR, labels, transparency, material maps, sRGB and tint | Native pixel checks, lamp and texture tests |
| [x] | Enclosure, openings, dock doors, shadows, reflection and occlusion | Native pixel checks and [floor comparisons](floor-reflections.md#verification) on WebGPU and WebGL |
| [x] | Orbit, pan, zoom, focus, projection, scene cameras and compass | Camera, projection and viewport tests |
| [x] | Click, box select, group, link, cargo, surface and occlusion | `wgpu-editor`, `cargo-bodies`, selection and rig unit tests |
| [x] | Selection, overlapping outlines, active selection and highlights | `webgpu-texture-retire`, `wgpu-editor` |
| [x] | Translate, rotate, local and world frames, constraints, readout and cancellation | Gizmo and snap unit tests, `wgpu-editor` |
| [x] | Resize, elevation and junction handles | `webgpu-resize-drag-mints`, `webgpu-leg-grow`, guard junction tests |
| [x] | Palette drag, previews, alignment, snapping and surface query | Placement and snap unit tests, `wgpu-editor` |
| [x] | Wrapped pallet loads and AGV and robot warning decals | `verify-depth-precision.mjs` on WebGPU and WebGL, replay of the truck and robot turns, `--motion` during turns, native panel test at 48 m |
| [x] | Grid, measurements, annotations and projected labels | Ruler and overlay unit tests |
| [x] | Robot pose, joints, jog, inverse kinematics, gripper and handles | `stop-pose-reset`, `jointed-hardware-follows`, robot IK tests |
| [x] | Conveyor travel, rollers, flow, lamps, sensors and beams | `conveyor-belt`, `beam-probe-hold`, `rollerConveyorRigParity.test.ts` |
| [x] | Authored and spawned cargo, grips, grabs, wrapping and deformation | `cargo-bodies`, `shelf-pick`, `agv-rack-putaway`, `stretch-wrap`, cargo tests |
| [x] | Play, pause, step, stop, restart, recording, seek and replay | `wgpu-editor`, `recording`, `sim-hang` |
| [ ] | Walk, freelook, use, carry, pilots and collaboration | `walk-session`, walk and pilot checks. Verify live camera sharing |
| [ ] | Camera feeds, thumbnails, screenshots, presentation, XR and touch | `wgpu-editor`, `shot-part`, `shot-project`, simulated XR. Physical headset and mobile measurements remain open |
| [x] | Draw and triangle statistics, timings, resource tracking and validation | `compare-viewports`, `webgpu-texture-retire`, GPU error guard |
| [x] | Instances, incremental updates, culling, indirect draws, repeated loads | `draw-budget`, `sparse-poses`, `compare-viewports` |
| [ ] | Browser, desktop, native and isolated simulations | Browser gates, desktop comparison and native GPU tests. Recheck the desktop package after dependency removal |


## Reproducing a comparison

Build the editor with `npm run build`. Run
`node e2e/probes/compare-viewports.mjs --passes 2 --stations 500 --frames 150`.
Set `OIP_REFERENCE_DIST` to a separate build of the reference editor to
compare both applications in alternating order. With no reference, only the
current application runs. The probe uses production hosting rules. It fixes
the pose, projection and viewport size, waits for assets and saves stopped
and paused images with `cleanShot` outside the timing loop. It also measures
the active controller, device submissions, resource allocation and repeated
scene loads. Results go to `e2e/out/comparison` unless `OIP_VIEW_SHOTS`
selects another directory.

The reference here is the previous Three.js viewport with the same Rust
simulation. Desktop Chromium used WebGPU on a Radeon 780M at 848 by 646
viewport pixels. Each range spans two runs. CPU and GPU figures are mean
milliseconds per frame. The GPU measurements use pass timestamps. They
exclude presentation and can overlap CPU work. The memory estimate counts
live GPU buffers and textures in decimal MB, excluding driver overhead.
Chrome heap measurements follow an explicit collection.

| Viewport | Parts | Orbit CPU | Orbit GPU | Draws | Median pick, ms | JavaScript MB | GPU MB |
|---|---:|---:|---:|---:|---:|---:|---:|
| Reference demo | 354 | 4.46–4.50 | 5.95–6.20 | 418–420 | 2.24–2.44 | 71–73 | 362 |
| Rust demo | 354 | 0.67–0.69 | 5.19–5.27 | 257 | 0.095–0.110 | 25 | 97 |
| Reference line | 1,000 | 4.89–5.47 | 4.01–4.03 | 565 | 0.33–0.35 | 180 | 402 |
| Rust line | 1,000 | 0.61–0.62 | 5.22–5.89 | 51 | 0.135 | 76 | 79 |

The Rust demo opened in 2.49–2.82 s and the reference in 6.40–8.02 s on
localhost. In Play the Rust demo averaged 59.9–60.0 FPS at 0.64–0.66 ms
view CPU per frame. The reference measured 24.4 FPS on one busy run
and 60.0 FPS on the other, with CPU times of 16.88 and 2.62 ms respectively.
On the 1,000-part scene both ran near 60 FPS. Rust used 0.40–0.44 ms
view CPU and 5.57–5.82 ms GPU per active frame. The reference used
2.31–2.46 ms CPU and 5.33–5.44 ms GPU. Replacing the scene three more
times took 342–404 ms per load in Rust and 439–550 ms in the reference.
The live GPU allocation stayed constant within each run.

The wide view exposed more GPU work in the Rust path despite fewer draws.
The 500 conveyor and sensor pairs submitted 1.69 million triangles including
about 480,000 on small fasteners. Separating passes measured about 5.0 ms
for geometry and shading and 0.09 ms for the floor and tool pass.
The table above predates the sample coverage optimization.

Mean absolute differences from the reference were 10.9 channel levels on
the demo and 7.8 on the line at a common 320 by 192 comparison resolution.
The lighting, material response, antialiasing and floor reflections differ.
The pick comparison found three differences among 192 screen points. The
reference hit disabled conveyor guards at those three points. Rust passes
through hidden geometry to a visible part or the background.

An archived upload benchmark measured a separate workload. On a grid of
100,000 cartons with 1% moving, full uploads took 6.06 ms CPU per frame
in the overview and sparse uploads took 0.52 ms. With 704 visible cartons,
the respective times were 7.35 and 0.58 ms. This counts upload and submission.
It excludes physics, control logic and the editor. For live scene measurements,
see the [world motion benchmarks](world-motion.md#reproducing-measurements).
