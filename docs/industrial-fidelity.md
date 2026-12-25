# Industrial materials and viewport measurements

The [viewport](renderer-parity.md) builds the same surfaces for the catalogue,
the editor, Play and saved projects. A part stores its own version of a model.
Existing projects keep their pinned assets. Shared finishes, lighting and cargo
rendering apply whenever a scene uses those surfaces.

The left column shows the original WebGPU frames. The right column shows
the revised elbow housing, cartons and AGV from the same camera positions.

![Robot elbow, cartons and AGV before and after the material changes](industrial-fidelity.webp)

## Conveyor assembly

Each row pairs the original and revised equipment. The lower view joins a
400 mm-high belt to a roller bed at 1.63 m with a 20° incline between them.

![Roller ends, lower flange, stand, chain mechanism, raised transfer and inclined line](conveyor-geometry.webp)

The [belt, curve and spur profiles](../engine/drawing/src/belt/steel.rs)
are closed sections in metres. The frame has an axle seat, a flush flange
and a lower return. The guard has a 2 mm pressed recess and a hem inside the
original 5 mm clearance. The running face, sensor apertures and outer reach
of 35 mm stay in place. A spur keeps its collision sheet and its folded
edge separate. The straight roller uses the same sections on the rig's
individual links. At a mitre the clipping planes take precedence over the
fold. [Section tests](../src/render/scene/steel.test.ts) compare both sides
of a belt and roller joint at three depths and guard heights.

The [support generator](../engine/drawing/src/belt/supports.rs) places the feet
at the local floor, nests the telescoping channels and shortens the brace
to fit the run. Knee braces on inclines follow the slope. The flat upright
meets the low edge of the tilted frame. The vertical mounting strap and the
diagonal brace stand 20 mm off the web on hex spacers. The frame's lower
return occupies 15 mm of this gap. The remaining 5 mm also accommodates
the straight sections of a curved rail. Narrow beds limit the width of
opposing foot plates. Low beds reduce the depth of the crossbar to keep it
above the floor. Each stand uses two shared meshes, a formed channel and a
fastener. The hidden face of a seated fastener is omitted. On a 2 m belt
at 750 mm the supports and fasteners still take 54 instances and 936
triangles. Taller test cases add up to 48 triangles. The [support tests](../src/render/parts/conveyorLegs.test.ts)
check both sides of inclined beds and the closest points along the edges
of the curved frames at inner radii of 0.2, 0.825 and 4 m.

The [roller bed](../engine/drawing/src/belt/rollers.rs) has seated washers,
bevelled hex heads and recessed sockets. A powered repeat with its drive
cord takes 948 triangles instead of 956. A repeat without the cord grows
from 692 to 732. Hard edges increase the powered repeat from 860 to 968
vertices.

The [chain transfer](../examples/parts/chain-transfer/behavior.oips) exposes the
return strand through the moving carrier. Bent straps hang the fixed
crossmembers from the inner faces of the roller bed. Each moving sill
clears the straps by 5 mm. Two lift posts per lane remain inside their
sleeves through the 95 mm stroke. The guides and hubs pass through the
27 mm gaps between rollers on 75 mm centres. Each chain loop ends 44 mm
inside the rail to clear the drive cords in either orientation. The
conveying deck and snap points retain the full lane length. The default
five-lane transfer uses 5,144 triangles, down from 5,500. Three moving
groups share the lift joint. The fixed base adds one draw.

The reference line repeats one [photoeye housing](../examples/parts/diffuse-sensor/behavior.oips)
per conveyor. The body closes the rear of its lens. The plug stops inside
the coupling nut and its largest turned section stays within 0.24 mm of a
circle. The optical face, beam origin and mounting holes keep their original
dimensions. The housing drops from 876 to 594 triangles. The default belt
grows from 1,396 to 1,564, leaving a combined 2,158 triangles per station
against 2,272 originally. This counts authored geometry before culling and
excludes the separate indicator, beam, floor and building.

## Pallet handling

