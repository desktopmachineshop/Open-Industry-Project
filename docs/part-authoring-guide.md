# Part author's guide

This guide covers building a custom part for OIP, from a blank box to a PLC-connected machine you can hand
to someone as a single file. Start with [OIP Script](#oip-script) for PLC tag logic,
physical devices, [conveyor drives](#combining-devices-and-logic), [catalog controllers and drawings](#reusing-a-catalog-controller-or-drawing),
[parametric rig links](#parametric-rig-links) and [procedural meshes](#procedural-meshes).

The [JavaScript SDK](#components) is frozen at Part SDK level 63. Existing JavaScript parts
run in compatibility mode until support for them ends on February 1, 2027, and no new JavaScript APIs will be added. Write new parts
in OIP Script. For routine edits on an existing
JavaScript part, keep its language until you migrate it with the [migration guide](javascript-migration.md).

To build a blade stop in the editor without writing code, follow these four guides.

1. [Import a model](https://www.openindustryproject.org/guides/part-model/).
2. [Move the blade with a PLC command](https://www.openindustryproject.org/guides/part-motion/).
3. [Report the blade position to the PLC](https://www.openindustryproject.org/guides/part-feedback/).
4. [Add a collider to stop a product](https://www.openindustryproject.org/guides/part-product/).

The API reference is the generated SDK in [`packages/part-sdk/`](../packages/part-sdk/), the same types the
in-app editor uses for autocomplete. This guide is the overview; those files have the details:

- [`index.d.ts`](../packages/part-sdk/index.d.ts): the behavior (`definePart`, params, `ctx`).
- [`manifest.d.ts`](../packages/part-sdk/manifest.d.ts): the manifest (`PackageManifest`): geometry, rig
  links and joints, every shape kind and link capability (`beam`, `zone`, `conveys`, `array`, …), assets and
  materials. Each shape kind is its own documented interface (`RigMeshShape`, `RigBoxShape`, …).
- [`manifest.schema.json`](../packages/part-sdk/manifest.schema.json): the manifest as JSON Schema. Put
  `"$schema": "<path>/manifest.schema.json"` at the top of a `manifest.json` and VS Code completes and checks it.

A part on disk is a folder with `manifest.json` and one behavior file. Choose `behavior.oips`
for [OIP Script](#oip-script) or `behavior.js` for JavaScript. The catalog uses
`rig.json` as its manifest. The loader also reads plain JavaScript from `behavior.ts`.
When a JavaScript folder contains a [part.js](#writing-a-part-as-one-partjs), edit that
source and rebuild its two output files. Edit other parts directly.

Before opening parts in another app version, check
[SDK compatibility](../packages/part-sdk/README.md#stability).

## What a part is

A part is one portable, deterministic package:

- **Geometry** can be a rig of links and joints. Declare joints in the manifest and links in the
  manifest or OIP Script. Use `draw` for procedural meshes. JavaScript parts can draw with `geometry(g, params)`.
- **Catalog information** in the manifest includes `name`, `category` and two
  optional text fields. Use `description` for a sentence or two about the part's
  purpose. The Catalog, Inspector and agent tools display it. Use `attribution`
  for required credits and licence details, for example
  `"Model: Acme Conveyors, CC BY 4.0"`. These credits survive edits and copies.
  `locales` gives the same text in other languages ([Translations](#translations)).
- **Connections** in the manifest include the following fields.
  - `conveyor`: what kind of conveyor it is, what cargo rides on, which params are its speed and reverse flag.
  - `commsParam` (optional, and usually left out): a boolean that switches its PLC link. Without one, each tag
    field that names a tag is connected and an empty one is not, which is how the built-in parts work.
  - `snap`: how it connects to other parts.
  - `holds`: the cargo it stores, `{ part, positions, limitParam?, params?, partParam?, fit? }`: a cargo package id
    and its gripper links bottom first. `params` hands the items some of the holder's own params
    (`{ size: 'palletSize' }`). The Inspector's Fill / Empty place real parts at those positions, parented to
    the part, and the behavior grips what it finds there when the run starts
    ([pallet-dispenser](../examples/parts/pallet-dispenser/)). `partParam` names a product param (`product: true`)
    that picks what it stores instead, so one magazine holds any cargo part in the project, and Fill gives each item
    the product's settings. `fit` lists number params the Inspector's **Fit to product** sets from the stored
    product's size, `{ param, axis, scale?, add? }` (`{ param: 'pitch', axis: 1, add: 0.003 }` is the product's
    height plus 3 mm), and the Inspector says when they no longer match the product. A **magazine** is a rig link with
    `magazine`: a posable gripper array (`array` with `posable: true`, a `step`, and either `count`, a param each
    placed copy sets, or `copies`, a fixed number; and a `grip.zone`) whose copies each hold one real item, one
    `array.step` apart. The host runs it: the first item is taken `travel` metres the way `out` says (`'down'`,
    `'xPlus'`, `'xMinus'`, `'zPlus'`, `'zMinus'`, in the link's own frame, so a turned link dispenses its own way)
    and let go, and the rest move up. It stands under any link, so under one a joint moves the stored items move
    with it. `startsFull: true` has a run start with an item in every position, made as the run starts and gone
    when it stops, so the scene needs no stock: a placed copy's param `<link>.stock` (the Inspector's Stock
    section sets it: Fill, Empty, or a click on a position) is how many it starts with instead. The items are
    made where the positions stand as the run starts (joints, a pose the script sets, an inclined rig), each
    turned about the vertical as its position is; a position that is tilted gets an upright item. Without
    `startsFull` a run starts with the cargo parts standing in the positions, parented to the part (Fill places
    them). An OIP Script rig can use a magazine even when its behavior is `passive;`. The
    `dispense` input identifies the part and magazine link. Each request releases one item when the
    outlet clears. Rust binds independent magazines, moving parent joints and rigid
    stock. The per-part limit of eight cargo creations per step applies to all its sources
    together. A component spawner or feed controller goes first, then the magazine links
    in declaration order. Remaining items wait for the next step. The limit applies only
    to cargo creation. The [I/O budgets](oip-runtime.md#budgets) are separate.
    Run `node e2e/verify-oip-magazine.mjs` to check filling, dispensing and advancing a queue
    on the linked browser worker. Add `--production` after `npm run build` to test the production editor.
    In JavaScript, `ctx.dispense(link)` asks for one item (requests are counted) and `ctx.magazine(link)` gives `count`,
    `capacity`, `empty`, `full`, `blocked`, `busy`, `dispensed`, `front` and `going`; it is null only for a link
    that is not a magazine. `moveTime` is how long the items left take to move one position after one has gone out;
    without it they move at `speed`. A magazine that starts full reports the amount it starts with from the first tick;
    one that takes the cargo standing in it reports 0 for about half a second, until its grips have reported.
    `outlet` and `intake` name zone links: an item of the product in the outlet holds the
    next one back, and one standing loose in the intake is taken in (an item a gripper holds is not counted, so
    the intake may cover the whole stack or only the place the next item comes to rest). A zone is counted where
    it stands at rest and does not move with a link. A magazine that starts full makes its items where its
    positions stand as the run starts, under whatever joints have moved them. The Stock section shows one magazine of a part: the first that starts full, else the first. In the
    part editor a node's Magazine section adds one, sized to its product, sets it up, and tries it (Test
    dispense); PLC control: Dispense tag writes the behavior.

- **Behavior** is one script. OIP Script can combine geometry, tag logic and physical devices. JavaScript
  uses `definePart` with components, a fixed-tick `step(ctx)` or a
  [`react(ctx)`](#react-a-part-that-only-answers-its-inputs) callback for input changes.
  A shipped script has no imports, DOM or network access.
- **Params**: the schema you declare in the behavior is baked into the package, so the Inspector renders your
  fields without running your code.

The same package loads in the browser, the desktop app and a shared scene. Behaviors must be deterministic. Use
`ctx.simTime`, `ctx.dt` and `ctx.rng()` (a seeded PRNG) where you would reach for `Date` or `Math.random`
([Ground rules](#ground-rules)).

## OIP Script

Keep joints, beams, lamps and any hand-authored links in `manifest.json`. Write
[parametric links](#parametric-rig-links) and behavior in `behavior.oips`. Use an empty
`links` array in the manifest when the script creates every link.

OIP Script supports [array I/O](#array-inputs-outputs-and-feedback), [procedural meshes](#procedural-meshes),
[typed functions and fixed-size values](#functions-and-fixed-size-values),
[spatial math](#spatial-math), named controllers, reusable drawings, arrays of numeric rows,
product attributes, unit loads and banks of lamps. The [catalog sources](../examples/parts/) pair a `behavior.oips` file with a `rig.json`.
A project folder calls that second file `manifest.json`.

The Rust compiler checks the declarations and emits component instructions, controller
bindings and geometry data. Each example below includes a test sequence.

| Example | What its checkpoints verify |
|---|---|
| [Tracked roller conveyor](../examples/oip-script/roller-conveyor) | Use the four corners of a rotated case to stop a skewed roller bed and release the case on command. |
| [Accumulation conveyor](../examples/oip-script/accumulation-conveyor) | Start and stop a driven deck with a photoeye, release command and travel encoder. |
| [Inline checkweigher](../examples/oip-script/checkweigher) | Weigh moving cases on a load-cell belt and send one settled result per case to the PLC. |
| [Two-platform pallet scale](../examples/oip-script/pallet-scale) | Measure the load on each platform and permit release after both readings settle within the imbalance limit. |
| [Belt transfer](../examples/oip-script/belt-transfer) | Start and stop a belt with swept rails, tapered covers and slotted plates. |
| [Profile rail](../examples/oip-script/profile-rail) | Resize a channel extrusion, swept rails and an indexed brace. |
| [Cycle counter](../examples/oip-script/cycle-counter) | Accept a rising request while idle, count once and cancel on reset. |
| [Alarm memory](../examples/oip-script/array-io) | Latch 10,000 independent alarms, keep them on with output feedback and clear them on reset. |
| [Sensor debounce](../examples/oip-script/sensor-debounce) | Filter brief changes on `Raw` and clear `Detected` on loss of signal. |
| [Actuator cycle](../examples/oip-script/actuator-cycle) | Command one stroke, reverse at the end limit and cancel on conflicting feedback. |
| [Conveyor interlock](../examples/oip-script/conveyor-interlock) | Gate run and speed commands on downstream readiness and limit forward speed. |
| [Speed ramp](../examples/oip-script/speed-ramp) | Limit a bidirectional drive command, reverse through zero and coast to a stop when disabled. |
| [Batch sequence](../examples/oip-script/batch-sequence) | Fill, mix on a timer, drain and count completed batches. Abort takes priority. |
| [Diffuse sensor](../examples/oip-script/diffuse-sensor) | Bind a physical beam and lamp, invert the PLC output and rebind the tag. |
| [Blade stop](../examples/oip-script/blade-stop) | Move a physical stop through its stroke, reverse it and rebind the command. |
| [Shelf rack](../examples/oip-script/shelf-rack) | Change the number, spacing and dimensions of the shelves and check the post positions. |

Run these commands from the repository root. The first returns the compiler's
syntax, types, limits, diagnostic codes and example folders as JSON.

```sh
npm run check-part -- --capabilities
npm run check-part -- examples/oip-script/cycle-counter --test examples/oip-script/cycle-counter/sequence.json --json
```

Here is a smaller counter. A rising edge starts a cycle while idle. Holding the request
high through the end of the cycle leaves the counter at one until the next rising edge.

```text
oip Cycle {
  input request: bool = "Request";
  output busy: bool = "Busy";
  output cycles: dint = "Cycles";
  param duration: number = 0.5;

  state count: number = 0;
  edge start = rising(request);
  timer done = after(duration, in(working));
  machine idle {
    idle -> working when start;
    working -> idle when done;
  }
  next count = start && in(idle) ? count + 1 : count;
  write busy = in(working);
  write cycles = count;
}
```

The name after `oip` identifies the logic component. Each placement has its own state.

- `input` and `output` create tag parameters in the Inspector. The quoted string gives
  the initial tag binding. Port types are `bool`, `real` (also spelled `number`), `int`
  and `dint`. All numeric types use `number` in expressions. Each output needs a
  writer. Use `driven(request)` to check whether a controller drives an input.
- `state` declares private memory initialized with a boolean, number or [fixed-size value](#functions-and-fixed-size-values).
  `param` can also
  take a quoted `string`, `color` or `enum`. An enum requires `options` containing its default.
  Put Inspector options after the default, as in
  `param length: number = 2 { label: "Length", unit: "m", min: 0.1, handle: {kind: "face", axis: "x"} };`.
  Use `attribute: true` on a boolean, number or string to mark a product, for example
  `param code: string = "00145" { attribute: true };`.
  The Inspector lists ports and parameters in source order. A part with a complete manifest
  and only settings can declare `passive;` to skip simulation callbacks. Use `//` for a comment.
- Expressions support parentheses, arithmetic (`+ - * /`), comparisons (`== != < <= > >=`),
  boolean operations (`! && ||`) and selection (`condition ? yes : no`).
- Use `abs(value)`, `min(a, b)`, `max(a, b)` and `clamp(value, low, high)` for numeric
  limits. Supply the smaller bound first in `clamp`. The lower bound is checked first.
- `dt()` gives the duration of one simulation step in seconds. The expression
  `approach(current, target, maxDelta)` moves toward the target by at most
  `abs(maxDelta)` and lands exactly on the target on the last step. For example,
  `next speed = approach(speed, request, acceleration * dt());` changes speed in
  metres per second at the requested acceleration in metres per second squared.
  Store the result in a `state` field to continue moving while inputs stay constant.
- Each simulation step evaluates edges (`rising`, `falling`) and timers once, after their dependencies.
  For example, `edge readNow = rising(acquired);` fires on the step when
  `timer acquired = after(0.12, present);` becomes true. Use state to break feedback cycles. The timer
  `after(seconds, condition)` resets when the condition is false. Its duration is a
  positive literal or number parameter. The timer above begins counting on the step
  after the machine enters `working`.
- `machine idle` starts in `idle`. At most one transition fires per step. The first
  true condition for the current mode wins. All `next` expressions and transition
  conditions see the old state. They commit together, then `write` reads the new state.

Save the file in a linked project folder while the simulation runs. The desktop app
and browsers with file notifications check the save as it arrives. Other browsers
check the folder once a second. Try changing
`count + 1` to `count + 2`. The next accepted request adds two to the existing count.
An invalid save reports its location and leaves the current behavior running. A compatible
edit keeps fields with matching names and types, edge history with matching direction,
elapsed timer time and the active mode by name. New fields take their initial values.
Changing the component name starts fresh. Changes to the part's public parameters
or tag declarations can require a scene reload.

To measure a live edit in Chromium, run `node e2e/verify-browser-folder-sync.mjs --timing`.
It writes 12 changes to a linked browser folder and reports the time from each write
to the first frame with the new tag value. Add `--poll-only` to measure the fallback.

### Array inputs, outputs and feedback

Use a scalar declaration for a single signal. For a row of identical channels, bind
one array to a tag name in the Inspector. The Inspector shows up to 100 properties
per page. Filter by key, label or group across all pages to reach a particular
port. The [alarm memory example](../examples/oip-script/array-io)
holds each lamp on until a reset, even after the sensor turns off.

```oip
oip AlarmMemory {
  input eyes: [bool; 10000] = "Eye";
  input reset: bool = "Reset";
  output lamps: [bool; 10000] = "Lamp";
  state latch: [bool; 10000] = [false; 10000];

  for i in 0..len(latch) {
    next latch[i] = !reset && (eyes[i] || previous(lamps)[i]);
    write lamps[i] = latch[i];
  }
}
```

The three editable names cover `Eye[0]` through `Eye[9999]`, `Reset` and
`Lamp[0]` through `Lamp[9999]`. To connect the array ports to Structured Text,
declare `Eye : ARRAY[0..9999] OF BOOL;` in `VAR_OUTPUT` and
`Lamp : ARRAY[0..9999] OF BOOL;` in `VAR_INPUT`. Rename a base once to rewire
all its elements. Physical components take individual scalar signals.

`driven(eyes)[i]` tests the connection of one input. `previous(lamps)[i]` reads
this placement's previous output, initially false or zero. Bind that output to a
nonempty name. Each referenced feedback array uses one input slot per element.
The compiler also accepts independent scalar declarations for each channel.

During a scan, `next` reads the preceding state. All updates commit together
before `write` reads them. With multiple indexed assignments to the same element,
the last assignment in execution order wins within its phase. Untouched state
elements hold their values. Untouched output elements clear to false or zero.
State can contain records, for example `next lanes[i].open = eyes[i];`.

To count arrivals independently, open **Edit behavior** on a new part and
replace `passive;` with the `laneCounter` completion. Type the lane count
once while all four sizes are selected. The snippet stores one `Lane` record
per eye. The `next` assignments compare the input with the old `blocked`
field. Then `write` adds one to `previous(counts)[i]` only on the first
blocked step. A continuously blocked eye counts once. The same script is
available as `snippets.laneCounter` in `check-part --capabilities`.

Run the included sequence to check the first and last lamps and the shared reset.

```sh
npm run check-part -- examples/oip-script/array-io --test examples/oip-script/array-io/sequence.json --checks-only --json
```

Logic scripts accept up to 4 MiB of UTF-8 source, 1,048,576 tokens, 32 expression
levels and 64 machine modes. Inputs including feedback, outputs, stored fields,
registers and compiled instructions each have a limit of 1,048,576. The total
field name budget is 32 MiB. Each direction also has a 32 MiB
[port binding budget](oip-runtime.md#budgets) for the resolved tag names.
A logic program must write at least one output of its own.
Loops must fit within 16,777,216 units of work per scan. Use
`npm run check-part -- --capabilities` for the compiler's exact limits.

### Functions and fixed-size values

For a worked example, open the [tracked roller conveyor](../examples/oip-script/roller-conveyor/behavior.oips).
A tracker supplies the case centre and yaw. The script rotates four corners and projects them
onto the direction of travel. The drive holds when the first corner reaches the stop line.
The margin must allow for the next step and the braking ramp. Test the example with
`npm run check-part -- examples/oip-script/roller-conveyor --test examples/oip-script/roller-conveyor/sequence.json`.

This smaller example averages the three most recent readings, starting with zeros.

```oips
oip Filter {
  input sample: real = "Sample";
  output average: real = "Average";
  state recent: [number; 3] = [0, 0, 0];

  fn mean(data: [number; 3]) -> number {
    let sum = 0;
    for i in 0..len(data) {
      sum = sum + data[i];
    }
    return sum / len(data);
  }

  next recent = [sample, recent[0], recent[1]];
  write average = mean(recent);
}
```

- A function takes typed arguments by value and ends with one `return`. Pass inputs,
  parameters, state and `dt()` explicitly. A function can call another function.
  Recursive calls are rejected. A local declared with `let` takes its type from the
  expression, or you can specify it with `let total: number = 0;`.
- Declare a record before using its type. For `record Corner { x: number, z: number }`,
  construct a value with `Corner(2, 4)` in field order and read `corner.z`.
  Inside a function you can assign a local, a field or an indexed element.
  An assignment to an argument changes only the local copy.
- `[Corner; 4]` means exactly four corners. Indices start at zero. A constant index
  outside the array is a compile error. A fractional or out-of-range dynamic index
  reads false or zero and ignores writes. Use nonnegative integer literals or
  `len(array)` for loop bounds. The end is exclusive. The range must have at least
  one iteration and its upper bound cannot exceed 1,048,576. The loop index is
  read-only. Locals inside a function loop are private to each iteration.
- Use literal values, arrays, repetitions and constructors to initialize `state`.
  Update a whole value, a field or an indexed element with `next`.
  On a compatible edit, the simulator restores each scalar
  by its name, field path, index and scalar type. Reordering record fields keeps their
  values. A new field starts at its declared initial value.
- A fixed-size logic value can contain up to 1,048,576 scalars in eight levels.
  A record constructor takes one value for each declared field in order.
  A logic function accepts up to 16 arguments. At most 64 local names can
  be in scope at once, including arguments and loop indices. Both calls
  and loops can nest eight levels. The compiler limits expansion to
  16,777,216 visits.

### Spatial math

Use these functions in logic expressions. The `geometry` block has its own parameter
binding rules. All angles passed to trigonometry and rotations are in radians.

| Operation | Meaning |
|---|---|
| `sqrt(x)`, `sin(x)`, `cos(x)` | Square root (zero for a negative input), sine and cosine. |
| `floor(x)`, `atan2(y, x)` | The next whole number down, and the angle of the point (x, y) from -π to π. |
| `vec3(x, y, z)`, `quat(x, y, z, w)` | A vector and a quaternion with the scalar last. Access components with `.x`, `.y`, `.z` and, on a quaternion, `.w`. |
| `mat3(a, b, c)` | Three vector rows. `m[1][2]` is the second row's third element. |
| `add(a, b)`, `sub(a, b)`, `scale(a, k)` | Component arithmetic on matching vectors, matrices or quaternions. The scale factor is a number. |
| `dot(a, b)`, `cross(a, b)` | Dot and right-handed cross products of vectors. |
| `length(v)`, `normalize(v)` | Magnitude and unit vector or quaternion. A zero vector stays zero. A zero quaternion normalizes to the identity. |
| `transform(m, v)`, `transpose(m)` | Multiply a matrix by a column vector or transpose a matrix. |
| `axisAngle(axis, angle)`, `rotate(q, v)`, `rotationMatrix(q)` | Build a right-handed rotation, rotate a vector or get the rotation matrix. A zero axis gives the identity. |
| `mul(a, b)` | Compose two matrices or two quaternions. Apply `b` first. |

### Parametric rig links

Use a `geometry` block in `behavior.oips` for solids, pivot frames and visual surfaces.
Keep the rig's `bounds`, `joints` and any hand-authored links in `manifest.json`.
When the script supplies every link and the rig has no joints, the manifest's
`geometry` can be as small as `{ "kind": "rig", "links": [], "joints": [] }`.

This script stacks three 40 mm thick shelves. The first shelf's top sits at
`pitch` metres above the part origin. Change `levels` or `pitch` on a placement
to change its shelf count or spacing.

```text
oip Shelves {
  param levels: number = 3;
  param pitch: number = 0.5;
  param span: number = 1.2;
  param depth: number = 0.6;

  geometry {
    box "shelf" (span, 0.04, depth) at (0, pitch - 0.02, 0)
      repeat levels by (0, pitch, 0) color (0.88, 0.26, 0.04) metalness 0.45;
  }
}
```

The [complete rack](../examples/oip-script/shelf-rack) adds posts and makes the
footprint follow the same parameters. Check its default and resized dimensions with
`npm run check-part -- examples/oip-script/shelf-rack --test examples/oip-script/shelf-rack/sequence.json --json`.

- Use one block with up to 64 named links. Names must be unique across both files.
  A manifest joint can move a link declared in the script.
- `box "plate" (x, y, z)` gives full extents in metres. `cylinder "pin" (radius, height)`
  runs along local Y. Both are solid by default. Add `visual` for decoration or
  `throughDeck` for a solid that passes through a conveyor deck.
- `frame "pivot"` has no shape. All three kinds accept `parent "name"`, a local
  offset `at (x, y, z)` in metres and `rotate (x, y, z)` in XYZ radians. Y is up.
  Omitted offsets and rotations are zero.
- For a box or cylinder, `repeat 2 by (0, 0, width - 0.1) centered` places a pair
  symmetrically about the link offset. Omit `centered` to place the first copy
  at the offset. Use an integer literal or number parameter from 1 to 256.
- Each dimension, offset, angle or repeat step accepts a literal or a single number
  parameter with a constant scale and offset, such as `-span / 2 - 0.02`. Size
  defaults must be positive. Use literals from 0 to 1 for `color (r, g, b)`,
  `roughness` and `metalness`.

The compiler turns each shape into a rig link when it builds the part. Rendering
and collision use the same parameter bindings. The geometry block runs only at
build time. Edit generated links in `behavior.oips`. Saving the project keeps
them out of the manifest so they are built only once. Changing just the color,
roughness or metalness preserves contacts on a passive rack and keeps a moving
actuator's travel and hand setting. Changing a collider rebuilds the affected rig.

A box marked `conveys` carries cargo at the surface velocity of the drive. Set the
manifest's `conveyor` field to describe the bed and its surface. The
[accumulation conveyor](../examples/oip-script/accumulation-conveyor) uses a straight belt.

#### Profiles and meshes

The [profile rail](../examples/oip-script/profile-rail) uses these visual shapes.
For collision add separate solid links. Shapes accept the same transforms, finishes
and `repeat` as boxes. The renderer rebuilds the mesh when dimensions change.

- `extrude "tab" ((0,0),(0.1,0),(0,0.1)) from -0.01 to 0.01 axis z;`
  closes the profile and extrudes it along X, Y or Z. The default axis is Z.
- `sweep "rail" ((-0.02,-0.02),(0.02,-0.02),(0,0.02)) along ((0,0,0),(1,0,0));`
  follows a polyline. For straight runs and bends, replace `along` and the points with
  `rows ((0.5,0,0),(90,1,0.2))`. Each row gives extent, radius and vertical rise.
  A zero radius uses metres of straight travel. Otherwise the extent is degrees of
  turn, with a positive radius turning from +X toward -Z.
- `mesh "fin" ((0,0,0),(1,0,0),(0,1,0)) triangles ((0,1,2));`
  uses zero-based counterclockwise indices. Optionally append `uv ((0,0),(1,0),(0,1))`
  before the semicolon for one texture coordinate per vertex.

### Procedural meshes

Use `draw` for visual geometry that depends on dimensions or on the placement's
roller grid. Rust runs the drawing when its inputs change, outside the simulation
step. Keep joints, conveyor surfaces and the collision shapes of a rig in the rig or the
[`geometry` block](#parametric-rig-links). A mesh can follow a rig link. This example
puts a row of turned pins on a solid base. Its manifest needs a rig with empty
`links` and `joints` arrays.

```oips
oip PinRail {
  param count: number = 5 { min: 1, max: 32, step: 1 };
  geometry {
    box "base" (0.1 * count, 0.02, 0.08);
  }
  draw {
    mesh pins { link: "base", finish: "frame", instanced: true };
    lathe pins("y", 12, 0, true, [[0, 0], [0.01, 0], [0.01, 0.05], [0, 0.05]]);
    for i in 0..count {
      let x = (i - (count - 1) / 2) * 0.1;
      instance pins(vec3(x, 0.01, 0));
    }
  }
}
```

Choose one `draw` block or one [named drawing](#reusing-a-catalog-controller-or-drawing).
The parts in [examples/parts](../examples/parts/) draw themselves this way. Read the
[light curtain](../examples/parts/light-curtain/behavior.oips) for a small drawing, the
[fence](../examples/parts/fence/behavior.oips) for functions and loops, and the
[rack](../examples/parts/rack/behavior.oips) for a large one.

#### Meshes

Declare a mesh in the outer block before its first use. Meshes appear in declaration
order. Each one costs a draw call, so put all the pieces of one material on one mesh.
Every option can be left out.

| Option | Effect |
|---|---|
| `link: "arm"` | The mesh moves with this rig link. |
| `finish: "frame"` | A finish of the host: `frame`, `guard`, `leg`, `bolt`, `gapfill`, `roller`, `belt`, `tread`, `deck` or `mesh`. |
| `material: "steel"` | A material that the `materials` list of the manifest declares, in place of a finish. |
| `colorParam: "color"` | A color parameter tints the mesh. |
| `castShadow: false`, `doubleSided: true` | Switch the shadow off, or show the back of each face. |
| `omitEmpty: true` | Leaves out a mesh with nothing on it, or an instance bank with no placements. Without it an empty mesh is an error. |
| `instanced: true` | The mesh is a template. Each `instance` adds a copy. |
| `spin: 0.024` | Turns a roller of radius 24 mm about its local negative Z axis at the conveyor speed. `spin: { radius: 0.04, speed: "rollerSpeed" }` follows a reported value or a parameter instead, with an optional `axis` and `center` as `[x, y, z]`. Use the `roller` finish or a material with object-space grain. |
| `scroll: { tilesPerMeter: 16 }` | Moves the texture along U at the conveyor speed, or at a named `speed`. |
| `lamps: [{ name: "ready", emissive: [0, 1, 0] }]` | Lights the mesh with the lamp of that name. `offColor` and `opacity` are optional. |
| `collision: "box"` or `"hull"`, `friction: 0.4` | Makes the mesh solid in a part without a rig. One box or convex hull goes around everything on the mesh, so give each solid its own mesh. An `instanced` mesh cannot be solid. |

`mesh bays[4] { link: "bay{i}" };` declares four meshes with their number in place of
`{i}` in every text. Draw on one with `box bays[k](size, center);`. A mesh is also a value:
`let body = solid ? block : hollow;` names one of two, and a function can take an argument
of type `mesh`. To give a mesh different options for different settings, declare two with
`omitEmpty: true` and draw on one of them.

#### Shapes

Optional arguments go by position, so write `[]` for no holes before a bevel.

- `box name(size, center);` takes two `vec3` values in metres. `bevelBox name(size, center, 0.003, ["y-"]);`
  cuts its edges at 45 degrees. The sides in the optional list keep square edges.
- `lathe name(axis, segments, startAngle, smooth, profile, center);` turns a list of
  radius and axial coordinate pairs around `"x"`, `"y"` or `"z"`. Angles are
  radians. List the profile from low to high on the axis, or the faces point inward.
  Six segments with `smooth` false make the head of a bolt. The optional `center` moves it.
- `sweep name(section, path, caps, frame);` carries a closed section along a path.
  Give 3 to 64 `[up, width]` pairs. They run counterclockwise when the first number
  points right and the second up, or the faces point inward. Ends are open by
  default. Pass `true` to cap them. The default frame is `"level"`. Use
  `"transport"` for a section that follows a bend into a vertical run.
- `loft name([sectionA, sectionB], path, true, "transport");` blends sections
  by distance. Match point counts and start at corresponding corners. With an
  explicit path you can also give one section per point. Caps and frame work as
  in `sweep`.
- `extrude name("z", from, to, outline, [hole], bevel, [0, 2]);` makes a plate between
  distinct positions along an axis. Supply the outline and each hole as a list of
  coordinate pairs in either direction: y and z for the axis `"x"`, x and z for `"y"`,
  x and y for `"z"`. One array can hold all holes. They default to `[]` and the bevel to zero. The last list names outline
  edges that the bevel leaves square. Edge 0 joins the first two points.
- For a custom surface add points with `vertex name(point);` or `vertex name(point, u, v);`.
  Give `triangle name(a, b, c);` and `quad name(a, b, c, d);` either zero-based
  indices or inline `vec3` points. An index counts the `vertex` commands and the inline
  points on that mesh, not the corners of its solids. Faces that share a vertex shade as
  one smooth surface. Wind front faces counterclockwise.
- `place (position, rotation, scale) { ... }` moves everything drawn inside the braces, on
  every mesh. Blocks can nest. Use it for a piece that is easier to describe at the origin.
  It cannot hold an `instance`: give each instance its own transform.
- `transform name(position, rotation, scale);` moves what is already on one mesh. Its
  instances stay in place.
- `instance name(position, rotation, scale);` adds a copy of an `instanced` mesh.

A position is a `vec3`, a rotation a unit `quat` and a scale a positive `vec3`. `place`,
`transform` and `instance` need the position. You can give either of the others on its
own, and a lone `vec3` is a scale. Write a rotation as `axisAngle(vec3(0, 1, 0), angle)`.

Sections, outlines and holes close by themselves. Do not repeat the first point. A lathe
profile stays open: start and end it on the axis, or repeat the first point to close a ring.

#### Paths

For a sweep or loft, pass a list of 2 to 256 points such as
`[vec3(0,0,0), vec3(length,0,0)]`, or write one of these calls in its place.

- `fillet(points, radius, 6)` rounds corners in the XY plane. A corner uses at most half of
  each leg beside it, so a radius that needs more becomes smaller. `arc(center, radius, startAngle, endAngle, 8)`
  samples an XY arc in radians around a `vec3` center. The last argument in
  each call is the optional number of segments, from 1 to 256. The examples show the
  defaults. For another plane, put the sweep in a `place` block and turn it.
- `sweptPath([[1,0,0],[90,0.5,0.2]], 10)` starts with a straight metre,
  then turns 90 degrees on a 0.5 m radius while rising 0.2 m. Each of up to
  64 rows gives extent, signed radius and rise. Extent is metres on a straight
  (zero radius) or degrees on a turn. A positive radius turns +X toward -Z.
  Keep its magnitude below 1,000 m and the total turn at or below 32 revolutions.
  The optional angular step defaults to 10 degrees, with a minimum of one degree.

The [belt transfer](../examples/oip-script/belt-transfer/behavior.oips) shows
a filleted rail, tapered covers and four instances of one slotted plate.

#### Logic in a drawing

This row of posts has a different number of bolts for each style. The function draws one post.

```oips
oip PostRow {
  param count: number = 4 { min: 1, max: 40, step: 1 };
  param style: enum = "round" { options: [{ value: "round", label: "Round" }, { value: "square", label: "Square" }] };
  draw {
    mesh posts { finish: "frame" };
    mesh bolts { finish: "bolt" };
    let around = style == "round" ? 3 : 4;

    fn post(x: number) {
      if style == "round" { lathe posts("y", 16, 0, true, [[0, 0], [0.03, 0], [0.03, 1], [0, 1]], vec3(x, 0, 0)); }
      else { box posts(vec3(0.06, 1, 0.06), vec3(x, 0.5, 0)); }
      for i in 0..around {
        let angle = 2 * pi * i / around;
        lathe bolts("y", 6, 0, false, [[0.01, 0], [0.01, 0.008], [0, 0.008]],
          vec3(x + 0.06 * cos(angle), 0, 0.06 * sin(angle)));
      }
    }

    for i in 0..count { post(i * 0.5); }
  }
  passive;
}
```

- `let` declares a local that you can assign again. `if`, `else if` and `else` work on any
  condition. `while test { ... }` repeats while its test holds.
- `for i in 0..count` evaluates both ends once, rounds them down and may run zero times.
  `for side in [-1, 1]` takes each element of a list in turn.
- `fn name(x: number, m: mesh) { ... }` draws and can assign the locals above it.
  `fn height(i: number) -> number { ... return y; }` computes a value and draws nothing.
  Declare a function in the outer block above its first call. A function cannot call
  itself. Each call compiles the body again, so prefer a loop to a long list of calls.
- `[0; 8]` is a list of eight zeros. A list holds at most 128 numbers. An index can be
  computed. One that is outside the list or not whole reads zero, so write `floor(i / 2)`.
  Assigning there is an error, and so is a plain number outside the list.
- An argument or a result that is a list has a type such as `[number; 8]`, or
  `[[number; 2]; 4]` for four points. An argument for an axis has type `number`.
- A `let` in a block cannot use the name of a local outside the block. An argument can.
- The drawing reads number, boolean, enum and color parameters. Compare an enum with the
  text of an option. `opacity(tint)` gives the alpha of a color parameter from 0 to 1.
  `hingeTurns(points)` gives the turn in radians at the start of each section of a
  `flexPath` parameter.
- `floor`, `ceil`, `tan`, `atan2(y, x)`, `hypot(x, y)` and `mod(a, b)` (remainder) work here in
  addition to `pi`, the [functions of the logic](#functions-and-fixed-size-values) and the
  [spatial math](#spatial-math). To round, write `floor(x + 0.5)`. A drawing cannot read
  live tags, simulation state or time.

The [roller conveyor](../examples/parts/roller-conveyor/behavior.oips) uses
`gridCount()`, `gridPitch()` and `gridPoint(i)` for the host's shared roller spacing.
A missing grid gives zero count and pitch. An out-of-range point gives a zero vector.
The script lays out a centered fallback for previews and uses `buttHead()` and
`buttTail()` to cover seams where beds meet.

#### Errors and limits

`check-part` checks references and runs the drawing with default parameters. One command
that fails removes the whole drawing, so check the ends of every parameter's range as well.
A size or a scale must be positive, a triangle needs an area, and an assigned index must be
inside its list. The message names the line.

See `draw.limits` in `check-part --capabilities` for compiler and execution limits.
One drawing can declare 64 meshes. Each can hold 200,000 vertices, and all of them
together 800,000. One evaluation allows four million instruction steps, including profile
and transform work, and 65,536 instances. The view rebuilds geometry
on a drawing edit. A compatible logic-only save keeps the existing mesh.

### Physical devices

Start with the [diffuse sensor rig](../examples/oip-script/diffuse-sensor/manifest.json).
Its `lens` link declares a beam pointing along local +Z. The `led` link declares a lamp.

```text
oip Eye {
  output detected: bool = "Detected";
  param maxRange: number = 2;
  param bracketDrop: number = 0.02;
  param showBeam: bool = true;
  param normallyClosed: bool = false;
  param mark: string = "";
  write detected = beam("lens", maxRange, normallyClosed, mark);
  lamp "led" = detected;
}
```

`beam` takes the rig name and a nonnegative range parameter in metres. The two trailing
parameters are optional. A nonempty mark filters hits. The lamp follows a matching hit,
even when `normallyClosed` inverts the signal sent to the PLC. Omit the lamp line if
the sensor has no indicator.

The [blade stop manifest](../examples/oip-script/blade-stop/manifest.json) declares a prismatic
joint named `raise` on the frame `bladeRoot`. This smaller version of the
[script](../examples/oip-script/blade-stop/behavior.oips) also publishes the blade's position.

```text
oip Stop {
  input up: bool = "Raise";
  output height: real = "Height";
  param width: number = 1.524;
  param active: bool = false;
  param raiseHeight: number = 0.04;
  param airPressureHeight: number = 0.07;
  joint "raise" = move(up, stroke(raiseHeight, airPressureHeight, -0.12), 0.15, active);
  write height = position("raise");

  geometry {
    frame "bladeRoot" at (0, airPressureHeight - 0.07, 0);
    box "collider" (0.03, raiseHeight + 0.15, width)
      at (0, -0.5 * raiseHeight - 0.125, 0) parent "bladeRoot" throughDeck;
  }
}
```

`move` takes a boolean input, stroke, positive travel time in seconds and an optional
boolean hand setting. When the input is undriven, Use toggles the hand setting for
the current session. A driven input takes control. The stroke may be a literal, a number
parameter, or `stroke(end, start, offset)`, which computes `end - (start + offset)`.
The example moves from 0 to 0.09 m in 0.15 s. `position` writes the joint displacement
after movement in metres or radians. Its REAL output and write may both be omitted.
For feedback, use an independently driven joint whose limits allow the full travel
from zero to the signed stroke. The validator checks the limits with placement parameters.

Match rig names exactly. `check-part` reports the line and column of an unknown
beam, lamp, joint, gripper, zone or load cell.

### Motion and contact feedback

Give the [indexer](../examples/equipment-evaluation/02-index/behavior.oips)
one revolute joint named `index` with limits covering the command interval.
A slide uses metres and a hinge uses radians.

```text
param speed: number = 1.3;
input demand: real = "TargetRad";
output actual: real = "AngleRad";
output reached: bool = "InPosition";
component positionDrive { joint: "index", min: 0, max: 4.712389, speedParam: "speed",
  targetTagParam: "demand", positionTagParam: "actual", inPositionTagParam: "reached" };
```

The joint starts at zero, or at the nearer limit when `min` to `max` leaves zero
out. It follows the target at a bounded speed, holds when undriven and reports
incomplete for out-of-range commands. For a local target replace `targetTagParam`
with `targetFrom`, naming a REAL output this script writes. That output's own tag
may be left empty.
Local feedback uses the last completed step.

Other `positionDrive` options:

- `travelTimeParam` in place of `speedParam`: the seconds a move from `min` to `max` takes.
- `speedTagParam`: a REAL input that sets the speed while it is wired.
- `commandTagParam` in place of a target: a BOOL input. TRUE goes to `max`, FALSE to `min`.
- `atMinTagParam` and `atMaxTagParam`: BOOL outputs for the two ends.
- `unit: "deg"`: target, speed and position in degrees. `min` and `max` stay in radians.

A joint with a `servo` in the manifest takes a `servoDrive`, which keeps to the
servo's own speed and acceleration:

```text
param rpm: number = 60;
input run: bool = "Run";
input speed: real = "" { setpointFor: "rpm" };
output fast: bool = "AtSpeed";
component servoDrive { servo: "spindle", speedParam: "rpm", speedUnit: "rpm",
  runTagParam: "run", speedTagParam: "speed", atSpeedTagParam: "fast" };
```

`runTagParam` spins a servo that wraps (one with `modulo`), and a negative speed
turns it the other way. To send a servo to a position use `targetTagParam` or
`targetFrom` instead, with `positionTagParam` and `inPositionTagParam`. A servo
that wraps turns the shortest way round.

A magazine node lets one item out on each rising edge of its dispense input:

```text
input dispense: bool = "Dispense";
output count: int = "Count";
output empty: bool = "Empty";
component magazine { magazine: "stack", dispenseTagParam: "dispense",
  countTagParam: "count", emptyTagParam: "empty" };
```

An edge that arrives during a dispense is counted and served after it. A repeated box on the moving link follows the
joint. A single non-repeated conveying box or frame can also move with a joint.
Use a linear or roller surface and provide clearance throughout the stroke.
Automatic fixed seam cuts do not follow moving machinery.

A solid box with `"loadCell": true` supports
`component contact { link: "shoe", tagParam: "touch" };`. Its BOOL output senses
direct contact with loose cargo on any face. The SDK equivalent is `ctx.contact("shoe")`.
Combine it with a travel check or timer to monitor obstruction. It does not
apply a force limit to a kinematic joint. Add `holdingTagParam: "held"` to a
`gripper` component for a BOOL that reports actual grip occupancy. A nearby
load can trip a beam before it is held.

### Reading and changing cargo

The [reader](../examples/equipment-evaluation/05-reader/behavior.oips)
checks an identifier, writes an acceptance mark and verifies it at a second beam.
The [filler](../examples/equipment-evaluation/06-fill/behavior.oips) updates
gross mass and checks it on a scale.

```text
param key: string = "uid";
output raw: dint = "RawID";
output valid: bool = "ValidID";
component cargoMark { beam: "eye", markParam: "key", tagParam: "raw", validTagParam: "valid" };
```

Use BOOL, INT, DINT or REAL. For a write, add `enableTagParam` (BOOL input)
and `valueTagParam` (input matching the output type) or use `enableFrom` and
`valueFrom` with local outputs. The beam's own range selects the hit.
The reading precedes the write. Declare `validTagParam` to distinguish an
absent or incompatible value from a valid zero or false. A write can create
a missing mark. Keep barcode labels with leading zeroes on the text scanner.

Use `cargoMass` with a REAL output and omit `markParam` for gross kilograms.
Only loose, independent rigid products accept changes from 0.01 through
2000 kg. Invalid writes leave the body unchanged. A mass update assumes
uniform density and preserves shape, pose, velocity and product identity.

### Cargo in a zone

Name a link with a `zone` in the manifest. The zone holds cargo by its centre, or by any part of it with
`"counts": "overlap"`.

```text
input wrap: bool = "Wrap";
input height: real = "Height" { unit: "m" };
input done: bool = "Done";
output loads: int = "Loads";
output wrapped: int = "Wrapped";
param key: string = "wrapped";
component zoneSensor { zone: "table", cargo: "pallet", countTagParam: "loads" };
component zoneSensor { zone: "table", markParam: "key", countTagParam: "wrapped" };
component zoneDress { zone: "table", material: "film", enableTagParam: "wrap", topTagParam: "height" };
component zoneJoin { zone: "table", enableTagParam: "done" };
component zoneMark { zone: "table", markParam: "key", enableTagParam: "done" };
```

| Component | What it does |
|---|---|
| `zoneSensor` | Reports `countTagParam` (INT), `presentTagParam` (BOOL) and `ageTagParam` (REAL, the summed age in seconds). Narrow it with one of `productParam`, `cargo` (`"box"`, `"pallet"` or `"tote"`) or `markParam`. The age is not available with `markParam` |
| `zoneMark` | Sets a mark on each item in the zone: true, the text of `textParam`, or the number or BOOL of `valueTagParam` or `valueFrom` |
| `zoneDress` | Fits a see-through sleeve in a manifest `material` round the load. `topTagParam` or `topFrom` stops it at a height above the part's origin. The sleeve grows and does not shrink. `rollLink` with `rollHeight` draws the web from a roll |
| `zoneJoin` | Makes the load one rigid unit load |
| `zoneProduct` | Turns each item into the product `productParam` names, where it stands, with its marks and age. A part can have one |

The load is the lowest pallet in the zone and everything resting on it. Each effect acts on every step its
`enableTagParam` or `enableFrom` is true. A `...From` field names a local output and uses its value from the
preceding step. The sensors read before the effects, so a sensor sees a change on the next step. The product
changes last.

### Weighing a load

Set `"loadCell": true` on a single solid box link in the manifest. The same link
can have `"conveys": true` for a weigh belt. Give each weighing platform its own
link and bind its name to a REAL output.

```text
oip Scale {
  output raw: real = "RawKg" { unit: "kg" };
  component loadCell { link: "deck", tagParam: "raw" };
}
```

`RawKg` reports the vertical support force in kilograms equivalent. It includes
the weight of a stack, retains the reading when a case sleeps and accounts for
other supports under a case crossing a seam. A landing can produce a brief peak.
Use `previous(raw)` in local logic to read the last sample, initially zero.
The [checkweigher](checkweigher.md) uses photoeyes to exclude shared loads and
averages a stable interval before grading each case. The [pallet scale](pallet-scale.md)
uses two independent cells on one part to check balance before releasing a load.

### Several belts with their own drives

A rig can have several links with `"conveys": true`. Name one in `deck` to give it a drive of its own. It runs along
the link's local +X, and a negative speed runs it back. The drive without a `deck` covers the links left over.

```text
param line: number = 0.5;
param spur: number = 0.6;
input turn: real = "Turn" { unit: "deg" };
component surfaceDrive { speedParam: "line" };
component surfaceDrive { deck: "centre", speedParam: "line", angleTagParam: "turn" };
component surfaceDrive { deck: "spur", speedParam: "spur" };
```

`angleTagParam`, or `angleFrom` for a local output, turns the direction of travel while the drive runs, as a pop-up
wheel sorter does. The angle is in degrees, counterclockwise seen from above. A part has one encoder, which measures
the nearest drive above it in the script.

### Moving the items of a row

Set `"posable": true` in a link's `array` in the manifest and `rowPose` places each item on its own: the slats of a
sorter, the carriers of a loop, a bank of lifts.

```text
param speed: number = 0.4;
state travel: number = 0;
output x: [real; 12] = "";
output y: [real; 12] = "";
next travel = travel + speed * dt();
for i in 0..len(x) {
  write x[i] = 2 * cos((travel + i * 0.5) / 2);
  write y[i] = 0.5 + 0.4 * sin((travel + i * 0.5) / 2);
}
component rowPose { row: "slat", xFrom: "x", yFrom: "y" };
```

Element `i` of each array places item `i`, in metres in the frame of the link's parent. `rxFrom`, `ryFrom` and
`rzFrom` turn it about X, then Y, then Z, in radians or in degrees with `unit: "deg"`. An axis left out keeps the
item's place in the row. An item past the end of every array stays at rest. The items move on the step the script
writes them, and they push and carry cargo. The link cannot also have a joint, magazine, gripper, conveyor, beam,
zone or aim. Leave the outputs' tags empty unless the PLC needs the positions.

An item can carry a belt or a gripper of its own, as on a cross-belt sorter or a row of suction cups.

```text
component rowPose { row: "carrier", xFrom: "x", speedFrom: "belt" };
component rowPose { row: "cup", yFrom: "height", gripFrom: "close", holdingTagParam: "holding" };
```

`speedFrom` runs the belt of item `i` in metres per second along the item's own X axis, wherever the item has turned.
The link needs `conveys: true`. `gripFrom` closes the gripper of item `i` while its element is true. The link needs a
`grip`. `holdingTagParam` names a bool array output of the part. The component writes it, and element `i` is true when
item `i` held a load at the end of the preceding step. An item past the end of these arrays stands still and stays
open.

### Driving the whole part

`vehicle` moves the part over the floor with everything on it. The script sets two speeds, or a point to go to.

```text
output speed: real = "";
output turn: real = "";
output x: real = "Cart_X";
write speed = previous(x) < 4 ? 0.5 : 0;
write turn = 0;
component vehicle { forwardFrom: "speed", turnFrom: "turn", xTagParam: "x" };
```

`forwardFrom` is in metres per second along the way the part faces, and `turnFrom` in radians per second,
counterclockwise seen from above, or degrees with `unit: "deg"`. The part takes those speeds at once, so ramp them in
the script. To steer to a point, give `xFrom` and `zFrom` in scene metres with `speedParam` and `turnRateParam`
instead. The part turns toward the point, drives as it comes to face it and stops on it.

`xTagParam`, `zTagParam` and `headingTagParam` report where the part stands after the step, so `previous(x)` is where
the step starts, also on the first one. The part's zones and snap points stay where it was placed.

### Random numbers

A script has no random function. It gets a sequence from a `state`, so every run repeats and each placement can have
its own seed.

```text
param seed: number = 1 { min: 1 };
state s: number = 0;
fn draw(v: number) -> number { return v * 16807 - floor(v * 16807 / 2147483647) * 2147483647; }
next s = draw(s > 0 ? s : seed);
```

`s / 2147483647` is then between 0 and 1. Draw only on the steps that use a number, with a condition in `next`, if the
sequence must not depend on how long the part waits.

### Text tags

The script's logic has numbers and booleans only. Two components handle a `string` port.

```text
param lanes: string = "north, south, east";
param prefix: string = "LOT-";
input route: string = "Route";
output lane: int = "Lane";
output code: string = "Code";
output serial: dint = "";
component textMatch { tagParam: "route", textParam: "lanes", indexTagParam: "lane" };
component textSource { tagParam: "code", textParam: "prefix", numberFrom: "serial", digits: 5 };
```

`textMatch` compares a string input. `matchTagParam` reports whether it equals `textParam`, or starts with or contains
it with `compare: "prefix"` or `compare: "contains"`. `indexTagParam` reads `textParam` as a comma-separated list and
reports the first entry that matches, counted from 0, or -1. `lengthTagParam` reports the length. Use
`previous(lane)` to act on the answer.

`textSource` writes a string output by joining, in order, `textParam`, the string input `textTagParam`, the text a
mark holds on the cargo at a beam (`beam` with `markParam`) and `numberFrom` padded with zeros to `digits`.
`indexFrom` picks one entry of a comma-separated `textParam`. The output is empty while `enableTagParam` or
`enableFrom` is false, and holds at most 1024 characters.

### Making a product from the script

A `spawner` makes one product when it is enabled, then one per interval. Give it `runTagParam` for a PLC command,
or `runFrom` for a bool output of the script, read on the step after it is written. `productParams` sets the
product's own parameters from this part's, so a machine can make a case of its own size and weight:

```text
param product: string = "oip.box" { product: true };
param caseLength: number = 0.4;
param caseWeight: number = 0.35;
param again: number = 3600;
output release: bool = "";
component spawner {
  productParam: "product", intervalParam: "again", offset: [0, 0.8, 0], offsetTo: "underside",
  runFrom: "release",
  productParams: { length: "caseLength", mass: "caseWeight" }
};
```

`offset` is where the product's centre goes. With `offsetTo: "underside"` it is where the underside goes, so a case of
any height appears standing on the deck. Turn the output false and true again for each product. A long interval keeps a held output from making a second one.
The name on the left of a `productParams` entry is a parameter of the product. The name on the right is a number,
bool or string parameter of this part. Play refuses a product that has no such parameter, or a size or mass that is
not positive. The values are read for each placement when the run is built, not while it runs.

A product parameter's `settings` also reach the product. `productParams` wins where both name a parameter, and a
setting that the product does not have is ignored.

A spawner can also release a layer or a loose pile, for a machine such as a tipper or a layer former:

```text
param perDump: number = 40;
param bedLength: number = 2.4;
param bedWidth: number = 1.6;
param loose: bool = true;
component spawner {
  productParam: "product", intervalParam: "again", offset: [0, 2, 0], runFrom: "release",
  perReleaseParam: "perDump", areaLengthParam: "bedLength", areaWidthParam: "bedWidth",
  arrangement: "scattered", tumbleParam: "loose"
};
```

| Field | Default | Meaning |
|---|---|---|
| `perReleaseParam` | 1 | products in each release, 1 to 200 |
| `areaLengthParam`, `areaWidthParam` | 0 | the size in metres of the rectangle the products appear over, along the part's X and Z and centred on `offset` |
| `arrangement` | `"grid"` | `"grid"` for even rows, `"scattered"` for random places inside the rectangle |
| `tumbleParam` | false | true gives each product a random orientation. With `offsetTo: "underside"` its lowest corner stands at `offset` |

When any of these changes the release, each product waits until no other cargo is in its space. At most eight appear in
one step. A release that has begun finishes even if the command turns off. A command or an interval that comes due while products still wait
is skipped. `countTagParam` counts products, one step after they appear. The same settings give the same places and
orientations on every run.

### Reusing a catalog controller or drawing

Start from a copy of a part with the right rig. Keep its parameter names, types, tag
directions and rig bindings. Use `npm run check-part -- --capabilities` to get the
required fields under `controllers.kinds` and `drawings.kinds`. Compiler diagnostics
point to the declaration with an unknown name or missing field.

- `controller gantry;` binds the X, Y and Z servos, gripper and vacuum lamp on the
  [gantry](../examples/parts/gantry/behavior.oips). One controller owns all tick
  behavior. It cannot share a script with a second controller, `passive`, arbitrary
  logic, or a component list. Change its route, tag bindings or motion settings
  through parameters. Use components and logic when you want to author the sequence.
- `drawing bladeStop;` draws the meshes of a catalog part, named by its folder in camel
  case. Keep the parameters, materials and link names of that part. To change the shape,
  copy the `draw` block of the [blade stop](../examples/parts/blade-stop/behavior.oips)
  in its place and edit it. The belt, curved and spur conveyors have a named drawing only.
  Write a `geometry` block for your own links. A change to another drawing rebuilds the
  part's physical geometry.
- `param waypoints: numberList = [[0, 0, 0]] { arity: 3, columns: ["X", "Y", "Z"] };`
  supplies a table to a controller or a drawing. Each entry has the declared number
  of finite numbers. The [robot](../examples/parts/six-axis-robot/behavior.oips)
  includes tables for joint limits, poses, patterns and jobs.
- A [unit load](../examples/parts/unit-load/behavior.oips) uses a `unit` declaration
  to describe the pallet and cases, when to join them and which film to draw.
  The [box spawner](../examples/parts/box-spawner/behavior.oips) exposes product
  settings and an optional conveyor interlock.
- The [stack light](../examples/parts/stack-light/behavior.oips) uses
  `component lampBank` to map an integer mask to a list of lamps. Bit zero selects
  the first lamp. `countParam` selects the number of visible lamps and
  `testSeconds` enables a timed manual lamp test.

The controller names are `agv`, `gantry`, `robot`, `camera`, `boxFeed`, `palletFeed`,
`dispenser`, `wrapper`, `button`, `scanner`, `turntable` and `flex`. The scanner can
publish a `string` output, and with `checkFacing` it reads only a
[printed code](cargo-bodies.md#printed-codes) that faces it. Logic keeps the numeric and boolean types above, and
[components](#text-tags) handle text. Controller ports follow the controller's own signature.

### Combining devices and logic

Mix up to 64 device declarations with one logic program. Each device uses the field
names of its [SDK component](#components). In `component` blocks use unquoted field
names, double-quoted parameter names and literal values. Run
`npm run check-part -- --capabilities` for the required and optional fields of each
kind in `components.kinds`. Use `beam`, `lamp`, `move` and `position` as shorthand
for common devices.

The [accumulation conveyor](../examples/oip-script/accumulation-conveyor/behavior.oips)
uses this part of its program.

```text
write occupied = beam("eye", range);
lamp "led" = occupied;
write permit = (!driven(enable) || enable) && (release || !previous(occupied));
component surfaceDrive {
  speedParam: "speed", accelTimeParam: "ramp", decelTimeParam: "ramp",
  runFrom: "permit", runningTagParam: "running"
};
component encoder { distanceTagParam: "travel", pulseTagParam: "pulse", pitchParam: "pitch" };
```

A case blocks the eye on step N. On N+1, `previous(occupied)` reads that sample
and the logic clears `permit`. On N+2, `runFrom` sees the cleared permit and
the drive starts decelerating. Allow for both steps and the ramp when positioning
the beam. Hold Release to let the case pass. Enable defaults to running when no
controller drives it.

Each connection reads this placement's previous output, initially false or zero.
Give each connected output a nonempty tag, with one writer on this part. Local
feedback stays independent across placements even if the tag names match.
Give each placement distinct tags when the PLC should monitor them separately.
Use `runTagParam` for a PLC run input instead of `runFrom`.

| Device | Component kind |
|---|---|
| Belt or rollers, encoder | `surfaceDrive`, then optional `encoder` |
| Photoeye, laser, color sensor, light curtain | `presence`, `distance`, `color`, `curtain` |
| Lamp, two-position joint, safety gate, transfer | `indicator`, `jointActuator`, `gate`, `transfer` |
| Cylinder and grip | `cylinder`, `gripper` |
| Cargo source and sink | `spawner`, `despawner` |
| Cargo in a zone | `zoneSensor`, `zoneMark`, `zoneDress`, `zoneJoin`, `zoneProduct` |
| Text to and from the PLC | `textMatch`, `textSource` |
| The items of a row | `rowPose` |
| The whole part, over the floor | `vehicle` |

Only one drive or transfer may own the surface, or each [belt](#several-belts-with-their-own-drives) of a rig with several. Each joint, gripper, lamp and
output has one writer. A `whenExtended` interlock names an earlier cylinder.
A compatible script save keeps drive speed, encoder travel, joint position and
named logic state. Changing physical dimensions rebuilds the affected bodies.

A built-in OIP Script part has `rig.json` and `behavior.oips` under `examples/parts/`.
See [despawner](../examples/parts/despawner). Run `npm run build-parts` to refresh
the compiler cache and `npm run parts:record` after changing a catalog part.
In a project folder, use `manifest.json` with the same script. The editor compiles changes directly.

## The authoring loops

### In the browser

In the Parts dock, click **＋ New part**. You get a box at the origin, open in the Part Editor. Select rig
nodes in the Inspector to reshape, add or move links (gizmo drags work and are undoable).

- **Shape → Kind** switches what a node is. The panel builds `box`, `cylinder`, `cone` and `frame` from
  nothing, and switching keeps the node's dimensions.
- **New node** picks the kind **＋ Add child node** drops in.
- A `mesh` link comes from **Import model…**, the only route that supplies the GLB.
- `leg` and `label` are authored in the manifest. The selector shows them but can't construct one.
- Select the part itself to set its **Name** and **Category**.

**Edit behavior** opens the in-app editor with live validation. OIP Script
completions include scalar and array ports, records, loops and local feedback.
Compiler errors show the same codes as `check-part`. Select an error to move
to its location. Apply commits to the running catalog. Browser-authored parts
persist in your project. A structurally invalid rig edit is blocked
and never registered: the last working version stays live, and the diagnostics show as a toast, a ⚠ badge
on the catalog card, and a strip in the Inspector.

### On the desktop

A project keeps each part in `parts/<part>/`. *Open in external editor* opens
its `behavior.js` or `behavior.oips` (a built-in first becomes this project's own copy and other projects
keep the built-in). A save in your IDE updates the placed instances. A running
simulation keeps compatible state and contacts. A collider change rebuilds the
affected bodies. Edits made in the app are written to the same files. *File > Import Parts from
Folder…* copies parts from another folder into the open project.

The manifest's `origin.app` records the version of a built-in copied into the
project. If an app update changes that part, select **Update** on its Catalog
card to review the changes. The project keeps its copy until you accept.

### Writing a part as one `part.js`

A part folder can hold one more file, `part.js`, that the folder's `manifest.json` and `behavior.js` are built from.
Use it when the rig follows the params: you write the rig as code, and the build works out the manifest's param refs.

One `definePart` holds the whole part:

- `manifest`: everything a `manifest.json` holds (`id`, `name`, `category`, `conveyor`, `snap`, `materials`, and so
  on), typed as `PartSourceManifest` in the SDK. Leave `geometry` out when `rig()` computes it. A part whose
  geometry is not a rig (`drawn`, `cargo`) puts it in `manifest.geometry` and has no `rig()`.
- `rig(p)`: the rig's links, joints and bounds, computed from the params with ordinary arithmetic:
  `size: [0.03, p.raiseHeight + 0.15, p.width]`. It returns a rig geometry without its `kind`
  ([Tier 1](#tier-1-rig-links-and-joints) describes the fields).
- the params, `geometry()`, `step()` and the rest, as in any behavior.

Only the build reads `manifest` and `rig()`. The app never runs a `part.js`, and the shipped `behavior.js` leaves both
out, along with any helper nothing else calls.

**What the build fits, and what you write.** A manifest holds numbers and param refs, not code. So the build runs
`rig()` at the defaults and again with each param moved. Where a number follows the params in a form a ref can hold
(`param × scale + add` on a box's `sizeParams` or a link's `offsetParams`, for example), the build writes that ref in
place of the number. The fields and forms it fits are listed under `build-parts` in [cli.md](cli.md). It refuses a
rig it cannot express and names the field, for example a link that appears or goes with a param. Move that shape into
`geometry()`, or write the ref in `rig()`'s output yourself, spelled as the manifest spells it. Round your own derived
constants to 8 decimals (`const r8 = (n) => +n.toFixed(8)`), or the float noise lands in the manifest. Round no
coarser: the build checks each fit to 1e-7, and a value rounded to 6 decimals reads as not following its param.

**Shared modules.** A `part.js` may import named exports from other files by relative path:
`import { legPieces } from '../_shared/legs.js'`. The build joins each imported module into `behavior.js`, so the
shipped part carries its own copy and stays complete. The joined subset is small: `import { a, b } from './x.js'`
(no `as`, no default import), and `export function` / `export const` (no `export {}` lists, no default export). A
top-level name must be unique across the joined files, since they share one scope: to change a shared list, give the
changed copy in your part another name (`const MY_COLS = COLS.map(...)`). In a project, keep shared modules in `parts/_shared/`. The app
reads and writes only a part folder's `manifest.json`, `behavior.js` and asset files, so it never changes or removes
a `part.js` or anything else under `parts/`.

**Building and checking it**, from an oip-web checkout:

- `npm run build-parts -- path/to/parts/my-part` writes `manifest.json` and `behavior.js` beside the `part.js`.
- `npm run build-parts -- --check path/to/parts/my-part` writes nothing, and fails when either file differs from
  what the `part.js` builds.
- `npm run check-part -- path/to/parts/my-part --existing-js` builds the part in memory and checks the build
  ([Does it load?](#1-does-it-load)). It also reports a `stale` problem when the files beside the `part.js` are not
  what it builds.

**What ships, and what to edit.** The `manifest.json` and `behavior.js` are what the app loads, and what a project's
copy, and a `.oippart` file carry. The `part.js` stays in your folder. So edit the `part.js` and
build again: a change made to the output is undone by the next build. The app edits a part through its output only.
The Part Editor and the agent tools write `manifest.json` and `behavior.js` and leave `part.js` as it was (the MCP
tools take a manifest object and a behavior script, never a `part.js`). After such an edit, `check-part` and
`build-parts -- --check` name the files that no longer match. `build-parts` refuses to overwrite a file that is newer
than its sources: copy the change into the `part.js` and build again, or pass `--force` to discard it.

### Testing

Right-click a placed part → *Open Part Editor* to isolate it, then press Play. The sim runs just your part
(plus anything you drop on it). To test without the app, see [Verify it headless](#verify-it-headless).

### Sharing

Every custom-part card has a **⤓ download** button that saves the part as `<id>.oippart`; the Parts dock's
**⤒ Import part** loads one. The file is the part folder zipped (`manifest.json`, `behavior.oips` or `behavior.js`, models in
`assets/`), so unzipping gives an editable folder and zipping a folder gives an importable file. It is
validated again on import. This is also how you move a part between the browser and desktop. Older
`.part.json` files still import.

### Deleting

A part you authored or imported has a **✕** on its card. Deletion is blocked while the scene still places
the part, and while it is open in the Part Editor. In a shared project the part leaves everyone's parts. Deleting an
edited built-in reverts the card to the app's version (your changes are discarded). On the desktop the project's parts are files in
`<project>/parts/<slug>/`, and ✕ works the same way: the folder sync then removes the part's files. Deleting a
part's folder by hand does not remove the part. The folder sync checks the project folder once a second, and while
`project.json` still lists the deleted folder the folder does not load: the sync holds and shows the error until
the folder reads as a project again ([projects.md](projects.md#the-folder-is-the-project-two-way-sync)).

## Verify it headless

These commands run from an oip-web checkout in seconds, with real exit codes.

### Component checkpoints

Use checkpoints to test OIP Script logic, declarative components in either language or the rig links of a passive
OIP Script part. To validate a drawing or cargo part with no links or components, omit the sequence.
To exercise a named OIP Script controller (`controller button;`, for example) or a JavaScript callback,
place the part in a project and run `npm run test-project -- my-test` or the agent tool `run_test`.

To check a blade stop in isolation, save this as `blade.json`.

```json
[
  { "params": { "tag": "Up" }, "inputs": { "Up": false }, "expect": { "joints.raise": 0 } },
  { "steps": 3, "inputs": { "Up": true }, "expect": { "joints.raise": 0.03 } },
  { "params": { "tag": "Next" }, "inputs": { "Next": true }, "expect": { "joints.raise": 0.04 } },
  { "steps": 10, "inputs": { "Next": false }, "expect": { "values.active": false } }
]
```

```sh
npm run check-part -- examples/parts/blade-stop --test blade.json --no-trial --json
```

Each checkpoint patches the previous parameters, supplies the complete set of
driven inputs and runs a positive integer number of physics steps (default one).
Omitting a driven signal releases it. The third checkpoint rewires the blade
mid-stroke. See [component edits](unified-engine.md#component-edits-during-a-run)
for the state a live edit keeps.

For OIP Script the CLI and agent submit the complete sequence to the Rust world. Both report
`test.backend` as `linked` for a sequence it can run. A compatible parameter
edit preserves typed state, actuator travel and drive ramps. A wiring change
keeps previous samples by tag name. Changing geometry or another setting that
rebuilds the behavior clears its previous output image. The `general` scene host
handles JavaScript components and sequences that require other state transfers,
such as changing a joint's stroke. Both hosts budget 64 MiB for a trial report,
including the resolved port table and geometry repeated at each checkpoint.

Omit `expect` in the full CLI report to inspect the available outputs. Match any subset of `tags.NAME`,
`values.NAME`, `joints.NAME` and `lamps.NAME`. Numbers use an absolute tolerance of
0.000001. A missing output, failed assertion or invalid checkpoint fails the check.
The JSON report includes `test.hz`, `test.samples` and `test.failures`. Each sample
lists the cumulative step, resolved component ports and observed values by default.
For a large bus, add `--checks-only` to keep just the readings named in each `expect`.
The [CLI](cli.md) also tries loads on a conveying deck. Use
`--trial-input 'drives[9999]'` to drive one BOOL input element by its parameter
name and zero-based index. Its other elements stay FALSE. With no selection,
a stopped load gets up to 32 independent trials across the BOOL inputs.
`--no-trial` skips the conveying-load trial.

An [agent](agent-tools.md) can pass `manifest`, `behavior` and `sequence` from
`get_part_sdk({ example: "array-io" })` directly to `check_part`. The check runs in
a separate worker and returns counts and failures without changing the open project.
Both this summary and `--checks-only` count all assertions in `test.checks`, report
the first 20 mismatches and count additional mismatches in `test.omitted`.

For links generated by OIP Script and hand-authored links on passive OIP Script parts,
`links.NAME.copies` gives the number of instances.
Check local coordinates with `offset.x`, `offset.y`, `offset.z` and repeat spacing
with the corresponding `step` fields. A box has `size.x`, `size.y` and `size.z`.
A cylinder has `radius` and `height`. For example, the
[rack sequence](../examples/oip-script/shelf-rack/sequence.json) checks
`links.shelf.size.x` and `links.shelf.step.y` after resizing.

### 1. Does it load?

`npm run check-part -- path/to/my-part`:

- checks the manifest against the schema, catching typos the app would ignore (`noColision` validates and
  does nothing);
- bakes the behavior as the app does (determinism, rig, params, snap refs; errors carry behavior line numbers);
- reports the footprint at default params, PLC signals, joints, colliders, conveying links, beams and zones.

A folder with a `part.js` is built in memory first, and the checks run on that build
([Writing a part as one `part.js`](#writing-a-part-as-one-partjs)).

For a rig the footprint is the `bounds` you declared, so the rig is also measured, with each mesh link's model
and each collider placed at rest: the pose the part stands in until something commands it (a joint's `rest`, the
first row of a posable rig's `pose` param, else every joint at 0). A `hidden` link and the links under it are not
drawn, so they count as colliders and not as model. It warns when the model spills out of its bounds (an off-centre import,
stale bounds, a missing `bottom`), when a collider sits well outside the model, or when nothing collides. A rig
with no `bounds` takes the box its box, cylinder and cone links fill at rest. One with a model, label or leg link,
an array or an incline can't be measured that way and gets a 1 m box, so declare its bounds.

The declared box is the footprint at the default params. When a param resizes the rig, each side of the box moves
as far as that side of the box, cylinder and cone links moved, so bounds written as fixed numbers still fit, and
keep the margin they were written with. When the rig also has a link core can't measure (a model, a label, a leg,
an array), a side only moves outward, since that link may still stand where the others left. An inclined rig's box
does not follow. A part with a conveyor bed reads its plan from the bed.

### 2. Put it in a test scene

```
npm run add-part -- my-test ./my-part oip.roller-conveyor oip.box --place
```

This creates `my-test/` if needed, bakes your part into the project, and checks that the built-ins
you name exist (`npm run catalog` lists the ids). `--place` rests one of each on the floor at the origin; give a
part `--at x,z` after it to rest it elsewhere, or `--at x,y,z` to put its origin exactly there.

Seat a device on a host the way the editor's drop does with
`npm run snap-part -- <part> --project my-test --host <id> --id <id> --write`.

The project holds a copy of your part. After editing, rerun `npm run add-part -- my-test ./my-part` (no
`--place`) to refresh it, or edit `my-test/parts/<id>/` directly and treat that as the source. A part written
straight into `my-test/parts/` is added by its id (`npm run add-part -- my-test acme.my-part --at 2,0`). A part written as a
`part.js` is copied as its built files, so build it first: `add-part` refuses a folder whose built files are not what
its `part.js` builds.

Frame conventions to place parts by (confirm any part's with `check-part` on its example folder; the
footprint is part-local):

| Part | Origin | Flow |
|---|---|---|
| roller conveyor, turntable | centre of the conveying surface (bed top at y = 0) | +X |
| belt conveyor | tail end of the surface (spans x = 0 … length) | +X |
| blade stop, chain transfer | on the conveying surface it mounts to | spans Z, across the host's +X flow |
| box, pallet | centre of the load | none |

A conveyor's footprint reads y1 = 0.05: that is a selection pad above the surface, not geometry. Place a
conveyor at `[x, standHeight, z]`, a device on it at the same y, and a box on it at y + half its height.

### 3. Say what "works" means

Write a PLC program and a test in `tests/`. The program is the files under `plc/` that `project.json` lists in
`program`, joined in that order ([projects.md](projects.md#the-program-as-files-format-7)); `npm run set-program --
<project> <file.st...>` checks files you wrote and saves them as that program. The simplest form is bare declarations and statements, whose variables are the
scene's tags by name. A program that is one `PROGRAM … END_PROGRAM` also answers to bare names, but two or more
PROGRAMs and nothing else do not, and `check-wiring` warns that nothing reaches the parts' tags
([DEVICE-IO.md](../src/plc/DEVICE-IO.md#a-program-wholly-inside-one-program-bare-names-too)):

```
VAR_INPUT
  Release : BOOL;   (* a tag the test stimulates, or a part publishes *)
END_VAR
VAR_OUTPUT
  Extend : BOOL;    (* a tag the program drives: this is what makes an autoWhenDriven part obey *)
END_VAR

Extend := NOT Release;
```

```jsonc
// tests/blocks.test.json
{
  "name": "Extended blade stops the box",
  "duration": 8,
  "checks": [
    { "eventually": true, "within": 6, "tag": "AtStop", "equals": true },
    // nothing got past the blade: no cargo in the zone downstream of it, for the whole run
    { "always": true, "max": 0, "probe": { "count": { "zone": { "min": [0.52, 0, -1], "max": [5, 3, 1] } } } },
    { "at": 8, "near": 0.185, "tolerance": 0.05, "probe": { "pose": { "part": "box1", "axis": "x" } } }
  ]
}
```

The spec format is in [project-tests.md](project-tests.md). Four traps:

- An `autoWhenDriven` tag param only takes over the device when a **program output** drives it (that is what
  `ctx.tagDriven` means). A test `inputs` entry on it leaves the device on its hand state. Drive it from the
  program (`Extend := NOT Release;`) and stimulate the program's inputs.
- `eventually … equals false` passes at t = 0 when the tag starts false, and `test-project` marks that pass with a
  warning. Check a transition with `at:` after it has had time to happen, or check `true` first.
- Probe a joint directly: `"probe": { "joint": { "part": "stop", "joint": "lift" } }` reads the last value the
  part commanded (latched between commands, clamped to the joint's limits). It is absent until the part first
  commands it, so a mistyped name fails as "never appeared" instead of reading 0.
- List the tests in `project.json` `"tests"` (`test-project --list` adds the unlisted ones): the app runs only the listed ones. `test-project` runs every
  `tests/*.test.json`, listed or not, and notes each one the app will not run. So keep a control you expect to fail
  out of `tests/` (a `controls/` folder), or it turns the run red, and run it by its path:
  `npm run test-project -- my-test --only controls/no-blade.test.json`.

### 4. Run it, and run a control

Run `npm run validate-project -- my-test`, then `npm run test-project -- my-test`. Then break the one thing
the test claims to prove (`"collision": "none"` on the blade, or a stroke of 0) and confirm the test fails. A
test that still passes with its cause removed measures something else. `check-wiring` and `check-layout` do
the same for tags and seating.

### 5. The two things tests can't see

**Snapping.** `npm run snap-part -- ./my-part --onto oip.roller-conveyor` asks the editor's snap engine where
your part seats on a host and which params the snap fits (a track's width, a sensor's range). It also reports
what the connection does once committed: a railing gap or deck notch, the lift that raises it flush, a guard
opening where a conveyor meets another's side. `--at x,y,z` and `--rot <deg>` set where and at what yaw the
drop is proposed; `--json` prints JSON.

**Looks.** `npm run shot-part -- ./my-part [--pose lift=0,door=-1.2]` renders the part through the real renderer from
four sides, at rest and posed, as PNGs: use it for a texture, a carve or a lamp, which no probe reads.
`--sub-pose 'carriage={"position":[0,0.2,0]}'` poses a link the way `ctx.setSubPose` does (`slat[3]=...` for one
copy of a posable array), once per link.
`--params k=v,...` sets instance params first, `--focus x,y,z,r` frames a close-up of a part-local sphere, and
`--out <dir>` picks the folder (default `<part>/shots/`).

For maintainers: `npm run sdk-usage` counts how many first-party parts use each SDK field and `ctx` member.

## Geometry, tier by tier

### Code or a model? Decide first

The look of a part can come from a model, from code or from both. Either can resize.

- **Import a model** when the look matters or a good model already exists. A script that writes a GLB or a STEP
  file counts as a model. Use original assets or ones you have permission to use.
- **Draw in code** when the part is a few plain shapes, or when its shape changes in a way that stretching, moving
  and repeating pieces cannot follow: a curve with an adjustable radius, or a filler that appears only where two
  beds meet. In OIP Script use `geometry` for solid and moving pieces and `draw` for shapes that are only looks.

A model is only looks. In both cases the part declares its colliders, conveying decks, bed, ports, joints and
sensors, and the behavior script declares its PLC signals. Drive the look and the colliders from the same params,
or cargo will not ride where the drawing shows it.

#### A resizable part from model pieces

Put each piece in the GLB as a node of its own, and give each a link in `manifest.json`. For a straight conveyor
with `length` and `width` params:

| Piece | How it follows the size |
|---|---|
| Rails, tubes, belts: plain lengths with one cross-section | Stretch: `sizeParams` in the mesh link's `shape` |
| End plates, bearings, motor | Move: `offsetParams` on the link |
| Rollers, legs, bolts | Repeat: `array.distribute` on the link, with `finish: "roller"` for rollers that turn |
| Conveying deck and other colliders | Hidden box links whose `sizeParams` read the same params |
| Footprint | `bounds.params` |
| Ends of the bed | Nothing to add: `conveyor.bed: "straight"` takes them from `length` |
| A side port | `atParams` on the port |

```json
{ "name": "railR", "offset": [0, 0, 0],
  "shape": { "kind": "mesh", "asset": "pieces", "node": "Rail", "sizeParams": [{ "axis": 0, "param": "length" }] },
  "offsetParams": [{ "axis": 2, "param": "width", "scale": 0.5 }] }
```

Keep bolts, holes and end plates off a piece that stretches, since they would stretch with it. An `array` runs in a
line or a grid, not around an arc, so a curve made of model pieces has one fixed size.

Check the part at its smallest, default and largest size. Compare the model and collider sizes `npm run check-part`
prints, read its `trial` lines, and run `npm run snap-part` against each end and port.

For a machine of one size, mark the decks, joints, sensors and ports in the GLB instead and import it whole
([sim-ready-models.md](sim-ready-models.md)).

#### Examples in this repository

Worked conversions from GLB to code include the conveyor roller (`tube` in
[rollers.rs](../engine/drawing/src/belt/rollers.rs)), the Blade Stop
([blade-stop](../examples/parts/blade-stop/behavior.oips)), the chain-transfer lane
([chain-transfer](../examples/parts/chain-transfer/behavior.oips)), the Push Button
([push-button](../examples/parts/push-button/behavior.oips): housing, bezel, slotted bolts, a lit cap on
the link the press moves), the six-axis robot's suction tool
([robotTools.ts](../src/core/robot/robotTools.ts), built at the size the tool params ask for. The
arm keeps its model), and the diverter, built from `divertDistance`
([diverter](../examples/parts/diverter/behavior.oips)). The cargo box and pallet are drawn by the host:
[cargoBoxMesh.ts](../src/render/parts/cargoBoxMesh.ts) and [palletMesh.ts](../src/render/parts/palletMesh.ts),
textured by [build-box-textures.mjs](../scripts/build-box-textures.mjs) and
[build-pallet-textures.mjs](../scripts/build-pallet-textures.mjs).

When converting one of the project's models, inspect its dimensions with
`npm run inspect-glb`. Compare `npm run shot-part` images before and after
conversion and test the dimensions that matter for placement and simulation.

Use generic designs for new hardware. For example, the
[diffuse](../examples/parts/diffuse-sensor/behavior.oips),
[colour](../examples/parts/color-sensor/behavior.oips) and
[laser](../examples/parts/laser-sensor/behavior.oips) sensor housings define a
mounting height, footprint and lens face. `diffuseSensorRigParity.test.ts`
checks these against the rendered geometry.

See [procedural geometry](procedural-geometry.md#code-or-model-when-a-part-uses-geometry-and-when-a-glb)
for how to compare load time and draw cost.

### The smallest conveyor

A rig with one box link marked `conveys: true` is a powered conveying slab. With `ctx.setSurfaceVelocity`
it is a conveyor in about 10 lines. The manifest:

```json
{
  "id": "acme.powered-deck",
  "name": "Powered Deck",
  "category": "Equipment",
  "geometry": {
    "kind": "rig",
    "links": [{ "name": "deck", "shape": { "kind": "box", "size": [6, 0.1, 1] }, "offset": [0, -0.05, 0], "conveys": true }],
    "joints": [],
    "bounds": { "length": 6, "width": 1, "top": 0.05, "bottom": -0.1 }
  }
}
```

The behavior (`behavior.js`, no imports; the runtime injects `definePart`):

```js
definePart({
  params: {
    speed: { type: 'number', default: 0.6, min: 0, max: 4, step: 0.1, label: 'Speed', unit: 'm/s',
      desc: 'Surface speed along the flow arrow. 0 stops the deck; cargo on it stops with it.' },
    reverse: { type: 'boolean', default: false, label: 'Reverse',
      desc: 'Run against the flow arrow.' },
  },
  // every fixed sim tick; deterministic, so no Date or Math.random
  step(ctx) {
    const s = ctx.params.speed * (ctx.params.reverse ? -1 : 1)
    ctx.setSurfaceVelocity({ x: ctx.forward.x * s, y: 0, z: ctx.forward.z * s })
  },
})
```

Give every param a `desc` (see [Params](#params)); it is the Inspector's hover text.

To be a conveyor to its neighbours (guard openings where another conveyor butts it, end-to-end and
side-merge snapping), declare it in the manifest:

```jsonc
"conveyor": { "surface": "roller", "speedParam": "speed" }
```

- `bed` is the shape neighbours meet. The fixed-size deck has none. Each kind names the handle or joint that
  gives its geometry, and a missing one is a validation error:
  - `'straight'`: sized by `face` handles on its length and width params;
  - `'spur'`: a straight bed whose length handle names splay angles;
  - `'path'`: a bent belt edited by a `path` handle;
  - `'arc'`: a curve swept by an `arc` handle;
  - `'sweep'`: a deck carried along rows of one curvature and one pitch, declared by a `sweep` handle. A straight
    run, a curve, a ramp and a spiral are all rows of one. See
    [A deck that turns and climbs](#a-deck-that-turns-and-climbs-the-sweep-bed);
  - `'turntable'`: a revolute joint turning a cylinder deck.

  To give the deck `"bed": "straight"`, add `length` and `width` params with
  `handle: { kind: 'face', axis: 'x' }` and `{ kind: 'face', axis: 'z' }`, and size the deck from them with
  `sizeParams`. Omit `bed` for any part that conveys but is not a conveyor to its neighbours.

  A conveyor whose size is fixed by its model declares the same two params and locks them: `min` and `max` equal to
  the default, and `hidden: true` to keep them out of the Inspector. The bed is then that length and
  width centred on the part's origin, so put the origin midway between the model's two ends, at deck height.
  Other conveyors butt its ends and merge into its sides like any straight bed
  (`npm run snap-part` with `--onto` shows the seat).
- `surface` is the grip: `'belt'` when cargo rests on a surface that moves with it (belt, slats, mat-top
  chain), `'roller'` when it rides over rollers or wheels.
- `speedParam` names the number param the host reads outside your tick (belt scroll, roller spin, the flow
  arrow, the pilot riding the surface, the spawner-interlock seed before the first tick). Any name works.
- `reverseParam` names a hidden boolean the snap flips to turn a curve's flow around.
- `endRollerInset` is for a curved roller bed: how far in from each end its first and last axles stand, in metres
  along the centreline. Use half your roller pitch. A straight roller bed butted to the curve then puts its first
  roller one pitch on from that axle, so the spacing carries across the joint and no roller stands past an end.
  Leave it out and the host takes your end axle to be on the end face.
- `frictionParam` names the number param that is the surface's friction against a standard carton, the figure a
  belt datasheet quotes (a smooth PVC belt about 0.4, a rough-top about 0.9, a low-friction modular belt about
  0.2). Other cargo grips by its own friction against it. Without one the surface grips as its `surface` kind
  does: 0.59 against a carton for a belt, 0.42 for rollers. The shipped conveyors call theirs `friction`. The
  physics has one friction value per contact, so when a source gives a static and a dynamic value, give the dynamic
  one: cargo on a line spends most of its time sliding.

### A deck that turns and climbs (the `sweep` bed)

A `straight` bed is a line and an `arc` bed is a level curve. A `sweep` bed is both at once, and more: its shape
is a list of **rows**, each one curvature and one pitch, laid end to end along a centreline.

A row is `[extent, radius, rise, bank]`:

- **radius** is the centreline radius, and it decides how the row is measured. `0` is straight; positive turns
  from local +X toward -Z, the way an `arc` bed sweeps.
- **extent** is how far the row runs: **degrees of turn** on a curved row, **metres** on a straight one. So three
  turns is `1080` and a quarter turn is `90`, whatever the radius. (Neither is a distance up the slope, which
  would depend on the grade, which depends on the length.)
- **rise** is the height the row gains (negative descends), spread evenly along it.
- **bank** is reserved and must be `0`. A row that declares one is refused rather than quietly flattened.

A deck may declare up to 64 rows and 32 turns of total turning.

Because the rise is spread along the row rather than tilting the whole deck, a row that turns while it rises is a
**screw**, which is the one deck shape that can pass over itself in plan. A three-turn spiral is one row. The
manifest declares the bed:

```jsonc
"conveyor": { "bed": "sweep", "surface": "belt", "speedParam": "speed", "frictionParam": "friction" }
```

and the behavior declares the params it names, in `definePart`:

```js
params: {
  // 3 turns at a 0.8 m centreline, 3 m of lift
  rows: {
    type: 'numberList', arity: 4, default: [[1080, 0.8, 3, 0]],
    handle: { kind: 'sweep', widthParam: 'width' },
  },
  width: { type: 'number', default: 0.7, unit: 'm' },
  speed: { type: 'number', default: 0.5, unit: 'm/s' },
  friction: { type: 'number', default: 0.4, min: 0, max: 2 },
},
```

Draw the deck by lofting a cross-section along `g.sweptPath(rows)`, which is the same centreline the host builds
the collision facets from, so the deck you draw and the deck cargo rides on cannot drift:

```js
geometry(g, p) {
  const hw = p.width / 2
  const path = g.sweptPath(p.rows) // [[x, y, z], ...]
  // [up, width] pairs, CCW: a slab with its top face at up = 0. The cast types the rows as pairs, as g.sweep takes them
  const section = /** @type {[number, number][]} */ ([[-0.08, -hw], [-0.08, hw], [0, hw], [0, -hw]])
  return g.sweep(section, path, { caps: true })
}
```

Drive it with `ctx.setSurfaceSpeed(speed)` and nothing else. The host works out each row's turn rate from its own
radius and pitch, so a commanded metre per second is spent **along the ramp**: a climbing row turns slower than
`speed / radius` by exactly its slope, and the rest of the speed lifts the cargo. Never compute a rotation rate
yourself here (`setArcSurfaceVelocity` is for a level `arc` bed, where there is no climb to divide).

```js
step(ctx) { ctx.setSurfaceSpeed(ctx.params.speed) }
```

What the host does with the rows:

- builds the deck's collision as one wedge per 10 degrees of turn, with neighbours sharing their corners so the
  engine drops the contacts at the seams (a carton crossing them neither hops nor dips);
- drives each row from one facet entry, so a spiral of any number of turns costs one, not one per wedge;
- answers which of its surfaces a plan point is under, nearest first to a height the caller gives: a box on turn
  two is held by turn two's deck, not by turn one's;
- puts the two snap ends at the first row's tail and the last row's head, each facing along its own tangent, with
  the discharge at the height the rows gained. A spiral of whole turns therefore discharges directly over its
  infeed;
- gives the selected deck a gizmo from the handle ([part-gizmos.md](part-gizmos.md)): per row a dot on the
  centreline at its end for the extent and one standing beside it for the rise, plus a width dot on the outer
  edge halfway along. The radius stays an Inspector field, since dragging one swings everything downstream of
  the row about a centre the pointer is not on.

A swept deck takes end joins only: nothing side-merges onto it.

**Connecting it to straight conveyors.** Give it a level row at each end. A deck still climbing at its last row
presents a climbing end, and a level conveyor cannot butt to it flush; a short `[length, 0, 0, 0]` row at each end
makes both ends level at the heights the rows reached. Real spirals are built the same way: the helix never
delivers level, a straight tangent section at each end does. Choose the total turn to aim the discharge too, since
a whole number of turns discharges directly over the infeed.

The grade still steps where a level row meets a climbing one, and that is cheaper here than it looks. Measured on
steps up to 13.5 degrees, with loads of 0.3 m and 1.2 m, in both directions (climb into level, and level into
climb): no rocking at all, and no loss of speed beyond 1.4%. What a load does do is ride up over the break, by
about its half-length times `tan(step / 2)` - 49 mm for a 1.2 m load at a 13.5 degree step - because a rigid
bottom bridging a break has to. Splitting the transition into two or three rows of increasing rise smooths that
if you want it smooth, but nothing in the sim needs it.

**What surface to give it.** A turning deck's belt is not woven fabric. Declare a `beltTexture` enum param and
the host swaps the sampled image: `'modular'` is hinged plastic modules, `'slat'` is overlapping slats. Which one
follows from how tight the turn is. A side-flexing modular belt collapses only so far - below roughly twice the
belt width of inside radius its modules bind - so it suits horizontal curves and wide spirals. A spiral tower
turns tighter than that and runs slats, each one piece across the belt, lapping its neighbour so the rows can
close up at the inside edge and open out at the outside. Both surfaces have cross lines rather than a weave, and
a loft gives a whole section ring one `u`, so those lines come out radial and fan with the radius exactly as the
real belt's rows do - no work needed in the part. `'standard'` and `'alternate'` (directional arrows) are the two
woven fabrics, for a deck that does not turn.

Give `g.sweptPath` a finer `segmentDeg` than its default when you do. The default is `MAX_SEGMENT_DEG`, 10
degrees, which is sized for collision: it holds the chord inside the arc by 6 mm at a 1.6 m radius, and the deck's
colliders, guards and footprint are all cut at the same places. A drawn surface needs more than that, because only
the station rings carry a single `u`. A cross line that falls between two stations is drawn straight between equal
fractions of a short inner chord and a long outer one, so it leans rather than pointing at the centre, and the
lean changes from facet to facet. With 31 mm slats on a 10 degree facet that is four and a half lines a facet,
each leaning differently, and the surface looks irregular. Step fine enough for about one cross line per facet -
`g.sweptPath(p.rows, 2)` on a 0.8 m radius - and the lines come out radial and even. It costs vertices in the
drawn mesh only; the collision step does not move.

**Side guards.** Name two boolean params on the handle and the host builds their colliders along the same
centreline, cut into one box per deck wedge, so a rail that turns and climbs follows the deck instead of boxing in
the whole helix. In `definePart`'s `params`:

```js
rows: {
  type: 'numberList', arity: 4, default: [[1080, 0.8, 3, 0]],
  handle: { kind: 'sweep', widthParam: 'width', leftGuardParam: 'leftGuard', rightGuardParam: 'rightGuard' },
},
leftGuard: { type: 'boolean', default: true, label: 'Left guard', group: 'Guards' },
rightGuard: { type: 'boolean', default: true, label: 'Right guard', group: 'Guards' },
```

Left and right are looking along travel, so left is the inside of a positive-radius turn. `guardHeight` sets how
far they stand above the surface, as on any conveyor.

Unlike the `path` and `arc` beds, leaving the params out means **no guards**, not guards on: the host builds the
collider and your `geometry()` draws the rail, so a deck that declares a guard it does not draw gets a wall cargo
hits and nobody can see. Draw the rail by lofting its own cross-section along the same `g.sweptPath(rows)`, offset
across the deck, exactly as you drew the slab.

### Tier 1: `rig` (links and joints)

A rig is a flat list of links, each `{ name, parent?, shape, offset, rotation?|quat? }`, plus joints
(`revolute` | `prismatic`, with axis and limits) that behaviors command by name.

- `cosmetic: true` on a joint the behavior drives purely from its own state (rolling wheels, a piston
  tracking a lift). The rig gizmo skips it (no ring, never the IK end-effector), and the idle `pose` row
  indexes only the author-posable axes. The SDK AGV's wheels and piston are the reference.
- `mimic: { joint, multiplier?, offset? }` on a joint that follows another: the host poses it at the leader's
  value × `multiplier` (default 1) + `offset` (default 0), held to its own limits, everywhere the leader is posed.
  A gripper's second finger is the usual case: the behavior commands only the leader, and `ctx.setJoint` on the
  follower changes nothing. The leader may follow another in turn (a sorter's wheels following wheel 1, which
  follows the drive), as long as the chain ends at a joint that follows none. A follower may precede
  its leader in the manifest. Each follower receives the value after its leader's limits are applied.
  The gizmo and the PLC panel leave a follower out. A follower may gear to a servo that turns without end (`modulo`): a pinion on a rotor, a film roll on
  a wrapper's arm. A revolute follower of one whose limits cover a turn turns on at the ratio through every turn, not
  held to them. A prismatic one, and a revolute one limited to less than a turn, runs from its `min` to its `max` and
  starts again at `min`, its limits one pitch of what it moves: the slats of a slat conveyor, a helix of slats turned
  by one slat.
- `rest: { param, scale?, add? }` on a joint the behavior slews to one param's value and holds, in the joint's
  native unit (the turntable's `{ param: 'deckAngleDeg', scale: π/180 }`). The host can then mirror the
  settled pose (the pilot's surface-carry direction on a held deck) without running the behavior.

`posable: true` on the rig geometry opts the part into the **teach-by-pose gizmo**, shown when the placed part is
selected and the sim is stopped. A revolute joint draws as a ring you turn, and a prismatic joint as a short track
along its axis with a handle you slide; a joint with limits draws only the arc or track it can reach. Hovering a
handle names the joint and shows its angle in degrees, or its slide in metres. Up to eight joints get a handle.
When the chain to the tool has two joints or more, an IK end-effector handle drags them all at once; a single joint
(an AGV's lift) has only its own handle.
The end-effector is the rig's `tool` link (a flange or TCP frame), else the last posable joint's link, and a drag
moves only the joints between the root and it, so a gripper's fingers beside the tool keep their place. On a chain
of six or more joints, three of them revolute, dragging the end-effector keeps the tool's orientation, whatever the
wrist's shape; hold Alt to let it turn. A dragged
pose is jogging, not an edit: the Inspector says the arm is jogged and offers Reset, and nothing is saved
until Inspector → **Capture Pose** records it (robot, gantry, AGV lift). Leave `posable` off when the sim or
PLC drives the joints (safety gate, diverter, blade stop, turntable); they articulate the same, without a pose
gizmo. Link-offset gizmos are separate and always available in the Part Editor.

Shape kinds:

| Shape | What it is |
|---|---|
| `box`, `cylinder` | primitives with collision; `sizeParams` makes axes track a param |
| `cone` | render-only (no collision, cargo passes through); apex +Y, rotate the link to point it down. A schematic cue like the spawner's drop marker; pair with the link's `opacity` |
| `frame` | transform-only pivot: a joint origin, no geometry |
| `mesh` | a GLB (embedded or url asset). See [Mesh links](#mesh-links) below |
| `label` | canvas text plane (`text`, `textParam`, or `textFrom` for a live caption the behavior publishes with `ctx.display`) |
| `leg` | the app's trestle leg row, host-built |

There is no chain or roller shape kind. Draw a chain lane as a mesh with a `scroll` (as
[chain-transfer](../examples/parts/chain-transfer/behavior.oips) does) and a roller bed as an instanced bank with
`spin` (see the [roller conveyor drawing](../examples/parts/roller-conveyor/behavior.oips)).

#### Mesh links

A `mesh` link takes per-node refs, `hideNodes` / `keepNode` carving, `fitHeight` normalising, `scale`
(uniform), `material` (one package material on every mesh) or `materials` (per GLB material), and lamps on
its remapped materials.

- A remapped package material (`materials: { "GlbMatName": "pkgMatId" }`) is PBR: `albedo` / `orm` / `normal`
  plus scalar `color` / `metalness` / `roughness`.
- `triplanar: { space, scale, boost? }` on a package material samples its `albedo` by `world` or
  `object`-space position instead of the mesh UVs. Use it when an imported GLB's UVs smear a texture along a
  long axis. `scale` is tiles per metre; `object` locks the grain to the geometry so a moving or telescoping
  part doesn't swim.
- `sizeParams` stretches the mesh along an axis by node scaling. When the model's texture repeats along that
  axis, add `tileUv: [{ axis, uv, materials }]` to re-tile instead of smear: the named UV channel of those GLB
  materials (by authored name, before the remap) is multiplied by the stretch factor. The Gantry's legs and
  rails do this on `Trim`, whose `u` runs 0..1 along the 4 m authored span, so the bolt holes keep their
  spacing on a 20 m frame. List only materials whose UVs repeat along the axis; an island sampling one spot
  of an atlas (an end cap) would wander off it.
- Its lamps are the link's `lamps`, each naming the material it lights by the model's own name for it (not a
  package material id). A name `materials` remaps lights the package material it maps to. Any other name lights
  the part's own copy of the model's material, which the host makes, so the same model on another part stays
  dark; its dark colour is the model material's, or the lamp's `offColor`. A panel whose lenses share
  a node carries one lamp per lens: `hideNodes` / `keepNode` carve by node and cannot split one mesh's
  materials.

#### Link fields

Every field is data the host reads; no field changes what another means.

| Look | |
|---|---|
| `color` | flat tint, linear r,g,b (convert sRGB values first) |
| `colorParam` | a `type: 'color'` param whose `#rrggbb` tints the link live: a primitive's albedo; on a `mesh` link with one lamp, that lamp's material (unlit base and lit colour, the push button's `Button color`); else the link's single `material` override |
| `finish` | one of the host's textured materials, the set a drawn submesh also takes: `'frame'`, `'guard'`, `'leg'`, `'bolt'` (steel), `'gapfill'` (steel tinted white), `'roller'` (brushed roller metal, spun by the conveyor's speed. An imported roller lies along its local Z and turns for the radius of its largest piece), `'belt'` (scrolling fabric), `'tread'` (steel tread plate: stairs, access platforms), `'deck'` (solid concrete: an equipment platform), `'mesh'` (plain dark neutral). `tread` and `deck` tile per metre from the box's resolved size (in world space on a drawn submesh). A finish is only a look; it switches on no behavior |
| `finishParam` | an `'enum'` param whose option values are finishes; the instance's choice is the link's finish, and `finish` shows when the param holds none (the platform's "Deck surface"). `check-part` flags an option that is not a finish |
| `metalness`, `roughness` | render-only PBR (0..1) for a `color` / `colorParam` primitive |
| `opacity` | idle translucency `(0, 1]` for a `color` / `colorParam` primitive, so it reads as a schematic cue (the spawner's drop cone, a light-curtain plane). Not a lamp's `opacity`, which is a lit lens |
| `outline` | wireframe edges drawn over a primitive's fill, linear r,g,b (gives a translucent link definition) |
| `hidden` | not drawn, still solid |

| Body | |
|---|---|
| `collision` | omitted = the shape's default (`box` / `cylinder` collide as themselves; `mesh`, `cone`, `frame`, `label`, `leg` do not). `'none'` = drawn but never solid (a roller bed's rollers, where the conveying box is the real surface). `{ box: [x, y, z] }` on a `mesh` or `frame` link = collide as that box, centred on the link origin (on a `frame`, a solid whose look comes from `geometry()`) |
| `conveys` | this box is a conveying surface: cargo on its top rides at the velocity the behavior sets. Under a jointed parent it follows the joint and carries its cargo along, so a vertical lift is a `conveys` deck on a prismatic joint. Turned in the part, it is built at that turn and runs on its local +Y face: a side belt is a `conveys` box stood on its edge (it grips only on a firm squeeze, since a contact up to 2 mm deep on a sideways face is ignored as a seam snag) |

| On a conveyor (`'left'` is −Z; the bed runs along +X) | |
|---|---|
| `sideGuard: 'left' \| 'right'` | a side guard wall: a conveyor butting that side opens a gap in it, a flush side merge retracts it, it merges with a collinear neighbour's guard into one wall, and it is frictionless so cargo slides along it |
| `sideRail: 'left' \| 'right'` | a below-deck side rail: retracts at a flush side merge, but a butting neighbour never opens it |
| `bed: true` | part of the bed, so cargo sliding across it from the conveying surface (a diverter kick, a load leaving a turntable lane) does not snag on its edges |
| `throughDeck: true` | a moving link that rises through another part's conveying deck, by design (a chain transfer's chains between a roller conveyor's rollers, a pop-up's wheels). The run's `through` fact leaves a conveying deck out for it, and only that: a neighbour's frame, guard or a fixture is still reported |

| On a deck (the link half of [part-snap-cuts.md](part-snap-cuts.md)) | |
|---|---|
| `notchable: true` | the walking deck: its box sets the deck's extent, and a neighbour's `notch` cuts a stairwell through it |
| `onEdge: 'posX' \| 'negX' \| 'posZ' \| 'negZ'` | a perimeter link (post array, rail, toe board, infill wall) on that edge: a neighbour that meets the edge and `opens` it splits its boxes and skips its posts over the gap |
| `anchor: 'floor'` | when a connection lifts the part flush onto a deck, this link stretches back down to the floor (a flight's newels and risers) |
| `dropWhenMounted: true` | while that connection holds, this link (mesh and collider) is left out and the deck takes its place (a flight's own top landing) |

| Sensing and cargo | |
|---|---|
| `beam` | a sensor ray the behavior reads with `ctx.sense`. Every photoelectric sensor is this one ray: a diffuse eye, a retro-reflective eye and a through-beam pair all report the first target between the lens and the end of the range, so set the range to the reach (diffuse) or to the reflector or receiver (the other two), and draw the reflector or receiver as an ordinary link if the model has none. Cast from where its link stood at the end of the last step, so an eye on a moving link moves with it ([stretch-wrapper](../examples/parts/stretch-wrapper/)'s carriage eye). It sees cargo, the walking pilot, and a box the pilot carries. It meets cargo where its collider is solid: an eye at block height sees a pallet's blocks and through its fork channels, so place an eye that must see every pallet at deck height, or far enough into a block for the pallet's stopping place. Length is the static `range`, or the `number` param named in `rangeParam` (what it senses and draws; a mount's `fitRangeParam` usually names the same one). `showParam` names a boolean that hides the drawn line. The host reads no param by its name: a param called `maxRange` does nothing until a beam names it. `axis` is the link-local direction (default +Z); `tint: 'hit'` colours a blocked beam with the cargo's tint instead of red (the colour sensor). With an `array` the link is a row of beams, one ray a copy: a light curtain is one link whose `array.pitch` fits as many rays as its height param allows, and a curtain of a fixed height is `array: { copies, step }`. `ctx.sense(name)` reads the row as one beam (its nearest hit, clear when every ray is clear) and `ctx.sense(name, i)` reads one ray. A placed part's pitch and roll turn its beams, zones and bodies with it, so an eye tilted to look down senses down. |
| `camera` | a camera looking along the link's local +Z (local +Y up in the picture): `{ fovDeg, width, height, fps, near?, far?, depth?, noise? }`. `fovParam`, `widthParam`, `heightParam`, `fpsParam` and `noiseParam` each name a `number` param (`depthParam` names a `boolean` param) that sets the matching field. With `depth` enabled, each pixel holds the view-axis distance in whole millimetres as a 16-bit PNG, with optional relative Gaussian `noise` (0 to 0.1). A colour camera also takes `exposureUs` (10 to 1000000, 10000 is as bright as the 3D view), `gainDb` (0 to 48), `blackLevel` (0 to 25 percent) and `gamma` (0.1 to 4), with `exposureParam`, `gainParam`, `blackLevelParam` and `gammaParam`. `reverseX` and `reverseY` mirror the picture. `pixelFormat` and `trigger` are the starting values for a [network camera](native-services.md#network-cameras). These four have a `...Param` too: `pixelFormatParam` names an `enum` param and the others a `boolean` one. `triggerTagParam` names a `tag` param of type BOOL: a rising edge of that tag triggers the network camera. The host renders the scene from there, without the editor's overlays, only while something asks for pictures: a program outside the app over the live link ([live-link.md](live-link.md), "Cameras") or as a network camera, or the app's own label and box reader for a part with `controller camera` ([vision-camera.md](vision-camera.md)). A script cannot read the picture. An outside vision program writes what it finds to the PLC (MQTT, OPC UA or the live link). See [vision-camera](../examples/parts/vision-camera/) |
| `zone` | a cargo volume for `ctx.zone` / `ctx.despawn`: `{ size, sizeParams?, counts? }`, a box centred on the link and turned with it. It holds a body while the body's centre is inside (`counts: 'centre'`, the default: a sink, a counter) or while any of the body is (`counts: 'overlap'`: a detector head, a reader, a light curtain). Never counts the pilot or a box the pilot carries |
| `loadCell` | A solid box link used as a weighing platform. Read it in kg with [`component loadCell`](#weighing-a-load) or `ctx.weight`. A load resting only on this link counts in full even if it overhangs. A load bridging two supports divides its weight according to its centre of gravity. |
| `grip` | a gripper link's pickup volume: `{ zone: { size, offset?, sizeParams? } }` (an oriented box in the link's frame) or `{ radius, radiusParams? }` (a reach past the link's extents; default 0.2 m). Any link can be commanded to grip; this sizes what it takes. Add `forks: { spread \| spreadParam, bladeWidth, bladeThickness }` for a fork gripper whose blades run along the link's +X; taking a pallet through a face its blades don't fit is reported on the part ([agv](../examples/parts/agv/)) |

| Lamps | |
|---|---|
| `lamps` | `[{ emissive, offColor?, name?, material?, opacity?, param? }]`, each a `ctx.lamps` entry. `emissive` is lit, `offColor` dark (default: the host's dark neutral on a primitive, the material's own colour on a mesh). `name` defaults to the link's and is unique across the rig. A primitive link carries at most one, as its own material, so it takes no `color`. On a mesh link each names the GLB `material` it lights (remapped or the model's own). `opacity` makes the lit state a translucent lens; `param` names a boolean that lights it at rest |
| `squash` | `{ amount, lamp? }`: a mesh link compresses along its local Y while `lamp` is lit, anchored at its rim (suction cups collapsing as the vacuum grips). A `geometry()` submesh uses `MeshPart.squash`, as the six-axis EOAT's cups do |

| Layout and motion | |
|---|---|
| `offsetParams` | param-driven placement (a hinge at `±length/2`) |
| `rotationParams` | param-driven turn, per Euler axis in radians (a splay of `angle` degrees is `scale: π/180`); not with `quat` |
| `showParam` | a boolean param; the link exists (mesh and body) only while true. Works on arrayed links (zero instances), as with the platform's railing and support toggles. `'param=value'` names an enum param instead: the link exists only while it is that value (an imported robot's own hand, `'tool=hand'`) |
| `array` | repeat the link: `count` (a param name) or `copies` (a fixed number, for a row that never changes: a machine's own light curtain) + `step` (optionally `centered`; `stepParams` makes a step axis track a param); or `distribute` along a span (`spanAdd` lengthens it past the param, so a railing just outside a deck reaches the corner; `worldPhase` pins copies to the world pitch grid so butted beds align); or a `grid` crossing two param-driven axes into an X×Z lattice (a pitch per axis, or a fixed `maxSpacing`). `grid` works on a `mesh` link too. `omitFirstParam` / `omitLastParam` name booleans that drop the end copy of a 1-D array, so butted barriers don't double a post. `pitch` fits round(span ÷ pitch) copies exactly `pitch` apart (span = `spanParam × spanScale + spanAdd`, plus `param × scale` for each of `spanTerms`; at most 1024 copies), the count for carriers on a loop. `posable: true` lets the behavior move each copy ([Rows of moving carriers](#rows-of-moving-carriers-posable-arrays)) |
| `aim` | a two-point look-at (hydraulics that stay connected as a parent moves) |

More fields, each documented in [`manifest.d.ts`](../packages/part-sdk/manifest.d.ts):

- A `sizeParams` / `offsetParams` entry (and a joint's `minParam` / `maxParam`) is `param * scale + add`, with
  optional `min` / `max` clamps for a floor or ceiling the linear map can't express (a corner section that must
  stop at the centreline on a narrow lane). `mulParam` multiplies by a second param first (the chain transfer's
  deck width = `chains` × `distance` + 0.04, then a `plus` entry of −`distance`: its lanes, edge to edge). Entries for one axis apply in order, each replacing it, unless it says
  `plus: true`, which adds its value instead: an offset at `length/2 + gap` is a `length` entry, then a `gap` entry
  with `plus`. A joint limit and a leg's `frameDepthParam` hold one ref, so they take no sum.
- `leg` is `{ spanParam, widthParam, standParam, frameDepth, frameDepthParam?, arc? }`: a trestle row along the
  span, its height tracking the stand param; `arc: { radiusParam, sweepDeg }` fans it round a curve.
- `label` takes `size: [w, h]` (m, default 0.05 × 0.05) and `color` (the text, r,g,b 0..1, default black).
- The rig takes `inclineParam` (a degrees param that tilts the whole bed, legs regrown to the floor) and
  `maxInclineDeg` (its clamp, default 30).
- `geometry: { kind: 'cargo', cargoKind: 'box' | 'pallet' | 'tote' | 'bag', size }` makes the part cargo (one dynamic body
  on the built-in cargo pipeline), as [box](../examples/parts/box/) and the
  [tote fixture](../src/sim/fixtures/containers/tote/) do. Box geometry can declare an enum
  parameter named `cargoModel` with values `rigid` and `softParcel`. The
  latter opts into the [experimental deformable shell](cargo-bodies.md#soft-parcels). A `cargoKind` of `bag` makes a
  [polybag](cargo-bodies.md#polybags), which also reads a number parameter named `fill`.
- **Cargo with its own shape:** a top-level `cargo: { friction?, massParam?, colorParam? }` on a `rig` makes the rig
  one dynamic body, as the [drum fixture](../src/sim/fixtures/containers/drum/) does ([cargo-bodies.md](cargo-bodies.md)). Its collider is
  the rig's colliding links at rest: a box link is a box, and a cylinder link stays round, so a drum on its side
  rolls. Links with `collision: 'none'` are drawn only (the drum's hoops and rim). It draws as its own rig, one
  instanced batch per material for every body of the same shape. The colour param (`colorParam`, default `color`)
  tints the links that use it per body; other links keep their own colour. The rig has no joints, and its colliding
  links' bounds are centred on the origin, as every cargo is. Mass comes from `massParam` (default `mass`, else
  10 kg). A Spawner whose Product is the part spawns it as its shape.
- **What cargo is to the machines around it:** `cargo` also takes `forkPockets` (forks are checked against a block
  pallet's channels at its footprint), `heavy` (it bears loads: never counted as dropped),
  `loadBase` (a wrap starts from it and it anchors a unit load), `separateContacts` (a hollow body standing on a foot)
  and `nestDepth` (another of its shape set on it sits this many metres lower). A plastic pallet is a rig with
  `cargo: { forkPockets: true, heavy: true, loadBase: true }`. The built-in pallet and tote have these by kind
  ([cargo-bodies.md](cargo-bodies.md)).
- A top-level `thumbnail` (a data URL) is the catalog card's picture.
- A top-level `category` is the catalog tab the part is listed under. `Equipment`, `Devices`, `Products` and
  `Structure` match in any case. Any other name (up to 64 characters) gets a tab of its own after those four, and
  names that differ only in case share one. A part with no category is Equipment. `check-part` warns when a name is
  a letter or two off a standard one (`Device`), since that makes a separate tab.

A roller bed draws its rollers in a `draw` block on the grid that `gridPoint` gives. That is how
[roller-conveyor](../examples/parts/roller-conveyor/behavior.oips) skews its bank so cargo tracks across the bed
and squares against a side guard. See [sdk-geometry-flexibility.md](sdk-geometry-flexibility.md).

**A gripper lifts every cargo body inside its volume**, each held at its own captured offset, so the group
moves rigidly (a palletizer head taking a formed layer, a fork carrying a pallet and its stack). There is no
single/multi-pick switch: `grip.zone` is how you say how much the tool holds. Declare a zone on any gripper
wider than what it grips. A gripper made for one part says so with `grip.takes: { part, at?, rotation?, reach?,
maxTurn?, snap? }`: it takes the nearest body of that part in its volume and no other cargo, and holds it at `at` /
`rotation` (Euler XYZ, radians) in the link's frame, moving it there as it takes it (`snap: false` holds it as it
lies). `reach` (m) and `maxTurn` (degrees: one number for the whole turn, or three for the turn about the held
part's X, Y and Z) leave a body that lies further off than that, and `measured.grips` stays false for it. A body in a unit
load is not taken, and `takes` does not go with `forks`. The `radius` sphere (measured to the box surface, so a cup that brushes a case
still seals) suits a tool no bigger than one load; on a plate it would lift whatever stands beside the target.
Use the zone's `offset` when the tool engages away from its frame: the AGV's volume sits 1.1 m out on the
tines. A pallet's collider is solid, so the tines never enter it. `forkPockets` only checks that the fork spread
fits the face.

### Tier 2: `geometry(g, params, ctx)` (procedural)

Use this for shapes a rig can't express (a belt lofted along a bent path, an arc bed). It is a pure function
from params to meshes, rerun on a param edit and never per tick.

Basic ops: `g.sweep(profile, path)`, `g.fillet`, `g.arc`, `g.box`, `g.merge`, and raw `g.surface()` as the
escape hatch.

Solid-shape ops for engineered hardware. A `draw` block has the same shapes. The
[push-button](../examples/parts/push-button/behavior.oips) and [blade-stop](../examples/parts/blade-stop/behavior.oips) are built from them:

- `g.bevelBox(size, center, bevel, square?)`: a machined block, edges chamfered except where it sits flush.
- `g.lathe(profile, { axis, segments, smooth })`: anything turned (a knob, bezel, roller, or a hex bolt with
  `smooth: false`), from `[radius, height]` pairs walked with the outside on your right. `center` moves the
  axis; `startAngle` turns the facets.
- `g.extrude(outline, from, to, { axis, holes, bevel, square })`: a plate from any outline, with holes;
  `square` lists edges left unchamfered.
- `g.transform(desc, { scale, rotate, translate })`: author in a drawing's units and orientation, map once.
  `rotate` is a unit quaternion `[x, y, z, w]`.
- `g.loft(sections, path, { caps, frame })`: a sweep whose section changes (a hopper, funnel, tapered arm,
  round-to-square duct). Give one section per path point, or two (start and end, blended). Every section has
  the same point count, and point j joins point j of the next, so a round-to-square transition samples its
  square at the circle's point count, starting at matching corners. A section shrunk to one repeated point is
  a cone tip.
- `g.subtract(solid, ...cutters)`: cuts closed solids out of a closed solid (a bore, keyway, bolt holes, a
  slot, a pocket). The cut is lined in the solid's material, a lathed surface stays round, and a cut solid can
  be cut again. Every input must be closed and outward-facing (a sweep or loft needs `caps` and a
  counter-clockwise section), or it throws. Make a through-cut a little longer than the wall.
  The solid and the combined cutters each have a budget of 200,000 vertices and 1,200,000 indices.
- `g.cylinder(radius, height, center?, { axis, segments })`: the closed cylinder a bore needs.

These ops always produce closed, outward-facing solids, flat where faces meet and round around a lathe.

Sweep options: ends are open unless you pass `{ caps: true }`, which closes each with the section (concave
too). Cap anything that visibly stops (a guard, a frame rail), or its end shows as a hollow tube. A sweep holds
its section level, which suits a deck or a spiral chute; for a path that turns vertical (a pipe bending into a
riser), pass `frame: 'transport'` so the section is carried round the bend.

A hub with a 20 mm bore and a keyway:

```js
g.subtract(
  g.lathe([[0, 0], [0.09, 0], [0.09, 0.03], [0.06, 0.05], [0.06, 0.12], [0, 0.12]], { segments: 40 }),
  g.cylinder(0.01, 0.3, [0, 0.06, 0]),
  g.box([0.006, 0.3, 0.015], [0, 0.06, 0.0125]),
)
```

For a painted look with no texture file, give a package material a `pattern` instead of an `albedo`:

```json
{ "id": "hazard", "pattern": { "kind": "stripes", "colors": [[1, 0.55, 0], [0.015, 0.015, 0.015]], "angle": 45 },
  "triplanar": { "space": "object", "scale": 4 } }
```

paints hazard stripes, four repeats per metre. `kind` is `'stripes'` (with `ratio`, the first colour's share,
and `angle`: 0, 45, 90 or 135) or `'checker'`; colours are linear r,g,b. Pair it with `triplanar` unless the
pattern should follow the mesh's UVs (one repeat per UV unit); the builder ops' UVs are not in metres.

Return `MeshPart`s with a `finish` (host material) or a package `material` id, `colorParam`, a `collision`
channel, `instances`, and `lamps: [{ name, emissive, offColor?, opacity? }]` (spelled like a link's, at most
one, since a submesh is one material). A lamp lights when the behavior sets `ctx.lamps[<name>]`; with a
`colorParam`, that param sets both the unlit colour and the glow (the
[push-button](../examples/parts/push-button/behavior.oips)'s cap).

#### Things that move at a drive speed

Two animation channels work on any rig `geometry()` submesh. They run while the sim runs, at the speed the
behavior reports (`ctx.report`, so a program-commanded speed drives them; else the param of that name), and
hold still when it stops. Leave `speed` out on a conveyor and it is the conveyor's `speedParam`; a part that
is not a conveyor must name it (`speed: 'fanSpeed'`) or it is refused when built.

A submesh in `finish: 'belt'` needs no channel. Its fabric moves toward +U at the conveyor's speed, read the same
way. Lay U out in metres along the travel and V from 0 to 1 across it. A part built on a model whose belt is one
still strip draws its belt this way, a millimetre proud of the model's.

- `scroll: { tilesPerMeter, speed? }`: the submesh's copy of its material's `albedo` moves along U. Lay U out
  in texture tiles along the direction of travel (`u = metres × tilesPerMeter`); the pattern travels at
  `speed` m/s toward +U. For a chain's links, a belt's weave, a cable carrier.
- `spin: { axis, radius, center?, speed? }`: the submesh turns about `axis` through `center` at
  `speed ÷ radius` rad/s, right-handed for a positive speed. For a pulley, fan, sprocket: the mesh itself turns,
  teeth and all. On an `instances` bank, every instance turns about its own axis (a roller bed). The host turns
  the material's grain rather than the geometry, which adds no per-frame work, so a bank's shape never turns
  (draw toothed wheels as submeshes of their own), and sets two rules:
  - lay the template's axle along local Z through its origin (`axis` must be `[0, 0, 1]` or `[0, 0, -1]`;
    `check-part` reports anything else);
  - draw it in a material whose grain can turn: finish `'roller'`, or a package material with
    `triplanar: { space: 'object' }` (`check-part` reports a bank in anything else, which holds still). The
    grain is sampled in the template's own units, so a template at another scale shows a coarser or finer grain.

  A roller bed carrying cargo toward +X turns about `[0, 0, -1]`.

A third channel follows a lamp: `squash: { amount, lamp }` compresses the submesh along its link's Y by
`amount` (0..1] while the lamp is lit, anchored at its lowest point, and eases back when the lamp goes dark or
the sim stops. On an `instances` bank of suction cups the whole bank collapses about the rims, so the lips stay
on the load ([robotTools.ts](../src/core/robot/robotTools.ts)). Rig parts only, not with `spin`.

An animated submesh never merges with its twins across parts. Examples:
[chain-transfer](../examples/parts/chain-transfer/behavior.oips) scrolls a chain and the
[roller conveyor](../examples/parts/roller-conveyor/behavior.oips) draws its own tubes, axle stubs and drive bands.
The [curved roller](../engine/drawing/src/belt/curve.rs) and
[spur roller](../engine/drawing/src/belt/junction.rs) share [roller templates](../engine/drawing/src/belt/rollers.rs).
The [turntable](../examples/parts/turntable-conveyor/behavior.oips) drives its rollers with `rollerSpeed`.

#### Making a submesh solid: the two `collision` channels

A `geometry()` submesh is decorative until it declares a channel. You say what is solid; the host decides how:

| channel | collider | for |
|---------|----------|-----|
| `collision: 'box'` | the submesh's local AABB as a yaw-placed box | boxy structure (side guards, a machine housing). A guard wall also declares `sideGuard: 'left' \| 'right'`, which is what a cross-part guard merge spans; a conveying belt builds its guards path-aware instead (per-run walls split at openings) |
| `collision: 'hull'` | a convex hull of the submesh's vertices | anything an AABB misrepresents: a round pillar, a ramp, a chamfered plinth. The submesh must be convex (split a concave solid into several submeshes). Never merged, so don't use it for guards |

A hulled submesh past the host's hull-point cap falls back to its AABB box, so hull the simple shape, not a
dense visual mesh.

A solid's surface takes a `friction`, on the scale a conveyor's `frictionParam` uses (0 to 2; the cargo's own friction
combines with it): a slide chute's plate, a rubber stop pad. Without one, a `'box'` has none, so cargo slides along it
like a wall, and a `'hull'` has 0.5, which a standard carton only slides down past about 27 degrees. A rig link takes
the same field (its default is 0.6). A side guard never has friction, and a `conveys` deck takes its conveyor's
`frictionParam`, so `check_part` refuses `friction` on either.

```js
// a slide chute's plate: a carton starts sliding at about 10 degrees
parts.push({ desc: plate, collision: 'hull', friction: 0.06, material: 'steel' })
```

Example: [shape](../examples/parts/shape/behavior.oips), whose box/cylinder/cone/ramp
primitives are each one convex, hulled submesh.

#### Repeated hardware: `MeshPart.instances` (instanced templates)

When a submesh is many copies of one small shape (leg pieces, bolts, railing posts, rack uprights), give the
`MeshPart` `instances: InstanceTransform[]`. The host draws its `desc` as a unit template at each
`{ position, scale?, quaternion? }`: one draw call regardless of count. Instancing is keyed on geometry
content, so the same template across different parts merges into one pool. Keep `desc` a unit shape and put
each piece's size in its `scale` (as the built-in legs' `unitBox` does) so differently sized uses share it.
It is render-only, on the part root. (Tier 1's `array` repeats a primitive; `instances` is the Tier 2
equivalent for arbitrary geometry and transforms.) Example: [bollards](../examples/parts/bollards/behavior.oips),
one unit-cylinder template drawn as a row of scaled posts.

**Never mirror an instance with a negative `scale` component.** It reverses that copy's triangle winding, so
with the host's double-sided materials it is lit as if seen from inside, visibly a different colour from its
twin, and nothing warns. For the far side of a symmetric piece, anchor it at its far end with a 180° turn
instead; for a constant cross-section extrusion that is the identical solid and keeps one pooled template. The
belt conveyor's `steelPiece` does this, and
[instanceMirror.test.ts](../src/render/parts/instanceMirror.test.ts) checks the whole catalog.

An instance may carry `data: number[]`, per-instance values the host interprets per finish (never the
transform). Only `finish: 'belt'` banks read it: `[uMul, uAdd, vMul?, vAdd?]`.

- The u pair (metres) rebuilds belt-loop arc length from the template's local `u` (`u·uMul + uAdd`). The
  straight belt conveyor's scrolling bed is two pooled unit templates (a 1 m strip and a drum-wrap band) with
  the weave continuous across pieces; see the bed section of
  [belt-conveyor](../engine/drawing/src/belt.rs).
- The v pair (default `[1, 0]`) remaps cross-belt `v` (`v·vMul + vAdd`) for an instance that is a slice of the
  belt width, as the spur conveyor's staircased strips do
  ([spur-conveyor](../engine/drawing/src/belt/spur.rs)).

#### Dressing a rig link: `MeshPart.link` (Tier 1 × Tier 2)

A `kind: 'rig'` part's `geometry()` may tag a `MeshPart` with `link: '<rigLinkName>'`; the host attaches it to
that link, so procedural geometry follows the link's joint and rest pose. Untagged submeshes sit on the rig root.
Rig links still own their colliders, so `geometry()` here is render-only. The usual pattern is a `hidden` box
link (collision only) dressed by a procedural mesh. The SDK **Fence** and **Safety Gate** do this: a hidden
collision box (a full-span barrier, or a swinging leaf) plus a wire-mesh grid from a `draw` block,
with the leaf's mesh tagged `link: 'leaf'` so it swings with the hinge. See
[fence](../examples/parts/fence/behavior.oips) and [safety-gate](../examples/parts/safety-gate/behavior.oips).

`hidden` hides a link and everything attached to it, so the dressing can't go on the hidden box itself. For a
solid that moves and carries its own look, make the link a `frame` with `collision: { box: [x, y, z] }` and tag
the mesh with that link: one link, one pose, and the collider and the look move together.

#### Rows of moving carriers: posable arrays

A sorter's slats and shoes, a slat conveyor's pushers, a bucket elevator's buckets: many identical solids, each
moving on its own, as many as the machine's length holds. Declare them as one array link with `posable: true`,
counted by the `pitch` form, and pose each copy from `step()`:

```js
// rig(): one link per kind of carrier, whatever the length; the offset is where the row stands at rest
{ name: 'shoe', shape: { kind: 'frame' }, offset: [0, 0.025, 0.34], collision: { box: [0.06, 0.05, 0.14] },
  array: { pitch: { axis: 0, spanParam: 'length', spanAdd: -0.04, pitch: 0.076 }, posable: true } }

// geometry(): the shoe's look, drawn once per instance and moving with it
parts.push({ desc: shoeBody, material: 'shoe', link: 'shoe' })

// step(): place every carrier on the chain, in the part's frame (the link's parent), as setSubPose places a link
const n = ctx.arrayCount('shoe')
for (let i = 0; i < n; i++) ctx.setSubPose('shoe', { position: [x(i), y(i), z(i)], rotation: [0, 0, turn(i)] }, i)
```

Each copy is a kinematic body moved like any posed link, so it pushes cargo. A pose places a copy where the same
pose would place the link itself, so the link's offset and the array form only say how the row stands at rest: on
a stopped part, and for any copy not posed this tick. Put the rest row somewhere sensible (a sorter's shoes home
along the top run) and pose in the parent's frame. `ctx.arrayCount` reads the count the host built for this part's params, so the script
never repeats the count rule. Things that ride a carrier and move against it (a shoe sliding across its slat) are
a second posable array with the same count, posed with the same index; a link can't hang under a posable array,
because it would follow the row, not one copy. All copies of an array draw as one instanced mesh.

A copy reaches its new pose by moving there during the step, and it pushes whatever it touches at that velocity.
Its speed for the step is the distance moved divided by the step time, so a jump across the machine hits cargo at
thousands of m/s. Never move a copy that may be touching cargo a long way in one step. To recycle a carrier, first move it straight down, away from the cargo, on one step.
Move it back under the bed on the next step, and up into place on the one after. Or pose it along a return run
under the bed, as the real machine does.

A carrier with its own belt (a cross-belt sorter, a vertical conveyor's powered platforms) is a posable array that
`conveys`: each copy is a deck of its own, posed like any copy, and run on its own with
`ctx.setSurfaceSpeed(speed, link, i)` along the copy's local +X (`ctx.setSurfaceSpeed(speed, link)` runs every
copy). Cargo on a copy moves with the copy and along its belt. A copy given no speed this tick stands still, and
the part-wide `setSurfaceVelocity` / `setSurfaceSpeed(speed)` never run the copies. A single deck the behavior moves
with `setSubPose` (a shuttle's roller top) is a plain `conveys` link: it follows its pose and carries its cargo.
A `finish: 'belt'` submesh attached to a conveying array is each copy's belt fabric, and it scrolls at that copy's
speed; draw it as a box with its length along +X, the direction the deck conveys, so the weave runs the right way.
A posable array with a `grip` is a gripper per copy (a magazine's positions, each holding the load it stands
under): `ctx.setGrip(link, on, i)` closes copy `i` from where it stands, and it reports under `link#i` in
`ctx.measured.grips`.

A row whose length follows more than one param counts with `spanTerms`: a racetrack loop of two straights and two
half turns is `{ spanParam: 'straightLength', spanScale: 2, spanTerms: [{ param: 'curveRadius', scale: 6.2832 }], pitch: 0.6 }`.
A pose that turns about more than one axis at once (a tray tilting toward its chute while it follows a curve) is
easiest as a quaternion: `setSubPose(link, { position, quat: [x, y, z, w] }, i)`, composed from the heading and the
tilt, in place of Euler `rotation`.

A part whose copies keep moving while the scene is stopped (a chain that runs on its own) never settles, so the
stopped editor can't show a settled pose. It shows where the copies stood after 5 s of settling instead of their
rest row; a whole link that never settles still goes back to rest.

Publish the carriers' positions as tags rather than leaving the program to work them out. A program that
repeats the part's count rule, pitch and loop length to track cargo breaks the moment the part's geometry changes
(a size param, a count rule merged into one array). A real sorter's controller reads a carrier-number count and a
home flag from the machine, so give the part outputs that say which carrier stands at each station, and let the
program track cargo by carrier number.

#### Geometry that has to meet a neighbour: the third argument, `ctx: GeometryContext`

Params can't see where the part was dropped. For end-of-bed geometry that must line up with whatever is
butted against it, the host passes what it resolved:

```js
geometry(g, p, ctx) {
  var c = ctx || {}
  // c.deltas - the world-phase roller grid this bed landed on (part-local +X); c.pitch - its spacing
  // c.butt   - { head, tail }: does that end abut a collinear neighbour at all?
}
```

`deltas` comes from any link whose `array.distribute` is `worldPhase`. On the roller conveyor that is a
`frame` link that exists only to declare the grid, so the host can resolve it across butted beds. Two butted
beds share one world pitch grid, so `deltas` also locates the neighbour's rollers: the next grid line past your
head is `deltas[last][0] + pitch`. `butt` says whether anything is there at all. The shipped case is the roller
conveyor's seam strip: a skewed bed ends in a cross member, not a roller, so at a butt it draws a strip from its
end to the neighbour roller's face, and none at a free end
([roller-conveyor](../examples/parts/roller-conveyor/behavior.oips)).

Every field is optional. The host always passes an object, and it is empty when the host resolved nothing (a
headless build, a part away from any placement), so write the placement-free geometry first and let `ctx` refine it. Stay deterministic: same `(params, ctx)`, same mesh.

### Snapping (`snap` in the manifest)

The manifest's `snap` declares how the part connects to others:

- **`mounts`** seats a device on a host surface (a sensor or diverter onto a conveyor guard), with `yOffset` /
  `outwardOffset` standoffs and `fitRangeParam` auto-fitting a beam range across the belt. `yOffsetParam` names a
  `number` param that holds the drop in place of `yOffset`: a bracket set to a height. The snap reads the instance's
  value, so a device set higher keeps that height when it is moved along the rail, and the param's min and max are
  the bracket's travel (the photo eye's `bracketDrop`).
  - `accepts: 'face'` seats on a face of any part's footprint box. Every part advertises its four side faces and
    its top, and the seat is 2-D: it slides over the face with the drag, clamped to it (a push button or HMI panel
    on a cabinet's flank, or on a console's desk; see [push-button](../examples/parts/push-button/behavior.oips)).
    A drop over the host, at its top or above, takes the top: the device lies with local +Z up (`face: 'out'`), at
    the quarter turn about the host nearest its yaw. A drop beside the host, or under its top, takes the nearest
    side. A conveyor has no top face, since its top is the bed.
  - `attach: true` soft-parents the device under its host on commit, so moving the host carries it (detach is
    the tree's "Unparent").
  - `mounts` is a list and every entry is tried. The best fit is taken, whatever the declaration order. A device that seats
    on several kinds of host (a guard rail, or flat on a bracket face) declares one mount per `accepts`.
  - `opens: true` on a mount onto `conveyorGuard` cuts the guard where it mounts (the diverter).
  - `face: 'in' | 'out'`: local +Z faces toward the host (a sensor's beam, the default) or away (a diverter's
    body, a wall-mounted button).
- **`track`** seats the part on a roller conveyor's bed, anchored to the roller grid (a blade stop rising
  between rollers). `fitWidthParam` fits its width to the host bed (times `fitWidthScale`), `targetLocalY`
  seats it above (or, negative, recessed into) the bed surface, and `lanes: { countParam, pitchParam? }`
  anchors N parallel lanes, each in a roller gap (the chain transfer).
- **`surfaces`** is the host half: a non-conveyor part advertises a mountable rail
  (`{ kind: 'conveyorGuard', lengthParam, widthParam }`) that a device's `mounts.accepts` matches, so a sensor
  can mount on a stand or bracket. See [part-snap-surfaces.md](part-snap-surfaces.md).
- **`tile`** tiles a part edge-to-edge with same-`group` parts (`{ group, lengthParam, widthParam, cornerFlush? }`):
  floor markings, decks. See [part-snap-edges.md](part-snap-edges.md).
- **`chain`** chains a linear part end-to-end with same-`group` parts
  (`{ group, lengthParam, reach, omitStartParam?, omitEndParam? }`): barrier collinear-extend and L-corner with a
  shared post. See [part-snap-chain.md](part-snap-chain.md).
- **`edgeMount`** seats a part on a host deck edge, which the host advertises as a `surfaces` entry of that
  `kind` (`{ accepts, alongParam, reach, outwardOffset?, facing?, at?, atParams?, fromFloor?, opens?, notch?, lift? }`).
  Facing `'along'` (the default) is a barrier on the rim. Facing `'into'` is a flight, ramp or ladder whose `at`
  point sits on the edge, standing on the deck's floor with `fromFloor` (the host fits that param so the
  contact reaches the deck; the deck's `surfaces` entry adds the `heightParam` it reads). `opens` cuts the
  railing where it meets the edge, `notch` holes a deck it passes through, `lift` raises it flush. The shipped
  stairs work this way; see [part-snap-cuts.md](part-snap-cuts.md) and
  [part-snap-edge-mount.md](part-snap-edge-mount.md).

[part-snap-connectors.md](part-snap-connectors.md) shows every kind as the connector it compiles to, the one rule
that ranks them (a part declaring several uses whichever fits the drop best), and the golden table any engine
change must keep unchanged.

**`flush: true`** is ambient face-flush for parts that get tiled: dragged near another part, the footprint seats
flush against that part's nearest face (90°-stepped orientation, slide and corner-flush along the face, height
untouched). With Shift-drag duplicate it makes rows fast; see
[rack](../examples/parts/rack/behavior.oips). Flush engages within 0.75 m, so it belongs only on parts
bigger than that (a 5.4 × 1.1 rack, not a 0.6 × 0.4 box, which would jump flush from 0.7 m away).

A part with no snap declarations never snaps on its own. Users can still place any part against any face: during
a Shift+G reposition, holding **Alt** face-snaps the part onto the surface under the cursor (walls, flanks,
inclined faces at the picked height; X/Y/Z pick the alignment axis, Shift for negative; scroll rotates). So
declare `flush` only when tiling is the part's everyday gesture.

## Bring your own model (GLB)

A model becomes a working part as a rig (Tier 1) whose visible links are `mesh` shapes. In the browser,
**Import model…** on a rig node embeds it. Headless, follow the steps below. The per-field rules are the
`RigMeshShape` docs in [`manifest.d.ts`](../packages/part-sdk/manifest.d.ts).

### Formats

The quickest way in is **Import part** in the Parts dock (or a drop on it) with a model file: it makes a new part
named after the file and opens it at the file's import options. When a model replaces the only node of a part (a
new part, or one made by New part), the part is fitted to it: the model stands on the origin, a hidden `collider`
box link of its size is added, and `bounds` are set to its box. A part with other nodes is the author's arrangement
and is left as it is.

The app reads **GLB** (Draco-compressed is fine) and **STEP** (`.step` / `.stp`). **Import model…** converts
STEP to GLB: it reads the file's units, turns its up axis into +Y, and sets the model on the node's origin
(base at 0, centred across). It offers four choices first:

- **Up axis**: STEP records none, so it is preselected from the exporting program in the header (Y for
  SolidWorks and Inventor; Z for CATIA, NX, Creo, Solid Edge, Onshape and FreeCAD; Z when the file went through
  a converter). If the model arrives on its side, pick the other axis.
- **Detail**: coarse has about half the triangles.
- **Skip parts under N mm**: screws and washers, often a third of an assembly's solids.
- **Merge by colour**: a handful of meshes instead of one per solid. Turn it off to keep each solid as a named
  node you can split out.

The converter reads all the solids before filtering small parts or reducing
detail. If an assembly exceeds the converter's memory limit, export it in
smaller pieces. **Cancel** stops a STEP, USD or robot import without adding
anything to the project.

For headless conversion, `npm run import-model -- model.step` writes
`model.glb`. Options include `--up z|y`, `--detail coarse`, `--min-part-mm <n>`
and `--no-merge`. Without `--up` the converter infers the axis from the header.

A model exported for simulation can say what each node is: a collider, a conveying deck, a joint and its limits, a
beam, a zone, a port. Written in the node's `extras.oip` with the rig's own field names, it imports as a whole part
at once (Import part, `import_asset` without a part named, or `npm run import-model -- model.glb`):
[sim-ready-models.md](sim-ready-models.md) is the convention, for an exporter or a script that maps another one.

It also reads **USD** (`.usd` / `.usda` / `.usdc` / `.usdz`). A USD model is often several files: a model file
that is only an index of layers and textures in folders beside it. A `.usdz` holds them all. On the desktop,
picking the model file reads its folder with it. In a browser, which can read only the files it is handed, the
model file is checked first, and one that pulls in files that are not there asks for its folder (**Pick its
folder…**) instead of converting. The folder's model file is the USD file nearest its top (a choice is offered when
there are several). The reader composes the model as USD does (references, payloads,
variants as selected, overrides, instancing), takes its units and up axis from the file, and the import writes
the model on the node's origin like STEP. The choices:

- **Detail**: reduced simplifies each mesh to about a quarter of its triangles. Models made for rendering are
  often far heavier than a simulation needs: a 2 m roller conveyor came in at 290k triangles (72k reduced), a
  cardboard box at 15k. Use reduced detail for hundreds of spawned items.
- **Texture size**: the longest side of each texture, 512 to 2048 px (1024 by default).
- **Merge by material** (on by default): one mesh per material, so a model of hundreds of parts draws in a
  handful of calls. Turn it off to keep the model's prim tree instead: a node per prim on the way to each mesh,
  named by the prim (a repeated name is numbered: `Geom`, `Geom_2`). A moving part is then a node like any other,
  so **Split into pieces** gives it a node of its own and **Add joint** moves it (see "Carving in the editor"
  below). Copies of one mesh the reader draws instanced keep the first copy's prim, the others filed beside it as
  `<name>#2`, `<name>#3`.

The reader skips physics settings, animation, lights, curves and points.
Define mass, friction, colliders and joints in the part. The importer does
not record the model's licence. Add required credits to the manifest's
`attribution` field.

The USD reader runs in the browser and desktop editor. The `import_asset` agent
tool reads a `.usd` file with layers and images under its folder. The
`import-model` CLI does not read USD. For other file formats, convert to GLB first.

- `.gltf` + separate files → `npx gltf-transform copy model.gltf model.glb` (in this repo's devDependencies).
- OBJ → `npx gltfpack -i model.obj -o model.glb` (also in the devDependencies).
- FBX → Blender (`blender -b -P` with an import + `export_scene.gltf(export_format='GLB')`; on Windows the
  binary is usually `C:\Program Files\Blender Foundation\Blender <version>\blender.exe`, not on PATH), or FBX2glTF.
- STL → the same, but an STL is one mesh with no nodes and no units. Split the moving pieces into separate,
  named objects in Blender first (nothing can be rigged otherwise), and check the scale.
- IGES → tessellate in a CAD tool (FreeCAD, CAD Assistant) and export GLB with the assembly's named parts.

### A robot (URDF)

**Import part > A robot (unzipped folder)…** takes a robot description folder (its `.urdf` or `.xacro` file and the meshes it
names) and makes a posable part of it, with no options to set. A browser's folder dialog lists no files, so the
folder itself is what to select. A `.zip` of that folder works too, picked in **Import part > A robot (.zip or URDF file)…** or
dropped on the Parts dock or the 3D view, and so does the folder dropped there. A zip may unpack to 200 MB at most. Each URDF link becomes a rig link and each revolute, continuous
or prismatic joint becomes a joint with the file's limits. A continuous joint gets ±180°. A fixed joint joins its
links without one. Joint value 0 is the pose the robot was described in. The links keep their URDF frames, so
nothing is re-expressed per link. URDF's +Z up becomes +Y by one turn on the root link. Each link's visuals go into
one GLB, a node per link, drawn by that link (`node`).

- **Meshes**: STL, COLLADA (`.dae`) and OBJ. `package://<package>/<path>` is matched against the picked folder by
  its longest tail, so the folder can be the package, its parent or a workspace. A relative path is resolved
  against the URDF file. A COLLADA file keeps its own colours, units and up axis, and an OBJ the colours of the
  `.mtl` file it names. A material painted with an image keeps it as a texture (a UR20's grey and blue are one
  image), shrunk to 1024 px on its longest side and stored once in the part however many meshes use it. STL, an OBJ
  without its `.mtl`, and the primitives (box, cylinder, sphere) take the URDF material's colour, read as sRGB.
- **Size**: past 150k triangles in all, the meshes are simplified toward that. Robot CAD exports are usually far
  finer than a simulation needs. A mesh whose normals are stored per triangle corner (nothing to share) gets them
  recomputed, smooth across faces that meet within 30°, which keeps its vertex count near a welded mesh's.
- **Collision**: each `<collision>` becomes a hidden link under its URDF link: a box or cylinder as itself, a sphere
  as the box around it, and a mesh as the box that bounds it in its own frame. So cargo meets the robot's links,
  coarsely. A link without `<collision>` draws and does not collide, as in URDF.
- **Tool**: the link named `tool0` (ROS-Industrial's flange frame), else one with `tcp`, `flange` or `ee` in its
  name, becomes the rig's `tool`, the point the pose gizmo drags.
- **A robot**: the part is a robot (see "Robots: let the host run the controller"), driving the joints between the
  root and the tool, with waypoints, jobs and the PLC tags in its Inspector. It carries the app's tools (vacuum
  plate or clamp gripper, picked in its Inspector's Tool), mounted along the frame's +Z (the outward direction of
  `tool0` and of a TCP frame). A description whose flange normal is another axis (its documentation says so, or the
  tool shows inside the wrist) is imported with that axis: `import-urdf --tool-axis +y`, or `import_asset`'s `toolAxis`. An arm whose URDF has a hand (a single sliding joint beside the arm) grips with that
  hand, its finger opening and closing with the grip, and its Tool offers "Its own hand" first. Picking another tool
  takes the hand off: the hand's links are `showParam: 'tool=hand'` (`robot.hand` in the declaration), and the app's
  tool mounts on the link the hand was fixed to. A hand that is part of the arm's last moving link cannot come off,
  so that arm keeps only its hand.
  The behavior is OIP Script. A robot imported when the import still wrote JavaScript becomes the same OIP Script when
  its project, part file or room is opened ([savedRobot.ts](../src/core/robot/savedRobot.ts)), with its settings and
  tags. One whose script was edited by hand stays as it is.
- **Ready pose**: an arm idles in a ready pose, also its Home waypoint. When the folder holds an SRDF for the robot
  (MoveIt's `.srdf`, its `<robot name>` the URDF's, or the only one) with a `group_state` named `home` (else
  `ready`) that gives every arm joint a value, that pose is the ready pose. Otherwise an arm of revolute joints gets
  one solved for: the tool pointing down in front of the base (+X) at 40% of the arm's length out and 15% up, with
  the elbow as high as it goes. The pose an arm was described in is often not a working one (a UR lies flat), and
  teaching by position starts from the idle pose, so this keeps taught poses elbow up. An arm with a sliding joint,
  or one no ready pose reaches, idles at 0. `import-urdf` prints which it used.
- **Joint speeds**: each arm joint's `<limit velocity>` becomes its Speed per joint (`jointSpeeds`), to the nearest
  degree (or millimetre) per second, so the arm moves at its rated speeds. A joint whose limit gives none is 0
  there and runs at the Joint speed (`speed`, 60 °/s). Accelerations are not in URDF: set `jointAccels` from the
  robot's data.
- **mimic** becomes a joint `mimic`, so a gripper's second finger follows the first. A follower of a fixed or
  missing joint, or of one that follows another itself, moves on its own and is listed.
- **Not imported**: inertia, effort limits, floating and planar joints (the link stays put), Gazebo tags, and an
  SRDF's groups, collision exclusions and poses other than its home. The floating and planar joints are listed in a
  message after the import. A robot program a description ships beside the URDF (waypoints, a job, the tags its
  controller answers to) becomes the part's defaults with `npm run edit-rig -- <part> --defaults-file <file>`.
- **xacro** is expanded to URDF first (core/xacro.ts), as ROS's `xacro` tool does, so a description published only
  as xacro imports without ROS. Properties, arguments, macros (defaults, `^`, `*block`, `**content`), includes, `if`
  and `unless`, `insert_block`, `element` and `attribute` are read, with `$(arg)`, `$(find)`, `$(eval)`,
  `$(optenv)`, `$(dirname)` and `$(anon)`. A `${...}` expression is the part of Python descriptions use (arithmetic,
  comparisons, `in`, `a if c else b`, indexing, a YAML dict's keys as attributes), and `xacro.load_yaml` reads a YAML
  file in the folder, an angle tagged `!degrees` in radians as xacro reads it (UR descriptions write joint limits and
  mesh turns that way). `$(find pkg)` is the folder whose `package.xml` names `pkg`, so pick a folder holding every
  package the robot uses (often the repository it came from). Arguments take their defaults. When one names a model
  the folder lacks (a UR description's `ur_type` names none on purpose), the import asks which, from the folders that
  hold the rest of the missing file's path, and names the part with it (`ur (ur5e)`). An on/off argument whose other
  value adds or removes a link (Franka's `hand`) is asked about before the import, as a checkbox at its default; one
  that changes only what ROS reads beside the robot (a controller, a simulator plugin) is not. A switch turned on
  names the part too (`panda (hand)`). Not read: an include's `ns`,
  `$(env)`, and Python beyond that part; each stops the import with its reason.

A lone `.urdf` (from Import part's file picker or a drop) imports its primitives and lists the meshes it could not
find. A folder with several robot descriptions at its top asks which one to import; a xacro file that only defines
macros for others is not offered. The new part's joints can be driven
from the PLC with no code: select a joint's node and use the Joint section's PLC control.

Headless, `npm run import-urdf -- <robot-folder>` runs the same import and writes the part folder a project's
`parts/<slug>/` holds (docs/cli.md). `--root` picks the description when the folder has several, and `--arg name=value`
sets a xacro argument, the one the app would ask for.

### 1. Read the model

`npm run inspect-glb -- model.glb` prints the node tree: each node's name (what `hideNodes` / `keepNode` /
`node` take), its local transform, its materials (keys for a `materials` remap or a lamp's `material`), the
world-space box of its subtree, and its `extras`, where a sim-ready model may say what a node is (a collider, a
sensor, a joint with its limits). `--json` prints the same tree whole for a script that builds the rig from it. Use it to decide which nodes move, where their pivot or travel axis is, and
where the part's origin goes (see the frame conventions in [Verify it headless](#verify-it-headless); a device
on a conveyor has its origin on the conveying surface). glTF is metres and +Y up; the part's length runs along
local +X.

### 2. Embed it

Add the GLB to the manifest's `assets` as base64 so the part stays self-contained:

```js
// node -e "…" > asset.json, then paste into manifest.json "assets"
const data = require('fs').readFileSync('model.glb').toString('base64')
console.log(JSON.stringify([{ id: 'model', mime: 'model/gltf-binary', data }]))
```

(`url: "/models/Foo.glb"` instead of `data` is for first-party parts that reuse an app-served file.)

A large model can stay a file beside the manifest: put it in the part folder as `assets/<sha256>.glb`, named by
the SHA-256 of its bytes, and give the asset `"file": "assets/<sha256>.glb"` instead of `data`. The CLIs and the app
join it back when they read the folder, and refuse a file whose bytes do not match its name.

### 3. Carve it into links

Use whole-scene refs (no `node`) and carve with `hideNodes` / `keepNode`. Carved pieces keep identical scale
and placement, so they line up without transcribing any transform.

```jsonc
"links": [
  // the static body: everything except the moving nodes
  // offset -0.2 on x: inspect-glb says the model spans x 0..0.4, and `bounds` is centred on the origin
  { "name": "base", "shape": { "kind": "mesh", "asset": "model", "hideNodes": ["BladeMiddle", "BladeCornerL", "BladeCornerR"] }, "offset": [-0.2, 0, 0] },
  // the joint lives on a transform-only frame; the moving mesh hangs under it at offset 0
  { "name": "carriage", "shape": { "kind": "frame" }, "offset": [-0.2, 0, 0] },
  { "name": "blade", "parent": "carriage", "offset": [0, 0, 0],
    "shape": { "kind": "mesh", "asset": "model", "hideNodes": ["BaseMiddle", "BaseCornerL", "BaseCornerR", "AirPressureL", "AirPressureR"] } },
  // what cargo actually hits: hidden primitive boxes sized off the inspect-glb boxes
  { "name": "bladeCollider", "parent": "carriage", "shape": { "kind": "box", "size": [0.05, 0.25, 2] }, "offset": [0.104, 0.123, 0], "hidden": true }
],
"joints": [{ "name": "lift", "link": "carriage", "type": "prismatic", "axis": [0, 1, 0], "min": -0.25, "max": 0 }]
```

The joint's 0 is the pose the model was authored in. This model has its blade up, so the stroke runs down
(`min: -0.25`): the behavior sets `lift` to 0 to block and -0.25 to retract. Check which way yours was drawn
from the `inspect-glb` boxes before choosing the range.

- `keepNode` keeps one node's subtree. A moving piece made of several sibling nodes needs `hideNodes` listing
  everything else, as above.
- Each node is drawn by one link, the nearest that keeps it. A node a `keepNode` link keeps is left out of the
  other whole-scene links of that asset without a `hideNodes` entry, and a piece kept from inside another piece
  (a bit inside a motor head) is left out of that piece too. `hideNodes` is for nodes no link should draw.
- A per-node ref (`node`) works the same way: it draws the node and the nodes under it, leaves out any that another
  link names as its `node`, and takes `hideNodes` for the rest. `check-part` lists what a `node` link draws besides
  its own node.
- A link may take both: `keepNode` keeps one subtree and `hideNodes` takes nodes out of it. Use it for a model that
  carries nodes no link should draw inside a piece you keep (collider meshes under a moving node), and rebuild
  those colliders as hidden box links.
- A `node` ref (one node's mesh in its mesh-local frame, its transform reset) is for re-assembling pieces
  yourself, like a robot's links. You then transcribe each node's transform into the link's `offset` /
  `rotation`, the work carving avoids.
- For a revolute pivot away from the origin, put the frame at the pivot and the mesh under it at the negated
  offset, so the mesh stays put at rest and swings about the pivot.
- `fitHeight` rescales and re-centres the model (height, XZ-centred, underside at y = 0) when the vendor's units
  or origin are wrong. Carving still lines up, because it applies to the whole scene first.
- **Collision:** a mesh link is visual-only. `collision: { box: [x, y, z] }` on it is centred on the link
  origin, not the mesh: right for a mesh centred on its link, wrong for an off-centre vendor mesh. The reliable
  form is the one above: hidden `box` links placed from the `inspect-glb` world boxes.
- `bounds` is the footprint box `{ length, width, top, bottom? }`, centred on the origin in X and Z, spanning y
  from `bottom` (default 0) to `top` in the part's frame. Put the origin at the model's XZ centre: offset the
  top-level links by minus the centre `inspect-glb` reports (as above), or use `fitHeight`. `check-part`'s
  footprint and the model's box should then agree. If the model hangs below the origin (a device whose origin
  is the belt surface), give a negative `bottom` so a floor drop rests the underside on the floor. (A cargo box
  states its centred `size` instead.)
- When the origin is a mount point, give the box's centre with `centerX` / `centerZ` (m from the origin). When
  a param moves a side in a way the links do not show (a model that is scaled, a stroke), tie the box to it with
  `bounds.params`, which takes that side over from the links: each entry sets one field (`length`,
  `width`, `top`, `bottom`, `centerX`, `centerZ`) to a linear map of a param, with the same rule as
  `sizeParams` (`param`, `scale`, `add`, `mulParam`, `min`, `max`, and `plus` to add a second param's term). Snapping, selection and drop-rest then see
  the part at every setting. The [diverter](../examples/parts/diverter/rig.json) does both: its origin sits
  toward the guard it mounts on, its length and centre follow its stroke, and its bottom follows its stand
  height.
- A `face` handle takes over its axis: a param with `handle: { kind: 'face', axis: 'x' }` IS the footprint's length
  (`'z'` its width, `'y'` its height), whatever `bounds` says. So hardware past the body the handle sizes (a ramp, an
  indicator head) is outside the footprint. Leave the handle off a param that is not the whole extent, and tie
  `bounds` to it with `bounds.params` instead.

#### Carving in the editor

The Part Editor writes the same carving for you. Import the model onto a node (**Import model…**), then:

1. **Split into pieces** on that node lists the model's nodes. Click one to give it its own node, which keeps only
   that node (`keepNode`) from the same asset, at the offset that keeps it in place. The model node stops drawing
   it because another node keeps it. Nothing is imported twice.
2. To make several pieces move together, select the first split piece and click the others under its own
   **Split into pieces**. They become its children and follow its joint. A node inside a split piece (a bit inside
   a motor head) can be split out too, and the piece stops drawing it.
3. **Add joint** on the piece and set its type, axis and limits.
4. For a revolute joint, **Pivot** sets the point it turns about, in part coordinates, and **Pivot at centre**
   puts it at the centre of everything the joint moves. A node that draws something gets a `frame` inserted
   above it to carry the joint, with the same joint name, so the rest pose and the behavior script are unchanged.

5. **Test motion** moves the joint from Min to Max and back twice, then returns it to rest, without running the
   simulation or writing anything to the part. **Position** poses it by hand: drag across the field between Min
   and Max (0 to 360° for a spinning joint), or type a value. Both go back to rest when another node is selected.
6. **Spins endlessly** on a revolute joint makes it a wrapping servo (`servo.modulo` 2π, limits 0 to 2π) with a
   **Speed** in rpm (`maxVelocity`) and a **Spin-up time** (`maxVelocity / maxAccel`). A servo is posed by the host,
   so the behavior runs it with `ctx.servos[name].moveVelocity(...)` instead of `setJoint`. The panel shows those
   lines with the speed filled in. Test motion then turns it at that speed.
7. **PLC control** sets how a PLC moves the joint without code. **None** (the default) leaves the behavior to you.
   **Two positions** writes the whole behavior script: per joint, a BOOL `Command (to B)` tag in, `At A` and `At B`
   BOOL tags out and a **Stroke time** (s). The joint moves from A (Min) to B (Max) at a constant speed while the
   command is TRUE and back while it is FALSE. A joint whose limits follow a param (`minParam` / `maxParam`) can't
   take it, since the script writes Min and Max as numbers. On each placed copy the Comms fields name the PLC variables (`ToB`
   for the built-in PLC, `MAIN.ToB` over ADS). On a joint that spins endlessly the mode is **Spin** instead: a BOOL
   `Run` tag in (TRUE spins), an optional REAL `Speed (rpm)` tag in (empty: the copy's own Speed, up to the joint's
   Speed), and a BOOL `At speed` tag out; the host runs the servo. **Position** sends either kind of joint where a
   PLC says: a REAL `Target` tag in, an optional REAL `Speed` tag in, a REAL `Actual` tag out and a BOOL
   `In position` tag out, and the joint stays still while no target tag is set. A joint with limits takes metres,
   or degrees when it turns, and moves at a constant speed: the Speed tag's (m/s or deg/s), else the one its
   **Travel time** (Min to Max, s) gives. A target outside the limits is held at the limit, and In position stays
   FALSE. A joint that spins endlessly takes degrees (Actual is 0 to 360) and a speed in rpm as Spin does, and turns
   to each new target the shortest way round with its Spin-up time as the ramp. The script keeps its settings on an `// oip-panel` line and is
   written again when a joint's PLC control or limits change or its node is deleted or merged back. Each joint's
   param keys are kept on that line too, so a placed copy's tag names stay bound when other joints change. A
   script you wrote is replaced only after a confirm, and is kept in the new one on an `// oip-previous` line:
   setting every control back to None brings it back (the empty template when there was none). Placed copies lose
   the values of the params your script declared. Once you edit the written script (its last line, `// oip-sum`,
   no longer matches), the editor leaves it alone as it does a script of your own, and asks before a PLC control
   replaces it.
8. **Grip area** makes the part a gripper. **Add grip area** puts a `frame` node under the selected node with a
   `grip.zone` box, and selects it: move the node to where the tool takes hold (between the fingers, under the cup)
   and set the box's **Size** and **Center**, or pick **Sphere** for a `grip.radius`. The view draws the area over
   the part while its node is selected (**Show area** turns that off); it is never drawn in a scene. A gripper takes
   every cargo body in the area when it closes, so keep the area close to the size of what is gripped. Its
   **PLC control** has **None**, where the behavior closes it with `ctx.setGrip(name, on)`, and **Grip tag**, which
   writes the behavior as a joint's PLC control does (the same script and `// oip-panel` line, so a part can have
   both; a part with only grip areas gets OIP Script): a BOOL `Grip` tag in (TRUE takes the cargo in the area, FALSE lets it go) and a BOOL `Holding` tag out.
   The script is written again when the node is renamed, and without the grip area when the area or its node is
   removed. A node that already has a `grip` shows the same section, and a size a param sets (`sizeParams`,
   `radiusParams`) is read-only there.
9. **Takes** in that section says what the gripper takes. **Anything in the area** is every body in it, as it lies.
   **One part, held in place** (`grip.takes`) makes the gripper for one cargo part: pick the **Part**, and it is drawn
   in the gripper while the node is selected, so **Held at** and **Held turn** are set by eye until it sits in the
   tool as it should. The gripper then takes one body of that part, the nearest to its place, and no other cargo,
   and moves it to that place and turn as it takes it. **A part that lies off** is **corrected** (taken wherever it
   lies in the area), **left** (with a **Max distance** and a **Max turn** it is taken only if it already lies
   within them, and `Holding` stays FALSE for one that does not) or **taken as it lies** (held where it was caught,
   `snap: false`). Max turn is per axis of the part as it is drawn in the gripper, and 180 leaves an axis free, so a
   can that may stand any way round is `5, 180, 5`.

A piece split under the wrong node can be fixed two ways. **Merge back into model** removes the piece with its
joint, so the model draws it again, and the pieces under it move up. **Delete** does the same for the node and
everything under it. **Parent** moves any node under another one, changing its offset so it stays where it is.

Lengths show in the scene's Length. Setting **Length** to **Millimeters (mm)** in Scene Properties shows them in
millimetres, which suits a machine's dimensions. The part always stores metres.

Pieces are offered only where they still line up: the nodes between the model node and the selected node must
carry plain offsets (no rotation, no param-driven placement).

### 4. Behavior and verify

Drive the joint from a tag as a primitive rig does (`ctx.setJoint`, gated on `tagDriven`; see
[Behavior](#behavior-the-ctx-surface)). Then run `npm run check-part` (the footprint should match the
`inspect-glb` whole-model size) and the rest of [Verify it headless](#verify-it-headless).

### A machine that conveys

A model of a machine with a belt through it (a checkweigher, a detector, a wrapper) carries cargo on hidden
`conveys` box links placed on its belts. That makes it run, and it does not yet join a line: other conveyors snap to
a part's declared bed or to its ports, never to a deck. Ports alone let conveyors seat on the machine, but the
machine itself is then placed by coordinates. A bed also lets it snap onto a line.

A model marked for import ([sim-ready-models.md](sim-ready-models.md)) declares its bed in the file. Put a node at
mid-deck on the deck top, and name it as `origin` in the scene's `extras.oip` beside
`"conveyor": { "bed": "straight", "surface": "belt", "speedParam": "speed" }`. The import measures the decks and
writes the bed, its locked `length` and `width`, and the `speed` param. The script still has to drive the decks.

To give a bed to a part whose manifest you write by hand:

1. Move the model so the part's origin is midway between the two ends of the deck, on the deck's top. Add the same
   offset to every top-level link, and give `bounds` a negative `bottom` (the floor is now below the origin): a
   machine dropped on the floor rests on that underside. The negative `bottom` is also what tells the host the
   bounds describe a body. Give `bounds` the body's own `width` (and `centerZ` when
   the body is not centred on the deck), not the bed's.
2. Declare the bed and its two locked params, as [the smallest conveyor](#the-smallest-conveyor) describes for a
   conveyor whose size is fixed by its model:

   ```jsonc
   "conveyor": { "bed": "straight", "surface": "belt", "speedParam": "speed" }
   ```

   ```
   param length: number = 3 { min: 3, max: 3, hidden: true, handle: { kind: "face", axis: "x" }, desc: "Bed length, fixed by the model." };
   param width: number = 0.4 { min: 0.4, max: 0.4, hidden: true, handle: { kind: "face", axis: "z" }, desc: "Bed width, fixed by the model." };
   ```

3. Run `npm run check-part`. It warns when the decks are not where the bed is, with the offset that puts them there,
   and when the bed's length is not the decks'. A rig that conveys with no bed declared says so in the readout.
   Its `trial` lines say what a case and a pallet did when set down at the infeed (the bed's -X end, or a port of
   flow `in`) with the part running alone: where each rested against the deck top, how far and which way it moved,
   and whether it left by an outfeed or where it ended and what it was touching. A load that does not move is tried
   again with each BOOL signal the program drives held TRUE, one at a time. The lines are facts: a load leaving by an
   outfeed is the part working, and one that rests above the deck or ends against a named link has a solid in its way. A load that never moves may only be waiting for signals the
   trial does not give together. A case too big for the lane is not tried, and the line names the links it would
   stand in: give the machine's own product with `--load <length>x<width>x<height>` (m).
4. Run `npm run snap-part -- <folder> --onto oip.roller-conveyor --at 3,0,0` to see a neighbour's end meet the
   machine's. In a line, seat the machine with `snap-part --write` like any conveyor.

The bed has two ends, on the part's X axis. Both take a neighbour, even an end where no cargo leaves, such as the far
end of a transfer that sends everything out of its side. A machine with a side exit (a transfer) takes a neighbour on its flank as
a side merge. The neighbour's end stands against the side of the body the `bounds` declare, where that is further out
than the bed's edge, so it never stands inside the machine's frame. A deck a joint moves (a lift table) is not part of the bed.

Where the side exit is one fixed place, name it as a port. A port is a point in the part's frame, the direction that
points away from the part there, and which way cargo crosses it:

```json
"ports": [{ "name": "side", "at": [0, 0, -0.5], "out": [0, -1], "flow": "out", "width": 0.5, "frame": 0.01 }]
```

`at` is on the deck top at the edge cargo leaves by, and `atParams` moves it with a size param the way a link's
`offsetParams` do. `out` is `[x, z]`. `flow` is `in`, `out` or `both` (the default); a neighbour's end that would
carry cargo the wrong way is not offered the seat. `frame` is how far outside the point the neighbour's end stops.
A conveyor end brought near the port seats on it, centred and square, ahead of the flank. `npm run catalog -- <id>`
lists a part's ports, and `npm run snap-part -- <conveyor> --onto <part> --port side` seats on one by name.
`oip.chain-transfer` is the example. `check-part` warns when no conveying deck reaches a port, since a conveyor
seated there would stand where cargo does not arrive.

The decks move the cargo, and the model's own belt, drums and rollers stand still unless the part moves them too:

- a belt that is one still strip of the model: draw the fabric over it in `geometry()` as a `finish: 'belt'` submesh,
  a millimetre proud of the model's ([Things that move at a drive speed](#things-that-move-at-a-drive-speed): it runs at the conveyor's speed with no
  code);
- rollers, drums and sprockets that are nodes of the model: name them in the mesh link's `spinNodes`, and each
  turns as modelled about its own axle, with no link or joint of its own:

  ```jsonc
  { "name": "body", "shape": { "kind": "mesh", "asset": "model",
      "spinNodes": [{ "nodes": ["Roller_01", "Roller_02", "DriveDrum"], "axis": [0, 0, -1], "radius": 0.025 }] } }
  ```

  `axis` is in each node's own frame, through its origin, and the node turns at `speed / radius` rad/s,
  right-handed for a positive speed: a roller whose axle lies along its local Z and carries cargo toward +X turns
  about `[0, 0, -1]`. Nodes of another radius or axis take an entry of their own. The speed is the conveyor's
  speed param, or the value `speed` names, read as [a drawn submesh's spin](#things-that-move-at-a-drive-speed)
  reads it: what the behavior reports with `ctx.report` while the sim runs, else the param. So a machine the
  program stops reports its running speed (`ctx.report('speed', running ? p.speed : 0)`) and its rollers stop
  with it, and Stop puts every node back as modelled. It is drawn only: the `conveys` decks move the cargo.
  `check-part` warns of a name the link does not draw.
- a belt top or a chain that is a node of the model, ridged or linked so its shape repeats every pitch: name it in
  the mesh link's `slideNodes`. It slides along `axis` (in its own frame) at the speed and goes back a pitch each
  time it has moved one, so it looks like an endless run:

  ```jsonc
  "slideNodes": [{ "nodes": ["BeltTop"], "axis": [1, 0, 0], "pitch": 0.0253 }]
  ```

  The speed is read as for `spinNodes`, and the same rules hold. A node turns or slides with a drive, nothing
  more: a piece that moves any other way is a link with a joint.
- a shaft the program positions, or whose angle the script needs (an arm, an indexing wheel): a link of its own
  (`keepNode`) on a revolute joint with a `servo`.

`check-part` also warns about a solid in a deck's lane that the cargo runs into. A machine body boxed a few
millimetres taller than its belt stops every load, and the run only shows a jam. Lower the box to the deck's top or
move it out of the lane. Only the part of a solid over the deck, up to the cargo's height, is measured, and the
cargo is the `--load` given (the smallest case the app makes, 0.1 m high, when none is). A solid hanging lower than
the cargo is tall counts. A wall that comes in from one side of the lane and stands more than 3 cm above the deck is
a guide: it counts when the lane it leaves, less any wall from the other side beside it, is narrower than the cargo
(narrower than half the lane, with no `--load`). A deck a joint moves (a turntable's) is judged at rest with the
solids the same joint carries. The trial says the same of each solid its load stopped against. Which edges are sides and which are ends comes from the way cargo runs: along each
port whose line crosses the deck, and along X through a straight bed. A deck with neither runs along its longer side.

## Translations

A part can show its name and settings in the language of whoever opens it. Write one file per language in the part
folder and name each in the manifest:

```json
"locales": { "zh-CN": "locales/zh-CN.json" }
```

```json
{
  "name": "堆垛机",
  "description": "将托盘存入货架。",
  "params": {
    "speed": { "label": "速度 (m/s)", "desc": "..." },
    "mode": { "label": "模式", "options": { "auto": "自动" } }
  },
  "text": { "Drive": "驱动" }
}
```

- `params` is keyed by param name, and `options` by option value. `text` translates anything else the Inspector shows,
  keyed by the text the part uses: section names, a table's column headings, a program's steps.
- Every entry is optional. A missing one shows the part's own text.
- A language also serves others written the same way: `pt` for `pt-BR`, but `zh-CN` never for `zh-TW`.
- Translations are display text. Tags, ids, the I/O list, logs, agent tools and the simulation use the part's own text.
- Renaming the part, or saving it as a new part, drops its translated names and keeps the rest.
- `check-part` warns about a translation of a setting or option the part does not have, and about a language file the
  manifest does not name.

A `.oippart` holds the same files. An app older than SDK level 66 opens the part and ignores its translations, and
saves the part without them.

## Params

Params are declared in `definePart({ params: { … } })`. The Inspector renders them, instances override them,
and `ctx.params.*` reads them typed. A `ctx.params.<name>` the script reads that it does not declare is refused at
its line (with the near name, for a typo), since it would read `undefined` with no error; a `.js` behavior has no
types to catch it. The check reads the source. It follows a name bound to `ctx.params` (`const p = ctx.params;
p.x`), a quoted key (`ctx.params['x']`) and the keys of a destructuring. It does not see a computed key
(`ctx.params[name]`), `ctx.params` handed to a function, or a script whose context argument is not named `ctx`.

| Type | Renders as | Notes |
|---|---|---|
| `number` | slider/field | `min` / `max` / `step`, `unit`. With both `min` and `max` it is a slider; without them it is typed or stepped, so give an unbounded size a viewport handle instead. `unit: '%'` stores a fraction (0 to 1) and shows a percentage. See units below |
| `boolean` | toggle | |
| `string` | text field | |
| `tag` | PLC tag picker | autocompletes from the scene's tags. Use it for every tag-name param. `dir`, `stType` and `unit` say what the program declares; see units below |
| `numberList` | typed grid | fixed `arity` per row; arrives as `number[][]` (waypoints, poses). See below |
| `color` | swatch | `#rrggbb`. `list: true` makes a row of swatches with add / remove; the value stays a `string` of `#rrggbb` entries joined by commas (`''` = none). `alpha: true` adds an A slider and makes the value `#rrggbbaa` |
| `enum` | dropdown | options can carry `rows` + `stamps: '<numberList param>'` to stamp templates |
| `partRef` | dropdown of the scene's parts | another part's id (`''` = unset; a dangling id is inert). Read the conveyor it names with `ctx.conveyorRunning(id)` (the spawner's interlock) |

`numberList` options:

- On a jointed rig whose joint count matches the row width, the grid offers **Capture Pose**: pose the arm with
  the viewport gizmo and it appends the posed joint row (revolute °, prismatic m).
- `columns: ['x m', 'z m', '°']` heads the cells.
- `rows: 1` fixes the row count (no Add / Remove; Capture Pose sets the row), for one multi-number value such as
  an idle pose.
- An arity-1 list with `rowsOf: '<numberList param>'` is a set of that table's row indices, shown as a checkbox
  per row (the robot's `blendWaypoints`).
- `rowNames: '<string param>'` names the rows, one per line (declare that param `hidden`). The grid edits names
  in place and every param pointing at the table shows them. Removing a row renumbers what points past it and
  marks what pointed at it missing; it never re-points it at a neighbour.
- `program: { names, ops }` makes the rows the steps of numbered programs, `[program, op, ...args]`, edited as a
  card of readable steps per program (the robot's `jobs`). Each op has a `code`, a `label` and `args` of kind
  `row` (a row of another table, picked by name), `number` (`unit` / `min` / `max` / `step`) or `choice` (an
  option may name a `tag` param, shown beside it). `arity` must be 2 + the most args an op takes. Report the
  running row with `ctx.report(key, row)` (-1 idle) and the Inspector highlights it during a run.

**Units.** Give the unit with `unit`, not in the label: `label: 'Speed', unit: 'm/s'` shows an `m/s` suffix,
and a length or speed field converts typed units (`5ft`, `600mm`; `394 fpm` in an m/s field stores 2.0). A
trailing `(m)` in the label is also read as the unit, but only when it is exactly that: with
`'Speed (m/s, − reverses)'` the field has no unit, no suffix and no conversion (typed `394 fpm` becomes 394).
Put extra explanation in `desc`. `unit: 'rpm'`, `'°'` and `'°/s'` show as suffixes without converting. A
length field displays in the scene's Length and a speed field in its Speed (a metre field reads inches in an
imperial scene, an `'FPM'` one reads m/s in a metric one); `step()` always reads the unit you declared.

A `tag` param's `unit` is the unit of the value on the wire, shown after its type in the field's badge
(`READ REAL m/s`) and in Device Tags, so a program declares and scales it right. Put it there, not in the label.
The scene's Units never convert it. A `setpointFor` tag that declares none takes its param's unit.

**Hidden params.** `hidden: true` makes a param storage rather than a field: resolved, defaulted, clamped and
persisted, but never shown. Use it for engine-owned state the user must not hand-edit (compare `rest`, which the
host writes but still exposes for pinning). The curved conveyor's `reverse` is one: a curve can't be rotated
180° to turn its flow around (that would swap inner and outer radius), so the snap flips this flag when it butts
two ends that both discharge into the junction. Reversing by hand uses a negative `speed`. Fold the two together
in `step()`:

```js
const speed = (running ? commanded : 0) * (ctx.params.reverse ? -1 : 1)
```

These declarations change how a field is edited without changing the value the part reads:

| Field | On | Does |
|---|---|---|
| `bits: 3` or `bits: '<number param>'` | `number` | a bitmask, one checkbox per bit (the stack light's lit tiers, `bits: 'segments'`) |
| `suggest: 'marks'` | `string` | suggests the product marks the scene's parts declare (`attribute: true` params) while typing |
| `product: true` | `string` | the value is a cargo part's package id (`'oip.pallet'`): a dropdown of the cargo parts, and the project holds a copy of the part named |
| `settings: 'key'` | `string` with `product` | names a hidden `string` param holding the chosen product's settings as JSON; the Inspector shows the product's own params under the dropdown |
| `values: [{ value: 1, label: 'red' }, ...]` | `INT` / `DINT` `tag` | what each code means, listed on the field and by `npm run catalog` |
| `imperialUnits: true` | `boolean` | the part's units switch (true = imperial). The scene's Speed (Scene Properties) writes it on every part and carry each pair of values it switches between (same-label `number` twins, and `tag` twins through `setpointFor`); the Inspector never shows it. Pair it with `whenAbsent` |

**Groups and labels.** Follow the Inspector's conventions so every part reads the same:

- Every `tag` param goes in `group: 'Comms'`. A part that declares a PLC switch (`commsParam`) puts it there
  too, and while the switch is off the Inspector hides the rest of that section.
- Detail a plant program reads back but few scenes set (a conveyor's drive feedback) goes in
  `'Comms/Feedback'`. A nested section starts folded.
- A param that is only the state the device starts in, which Use then operates (a diverter's `diverted`, a
  gate's `open`), goes in `'Start state'`.
- `'Size'` for dimensions (`standHeight` stays top level; the host fills it), ordered Length, Width, Height.
- `'Guards'` for side guards and frame rails (`'Left guard'` / `'Right guard'`).
- `'Motion'` for speeds, travel limits and a moving machine's waypoint table.
- `'Colors'` once a part has two or more colours (a single colour stays top level).

A tag's label says what the signal means (`'Run tag (belt runs while true)'`), not its type or direction: the
Inspector shows `dir` + `stType` beside the field. The row shows the label up to a trailing explanatory bracket
(`Run Tag`) and the hover shows all of it, so put the name first. A bracket that starts with a unit keeps the
unit on the row (`'Speed tag (m/s)'`; `'Actual Z tag (m, down)'` shows `Actual Z Tag (m)`).

**`visibleWhen`.** `visibleWhen: { param: 'fpmUnits', is: true }` shows a param only while the named boolean
has that value: for one setting offered two ways with a switch (the conveyors carry a speed in m/s and one in
feet per minute, a speed tag for each, and only the pair in use shows). The switch may be an `'enum'`:
`is: 'waypoints'` for one mode, `is: ['position', 'follow']` for several (the Gantry's command and X/Y/Z target
tags). Each value must be one of the enum's options; `check-part` reports one that is not. Like `hidden`, this is
presentation only: both params are stored and resolved, and `step()` reads the one the switch selects. One
effect beyond the screen: a hidden tag param is not one of the part's signals while hidden, so the wiring check
does not count it.

**`whenAbsent`** (boolean params) is the value a part takes when its saved params lack the key; `default` is
what a newly placed part gets. Use it only when a new switch changes what existing numbers mean. The conveyors'
`fpmUnits` has `whenAbsent: false`, so a belt saved before the switch existed stays in m/s instead of reading
its `speedTag := 2.0` as two feet per minute; a newly dropped belt takes the scene's Speed, as any
`imperialUnits` switch does. An ordinary new param needs only `default`.

**Tag params.** Every `'tag'` param declares `dir` and `stType`, or the part is refused.

- `dir` is the part's side: `'in'` when the part reads it (a program drives it, like a run command), `'out'`
  when the part writes it (a sensor's state). It lets the wiring check find a tag nothing drives, or two parts
  fighting over one.
- `stType` is `'BOOL'`, `'INT'`, `'DINT'`, `'REAL'` or `'STRING'`. `DINT` is for 32-bit whole numbers (a count, a
  step number); like a REAL it travels in a double-word address (`%QD0`).
- A `'STRING'` tag carries text: a barcode, a recipe name, a message. The part uses `ctx.writeText(tag, text)` and
  `ctx.readText(tag)` for it, never `writeTag` or `readNumber`. `readText` gives `''` for a tag nothing drives or one
  that holds a bit or a number. A text is at most 1024 characters, and the program's variable keeps as much as it
  declares room for (`STRING[16]` keeps 16). A text tag wires to a `STRING` or `WSTRING` variable by name. It has no
  direct address, so `assign-io` leaves it out. Beyond a program that runs in the app it travels over OPC UA, to
  and from a String node; every other link to an external PLC leaves it out and says so.

**`desc`** is the param's doc line, shown in the hover under the label. The host adds the range and default,
so say what those can't: what the value means in the part's frame, what a toggle suppresses, which way a sign
runs, which other param it overrides. One sentence; don't restate the label, and leave it out when the label
says everything. It is user-facing copy: plain hyphens, no em dashes.

```js
randomSize: { type: 'boolean', default: false, label: 'Random size',
  desc: 'Choose each box size from a fixed range, ignoring the three dimensions above.' },
```

Every first-party part documents every visible param, enforced by `bundledPackageData.test.ts` with no opt-out
(`hidden` params are exempt). Write the description from the code, not from what the label implies.

**Handles.** `label`, `group` (`'A/B'` nests) and `handle`, a spatial gizmo binding, add editor affordances:

- `{ kind: 'face', axis, sign? }` puts a drag dot on a face for resizing (`sign: 1 | -1` picks one face).
  `bayParam` (a sibling pitch param, optionally gated by `bayGateParam`) snaps it to whole bays, as in the
  storage rack's per-cell resize.
- `{ kind: 'path' }` is a multi-segment belt path editor; `{ kind: 'arc' }` the curved-conveyor sweep/width
  gizmo. Both also give the part real snap ends, and both name the sibling params the host derives the bed
  from:
  - `path`: `widthParam` / `heightParam` (cross-width / surface height; defaults `'width'` / `'height'`) and
    `leftGuardParam` / `rightGuardParam` (boolean guard toggles whose walls the host builds path-aware;
    defaults `'leftGuard'` / `'rightGuard'`);
  - `arc`: `innerRadiusParam` / `widthParam` (defaults `'innerRadius'` / `'width'`), `innerGuardParam` /
    `outerGuardParam` (defaults `'innerGuard'` / `'outerGuard'`), and `endGap` (the straight lead-in the snap
    ends extend past the arc, to match the stub you draw) or `endGapParam: { param, scale?, add? }`.
- `{ kind: 'rigSize', link, axis, frameY? }` puts an orange size dot on a rig link's frame. It follows the posed
  arm (unlike a `face` dot on the static footprint) and drags the param along that link axis, with a tool
  outline when an `'x'` and a `'z'` handle share the link (the six-axis EOAT resize).
- `{ kind: 'flexPath', lengthParam, sections, maxHingeDeg?, infeedBrakeParam?, dischargeBrakeParam?, scissor? }`
  on a `numberList` of `[x, z]` control points is the flex conveyor's bed of hinged sections, dragged point by
  point ([flex-conveyor](../examples/parts/flex-conveyor/behavior.oips) and the type's docs in `index.d.ts`).

**Guard openings.** Authored side-guard openings live in the `guardOpenings` param, a param kind of its own
whose key is fixed. Rows are `[start m, end m, side ±1/0]`, measured from the tail, on either tier.
Declaring it is the opt-in, and it turns on **guard-openings mode** (G with the part selected, or "Edit in
viewport" under the table): drag along a guard to cut an opening, drag its edge dots to resize. Who consumes it
depends on the tier: a `drawn` belt cuts its own guard ribbon in `geometry()` (rows arrive in arc length along
its path), while on a `rig` part the host splits the `sideGuard` links, folding the rows in with the
neighbour-derived openings so mesh and collider cut together. See
[roller-conveyor](../examples/parts/roller-conveyor/behavior.oips) (rig) and
[belt-conveyor](../engine/drawing/src/belt/steel.rs) (drawn).

**Leg footing.** `rest: 'surfaceBelow'` marks a param the host fills with the drop height (what auto-grows
conveyor legs). A legged part may also declare a `legRests` numberList (`[x0, x1, dy]` rows, arity 3, default
`[]`) for per-leg footing. Where a platform deck crosses under the bed (or the bed overhangs the deck it stands
on), the host fills in the intervals of local X whose surface below differs from the part's floor plane (`dy`
metres above it; negative = down to the warehouse floor). Your `geometry()` places each leg's foot at
`-standHeight + dy` for the row covering its station and drops a leg squeezed under ~5 cm. See `stands` in the
[belt support drawing](../engine/drawing/src/belt/supports.rs).

**Spur conveyors** (a splayed bed merging onto a line at an angle) are declared on the length `face` handle:
`{ kind: 'face', axis: 'x', angleFrontParam: 'angleFrontDeg', angleBackParam: 'angleBackDeg', sideGap? }` names
the params that splay each end face (degrees about +Y; centre origin: front face `x = +L/2 + tan(front)·z`). The
host then gives the part the built-in spur's merge behavior: angled snap ends (the splayed face mates flush on a
straight conveyor's side and opens its guard there), a parallelogram footprint and collision hull, and, if the
part declares a `guardExtents` numberList (`[side ±1, backX, frontX]` rows), host-fed rail/guard end overrides
so the frame reaches the host's wall across the junction (render and collision). `sideGap` is the clearance off
the host's bed edge at a side merge; the default (2 × the frame-flange gap) suits both shipped spurs. Override
it only for a bed with hardware past its mated face, and keep it well under the 0.15 m contact tolerance the
opening and extents resolvers use, since a large gap leaves a visible dead strip and brings the merge close to
dropping. See the [spur's handle declaration](../examples/parts/spur-conveyor/behavior.oips) and
[bed drawing](../engine/drawing/src/belt/spur.rs).

`guardExtents` isn't spur-only. A straight or belt conveyor that declares it gets the same rows when its end
merges flush onto another conveyor's side; there the overrides retract its rails and guards to the host's outer
wall plane (the host's frame never opens), so the frames butt instead of interpenetrating. See how `Frame::new` projects the extents onto
the end tangents in the [belt frame drawing](../engine/drawing/src/belt/steel.rs).

At such a junction, a part that also declares a hidden `guardMitres` numberList (`[x, c, side ±1]` rows) is told
how to cut each guard end that meets the other conveyor's guard: at outward distance `d` from the guard's inner
face, the end at plan-local `x` sits `c·d` further back. Both guards cut on one shared plane, so the corner
closes like a picture frame. It is visual only (colliders keep square ends; cargo meets only the inner faces),
and rows arrive on opening ends and extents ends alike. Its twin `railCuts` (same rows, mover ends only) fits the
frame rails: since the host's frame never opens, a mover's rail is cut to stop against it (the wall on the host
frame's outer face, the top flange a flange width further out), with `c` the slope of that face across the rail
(0 at a square T, where only the flange steps back). See the [spur guard and rail cuts](../engine/drawing/src/belt/junction.rs).
The host cuts rig guard and rail boxes itself.

**Facts the host fills in.** A part never sees the scene, so the host works out what its surroundings mean for it and
hands each fact to a `drawn` part as a numberList param of a fixed name. Your `geometry()` reads it, and the sim
builds the part's colliders from the same params, so the fact reaches collision as well as the mesh. Declaring the
param is how a part takes the fact. Leave one out and the part still loads, but that fact never reaches it: a
diverter's arms run into a solid guard, or a sensor beam passes through one. `npm run check-part` warns about each
fact your part's own declarations say it needs and it doesn't take
([src/core/parts/hostFacts.ts](../src/core/parts/hostFacts.ts)). Every row is arity 3, and every param but
`guardOpenings` is `hidden: true`, since the host overwrites it.

| Param | Rows | What the host puts there | Taken by |
|---|---|---|---|
| `guardOpenings` | `[start, end, side ±1/0]` | a belt's openings, in arc length: authored ones and those a neighbour's end or a diverter makes | a belt with guards |
| `guardGaps` | `[x0, x1, side ±1]` | where it opens a straight or spur bed's guards (a diverter mounted on one), in local X | a straight or spur with guards |
| `guardHoles` | `[x, y, side ±1]` | where a sensor beam crosses a guard (a curve's `x` is its arc angle) | any conveyor with guards |
| `guardExtents` | `[side ±1, backX, frontX]` | where rails and guards stop at a side merge: the host's wall plane | a straight, spur or belt |
| `guardMitres` | `[x, c, side ±1]` | how a guard end at a junction is cut | a conveyor whose guards meet another's |
| `railCuts` | `[x, c, side ±1]` | how a rail end is cut to stop against the host's frame | a straight, spur or belt with rails |
| `legRests` | `[x0, x1, dy]` | per-leg footing over a platform crossing under the part | a legged part |

**Guard height.** The host builds a belt's and a curve's guard colliders, places a sensor beam's hole and puts the
opening handles at the height of the part's `guardHeight` number param, in metres above the conveying surface
([src/core/guards/guardHeight.ts](../src/core/guards/guardHeight.ts)). A part that draws guards of a height the
user can set declares the param under that name and draws to it. See the
[guard sections and sensor panels](../engine/drawing/src/belt/steel.rs).
A part without the param has the 0.15 m guard. A hole's `y` arrives already pulled under
the top return of a guard that tall, and a beam above the guard cuts nothing. A photo eye's housing stands 0.145 m
above the surface, so a lower guard leaves its top return off at each hole panel (`GUARD_EYE_CLEAR`).

A spur takes end joins only (it is itself the merge), so no conveyor end opens its guards. Only a device mounted on
one does, through `guardGaps`. Build each solid run of a gapped guard as its own `collision: 'box'` part, so the
collider stops at the gap as the mesh does. Both spurs share this [guard drawing](../engine/drawing/src/belt/junction.rs).
A `rig` part takes none of these params: the host cuts its
guard and rail links itself.

## Behavior: the `ctx` surface

For a JavaScript callback, declare `params` and either `step(ctx)` or
[`react(ctx)`](#react-a-part-that-only-answers-its-inputs). A part can also
use [components](#components). Optional `definePart` fields include the following.

- `joints`, `grippers`, `lamps`, `servos`: typed name lists for `ctx.joints` / `ctx.grips` / `ctx.lamps` /
  `ctx.servos`;
- `interactive: true`: pilot-mode Use → `ctx.used()` (and `useParam`, below);
- `unit`: makes the part a unit load (see Product state in the table);
- optional `init(ctx)` / `dispose(ctx)`.

State a behavior keeps between ticks lives in variables at the top of the script (`let count = 0`), outside
`definePart`. They belong to one placed part: each instance runs the script's top level afresh, so two placed parts
never share one. There is no `ctx.state`.

### The `ctx` members

| Group | API |
|---|---|
| Time + pose | `dt`, `simTime`, `position`, `forward`, `heading()` |
| Motion math (pure) | `approach`, `approachAngle`, `approachVec`, `angleDelta`, `clamp`, `steer` |
| Conveying | `setSurfaceVelocity(v)`, `setArcSurfaceVelocity({ center, omega })`, `setSurfaceSpeed(s \| [s…])` (along each `conveys` link's own +X, re-read every tick for hinged beds; an array runs each deck at its own speed; decks laid end to end along a curve carry cargo round it as a curved conveyor does), `setDeckDrive(link, { speed } \| { velocity } \| { arc: { center, omega } })` (one deck's own drive; it outranks the part-wide calls, whose order is arc, then speed, then velocity), `conveyorRunning(id)` (is the conveyor a `partRef` param names running?) |
| Articulation | `joints.name = rad\|m` (`setJoint(name, v)` for a computed name like `'h' + i`, which the typed bag refuses), `measured.joints` feedback, `setSubPose` (with an index, one copy of a posable array), `arrayCount(link)` |
| Servos | `servos.name` (a joint the manifest marks `servo`; `servo(name)` for a computed name): `power(on)`, `moveAbsolute(pos, { velocity, accel?, decel?, direction? })`, `moveRelative`, `moveVelocity(v)`, `follow(setpoint)`, `halt`, `stop` / `releaseStop`, `reset`, `home`; reads `position`, `velocity`, `state`, `inPosition`, `error`, `done(id)` / `aborted(id)`. See [Servos](#servos-let-the-host-run-the-motion) |
| Grippers | `grips.name = bool` (`setGrip(name, on)` for a computed name), `measured.grips` (true = actually carrying). If something takes the load out of a closed gripper (the walking pilot, a drag), it drops its whole load, reads false, and stays open until you command it false again |
| Mobility | `drive(forward, turn)` moves the live root; steer closed-loop off `position` / `forward` |
| Sensing | `sense(beam, index?)` → `{ hit, distance, color, marks? }` (hits cargo and the walking pilot, whose `color` is a mid grey that reads as no colour), `zone(name, filter?)` → cargo count (never the pilot or a box it carries; `{ part }` counts one product, `{ kind }` one kind; `{ part: 'oip.unit-load' }` counts each load once, where its pallet is), `zoneAge(name, filter?)` → that cargo's summed age (s), `weight(link)` → kg on a `loadCell` link, `contact(link)` → loose cargo touching any face of that link |
| Cargo | `spawn({ part, params, color, mass, offset, base, yaw, marks })` makes a product: the cargo part `part` names, as if placed, with `params` over its own, `yaw` how far it is turned about the vertical from the part's heading (radians) and `marks` the facts it starts with (a label's code, a destination) ([spawner](../examples/parts/box-spawner/behavior.oips)). The point (the part's pose + `offset`) is where the item's own origin goes: a cargo part's centre. With `base: true` it is where the item's underside stands instead, whatever the product, so one point serves boxes, totes, pallets and loads of any height. A unit load spawns as the load it stacks itself, its pallet's underside at the point (`spawn({ part: 'oip.unit-load', params: { courses: 3, wrapped: true } })`); its `mass` param is the whole load's. The other form, `spawn({ kind, size, ... })` (`kind` `'box'`, the default, `'pallet'` or `'tote'`), makes a bare body. At most 8 a tick, the rest dropped. `despawn(zone)`. See cargo conservation below |
| Product state | See below |
| Lamps | `lamps.name = bool` (`setEmissive(name, on)` for a computed name) |
| PLC tags | `readTag` (BOOL) / `readNumber` (INT/REAL), `writeTag` (a boolean or a number; `writeNumber` takes only a number), `readText` / `writeText` (a `STRING` tag), `rising` / `falling` edges |
| Ownership | `tagDriven(name)`: is the tag an attached program's output (a controller owns it)? |
| Interaction | `used()`: one-tick pulse on pilot Use |
| Reactive parts | `again()`: in `react`, call me on the next tick too |
| Joint motion | `moveJoint(name, target, maxDelta, { initial?, scale? })` for a declared non-servo joint (see `react` below) |
| Speed ramp | `rampSpeed(target, ratedSpeed, accelTime, decelTime, initial?)` returns the drive speed for this tick |
| Encoder | `countTravel({ speed, encoderTag?, pulseTag?, pulseEvery? })`: the host counts a surface's travel on every tick until the next call (see `react` below) |
| Readouts | `report(param, value)`: a param's effective value (the Inspector's live readout; see `setpointFor`); `display(name, value)`: a live caption for a `label` link's `textFrom` |
| Randomness | `rng()`: deterministic, seeded from the instance's params (identical params = identical stream; add a `seed` param to decorrelate) |

**Cargo is conserved.** A source spawns it and a sink despawns it (every despawned item counts as having left
the line). A machine that stores cargo and gives it back holds the real items with grippers, one per storage
position, and never despawns them to spawn stand-ins ([pallet-dispenser](../examples/parts/pallet-dispenser/)).

**Product state** acts on the cargo in a zone, applied after the tick. `mark` acts on every cargo body the zone
holds: by its centre, or by any of it in a zone declared `counts: 'overlap'`. `dress` and `join` act on "the load":
the lowest pallet in the zone and everything resting on it inside its footprint. With no pallet the lowest body is
the anchor, and a body with nothing on it is a load of one that `dress` fits by its own box. A bare pallet is not a
load.

A sensing field that must answer from a body's leading edge to its trailing edge (a metal detector's head, a code
reader) is a zone with `counts: 'overlap'`, read with `marked(zone, key)`. A zone that counts by centre answers half
a body late and lets go half a body early.

- `mark(zone, key, value)` leaves a fact on each of them (`scanned`, `wrapped`), read back by `marked(zone, key)` (a
  count) and by a beam hit's `marks`.
- `markHit(beam, key, value)` leaves the fact on the one body a beam hit this tick instead: the case a labeller's pad
  touched, the item a coder printed on. Put a short beam on the pad's face and only the case against it is marked.
- `dress(zone, { id, material, opacity?, upTo?, web? })` fits a see-through sleeve round the load in one of your
  package's materials (film, straps). `upTo` clips it at a height above your origin, and it only grows;
  `web: { link, offset, height }` draws the sheet paying out from a roll on that link.
- `join(zone)` makes the load one unit load: a single rigid body, every piece still drawn, counted and sensed
  where it stands; a gripper closing on any piece lifts the whole unit. A load built on a pallet in the line (an
  empty pallet, then cases put on it) counts from then on as the unit load that stacks on that pallet, as a spawned
  one does: on an `oip.pallet`, a sink's `countOnly: oip.unit-load` counts it once.
- `become(zone, part)` turns each item in the zone into another product where it stands: a labeller makes a jar a
  labelled jar, a sealer a tray a bagged tray. It stays the same item, moving as it was, with its marks and its age,
  and is not counted as finished, so a line's cycle time covers the whole trip. Give the two products the same size
  where they meet the machine, since the new one stands with its centre where the old one's was. Use it instead of
  `despawn` and `spawn`, which count the item as finished and start a new one. Many items into one (jars into a
  tray) is an assembly, below.
- **Product attributes**: a param flagged `attribute: true` on a cargo part (or a unit load) is authored and saved
  like any param, starts the run as that mark, is type-checked when a machine marks it, and reads out live in
  the Inspector.
- **Assemblies**: a cargo part whose manifest declares `assembly: { slots }` is the base of a product. A loose piece
  of a slot's part that reaches the slot snaps exactly into it and rides with the base as one body, and the base's
  marks say which slots are filled. A slot with `hold: true` is a fixture's: what it holds can be lifted out again
  with everything assembled on it. `becomes` swaps a finished product for one body
  ([cargo-bodies.md](cargo-bodies.md#assemblies)).
- **Unit loads**: `definePart({ unit: { joinWhen?, dress?, pieces? } })` makes the part a unit-load product type. Its scene
  children are the load (nothing inferred), it selects as one, and it starts a run joined and dressed as its
  params say ([unit-load](../examples/parts/unit-load/)). With nothing filed under it, a unit load with a
  `courses` param above 0 stacks the standard load itself (a 48 x 40 in pallet under courses of the
  0.6 x 0.4 x 0.4 case layer) as real cargo. `pieces: { pallet, case }` names, by package id, the pallet and case
  it stacks, and a project that places the load copies them in too. Left out, they are `oip.pallet` and `oip.box`. A `size` param holding one of the pallet part's sizes puts it on that
  pallet, with the layer that fits the footprint. That is also what `ctx.spawn` makes of one, so a spawner set to a unit
  load feeds a line loaded pallets, wrapped or not as its settings say.

### Components

Declare reactive behavior in a `components` list in place of `init`, `step` and
`react`. Geometry and parameter definitions work as usual. A part can combine
beam readings (SDK level 44), indicators and two-position actuators (level 45),
conveyor drives and encoders (level 46), and gates, transfers, color sensors
and light curtains (level 47).
SDK level 62 adds `{ kind: 'loadCell', link: 'deck', tagParam: 'raw' }`.
Declare `raw` as a REAL output and set `loadCell: true` on the solid box named
`deck`. The [weighing rules](#weighing-a-load) also apply to JavaScript parts.
The engine validates and binds them at load time. A part wakes when an input
changes and keeps running while any of its actuators is moving.

For example, on a rig with a prismatic joint named `lift` and a lamp named
`green`, the same PLC bit can command motion and light the indicator.

```js
definePart({
  joints: ['lift'],
  lamps: ['green'],
  params: {
    raise: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Raise' },
  },
  components: [
    { kind: 'jointActuator', joint: 'lift', tagParam: 'raise', travelSeconds: 0.25, stroke: 0.12 },
    { kind: 'indicator', lamp: 'green', tagParam: 'raise' },
  ],
})
```

The indicator follows the input bit. The joint starts at its commanded position,
then travels between zero and `stroke` in `travelSeconds` at constant speed.
Reversing midway starts from the current position. Each joint accepts one actuator.
Use metres for a prismatic joint and radians for a revolute joint. To compute
the stroke from parameters, pass `{ endParam, startParam, startOffset }`. The
engine subtracts the starting value plus its offset from the end value. Both
starting fields are optional and default to zero.

An actuator's optional `activeParam` names a Boolean hand setting. On an
interactive part, Use flips that setting. A controller driving the tag takes
precedence. When it releases the tag, the actuator holds the last command.
See [Blade Stop](../examples/parts/blade-stop/behavior.oips) for a working example.

In SDK level 53, `positionTagParam` optionally names a REAL output tag parameter.
It reports the signed displacement in metres or radians after the actuator moves,
just like [OIP Script's `position`](#physical-devices). The value holds while the actuator rests.

#### Logic with memory, edges and timers

SDK level 51 adds `logic`. For example, a station starts a cycle on a rising
request, stays busy for half a simulation second and counts accepted requests.
The request can stay high without starting another cycle.

```js
definePart({
  params: {
    request: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Request' },
    busy: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Busy' },
    count: { type: 'tag', dir: 'out', stType: 'DINT', default: 'Count' },
    duration: { type: 'number', default: 0.5 },
  },
  components: [{
    kind: 'logic', name: 'cycle',
    state: { accepted: 0 },
    edges: { start: { on: 'rising', when: ['input', 'request'] } },
    timers: { dwell: { seconds: ['param', 'duration'], when: ['in', 'working'] } },
    machine: {
      initial: 'ready',
      states: {
        ready: [{ when: ['edge', 'start'], to: 'working' }],
        working: [{ when: ['timer', 'dwell'], to: 'ready' }],
      },
    },
    next: {
      accepted: ['if', ['and', ['in', 'ready'], ['edge', 'start']],
        ['+', ['state', 'accepted'], 1], ['state', 'accepted']],
    },
    outputs: { busy: ['in', 'working'], count: ['state', 'accepted'] },
  }],
})
```

Run [component checkpoints](#component-checkpoints) with `Request` high for
one step. Expect `tags.Busy` to be true and `tags.Count` to be 1. At 60 Hz the
next 30 steps finish the cycle. A low step followed by a high step starts
cycle 2.

The expressions are data. Each operator comes first in its array. The checker
resolves references, verifies operand types and checks tag directions before
the part runs.

| Expression | Result |
| --- | --- |
| `true`, `false`, a finite number | A literal. A local's initial value declares its type. |
| `['param', key]` | A boolean or number parameter. |
| `['input', key]`, `['driven', key]` | A driven input's value, or whether a controller drives it. An undriven input reads false or zero. |
| `['previous', key]` | The preceding step's value of a named output on this part. |
| `['state', name]`, `['in', name]` | The value of a local, or a boolean test of the current machine state. |
| `['edge', name]`, `['timer', name]` | A one-step pulse or a timer's done bit. |
| `['not', a]`, `['and', a, b]`, `['or', a, b]` | Boolean operations. |
| `['+', a, b]` and `-`, `*`, `/` | Number arithmetic. A nonfinite result, including division by zero, gives zero. |
| `['<', a, b]` and `<=`, `>`, `>=` | Number comparisons. Use `==` or `!=` for two values of the same type. |
| `['if', condition, yes, no]` | One of two values of the same type, selected by a boolean. |

On each step the part samples edges, then timers, in declaration order.
An edge starts with a previous value of false. Choose `rising` or `falling`.
A timer adds one step of simulation time while its condition holds, saturates
at the given positive number of seconds and resets on false. Its duration can
be a literal or a number parameter. Conditions can refer to earlier samples.

All `next` expressions and transition conditions see the same prior locals and
machine state. The first true transition out of that state wins. At most one
transition runs per step, even in a cycle. Locals omitted from `next` hold their
values. Outputs read the updated locals and machine state. The engine sleeps
when inputs and memory are stable, pulses have cleared and no timer is counting.

Give each logic component a unique name and at least one output. Use BOOL for
booleans and INT, DINT or REAL for numbers. Each component can use up to 64 machine
states. Inputs, outputs, stored fields (locals, edges, timers and the current
machine state combined), registers and instructions each have a limit of 1,048,576.
During a compatible live edit the engine matches components by name, locals by
name and type, edges by name and direction, and timers by name. The active
machine state survives a reorder by name. New or incompatible fields start at
their declared defaults.

#### Arrays in logic components

SDK level 61 lets a single rule update a whole array. This sorter latches a
zone when its photoeye sees a case and the PLC selects that lane. The latch
holds when the PLC selects another lane. A clear eye, a blocked zone or a
global reset clears it.

```js
const zones = 256
definePart({
  params: {
    eyes: { type: 'tag', dir: 'in', stType: 'BOOL', length: zones, default: 'Eye' },
    block: { type: 'tag', dir: 'in', stType: 'BOOL', length: zones, default: 'Block' },
    reset: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Reset' },
    lane: { type: 'tag', dir: 'in', stType: 'DINT', default: 'Lane' },
    divert: { type: 'tag', dir: 'out', stType: 'BOOL', length: zones, default: 'Divert' },
  },
  components: [{
    kind: 'logic', name: 'sorter',
    state: { latched: { length: zones, initial: false } },
    next: {
      latched: ['each', ['and',
        ['not', ['or', ['input', 'reset'], ['input', 'block', ['index']]]],
        ['and', ['input', 'eyes', ['index']],
          ['or', ['state', 'latched', ['index']], ['==', ['input', 'lane'], ['index']]]]]],
    },
    outputs: { divert: ['each', ['state', 'latched', ['index']]] },
  }],
})
```

The Inspector edits one base name per tag array. The PLC sees `Eye[0]` through
`Eye[255]`, and likewise for `Block` and `Divert`. Set `length` to a positive
integer up to 1,048,576. Each element counts toward the component's storage
and I/O limits. For array state, `initial` supplies one boolean or number for
every element.

Use one of these assignments for an array in `next` or `outputs`.

- `['each', expression]` runs the expression for every element of the target.
  Only the expression inside `each` can use `['index']`, the zero-based position.
  All `next` expressions read the preceding state. Outputs read the updated state.
- `['setAt', index, value]` writes a single element. For example,
  `['setAt', ['input', 'lane'], true]` sets the selected lane. Other state
  elements hold their values. Other output elements are false or zero.

To read an array, supply a numeric index as the third argument to `input`,
`driven`, `previous` or `state`. For example, `['input', 'eyes', ['input', 'lane']]`
reads the selected eye. A fractional or out-of-range index reads false or zero
and writes nothing. Physical components still take scalar tags.

In a TypeScript generator, use `LogicExpression<string, true>` for an expression
that contains `['index']` and `LogicAssignment` for the full assignment.

#### Cylinders, grippers and cargo

SDK level 48 lets a cylinder control several components on the same part.
Declare the cylinder first. A gripper, indicator or spawner can name its joint
in `whenExtended`. The condition becomes true on the step that reaches full
extension and false on the first step back. Without it, each works independently.

```js
components: [
  { kind: 'cylinder', joint: 'slide', tagParam: 'move', strokeParam: 'stroke',
    extendTimeParam: 'outSeconds', retractTimeParam: 'backSeconds' },
  { kind: 'gripper', gripper: 'hand', tagParam: 'close', lamp: 'holdingCommand',
    whenExtended: 'slide' },
  { kind: 'indicator', lamp: 'ready', tagParam: 'enabled', whenExtended: 'slide' },
]
```

Declare the joint in `joints`, the grip link in `grippers` and the lamps in
`lamps`. The three command parameters above name BOOL inputs. The grip lamp
shows the close command even if the hand is empty. The cylinder starts at
zero and moves at constant speed. Give it a positive stroke and positive
travel times in seconds. The return time defaults to the extension time.
`activeParam` enables the same hand control as a joint actuator. Optional
`homeLamp` and `awayLamp` show whether the cylinder is at home or away,
including during travel. See the [diverter](../examples/parts/diverter/behavior.oips).

```js
components: [
  { kind: 'spawner', productParam: 'product', intervalParam: 'seconds',
    offset: [0, 0.5, 0], runTagParam: 'run', countTagParam: 'made' },
]
```

A spawner requests the product named by a string parameter at a local offset
in metres. It requests one immediately on enable, then one per interval
(positive seconds, at most one per step). Disabling resets the timer.
An empty product disables it. A blank or omitted BOOL run tag permits it.
The `spawned` display and optional INT count tag count requests.

A [despawner](../examples/parts/despawner/behavior.oips) removes all cargo in
its named rig `zone` unless its optional BOOL `blockTagParam` is true.
`countOnlyParam` names a product string that filters the statistics alone.
The `count`, `rate` and `cycle` displays give total items, items per minute
since simulation start and mean age at removal in seconds. The corresponding
optional outputs are `countTagParam` (INT), `rateTagParam` and `cycleTagParam`
(REAL). A part can have one spawner and one despawner.

#### Gates, transfers and optical sensors

SDK level 47 adds four components. Parameter fields name entries in `params`.
Declare the named joints and lamps on the part and supply the corresponding
links in its rig. These examples come from the shipped parts.

```js
components: [
  { kind: 'gate', joint: 'swing', tagParam: 'tag', activeParam: 'open',
    angleParam: 'openAngle', speedParam: 'openSpeed', normallyClosedParam: 'normallyClosed' },
],

components: [
  { kind: 'transfer', joint: 'lift', tagParam: 'popupTag', activeParam: 'raised', stroke: 0.095,
    timeParam: 'raiseTime', speedParam: 'speed', setpointTagParam: 'speedTag',
    fpm: { enabledParam: 'fpmUnits', speedParam: 'speedFpm', setpointTagParam: 'speedFpmTag' } },
],

components: [
  { kind: 'color', beam: 'lens', rangeParam: 'maxRange', tagParam: 'colorTag',
    colorsParam: 'colors', toleranceParam: 'tolerance', lamp: 'led' },
],

components: [
  { kind: 'curtain', beam: 'beams', rangeParam: 'width', tagParam: 'tag',
    mutingTagParam: 'mutingLampTag', clearLamp: 'ossd', stopLamp: 'stop', mutingLamp: 'muting' },
],
```

- [Gate](../examples/parts/safety-gate/behavior.oips) starts at zero and moves to
  the opening angle in degrees at the given degrees per second. Its BOOL output
  follows the commanded state, inverted when normally closed. A controller
  driving that signal overrides the hand setting until it releases the signal.
- [Transfer](../examples/parts/chain-transfer/behavior.oips) lifts through `stroke`
  metres in the specified seconds (minimum 0.01). The BOOL input switches the
  surface from forward to sideways immediately. It retains the last command
  on release. A part can have one transfer or one surface drive. The optional
  FPM settings select the alternate speed and REAL setpoint.
- [Color](../examples/parts/color-sensor/behavior.oips) takes a color list and a
  tolerance in RGB steps from 0 to 255. The INT output is the closest palette
  index starting at one, with ties going to the earlier entry. Zero means
  clear or unmatched. The lamp indicates any hit in range.
- [Curtain](../examples/parts/light-curtain/behavior.oips) reports clear on its
  BOOL output when no ray is blocked in range. The clear and stop lamps follow
  that output, including a controller override. The muting input only lights
  its own lamp.

#### Drives and encoders

Give the part a conveying deck, for example a box link with `conveys: true`.
This belt starts at 0.6 m/s. Its odometer counts signed travel in metres. The
pulse output turns on for one tick per 0.05 m of travel in either direction.

```js
definePart({
  params: {
    rate: { type: 'number', default: 0.6 },
    run: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
    distance: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Distance' },
    pulse: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Pulse' },
    pitch: { type: 'number', default: 0.05 },
  },
  components: [
    { kind: 'surfaceDrive', speedParam: 'rate', runTagParam: 'run' },
    { kind: 'encoder', distanceTagParam: 'distance', pulseTagParam: 'pulse', pitchParam: 'pitch' },
  ],
})
```

One drive commands the part's conveying surface. An optional encoder follows
the drive. Either encoder output may be omitted. Pulses require `pitchParam`
in metres or `pitchUnit: 'in'` for inches. The host counts through sleeping ticks.

- A bound REAL `setpointTagParam` replaces the authored speed. A BOOL
  `runTagParam` gates it while a controller owns that tag. A controlled drive
  starts from rest. The part reports its effective speed to the Inspector.
- `accelTimeParam` and `decelTimeParam` give seconds between rest and rated
  speed. Both default to zero. `ratedSpeedParam` defaults to the magnitude of
  the authored speed. `runningTagParam` reports movement and `velocityTagParam`
  reports 30 at rated speed. An optional Boolean `reverseParam` flips the result.
- The default surface is linear. A `roller` surface takes `skewParam` in degrees.
  An `arc` takes `innerRadiusParam` and `widthParam` in metres. It turns about
  the part origin and counts travel at the centreline.
- See [the shared conveyor declarations](../examples/parts/belt-conveyor/behavior.oips)
  for a complete example with switchable feet-per-minute settings.

#### Beam components

For a rig with a beam link named `front`, this example reports both presence and
distance from the same cast.

```js
definePart({
  params: {
    limit: { type: 'number', default: 2 },
    seen: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' },
    metres: { type: 'tag', dir: 'out', stType: 'REAL', default: '' },
  },
  components: [
    { kind: 'presence', beam: 'front', rangeParam: 'limit', tagParam: 'seen' },
    { kind: 'distance', beam: 'front', rangeParam: 'limit', tagParam: 'metres' },
  ],
})
```

Set the beam's `rangeParam` to `limit` in the rig as well. A component can ignore
hits beyond its limit, but it cannot extend the cast. An empty tag name disables
the write. Readings run in list order. The last write to a tag or lamp wins.

- `distance` writes metres, or the limit on a clear beam.
- `presence` writes a Boolean. An optional `markParam` names a string parameter
  that selects a required truthy cargo mark. An empty mark accepts any target.
  A Boolean `normallyClosedParam` inverts the output. When a controller drives
  the presence tag, the part reads it for the lamp and skips the write.
- Either reading accepts a `lamp` from the part's `lamps` list. It shows an
  in-range detection before inversion.

### `react`: a part that only answers its inputs

`step(ctx)` runs on every tick. A photo-eye, a lamp or a stop has nothing to do on most of them: it reads a beam or
a tag and writes the same answer as the tick before. Write such a part with `react(ctx)` in place of `step(ctx)`.
A part has one or the other.

The host calls `react`:

- on the part's first tick;
- on a tick where something it hands the part differs from the last call: a tag the part read, whether a tag is driven
  (`tagDriven`), a beam or zone reading, a click (`used()`), a measured joint, a gripper's measured hold, the
  part's own pose, or a conveyor's speed if the part read one;
- on the tick after a call that asked for one with `ctx.again()`.

On every other tick it is not called, and what it last commanded stands: the tags it wrote, surface speeds, joints,
lamps and displays. A request made once (a spawn, a despawn, a mark, a dispense) is made on the tick of the call
and not repeated.

The host tracks tag reads on each call. For example, if a selector chooses between two speed tags,
the part wakes when the selector or the selected speed changes. A change to the other speed can
leave it waiting. When a branch starts reading an edge, it compares against the preceding tick,
even if the part waited through that tick.

```js
definePart({
  params: { tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' } },
  react(ctx) {
    const present = ctx.sense('lens').hit
    ctx.lamps.led = present
    if (ctx.params.tag) ctx.writeTag(ctx.params.tag, present)
  },
})
```

Two rules:

- **While the part is timing or moving something of its own, it calls `ctx.again()` on every call.** A drive
  ramping to speed, a rack rising: each needs the next tick, so it asks. `ctx.dt` is one tick's length, as in
  `step`. A part that forgets to ask stops moving, in the editor and in every test, which is easy to see.
- **A call does not mean something changed.** The host may call `react` on a tick where nothing the part reads is
  different (another part's tag changed the table it shares), so do not count calls as events. Detect an event the
  usual way, with `ctx.rising` / `ctx.falling` or by keeping the last value.

**Use `ctx.clock()` for elapsed time across skipped calls** (SDK level 49).
The first read starts a clock at `ctx.dt` seconds. It adds `ctx.dt` once per simulation step,
even while the part waits. Multiple reads in a step return the same value. Each part has
one clock. Supply the same positive period on every read to wrap at that period.
For example, `ctx.clock(1) < 0.5` is true for the first half of each second.
The clock alone never wakes the part.

**Use `ctx.wakeAt(seconds)` for a deadline** (SDK level 50). Read the clock first.
The example below runs on the first step and at each half-second transition.

```js
react(ctx) {
  const phase = ctx.clock(1)
  ctx.lamps.low = phase < 0.5
  ctx.wakeAt(phase < 0.5 ? 0.5 : 1)
}
```

The target is a reading of that clock, in seconds. It must be finite, nonnegative and
at most the period if the clock wraps. A target equal to the period wakes the part
on the step that wraps. A target already reached requests the next step. The earliest
request in one call wins. An input change can wake the part sooner. Every call clears
the previous request, so request the deadline again if it still matters.
The [flex conveyor](../examples/parts/flex-conveyor/behavior.oips) waits for its release
time only while a case is ready to leave.

A part that reads only `ctx.zone(name)` can wait while cargo ages in the zone. Reading
`ctx.zoneAge`, `ctx.marked` or a filtered count also subscribes to zone details. The host
calls the part each tick while those details include product or mark tables.
A load cell or a servo keeps a part running every tick. A part with a magazine is called on every tick while an item
is moving or a request waits, and once more whenever the magazine's state changes, so the tags it writes from
`ctx.magazine` stay current.

**A constant-speed actuator can use `ctx.moveJoint`.** Declare the joint in the rig and in the part's
`joints` list. Call the method each time the part runs. For example, a lift travelling at 0.3 m/s
starts at zero and reverses from its current position whenever the input changes.

```js
react(ctx) {
  const target = ctx.readTag(ctx.params.raiseTag) ? 0.1 : 0
  ctx.moveJoint('lift', target, 0.3 * ctx.dt, { initial: 0 })
}
```

The host stores the position and requests the next tick while the joint makes progress.
The first call starts at the target unless you supply `initial`. Each tick moves by at most the
absolute value of `maxDelta`. Repeated calls for the same joint start from the same position that
tick, and the last command wins. A zero step holds position. Omitting a call retains the stored
position for a later move. The optional `scale` multiplies the output only, so you can move from
0 to 1 and scale the result to the physical stroke. Use a servo for acceleration and braking.

**A conveyor can use one speed ramp per part.** Call `ctx.rampSpeed` from `react` or `step` with
signed target speed and positive rated speed in m/s. The next two arguments give the time in
seconds from rest to rated speed and back. Zero seconds makes that change instantaneous.

```js
const target = ctx.readTag(ctx.params.runTag) ? ctx.params.speed : 0
const v = ctx.rampSpeed(target, 2, 0.5, 0.25)
ctx.setSurfaceVelocity({ x: ctx.forward.x * v, y: 0, z: ctx.forward.z * v })
```

The example accelerates at 4 m/s^2 and brakes at 8 m/s^2. A reversal brakes to zero before
accelerating in the other direction. The first call starts from rest unless you supply a fifth
argument, the initial speed. For an already running belt pass the target as its initial speed.
Repeated calls start from the same speed within a tick. Keep calling from `react` while the speed
changes. The host requests those ticks automatically. Use the returned speed for motion,
feedback and travel so they agree throughout the ramp.

**An encoder does not need the next tick.** A conveyor's encoder follows from its speed, so the part gives the host
the speed and the host counts:

```js
ctx.countTravel({ speed: v, encoderTag: ctx.params.encoderTag, pulseTag: ctx.params.pulseTag, pulseEvery: 0.0254 })
```

`speed` is in m/s. `encoderTag` takes the odometer in metres, which counts back while the speed is negative.
`pulseTag` is true for the one tick on which another `pulseEvery` metres (one inch if left out) have been
travelled, in either direction. The host adds the travel on the tick of the call and on every tick after it, at
that speed, until the part is called again. So a conveyor at a steady speed waits like any other reactive part, and
its encoder goes on counting. Call it on every call while the count should run, with the speed as it is now: a
call that leaves it out stops the count, and the two tags are then no longer written. The count carries on from
where it stood whatever the speed becomes, and a part called on every tick gets the same count as one that waits
([the belt drive](../examples/parts/belt-conveyor/behavior.oips)).

A line of several hundred parts then costs what its busy parts cost. Measured on a 420-part sorter line, writing
the photo-eyes, chutes and sorter sections as reactive parts left out 77% of the part calls and took the step from
7.8 to 5.8 ms, with every value the parts and the PLC exchanged unchanged.

### Array tags in JavaScript callbacks

In SDK level 60, add `length` to a tag parameter to declare a zero-based array.
The Inspector edits the base name. A callback addresses each element with the
same spelling as the PLC. For declarative logic, see
[arrays in logic components](#arrays-in-logic-components).

```js
definePart({
  params: {
    eyes: { type: 'tag', dir: 'in', stType: 'BOOL', length: 32, default: 'Eye' },
    lamps: { type: 'tag', dir: 'out', stType: 'BOOL', length: 32, default: 'Lamp' },
  },
  react(ctx) {
    for (let i = 0; i < 32; i++) {
      const suffix = '[' + i + ']'
      ctx.writeTag(ctx.params.lamps + suffix, ctx.readTag(ctx.params.eyes + suffix))
    }
  },
})
```

### A sensor on a watched PLC: show the PLC's value

A controller set to Watch only ([live-share.md](./live-share.md#watch-only)) reads the tags parts write from the real
PLC instead of writing them, so such a tag is driven too. A sensor or switch that shows its state (an LED, a pressed
cap, a swung gate) should then show what the real one reports, not what the simulator senses:

```js
const tag = ctx.params.tag
if (tag && ctx.tagDriven(tag)) ctx.lamps.led = ctx.readTag(tag) !== !!ctx.params.normallyClosed // the real eye
else ctx.lamps.led = present // what the beam sees
```

The first-party photo eye, push button, light curtain and safety gate do this.

### Auto vs hand: gate on `tagDriven`, not on the tag name

A device that is both PLC-commanded and hand-operated (a diverter, a blade stop) follows plant-floor
semantics: the tag is in control only while a controller drives it, meaning the tag is a declared output of the
attached, scanning program. The rest of the time (sim stopped, no program, tag not an output) the operator
controls it:

```js
if (ctx.used()) manual = !manual          // hand toggle (pilot E / editor C)
if (ctx.tagDriven(ctx.params.tag))        // auto wins while a program owns the tag…
  manual = ctx.readTag(ctx.params.tag)    // …by overwriting the latch (bumpless release)
const want = manual
```

Overwriting the latch gives bumpless transfer: a hand press while owned is undone the same tick, and when
ownership releases (program detach) the device holds its last commanded state instead of jumping to a stale
hand latch.

Mark the tag your auto gate reads with **`autoWhenDriven: true`**:

```js
tag: { type: 'tag', dir: 'in', stType: 'BOOL', autoWhenDriven: true, default: '', label: 'Extend tag (true extends the pusher)', group: 'Comms' }
```

That tells the host the tag commands the device. For a part with an `autoWhenDriven` tag, while a program
drives it the pilot crosshair prompt reads **"In auto - PLC controlled"** and a C press on the
selection flashes the same hint (the press is still delivered, so your gate still decides). Don't flag tags
the device only publishes (a button's press, a sensor's beam) or reads as an indicator (a button's `lampTag`):
a PLC driving those never takes the device out of hand control. Likewise a spawner whose hand Use is an
independent kill (AND-ed with the tag, not overridden by it) keeps the plain "Use" prompt.

Don't gate on the tag name alone (`tag ? readTag(tag) : manual`): that locks the device to an undriven tag,
ignoring hand presses and stuck at `false`, whenever no program is scanning. With the `tagDriven` gate, the
stopped-scene preview poses the device from hand presses and an attaching program still takes over instantly.

**The same applies to every boolean command tag**, not just hand-operable devices. A conveyor's or spawner's
`runTag`, or a machine's `enableTag`, gated on the tag name stops the part as soon as a tag is typed, until a program
attaches, while the Inspector shows a speed that does nothing. Gate it on `tagDriven` so the authored value applies
until a controller takes over (`!ctx.tagDriven(runTag) || ctx.readTag(runTag)`), and mark the param
**`onlyWhenDriven: true`**. That tells the wiring check the part runs on its own setting while nothing drives the
tag, so its warning says that instead of "stays at its zero value". `autoWhenDriven` implies it. Two kinds of tag are
not command tags and keep a plain truthiness check:

- Setpoints (`speedTag`, a REAL that replaces a param). It is read whenever it names a tag, so undriven it reads
  0 and the part sits still. Declare `setpointFor` (below) so the Inspector shows that.
- Publish-only and indicator tags (a button's press tag, a gate's state-out, a `lampTag`). A driven one must
  never flag the device as owned (`e2e/verify-tag-driven-auto.mjs` covers this).

### `useParam`: name the hand state

When the manual latch mirrors a boolean param (the gate's `open`, the blade stop's `active`), declare
`definePart({ interactive: true, useParam: 'open' })`. That names the param as the device's hand state: the state
a run starts from, set in the Inspector. While a program drives the command tag (`autoWhenDriven`), the Inspector
shows that checkbox as the program's live command, read-only and badged, and returns to the authored value on
release (which is accurate again, since release is bumpless).

It must name a `boolean` param your script adopts, and `step()` must `ctx.report` it with the state the device
is actually in (the param is only where it starts): the gate's `ctx.report('open', open)`, where `open` is the
authored value after any hand presses. Both are validated at package build; the report check looks for a literal
`report('open', …)` in your source.

**Use never writes the param.** Use operates a device in every mode, and none of it is an edit (nothing is saved
or undoable, and collab peers don't see it):

- While running, the press goes to `ctx.used()`. It belongs to the run, and Stop resets it.
- While stopped (C in the editor, or E while walking), the press goes to a live instance of your behavior,
  started from the params and stepped every frame. The device stays where a press leaves it (a gate opens and
  stays open; a second press closes it). The Inspector says it is being operated and offers Reset. Play starts
  from the params, and an edit to the part ends it. A spring-return device (a momentary button) comes back on
  its own.

Your script needs nothing extra: each case is `ctx.used()` delivered to your behavior.

### `useLinks`: a machine with several hand devices

A machine often carries more than one device a person works by hand: an E-stop on its panel, a guard door, a bin
lid. Name the links that are devices of their own, and each answers its own press:

```js
definePart({
  interactive: true,
  useLinks: { EStop: true, Gate: 'gateOpen' },
  params: { gateOpen: { type: 'boolean', default: false, label: 'Gate open' } },
  step(ctx) {
    if (ctx.used('EStop')) struck = !struck
    if (ctx.used('Gate')) open = !open
    ctx.report('gateOpen', open)
    // ...
  },
})
```

- A Use on one of these links (E on the link under the crosshair, C on the link under the pointer, a test's
  `uses` entry with its `link`) reads `ctx.used('<link>')` on that step, and `ctx.used()` as well.
- A Use anywhere else on the part reads only `ctx.used()`, so a part that declares no `useLinks` works as before.
- Each value names the device's hand state, a boolean param with `useParam`'s rules (the state a run starts from,
  reported by `step()`), or is `true` for a device with no state of its own, such as a momentary button.
- Each key must be a link of the rig. The device keeps working inside the part: an E-stop struck on the machine
  cuts the machine's own drives, as its safety circuit does, and reports its chain to the program.

### `setpointFor`: say which param an analog setpoint replaces

`speedTag` doesn't gate a conveyor; it substitutes for `speed`. Once it names a tag, the Inspector's `speed` field
would otherwise show a number nothing obeys. Name the param it replaces:

```js
speed:     { type: 'number', default: 1, min: -3, max: 3, step: 0.1, label: 'Speed', unit: 'm/s' },
speedTag:  { type: 'tag', dir: 'in', stType: 'REAL', setpointFor: 'speed', default: '', label: 'Speed tag (m/s)', group: 'Comms' },
```

While the setpoint is in force, that field shows the live commanded value, read-only, badged `plc`, with the
authored value in the hover; the editable field returns on Stop. The authored param is never written.

Rules:

- It must name a declared `'number'` param (validated at package build).
- The setpoint is in the same units as that param. A curved conveyor converts m/s to arc omega after the
  substitution, so its `speedTag` is still m/s.
- It requires a matching `ctx.report` (checked at package build). `report` supplies the number, straight from
  the expression your `step` acted on, in the param's own units:

```js
const s = running ? commanded : 0
ctx.report('speed', s)          // <- what the field shows while the tag owns it
ctx.setSurfaceVelocity({ x: ctx.forward.x * s, y: 0, z: ctx.forward.z * s })
```

`report` shows the effective value, so a `runTag` holding the belt at 0 reads 0 instead of the commanded 2.5, a
snap-reversed curve reads negative, and a ramp or clamp reads where it is.

Whether the tag owns the param follows `autoWhenDriven`, so declare it the way you gate:

| your `step` gate | declare | live field shows |
|---|---|---|
| `tag ? readNumber(tag) : param` | `setpointFor` | the tag value whenever the tag is bound (0 if nothing drives it, and the part reads 0 too) |
| `tagDriven(tag) ? readNumber(tag) : param` | `setpointFor` + `autoWhenDriven` | the tag value only while a program owns it; undriven it falls back to the authored param, like your script |

Boolean command params need nothing extra: `useParam` plus `autoWhenDriven` is enough. Covered by
`e2e/verify-inspector-live-setpoint.mjs`.

### The motion utilities (use these, don't hand-roll)

```js
// slew a turret/heading the short way across the ±π wrap (a plain approach takes the long way):
yaw = ctx.approachAngle(yaw, targetYaw, turnRate * ctx.dt)

// coordinated multi-joint move: all six joints arrive together (no per-axis finish jitter):
cur = ctx.approachVec(cur, POSES[target], speed * ctx.dt)

// mobile base: drive commands that close on a waypoint (turn in place when facing away,
// full speed when aligned, never overshoots). Arrival/choreography stays yours:
const s = ctx.steer({ x: wp[0], z: wp[1] }, { speed: 1.2, turnRate: 1.6 })
ctx.drive(s.forward, s.turn)
if (s.distance < 0.06) nextWaypoint()
```

Also `ctx.angleDelta(from, to)` (wrap-safe signed difference), `ctx.clamp(v, lo, hi)` and `ctx.heading()` (the
part's yaw). The world convention is `atan2(−forward.z, forward.x)`, and a positive turn is to the left,
matching `drive`.

### Servos: let the host run the motion

A joint a real machine drives with a servo motor (a gantry carriage, an indexing table, a lift) should be a
**servo**, not a joint you pose every tick. Mark it in the manifest:

```json
{ "name": "x", "link": "carriage", "type": "prismatic", "axis": [1, 0, 0], "min": -2, "max": 2,
  "servo": { "maxVelocity": 2, "maxAccel": 8 } }
```

and command it from the script. The host runs the profile (acceleration-limited, velocity-capped, never past the
joint's limits) and poses the joint every tick; a write to `ctx.joints.x` is ignored:

```js
definePart({
  params: {
    enableTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
    goTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
    targetTag: { type: 'tag', dir: 'in', stType: 'REAL', default: '' },
    actualTag: { type: 'tag', dir: 'out', stType: 'REAL', default: '' },
    inPositionTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' },
  },
  servos: ['x'],
  step(ctx) {
    const x = ctx.servos.x
    x.power(ctx.readTag(ctx.params.enableTag))         // a drive starts disabled, like a real one
    if (ctx.rising(ctx.params.goTag)) x.moveAbsolute(ctx.readNumber(ctx.params.targetTag), { velocity: 0.5 })
    ctx.writeNumber(ctx.params.actualTag, x.position)
    ctx.writeTag(ctx.params.inPositionTag, x.inPosition)
  },
})
```

- A servo follows the PLCopen axis state model that PLC motion blocks drive (Disabled, Standstill,
  DiscreteMotion, ContinuousMotion, Stopping, ErrorStop).
- A new command replaces the one before, blending from the current velocity. `done(id)` / `aborted(id)` say how
  a command ended. A command given `buffered: true` waits for the one ahead instead (`queued(id)` reads true
  until its turn), so you can hand a servo a sequence at once.
- Refused commands return a negative code (-1 not powered, -3 a stop is held; the full list is on `Servo` in the
  SDK).
- An `accel` or `decel` above the joint's `servo.maxAccel` / `maxDecel` is held to it, in a move and in `halt(decel)`
  / `stop(decel)` alike. A servo that must brake harder than it accelerates declares a higher `maxDecel`.
- Joint limits are software limits: a target past one is accepted, and the servo brakes to rest at or short of
  the limit at its `maxDecel` and goes to ErrorStop (`reset()` once still).
- Every move is a trapezoid (constant acceleration, cruise, constant deceleration); see
  [motion-control.md](motion-control.md).
- Units are the joint's own: metres, or radians for a revolute joint.
- A revolute servo with `"modulo": 6.283185307179586` turns without end (a rotary table, a spindle), its position
  wrapping; its `min` / `max` must cover 0 to the modulo. A joint that follows it by `mimic` turns with it at any
  ratio, through every turn, so a gear train needs one servo.

### Robots: let the host run the controller

An arm that picks and places (any number of joints) should be a **robot**: declare it, and the host runs the robot
controller for it, the one every robot part shares, so a fix to it reaches every robot in every project. Its
program is then data the Inspector edits and the line graph reads (where it picks and where it places), which a
script that moves the joints itself does not give. `check-part` notes a part whose script moves a gripper through
two or more joints and declares no robot.

```text
oip Loader {
  // speed, accel, waypoints, jobs, commandTag, indexTag, executeTag, doneTag and the other robot parameters
  controller robot {
    joints: ["base", "reach"],
    gripper: "tcp",
    gripJoint: { name: "finger", open: 0.03, closed: 0 }
  };
}
```

`joints` names the rig joints in waypoint column order, from 1 to 32. `jointSpeeds`, `jointAccels`, `waypoints` and
`pose` have one column per joint. The other fields are optional and described below. The compiler lists any parameter
that is missing, and `npm run check-part -- --capabilities` lists them all under `controllers.kinds.robot`. Without
braces, `controller robot;` is the six-axis catalog arm and expects its joint and link names. A JavaScript part
declares the same fields as `robot` in `definePart` and calls `ctx.robot.step()`.

- The controller owns the robot's **jobs**: programs of steps taught in the Inspector (Move to a waypoint, stopping
  or blending through it, at a percent of the joint speed; Move by index; Move in pattern; Grip on or off; Wait; Wait for an input; Set an output). The PLC picks a job by number on
  the command tag, pulses Execute and waits for Done; an Enable input holds the arm while the cell is unsafe. A robot
  with no jobs takes a waypoint row as the command and holds its grip from the gripper tag. A step is the row
  `[job, op, a, b, c]`; a Move is `[job, 1, waypoint, corner, speed]`, and a Move with no speed, or 0, runs at the
  whole joint speed. A corner of 2 or 3 moves the tool along a straight line (below). The row's `job` is the number the command tag sends: command 1 runs the rows that start with 1,
  and 0 on the command tag is no job. A row that starts with 0 is refused (`check-part` on a default, `add-part` and
  `edit-part` on `--params`). A command whose job has no rows runs nothing, and Busy drops at once.
- **The other steps' rows**: Grip `[job, 2, close, check, 0]` (close 1 or open 0; check 1 = Must hold), Wait
  `[job, 3, seconds, 0, 0]`, Wait for `[job, 4, input, state, seconds]` and Set output `[job, 5, output, state, 0]`
  (state 1 on, 0 off). Every row has five numbers: a step that uses fewer fills the rest with 0, and a shorter row
  is refused. In a row, waypoints, inputs and outputs count from 0, though the Inspector names them from 1:
  waypoint 0 is the first row of `waypoints`, input 0 is `in1Tag` (Input 1) and output 0 is `out1Tag` (Output 1).
  So `[1, 5, 0, 1, 0]` switches on the output `out1Tag` names. Only `job` counts from 1, as the command tag does.
- **A row of places is one job with a Move by index**, `[job, 6, first, corner, speed]`: a Move to waypoint
  `first` + the index, the number `indexTag` held when Execute started the job (0 with no tag named). Teach the slots
  of a pallet or the lanes of a rack as consecutive waypoints, one block for each height the job visits (above the
  slots, then on them), and the PLC sends the slot on the index tag beside the job number. The robot reads the index
  at Execute, so the program may set the next one while a job runs. An index that lands past the last waypoint fails
  the step, as a missing waypoint does. The line graph places such a job at its first waypoint.
- **A grid of places is one taught waypoint with a Move in pattern**, `[job, 7, waypoint, corner, speed]`, and the
  robot's `pattern` param, one row: `[count along X, count along Z, layers, pitch X mm, pitch Z mm, layer mm, turn °]`.
  The step moves the grip to slot `index` of the grid laid from the waypoint's grip point, the tool turned as it is
  there. Slots count along X first, then Z, then up a layer; X and Z are the robot's own axes turned by `turn` about
  the vertical, and a negative pitch lays the grid the other way. Teach slot 0 and a point above it, and one job
  (above, down, release, up, each a Move in pattern) stacks the pallet. Each slot is solved in the waypoint's arm
  configuration the first time a job goes there (about 2 ms), and a slot that configuration cannot reach fails the
  step with how far it misses.
- **A robot with jobs and no command tag runs job 1 on Execute.** A cell whose robot has one program needs a start
  signal and no job number, so leave `commandTag` unnamed there.
- **Done reads true once a job has ended**, and stays true until the robot takes the next Execute. It is false
  before the first job, while a job runs and in fault, so a program that starts the first job and waits for Done
  never reads one left from before. The robot takes an Execute on its next step, so on a second job a program still
  reads the last job's Done on the scan that raises Execute: start waiting for Done from the scan after. To hold a
  start until the robot can take it, read `readyTag`, not Done.
- **A Move's percent scales its speed, not its acceleration.** A move at 50 % tops out at half the joint speed (or
  half `lineSpeed` on a straight line) and
  still ramps at the joint's full `accel` (or its `jointAccels` entry). To match a data sheet whose slower moves
  also ramp slower, lower `accel` for the whole robot.
- **Status tags**, each optional, tell the program where the robot is without a timer: `readyTag` (enabled, idle and
  not in fault: it would take an Execute now), `busyTag` (from the Execute it takes until the job is over), `homeTag`
  (standing still at its first waypoint) and `faultTag`. For anything else a job reaches, such as "clear of the
  conveyor" or "the tool is closed", put a Set output step after the step that gets there and read that output in
  the program (`out1Tag`..`out4Tag`). A robot with jobs has no tag for its tool: `gripperTag` is the input a robot
  without jobs takes its grip from.
- **A step can fail**, and the job stops at it: a Move whose waypoint is gone, a straight-line Move the arm cannot
  follow, a Wait for with a limit
  (`[job, 4, input, state, seconds]`) that waited longer, and a Grip told to check its hold (`[job, 2, 1, 1, 0]`) that
  has nothing in it 0.3 s after closing. With `faultTag` or `resetTag` declared and named, the failure latches: Fault
  reads true, Done and Ready read false, and Execute is ignored until a rising edge on Reset. A robot with a Fault
  tag and no Reset tag clears the fault on the next Execute. The arm, the grip and the outputs stay as the job left
  them, so the program's recovery is Reset and then a job that takes the arm home. With neither tag named the job
  ends at the failed step and Done reads true, so name a Fault tag on any robot whose jobs check a grip or limit a
  wait. Enable is not a fault: dropping it holds the job, and raising it carries on.
- **The safety stop latches.** `stopTag` is the robot's stop circuit, wired as an E-stop chain is: true while closed,
  and closed until a program drives it. When it opens, the arm brakes to a stop and the job holds at the step it was
  on. Fault and `stoppedTag` then read true, and closing the circuit does not move the arm. The program resets the
  robot (Reset with the circuit closed), and the next Execute for that job takes it up at that step: a move goes on
  from where the arm stands, and a Wait starts its time again. This is how a robot controller keeps its place in a
  program through an E-stop. An Execute for another job starts that job instead, for a program that sends the arm
  home first. `stoppedTag` tells a stop from a failed step.
- **A pause the part owns** (a door switch in the robot's base that only holds it) goes in, in a JavaScript part, as
  `ctx.robot.step({ hold: ctx.params.doorOpen })`. A held robot acts as it does with Enable off, and carries on when
  the hold drops. An E-stop on the robot's own control box latches, so give it to the `stopTag` circuit instead.
- **A Move goes to the angle taught.** A joint with more than a turn of range ends on the turn the waypoint names,
  so a waypoint at 190° and one at -170° are different poses of that joint. A taught angle outside the joint's limits
  lands a whole turn away when that is inside them.
- Motion is one coordinated trapezoidal profile per move over every joint, and blend points overlap two moves so
  each joint's speed changes smoothly. `speed` and `accel` are the limits of every joint. An arm whose data sheet
  gives each joint its own declares `jointSpeeds` and `jointAccels` as well, each a `numberList` with `rows: 1` and
  a column per joint (0 leaves a joint at `speed` or `accel`). A move then takes as long as its slowest joint
  needs, so a move's time is the largest of `travel / speed` over the joints, plus the ramps.
- **A joint move does not keep the tool on a line.** Between two poses its grip point follows the curve the joints
  trace, which strays from the straight line between them: tens of millimetres on a 0.3 m lower into a case. A
  move's corner value takes 2 added for a **straight line**: `[job, 1, waypoint, 2, speed]` stops at the end,
  `[job, 1, waypoint, 3, speed]` blends into the next move, and Move by index and Move in pattern take it the same
  way (the Inspector's Path choice: Stop, Blend, Straight, stop and Straight, blend). The grip point then travels the
  straight line from where the move starts to where the waypoint puts it, the tool turning evenly from the one
  orientation to the other, at the step's percent of `lineSpeed` (mm/s, 250 when the part declares none), on a
  trapezoid along the line. Where a joint would pass its own speed or acceleration the tool slows. A blend starts
  `lineBlend` mm (20 when undeclared) before the end. The line is solved by the robot's IK once, when the move
  starts, in the configuration the arm starts in, so the arm never changes configuration on the way. A line the arm
  cannot follow fails the step with the reason, as a missing waypoint does, and the arm stays where it is: a point
  out of reach or a joint at its limit, a point so near a singularity that a joint would spin, or an end in another
  configuration than the waypoint was taught in. It never turns into a joint move. An arm of six joints or more
  holds the tool's whole orientation along the line; one with fewer holds only the way the tool points.
- It reads the part's params by fixed names, declared like any other params (the list is on `RobotController` in
  the SDK). Waypoints are in degrees for a revolute joint and millimetres for a prismatic one.
- `payload` (one row: length, height, width in mm) is the size of what the grip carries. check-layout and Solve pose
  hang it under the tool on every move made with the grip closed. When a product reaches the conveyor the robot picks
  from, that product is checked instead, so the payload is what a robot taught before its line has a feed is checked
  with. A 0 in any column sets none.
- The declaration names the `joints`
  (the waypoint columns), the `gripper` link a Grip step closes, a `lamp` lit while it holds, and a `gripJoint` (a
  finger) that opens and closes with the grip.
- **Tools**: `tool` in the declaration names the link the app draws the robot's tool on, the one its `tool` param
  picks (`vacuum`, `gripper` or `none`; core/robot/robotTools.ts). Both are sized by `toolSizeX` / `toolSizeZ`: the
  vacuum plate is that big (its adapter and bolt pattern shrink to fit a plate smaller than them), and the clamp
  gripper's paddles stand that far apart at the grip joint's 0 and are that deep. Closing, the paddles stop on the load
  the grip holds (the sim tells the controller how far it reaches across the gripper), within 50 mm either way of that
  width; holding nothing, they close fully. The tool
  frame has +Y toward the wrist with the tool hanging along -Y; the robot puts its gripper link (the grip zone) at the
  tools' grip point, and two finger links at the frame's origin on a `cosmetic` sliding joint (the `gripJoint`) and
  its `mimic`, which the clamp's paddles ride. The tools draw in six materials of their own, which the manifest's
  `materials` must declare by these ids: `eoatPaint`, `eoatRail`, `eoatSteel`, `eoatCup`, `eoatPlastic`, `eoatLens`
  (copy them from the six-axis robot?s `behavior.oips`; `check-part` refuses a part that leaves one out). The six-axis
  robot carries all of it.
- **A hand of its own**: `hand: { gripper, gripJoint }` is a second gripper and finger, the arm's own, used in place
  of `gripper` and `gripJoint` while the `tool` param is `'hand'` (which it must offer). The hand's links take
  `showParam: 'tool=hand'`, so picking a tool takes the hand off. An arm with a `hand` also declares
  `tool`. The grip point the pose gizmo's IK and the agent's teaching read follows the tool carried. The tool's lamp stays dark while the hand grips.
- The six-axis robot is the reference; a URDF import makes one of these for any arm.

### The PLC handshake pattern

The six-axis robot, gantry and AGV all use this pattern:

- an INT `command` tag selects what to run (on the six-axis robot, a job by number from its `jobs` table, or a
  waypoint row when it has no jobs; a robot with jobs and no command tag runs job 1 on Execute);
- a **rising edge** on `execute` starts the move (`ctx.rising` diffs the begin-of-tick snapshot, so an edge
  can't be lost over the async bus);
- `done` tells the program the move is over (on the six-axis robot, true once a job has ended and until the next
  Execute is taken; on the gantry and the AGV, true while idle);
- device tags (vacuum, forks) drive effectors.

See [six-axis-robot/behavior.oips](../examples/parts/six-axis-robot/behavior.oips). Parts write PLC inputs
and read PLC outputs. The scene's ST program owns the logic.

Put an effector's pose in the waypoint row, not a second tag, when the row decides it. The AGV's rows are
`[x, z, headingDeg, forkHeight]`, so picking off a 1 m deck and placing on a 1.6 m rack beam are the same command
at different heights, and sending one spot twice at two heights lifts or lowers in place. `done` then covers the
effector: the AGV reports idle only once its tines and wheels have arrived. The device tag then only grabs or
releases. **Latch a gripper on arrival, never on the tag alone** (`if (settled) held = tag`): a grip
captures the load's offset when it closes, so closing mid-stroke carries the load at that gap the whole trip,
and opening mid-stroke drops it in mid-air.

### Which example to copy

| Want | Copy from |
|---|---|
| Conveying (straight / arc / right-angle) | belt-conveyor, curved-conveyor, chain-transfer |
| A bed of hinged sections, pulled into any shape | flex-conveyor (`conveys` links on joints, a `flexPath` handle, side guides as `showParam` links, zero-pressure accumulation: a `beam` per section and `ctx.setSurfaceSpeed([...])` per zone) |
| Splayed merge conveyor (spur handle + guardExtents) | spur-conveyor, spur-roller-conveyor |
| Articulated arm + comms handshake | six-axis-robot, gantry (three coordinated servos, driven by a waypoint row, X/Y/Z position tags, or setpoints streamed every scan) |
| Mobile vehicle (root motion) | agv |
| Sensors (presence / colour / distance) | diffuse-sensor, color-sensor, laser-sensor |
| Safety device: several beams + a PLC-driven indicator | light-curtain (one `beam` link with an `array`, a row of rays 0.1 m apart that `ctx.sense` reads as one, sized by `rangeParam`, one OSSD output, a muting lamp read from a tag. Muting is the safety program's job, not the part's; the demo's `MutingSeq` block is the example) |
| Identify cargo once | barcode-scanner (a scan line across the conveyor reads each case's code off its marks onto a code tag, and its text onto a label tag when the mark is text, and `markHit`s the case it read, so a case held under the arch is read once; a one-shot good-read pulse) |
| Cargo lifecycle | box-spawner (the Spawner: a product, released at a steady interval or on each enable, with a cycle of colours and of one attribute's values for a mixed stream, or several items at once over a release area), despawner; palletSpawner (not in the catalog, kept for projects that use it); pallet-dispenser (stores real cargo: a gripper per magazine position posed with `setSubPose`, so a dispense releases only the bottom pallet; a zone interlock; a set-down stack gripped where it stands; stock authored through `holds`); stretch-wrapper (`dress` as the carriage climbs, then `join` + `mark`; a carriage eye moving with its link; a start / busy / done handshake) |
| Param-driven structure, arrays | rack, fence, stairs, guardRail, platform |
| Interaction + lamps | push-button, stack-light |
| Simple joint devices | safety-gate, blade-stop, diverter |

## Ground rules

For OIP Script, see the [compiler and runtime budgets](oip-runtime.md#budgets).
The following rules apply to JavaScript callbacks.

- Use `ctx.simTime`, `ctx.dt` and `ctx.rng()` for reproducible behavior.
  The [source check](../src/core/determinism.ts) restricts system time,
  unseeded randomness, network access and timers.
- Keep work bounded. The [loop guard](../src/core/loopGuard.ts) allows
  10 million instrumented iterations per call, including `init`, `step` and
  `geometry`. It cannot bound recursion or memory use. See the
  [sandbox limits](part-sandbox.md#what-it-does-not-stop).
- Use finite values and positive dimensions. The host ignores a non-finite
  `setSurfaceVelocity` command or a `spawn` request with a non-positive size.
- Drive joints and velocities from parameters, signals and simulation time.
  Use `measured` for feedback. A reactive part retains its commands while it sleeps.
- Model the measurements a controller receives. For example, use a beam to
  detect a case and `markHit` to label it. Use a zone for operations that apply
  to everything in a volume, such as removing products at a sink.
- Keep `geometry(g, params, ctx)` independent of live signals. The host can
  rebuild the mesh on load, a parameter edit or a change to the resolved
  [placement context](seam-resolvers.md).