![Dispenser carriage and drive, wrapper drive and film carriage, and turntable rim](pallet-handling.webp)

The [dispenser](../examples/parts/pallet-dispenser/behavior.oips) has a guided
lift, hollow sliding sleeves and tie-rod cylinders. The carriage clears
the cabinet and the fork bar clears the cylinder bodies at full retraction.
The two carriage halves use one template and the two fork links face
opposite ways. At the default size the nine groups use 4,722 unique
triangles and display 5,454, down from 6,156.

The [wrapper](../examples/parts/stretch-wrapper/behavior.oips) keeps the film
tangent, eye origin and joint axes fixed. The carriage follows a pair of
guides on the mast. Its plates carry the film spindle and two pre-stretch
rollers. The gearbox and finned motor share materials with the drive
housing and the anchored column. At the top of the 1.5 m stroke the
spindle cap clears the rotating arm by 16 mm. The raised section of the
fixed bridge clears the arm through a full turn. The counterweights sit
15 mm from the thrust flange. The [travel tests](../src/render/parts/stretchWrapperRigParity.test.ts)
check the mesh sections against the rig poses at the stops. The wrapper
grows from 3,040 to 3,124 triangles in the same 11 groups.

The [turntable](../examples/parts/turntable-conveyor/behavior.oips) uses a folded
section for both long rails and the end brackets of the shorter rollers.
The sockets and washers share one mesh with the rim fasteners. Those
washers sit at the centre of a flat on the 32-sided disc. The rotating
skirt is open underneath to clear the four stationary posts. The original
deck, lane and leg colliders determine cargo contact. The feet and anchors
follow the floor and narrow with the stand. At the default width the
procedural meshes grow from 10,472 to 13,112 triangles including repeats.
Those counts exclude the separate rig primitives.

## Where resolution goes

The production optimizer and the GPU atlas are separate resampling stages.
The optimizer caps the downloaded images. The atlas draws each source into
canvas mip levels. A 256 × 256 base level has 6.25% of the sample positions
of a 1024² source and 1.56% of a 2048² source. These are area ratios. A
filtered downsample preserves broad colour gradients much better than a row
of bolt heads occupying a few source pixels.

| Sheet | Original download | Original atlas | Revised download | Desktop atlas |
| --- | ---: | ---: | ---: | ---: |
| Robot and AGV base colour | 2048² | 256² | 2048² | 512² |
| Robot and AGV ORM | 1024² | 256² | 1024² | 512² |
| AGV normal | 512² | 256² | 512² | 512² |
| Cardboard and pallet colour | 1024² | 256² | 512² | 512² |

The two sets of cargo maps are filtered offline at the shipping resolution.
The box layout gives the long faces about 415 texels per metre on desktop.
Small equipment fasteners share a socket texture island. A plate can reuse
flat palette texels for a sharp geometric edge even when the surrounding
paint has little texture space. The wall repeat supplies 102 horizontal
texels per metre where the full-bay layout supplied about 16.

Resolution alone does little for the wall at walking distance. The broad
value change on each panel remains visible after the ribs filter out.
The coating darkens from the lower edge towards the shadow below the next
fold. The base flashing shares the panel primitive. Its original UV island
identifies the steel vertices before re-projection, so the trim keeps a
separate colour without another draw. The GLB node transform restores
metres for quantized production positions before the repeat is calculated.

[Atlas](../src/render/wgpu/atlas.ts) gives selected desktop equipment sheets,
cardboard and wood 512² base levels. This doubles linear sampling density.
Repeated finishes, light maps, dynamic labels, arbitrary project images and
the mobile tier stay at 256². One RGBA8 mip chain occupies 349,524 or
1,398,100 bytes. The renderer only allocates layers for bound materials
and growth space. Layer zero is white. Each draw binds one array and all its
channels use local eight-bit indices. A mixed material uses the common mip
tail. Evicted layers can be reused and a late decode updates only the slots
still bound to that image. Restore replays the resident levels. Standalone
OIR2 captures flatten the active material pages at their common resolution.

The [wall bake](../scripts/bake-wall-lighting.mjs) packs each world facing
into a 1024² sheet of 256² tiles. Each mesh primitive fits in one tile.
Its second UV set uses the integer coordinates to select the tile and the
fractional coordinates to sample it. The browser decodes the sheet once
during layout and builds mip levels for the requested tiles. Repeated bays
share layers. The interior panels get about 20 texels per metre on both
tiers, with less space reserved for the plain exterior. Rays spread over
the key light's disk, so a brace close to the wall casts a sharper shadow
than a beam farther away. Run `npm run bake-walls` to regenerate the
meshes and sheets together.

[Rust](../engine/renderer/src/maps.rs) grows arrays in small increments.
Each material page requests a 2D array binding explicitly so WebGL uses the
same target for every layer count without padding. The browser sends the
highest pending slot after the white layer so an incoming batch needs one
growth allocation. Vertex and index buffers larger than 4 MiB grow in
steps of one eighth of the next power of two. A scene replacement below
half capacity can release the slack.
The fragment shader samples a baked light map only on surfaces that use one.
It computes UV derivatives before branching to keep mip selection valid.

## Authoring

Run the relevant generator from the repository root. Generated maps ship with
the app. No procedural texture generation runs in a simulation step.

| Assets | Command and method |
| --- | --- |
| Robot and AGV | `node scripts/bake-equipment.mjs` starts with immutable, hash-checked project assets. It retains the authored cavities and distinguishes paint, steel and elastomers in base colour and packed occlusion, roughness and metalness (ORM). Small hardware and plates share their parent primitives, joint transforms and bounds. The vacuum tool shares its link poses with the simulation. |
| Conveyors | `node scripts/build-steel-texture.mjs` makes rolled profiles, zinc, recessed fasteners and axial roller brushing. Long straight members repeat one strip along their length in place of three projected samples. The bearing seats use vertex colour. `node scripts/build-belt-texture.mjs` generates a woven loop with a whole number of yarns. |
| Cartons | `node scripts/build-box-textures.mjs` rasterizes the mesh UVs and bakes creases, tape, print and corrugation in box coordinates. A stable body ID chooses between two print orientations in the same draw. The chamfered box has 108 triangles, down from 588. |
| Christmas presents | `node scripts/build-present-textures.mjs` draws the wrapping that boxes wear in the demo scene through January 1, 2027 ([demoPresents.ts](../src/editor/demo/demoPresents.ts)). Every other project draws cardboard. There are four papers that share one normal and one roughness map. The ribbon, bow and tag are baked relief on the same mesh, so the drawn box still matches its collider. The paper follows the order of the boxes in the scene, so a box keeps it through Play and Stop. A box with its own colour takes the white paper, which the colour tints. |
| Pallets | `node scripts/build-pallet-textures.mjs` follows the grain of each board and bakes contact shade, roughness and metallic nail heads into a shared map. The existing pallet geometry and collision shapes stay separate. |
| Building | `node scripts/build-warehouse-textures.mjs` generates a 2.5 × 1.5625 m wall repeat and adds seams and folded edges to the roof and sectional door using the original sheets in `assets/building-bake`. Only the first wall UV set changes. The second stays aligned with baked truss and column shadows. Concrete uses the existing tile at two scales with independent, rotated large-scale variation. |

For equipment and warehouse images, `--check` compares fresh output to the
files on disk. Edit first-party scripts in `examples/parts` and regenerate
with `npm run build-parts` and `npm run parts:record`. Rebuild both browser
modules with `npm run build-renderer` after Rust or WGSL edits.

The small details use the original meshes and analytical bakes. A separate
high-poly model and additional geometry LODs would add authoring and
transition work. Mip filtering and the existing small-triangle culling
handle distance here. GPU block compression would require device-specific
formats and decoded fallbacks on the two browser paths. WebP reduces
transfer size only. The memory figures below include uncompressed GPU maps.

## Reproducing the comparison

Save a complete production build outside `dist` before changing the assets.
Build each revision with the same Rust toolchain, viewport settings and
`npm run build`. In PowerShell run

```powershell
$env:OIP_BEFORE_DIST = 'e2e/out/fidelity/reference'
$env:OIP_VIEW_SHOTS = 'e2e/out/fidelity/comparison'
$env:OIP_FRAMES = '100'
node e2e/probes/industrial-fidelity.mjs --with-loads
node e2e/probes/fidelity-gallery.mjs
$env:OIP_VIEW_SHOTS = 'e2e/out/fidelity/timed-final'
node e2e/probes/industrial-fidelity.mjs --timing
```

The probe serves local production assets with the host headers. Use
`OIP_AFTER_DIST` for an alternate production directory, `OIP_PASSES` and
`OIP_FRAMES` to set sample lengths, `--gpu` or `--gl` to isolate a backend,
and `--shots` or `--timing` for one type of check. For a separate startup sample,
set `OIP_PASSES` to 5 and repeat with `--load`. Open `index.html` in the
capture directory. Its two images share a camera and pixel dimensions.
Keep the PNGs and the per-run JSON alongside it. The local gallery also
includes copies of the separate timing runs named `timing-0.json` and
`timing-1.json`. Pass `--sheet` to the gallery generator to refresh the
smaller previews in this document.

The probe waits for the cover, assets and staged reveals. It photographs the
stopped scene before timing an orbit and a running controller. The reference
line has 500 belts, 500 sensors and a generated PLC program. A short camera
sweep keeps the static line drawing during Play. The additional enclosed
factory photograph places the same line in a warehouse after timing.
Nineteen views show individual parts, the clearance below the frame,
a belt joined to a roller bed and the pallet handling equipment. The
installed transfer uses the same camera for both limits of its travel.
These use the built-in packages in a separate scene after measurement.

## Production footprint

The optimizer reports the sum of the current models and loose textures.
These figures exclude the append-only archive of pinned part versions. A
project downloads the pins it references.

| Optimized files | Original bytes | Revised bytes |
| --- | ---: | ---: |
| All current models and loose textures | 4,844,086 | 4,641,682 |
| Robot and AGV including external robot maps | 1,212,612 | 1,172,410 |
| Three cardboard maps | 101,310 | 62,626 |
| Three pallet maps | 114,786 | 97,050 |
| Belt, roller and formed steel | 236,724 | 163,458 |

The robot adds 1,022 triangles and the AGV adds 155. A twelve-cup tool
saves 394. Preserving the silhouette and sharing the original primitives
keeps the 19 equipment node bounds and their draw count unchanged.
Each cardboard box saves 480 triangles. The two print orientations share a
mesh and material batch. The full demo needs twelve additional scene draws.
Separate sections share meshes across lengths. The draw gate measures
the same count for two and six roller beds, including beds of different
lengths and beds with eyes.

The table below uses decimal MB. GPU totals count the renderer's live
textures and buffers, including reserved capacity. They exclude driver
overhead, the compositor and temporary allocations. Triangle counts are
the main-view submitted work from `frame_stats`. WebGPU compacts visible
instances. WebGL 2 submits live spans and may clip more in hardware.
Neither count measures the number of triangles that contributed a pixel.

| Scene | Draws | Submitted triangles | GPU textures MB | GPU buffers MB | GPU total MB |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU demo | 257 → 269 | 1,353,137 → 1,022,563 | 74.68 → 80.27 | 38.67 → 26.09 | 113.35 → 106.37 |
| WebGL 2 demo | 257 → 269 | 1,859,656 → 1,393,928 | 74.68 → 81.67 | 38.34 → 25.76 | 113.02 → 107.43 |
| WebGPU line | 50 → 50 | 1,185,900 → 1,304,028 | 74.68 → 63.50 | 17.62 → 13.42 | 92.30 → 76.92 |
| WebGL 2 line | 50 → 50 | 1,690,403 → 1,633,403 | 74.68 → 63.50 | 17.42 → 13.22 | 92.10 → 76.72 |

The line follows the demo in the same tab. Changing projects releases
the unused high-resolution page. The smaller standard page and mesh
buffers account for the rest of the saving. In the demo the new tier
costs 5.59 MB on WebGPU and 6.99 MB on WebGL 2. The main vertex buffer
reserves 20 MiB for 17.22 MB of data, saving 12 MiB of slack.

Each belt and sensor pair saves 114 triangles. WebGL 2 submits all 500
stations, so the count falls by exactly 57,000. WebGPU can skip small
components that miss all raster samples. Extending the fasteners across
the lower flange makes more of them visible in the same view. That change
alone took the submitted count from 1,217,468 to 1,304,028 without
adding any triangles to the meshes. The final count on WebGPU is 10%
higher than the original line at the same 50 draws.

The browser keeps CPU copies of the mip chains for device recovery.
Summing the live atlas layers including white placeholders gives 13.63 →
26.91 MB at the demo and 13.63 → 10.14 MB after loading the line.
These typed-array backing stores are separate from the JS heap metric.
They can share storage with cached map objects. Counting them again per
instance would overstate memory. The additional CPU copy is a real cost
of synchronous recovery at the higher resolution.

## Timing method

Measurements used headless Chromium 159.0.8154.6 on a Radeon 780M with
a Ryzen 7 PRO 8840HS. The canvas was 1120 × 752 at pixel ratio 1. Each
build used a fresh browser context with service workers blocked and a
local production server. The order reversed on the second pass. After
32 warm-up frames the probe sampled 100 frames per condition and pass.
CPU times measure viewport work. They exclude the simulation and PLC
workers. GPU times use WebGPU timestamps and a second WebGL 2 pass
with disjoint timer queries around the draw. Screen cadence is limited
to about 60 Hz here. Small changes between two passes are inconclusive.

The original checkout's browser binaries predated the Rust source for
floor reflections. The main comparison keeps those reflection sources
the same on both sides. Its control uses the saved original production
assets and editor with the renderer rebuilt without the material, texture
page and geometry allocation changes. The revised build uses the renderer
binaries from the same reflection revision. Rebuilding with later reflection
edits can change the timings. The separate checkout numbers
include the older binaries. These comparisons use the Rust renderer
throughout. They do not establish a performance or visual ranking against
a historical Three.js release or a phone.

### Matched renderer

Each pair below gives the original then the revised mean, in milliseconds
per frame. Both passes of the separate timing run are included. The last
column averages the two per-pass 95th percentiles. System CPU occupancy
was 35–66% for the WebGPU control and 83–92% for the revised WebGPU runs.
It ranged from 30 to 47% for WebGL 2. The machine was also building and
testing other changes. No repeat with the GPU free and low CPU occupancy
was available. In particular, the WebGPU CPU and frame interval changes
cannot be attributed to the geometry alone.

| Scene | Orbit CPU | Orbit GPU | Play CPU | Play GPU | Play frame interval p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU demo | 0.81 → 1.43 | 6.50 → 5.85 | 0.50 → 0.72 | 8.97 → 7.83 | 17.58 → 17.88 |
| WebGL 2 demo | 3.36 → 2.74 | 8.45 → 9.69 | 3.23 → 2.35 | 9.54 → 9.26 | 20.78 → 18.53 |
| WebGPU line | 0.60 → 0.74 | 5.94 → 6.57 | 0.53 → 1.65 | 7.67 → 8.69 | 17.00 → 32.59 |
| WebGL 2 line | 1.25 → 1.08 | 7.62 → 8.45 | 1.46 → 1.00 | 9.02 → 9.83 | 17.43 → 17.04 |

The revised demo averaged just under 60 fps during Play on both paths.
The WebGL 2 orbit took an extra 1.24 ms of GPU time. On the line, Play
cost an extra 1.02 ms on WebGPU and 0.81 ms on WebGL 2. The WebGPU line
averaged 55.55 fps and 0.84 simulated seconds per wall second. Both
WebGL 2 line runs sustained about 60 fps and real time.

The separate capture runs also show how much the conditions varied.
The first revised WebGL 2 demo ran at 22 fps during Play and the second
at 59.91 fps. The first revised WebGPU line load took 8.38 seconds and
the second 0.90 seconds. Both line GPU time increases were present in
the capture runs as well. The smaller sensor meshes recover triangles
but do not eliminate this cost.

| Scene | JS heap MB | Main-page Wasm MB |
| --- | ---: | ---: |
| WebGPU demo | 28.27 → 24.78 | 35.00 → 34.54 |
| WebGL 2 demo | 27.51 → 26.35 | 51.74 → 51.54 |
| WebGPU line | 74.26 → 76.32 | 47.32 → 46.86 |
| WebGL 2 line | 74.72 → 76.71 | 64.06 → 63.86 |

Heap figures use Chrome's JSHeapUsedSize after collection. The Wasm probe
tracks the exported memory of live main-page instances. It excludes worker
memory and reports allocated linear memory, which can retain an earlier
high-water mark. WebGL 2 allocations varied between runs.

Loading the 1,000-part line after the demo took 1,590 → 1,862 ms on WebGPU
and 1,312 → 940 ms on WebGL 2. This includes project construction and the
wait for the viewport to settle.

### Startup and transfer

Across five additional fresh contexts per build and backend, median time
to settled assets and a revealed scene was 3.67 → 3.81 seconds on WebGPU
and 2.72 → 2.67 seconds on WebGL 2. WebGPU took 135 ms longer at the
median. Individual starts spanned 3.02–3.87 seconds on the control and
3.73–4.21 seconds on the revised build. On WebGL 2 the ranges were
2.65–2.74 and 2.42–2.84 seconds. These local times include browser and
shader startup, asset decoding, the cover and the readiness checks.

The largest complete demo resource sets seen at settle were 11.53 → 11.27 MB
on WebGPU and 13.70 → 13.44 MB on WebGL 2, using Resource Timing encoded
body sizes. Models, textures and part assets accounted for 5.93 → 5.63 MB.
The optional fabric prefetch sometimes finished outside the sample. It
accounts for 186,662 bytes in the control and 136,214 in the revised app.

### Original checkout

The saved checkout ran separately with its older Wasm. The first two WebGPU
passes averaged 6.26 ms for the orbit and 8.29 ms during Play. The line
averaged 5.03 and 6.21 ms. Those line timings are faster than either build
with the more recent reflection code. The WebGL 2 repeat measured 11.80
and 12.29 ms on the demo, 10.91 and 15.11 ms on the line. Machine load in
that repeat was higher at 45–50%, so these timings give context only.
The checkout used 110.24 MB on WebGPU and 109.91 MB on WebGL 2 for the
demo. Renderer allocation fell against both baselines.

### What to inspect

The elbow and wrist views show the contrast between painted housings,
steel fasteners and dark covers. The AGV views show the grille and the
identification plate above its handle. The box and pallet views show the
sharpest changes to printed detail, end grain and board separation. Tiny
text on existing equipment and the door's lower stripe still soften at
close range. The walk view is a stopped eye-height camera. The reference
grid extends outside the default building for the standard timing workload.
Use the enclosed factory view for the interior at scale.

### Simulation checks

The component tests cover beam height, openings, mounting offsets, rig
poses and conveyor contacts. The browser robot gate observes joint motion
and cargo displacement. The [dispenser check](../e2e/verify-dispenser-stock.mjs) fills all
ten positions and restores the original pallet with one undo. The
[wrapper check](../e2e/verify-stretch-wrap.mjs) follows the film band down
the outfeed after the web detaches. Both loads in the [turntable check](../e2e/verify-turntable-square-exit.mjs)
left the deck with less than 0.01° of skew.

The rack putaway gate recorded two intact loads on the shelves. One of
its 34 assertions failed on both the saved control
and the revised material build. On the first pickup the probe did not
observe full fork insertion and more than 20 mm of clearance together
while the pallet was still above the lane. The second pickup met both
conditions. The test threshold and the truck's motion are unchanged.
