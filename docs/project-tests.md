# Project tests: regression tests for factory logic

> Related: [projects.md](./projects.md) (the project folder these tests live in),
> [src/plc/DEVICE-IO.md](../src/plc/DEVICE-IO.md) (the tag table assertions read).

## What project tests check

`npm run validate-project` checks that a project loads. A project test runs the scene for a specified
duration in simulated time. It can drive inputs, operate devices, inject faults and check PLC tags
and physical outcomes. For example, check that a box reaches a sensor before checking that its beam
clears. Use [the runner](#the-runner) locally or in CI.

Tests use a fixed time step and seeded randomness. CI compares Linux runs with
[part-corpus results](part-sources.md#gates) recorded on Windows and rounded to the millimetre.
This comparison alone cannot establish bit-for-bit agreement across machines or physical accuracy.

## The spec format

Tests are **declarative JSON**, not scripts: agent-writable, schema-checkable, and safe to
run from an untrusted repo (no code execution beyond what loading the project already runs).
They live in the project folder:

```
my-factory/
  project.json
  scene.json
  plc/
    program.st
  tests/
    sortation.test.json
```

A project can also **carry** its tests rather than only sit next to them. `project.json` may list
them under `tests`, and a single-document `.oip` holds the specs inline (`ProjectJSON.tests`). So a
project states what "working" means wherever it travels (a share link, a folder an agent edits), not
only on the disk a CLI is pointed at. Both forms work. A manifest that lists its tests is the source
of truth, and a folder whose manifest lists none falls back to globbing `tests/`, so a project
without the field still runs its tests.

Carried tests are validated with the document. A project holds one scene (format 4), so a test runs that scene:
a spec from an older multi-scene project may still carry `scene`, which only routes it to the right project when
that document splits on load (docs/projects.md "Splitting an older project"), and is not kept.

```jsonc
{
  "name": "start latches",    // optional display name (the CLI defaults to the file name)
  "duration": 30,             // simulated seconds, fixed-step; wall-clock ≈ much less
  "scanMs": 10,               // optional PLC scan period; defaults to the project's scan time, as Play scans. Only
                              // a program with no controller table / CONFIGURATION uses it: a table's task interval wins
  "inputs": [                 // optional stimulus timeline (PLC/behavior input tags)
    { "at": 0,  "tag": "StartPB", "value": true },
    { "at": 0.5, "tag": "StartPB", "value": false }
  ],
  "uses": [                   // optional: an operator uses a part (strikes an E-stop, opens a door), once at `at`
    { "at": 12, "part": "estop1" }   // "link": "<name>" presses one of the part's hand devices (useLinks)
  ],
  "checks": [
    { "at": 5,        "tag": "Conv1_Running", "equals": true },      // sampled at t=5
    { "always": true, "tag": "JamAlarm",      "equals": false },      // invariant, whole run
    { "eventually": true, "within": 25, "tag": "SortedCount", "min": 10 }, // liveness
    { "at": 30, "tag": "MotorSpeed", "near": 1.2, "tolerance": 0.05 }, // analog
    // and the world itself, not just what the program believes about it:
    { "eventually": true, "within": 25,
      "probe": { "count": { "zone": { "min": [2,0,-1], "max": [6,2,1] } } }, "min": 10 }
  ]
}
```

To stop, restart or disconnect a virtual PLC, add [timed actions](#saving-a-recorded-run-as-a-project-test)
alongside the checks. The same actions can be written by hand or captured during a run.

Every check has exactly one **source**, one **temporal** mode, and one **predicate**.

| source | reads |
|---|---|
| `tag: "Name"` | a PLC or behavior tag - what the control program says |
| `probe: {...}` | a number out of the simulation step - what physically happened |

| temporal | meaning |
|---|---|
| `at: t` | sample at simulated time `t`, apply the predicate once |
| `always: true` | predicate must hold at every step of its window (default: the whole run) |
| `eventually: true` | predicate must hold at some step of its window (default: the whole run) |
| `lasts: { min, max }` | each time the predicate becomes true inside the window, it must stay true for at least `min` and at most `max` seconds (either may be left out), and it must become true at least once |
| `every: { min, max }` | each time the predicate becomes true inside the window, the time since it last became true must be at least `min` and at most `max` seconds (either may be left out), and there must be at least one such interval |
| `from: t1`, `until: t2` | the window of `always` / `eventually` / `lasts` / `every`, both ends inclusive; either may be left out. `within: t` is another spelling of `until` for `eventually` |

Predicates: `equals` / `notEquals` (BOOL/INT exact), `min` / `max` (numeric bounds), `near` + `tolerance`
(REAL), or `min` and `max` together for a range, both numbers (`"min": 9, "max": 11` holds from 9 to 11). The right-hand side is a literal, or **another tag or a probe**, read at the same step:
`"equals": {"tag": "Lane1Out"}`, `"min": {"probe": {...}}`. Tag names are the scene-level names, the same
namespace the scene's ST program sees.

A 64-bit integer (`LINT`, `ULINT`, `LWORD`) past 2^53 is written as its digits in quotes:
`"equals": "117095789334888449"`. JSON reads the bare number as the nearest one a number holds, which is a
different value, so `equals` and `notEquals` refuse a bare whole number that large. The other predicates take the
quoted form too, and compare such values exactly. A range takes two plain numbers.

A text (a `STRING` tag) is written `{"text": "..."}`, as an input's `value` and after `equals` / `notEquals`:
`{ "at": 1, "tag": "Recipe", "value": {"text": "A-100"} }`, `{ "at": 5, "tag": "Label", "equals": {"text": "0012345"} }`.
The wrapper keeps a text of digits apart from a number. The other predicates take no text.

A `TIME` tag reads as its milliseconds. Its value, a bound or a `tolerance` may be written as a number of
milliseconds or as an IEC TIME literal in quotes, which is read as the same number: `"max": "T#5s"` is `"max": 5000`,
and `{ "at": 0, "tag": "Preset", "value": "T#1m30s" }` writes 90000 ms. The times a test runs at (`at`, `from`,
`lasts`) stay in seconds.

A `lasts` check states a duration: `{ "tag": "Step", "equals": 4, "lasts": { "min": 2.2, "max": 2.35 } }` says
step 4 takes 2.2 to 2.35 s every time. A stretch runs from the first sample the predicate holds to the first one it
no longer does. The window says where a stretch may begin, not where it must
end: narrow it to time one cycle out of several. A stretch still holding when the run ends has no known length. It
fails the check, unless the check gives only `min` and the stretch has already lasted that long.

An `every` check states a cycle time: `{ "tag": "Step", "equals": 1, "every": { "min": 8.0, "max": 8.3 } }` says the
machine comes back to step 1 every 8.0 to 8.3 s. An interval runs from one sample the predicate becomes true to the
next, and is judged where it ends, so the window picks the cycles that finish inside it. The predicate has to become
true twice for there to be an interval; once, or never, fails the check.

The checks are judged on samples. One is taken after each sim step (1/60 s), and one at each scan of the program
that changed a value a check or a named trace reads, at the time that scan ran. With `--trace all` and
`--context`, only the checked tags are observed between steps. The other tags update at the step boundary.
A program scans every 10 ms by default,
so a step can hold two scans, and a value the program holds for a single scan is still seen: `lasts` and `every`
measure a program's own variables to the scan. A part's tags and the probes change only with the step. The scans
are read once every tag the checks name has appeared, so a state in the run's first scans, before that, is seen at
step resolution.

An `eventually` over a window that starts with the run, and already holds on its first sample, passes with a
warning: nothing had to happen for it to pass. A fresh output reads false and a sensor starts clear, so
`"eventually": true, "tag": "Ready", "equals": false` is true before the line has done anything. Check the
transition with `at` after it has had time, or check the opposite first.

## Checks that survive a layout change

An exact count at an exact time (`{"at": 19.9, "tag": "Lane1Out", "equals": 8}`) is brittle: an unrelated change
that moves arrivals by a tenth of a second flips it. Four forms say what is actually meant:

```jsonc
// a state held over a stretch of the run, not at one instant: the line stays stopped while Stop is held
{ "always": true, "from": 12, "until": 19, "tag": "Running", "equals": false }

// one tag against another, at every step: the takeaway never counts more than the program sorted...
{ "always": true, "tag": "Lane1Out", "max": {"tag": "Sorted1"} }
// ...and catches up once the line has run a while
{ "eventually": true, "from": 15, "tag": "Lane1Out", "equals": {"tag": "Sorted1"} }

// what physically went where, by colour, counted cumulatively: no red box ever went down lane 2
{ "always": true, "max": 0,
  "probe": { "passed": { "zone": {"min": [5.5, 0.8, -1.2], "max": [6.5, 1.5, -1.0]}, "color": "red" } } }

// anything but zero
{ "eventually": true, "from": 1, "tag": "Color", "notEquals": 0 }
```

A colour sort tested this way needs no test-only colour sensors in the scene and no golden counts. Every count is
either "none of the wrong colour, ever" or "at least a few of the right one", plus the program's counters held
against the sinks'. A wrong divert fails a check that names the colour and the place.

## World probes

A tag check can only ever ask the control program about itself, and a program can be perfectly
correct about a line that doesn't work: the belt speed is wrong, the box tips, the diverter fires
late, the pallet sails past the rack. **A probe reads a number out of the simulation step instead**,
so a check can assert the physical outcome. It is a *source*, not a new kind of check. It
takes the place of `tag`, and the temporal modes and predicates above apply to it unchanged.

| probe | yields |
|---|---|
| `{ "count": { "zone": {"min":[x,y,z], "max":[x,y,z]}, "part": "id", "kind": "box"\|"pallet"\|"tote", "product": "oip.box", "color": "red", "marked": "sealed" } }` | how many live cargo bodies match now - every filter optional and ANDed, `{}` counts all cargo |
| `{ "passed": { "zone": {...}, "part", "kind", "color" } }` | how many cargo bodies have entered `zone` since the run began: cumulative, each body once, despawned ones included. "Boxes that passed this point", whenever they arrived. The zone is required, the filters are `count`'s |
| `{ "square": { "zone": {...}, "heading": 30, "part", "kind", "color" } }` | how far the cargo in `zone` is turned off square to `heading`: the worst matching body inside it this step, in degrees from 0 to 45, to a tenth of a degree. Folded by 90, so any edge parallel to the heading is square. `heading` is degrees about +Y, as a part's `rotationY` (a spur's, in degrees). Absent while no matching body is inside. The zone and heading are required, the filters are `count`'s |
| `{ "pose": { "part": "id", "axis": "x"\|"y"\|"z"\|"yaw" } }` | where that part is - a mobile part's driven base (`ctx.drive`), else an authored cargo body |
| `{ "joint": { "part": "id", "joint": "name" } }` | a rig part's joint value (rad / m): the last one it commanded, latched; absent until it commands that joint |
| `{ "lamp": { "part": "id", "lamp": "name" } }` | whether a part's lamp is lit (`true` / `false`): the last value its behavior commanded, latched; absent until it commands that lamp. It reads the command, so a lamp lit at rest only by its `param` is absent |

`count` and `passed` also take `"marked"`: only the cargo carrying a mark, as a machine left it (`ctx.mark`,
`markHit`) or as a product attribute. A key alone counts the cargo whose mark is truthy (`"marked": "sealed"`), and
a key and a value counts the cargo with that value (`"marked": { "code": 2 }`). Several keys count the cargo that has
every one (`"marked": { "metal": false, "code": "A" }`). A `passed` probe judges it as the
cargo enters the zone, so a gate at the end of a line counts what reached it labelled.

Every probe's `part` is a placed part's id in the scene (`box1`), never a part type (`oip.box`, which is what a
part's own `ctx.zone(name, { part })` filter takes). A `count` or `passed` probe whose `part` is not a placed part is
refused before the run, since it would count nothing without saying so; to count every case of a type, leave `part`
out or filter by `kind`. `product` is narrower: the package id of the cargo part a body is, as a spawner's Product
names it, and the way to pick out a project's own cargo part (`kind` knows boxes, pallets and totes only). A unit
load is its pieces' products and its own: `"product": "oip.unit-load"` counts each load once, by the pallet it
stands on, while `oip.pallet` and `oip.box` still count the pieces.

```jsonc
// throughput: 10 boxes reached the discharge zone within 25 s
{ "eventually": true, "within": 25, "min": 10,
  "probe": { "count": { "zone": { "min": [2,0,-1], "max": [6,2,1] } } } }

// the AGV stopped within 20 cm of the dock
{ "at": 30, "near": 12.5, "tolerance": 0.2, "probe": { "pose": { "part": "agv-1", "axis": "x" } } }

// the beacon's red lamp is lit once the fault tag is set
{ "at": 2, "equals": true, "probe": { "lamp": { "part": "beacon-1", "lamp": "red" } } }

// accumulation never backed the infeed up past 4
{ "always": true, "max": 4, "probe": { "count": { "zone": { "min": [-4,0,-1], "max": [0,2,1] } } } }

// at least 3 blue boxes went down lane 2 (a thin gate across the lane)
{ "eventually": true, "min": 3, "probe": { "passed": { "zone": { "min": [5.5,0.8,-1.2], "max": [6.5,1.5,-1.0] }, "color": "blue" } } }

// every case rides the 30-degree spur within 10 degrees of square
{ "always": true, "max": 10, "probe": { "square": { "zone": { "min": [4.4,0.7,-1.3], "max": [5.0,1.3,-0.9] }, "heading": 30 } } }
```

**`square` is for a place cargo rides through settled**, such as the middle of a spur, not the transfer onto it, where a
case turns on purpose. Its zone has the same witness rule as `passed`: absent until a matching body is inside, so a
zone beside the lane fails as never appeared instead of passing every `max`.

**Colour** is `red`, `green`, `blue` or `yellow` (a saturated tint whose channel dominates, or red and green together
over a low blue for yellow; white, grey, cyan, magenta and anything too dark are none of them), or an exact `#rrggbb`
as the scene authors it (a spawner's `boxColors`, a box's `color`). It replaces the extra colour sensors a test
otherwise adds to the scene just to see what went where.

**`passed` sees a body go through, not stand in.** Entry is tested on the segment its centre swept since the last
step, so a gate thinner than one step's travel (a box thrown off a diverter covers 5 cm a step) still counts it. A
thin slab across a lane is the idiom: a gate, not a pocket where boxes stand.

Things worth knowing:

- **Zone bounds are inclusive, and a reversed one is rejected** at validation. A `min > max` axis
  would match nothing and make every check over it pass or fail vacuously. That is the same silent
  success the "tag never appeared" guard exists to prevent.
- **`count` always answers (unless it filters on a colour); `pose` can be absent.** 0 is a legitimate count,
  so a `count` check never trips the never-appeared guard. A `pose` naming a part that isn't in the running
  scene *is* absent, and fails as `probe pose(agv-9.x) never appeared (no such part in the running scene)`.
  So a mistyped id can't read as a coordinate of 0 that quietly satisfies a `max` bound.
- **A colour, a `passed` gate and a right-hand side can be absent too, for the same reason.** A colour-filtered probe
  answers only once cargo of that colour has existed in the run, and a `passed` only once any cargo has entered its
  zone. A colour no box has (`#e01011` for `#e01010`) or a gate beside the lane would count 0 forever and pass every
  `max: 0` over it. Such a check fails as `probe passed(red, zone ...) never appeared (no cargo at all entered its
  zone in the whole run - is the zone on the cargo's path? ...)`. So to say "nothing ever gets here" (the floor), use
  `count` + `always`, which needs no witness. `passed` is for a place things do go. A right-hand tag that never
  appeared fails the check (`tag "Lane1Outt" (the right-hand side) never appeared (the run did publish: ...)`), and an
  `always` whose window never once had both sides present fails as having held over nothing.
- **A window must lie inside the run.** `from` at or past `duration`, `until` past it, or a window that ends before it
  starts is refused when the spec is read; `from` / `until` on an `at` check is refused too.
- **`always` is vacuous over a body that disappears.** Absence never violates an invariant (same
  semantics as a tag), so "the pallet must always stay above y=0.5" keeps passing after a despawner
  removes it. Assert existence separately: `{ "probe": {"count": {"part": "pallet-1"}}, "always": true,
  "equals": 1 }`.

Probes are pure over one step's `BoxFrame` ([core/project/projectProbe.ts](../src/core/project/projectProbe.ts)), so
they unit-test against a hand-built frame without a physics module or scene. The one piece of state is a
latch: `BoxFrame.basePoses` only carries a mobile part that *drove* that step, so an AGV that
arrives and stops would fall out of the frame exactly when an `at`-mode arrival check reads it.

**Worked example: the demo cell itself.**
[demoAcceptance.ts](../src/editor/demo/demoAcceptance.ts) runs the palletizing demo headless for
90 simulated seconds (one `demoScenesSim.<rate>hz.test.ts` per step rate) and asserts a ladder of stages (feed → transport → row → layer →
putaway), plus the invariant that nothing ever falls through the floor. A failure names the rung, so a
regression says how far down the line it is. Nothing is hand-authored: the scene is built by code,
part ids are resolved by package, and the zones come from the demo's own exported constants, so a
layout re-tune moves the test with it. A second case (demoScenesSim.test.ts) holds the safety gate open and asserts the
run goes red on the row rung *while the floor invariant still passes*. That proves the ladder
reads the world rather than passing vacuously.

Two rules from that example, both worth copying:

- **Scan at the rate the cell really scans.** The demo's controller table runs MainTask every 10 ms,
  and a stored table's interval overrides `scanMs` (which only applies to a program with no controller
  table or `CONFIGURATION`). Scanning every 16.7 ms sim step instead breaks its edge-triggered
  handshakes, so the AGVs never move. That looks like a physics regression and is not one.
- **Pick a stimulus that actually gates the thing you are testing.** The demo program latches
  `running` on its first scan whenever `Stop` is closed, so withholding the `Start` press changes
  nothing. A negative case built on it would pass and prove nothing. `Guard` is the real interlock.

**Static parts are not probeable.** A conveyor doesn't move, so its pose is just scene JSON, which
you can already assert by reading the file. Probes are for what the *simulation* decides.

## An operator's hand

A tag input cannot press what is not a tag. An emergency stop, a guard door or a selector on a machine is a hand
state of the part: a person changes it with Use, and the part reports it to the program. `uses` does the same in a
test. Each entry is one Use of a part at a time, read by the part's script as `ctx.used()` on that step, so a part
that toggles on Use is struck by one entry and released by a second:

```jsonc
"uses": [
  { "at": 12, "part": "wrapper" },   // the E-stop goes in
  { "at": 15, "part": "wrapper" }    // and is pulled out again
]
```

A part with several hand devices (`useLinks` in the part guide) takes the device's link, so the press is on that
device only: `{ "at": 12, "part": "wrapper", "link": "Gate" }`.

A use of a part that is not in the scene, of one whose script never reads `ctx.used()`, or of a link that is not
one of the part's hand devices, stops the test as one that could not run. `shot-project --test` applies them on the way to its pictures.

## Faults

A line is commissioned as much on what it does when something breaks as on what it does when
everything works. Nobody can rehearse that half on site without breaking real equipment.
`faults` sits beside `inputs` and fails a device partway through a run:

```jsonc
"faults": [
  // the motor stops receiving Run from 1 s, and gets it again from 2.5 s
  { "at": 1, "until": 2.5, "part": "m1", "kind": "actuatorDead" },
  // the photo eye reads clear to the program from 4 s to the end, whatever it sees
  { "at": 4, "part": "pe1", "kind": "sensorStuck", "value": false },
  // one eye of a part with several: only its eye3Tag reads clear, the part's other sensors still reach the program
  { "at": 5, "part": "mdr", "param": "eye3Tag", "kind": "sensorStuck", "value": false },
  // the I/O network drops from 6 s to 7 s; the program's IoFault input reads true meanwhile
  { "at": 6, "until": 7, "kind": "commsLoss", "statusTag": "IoFault" },
  // the first box to reach the eye from 8 s stops dead there until 12 s
  { "at": 8, "until": 12, "kind": "jam", "zone": { "min": [2.4, 0.8, -0.7], "max": [2.8, 1.4, 0.7] } }
]
```

A fault is in effect from `at` (inclusive) to `until` (exclusive) or the end of the run, the same window
an input uses. The checks are the ordinary ones: a fault is a stimulus, not a new kind of assertion.

| kind | the real failure | where it acts | what the program sees |
|---|---|---|---|
| `actuatorDead` | a tripped motor, a failed valve | PLC → part: the device's `dir: 'in'` tag params (or the one `param`) read false (BOOL) / 0 (numbers) | nothing - its outputs are what it wrote; only the missing feedback can tell it |
| `sensorStuck` + `value` | a failed photo eye, a broken wire | part → PLC: the device's BOOL `dir: 'out'` tag params (or the one `param`) read `value` | the stuck value |
| `jam` + `zone` | a box caught at a merge, a transfer, a guide | the world: the first loose body whose centre is in `zone` stops dead where it stands; at `until` it is let go and moves on | nothing directly - only what its sensors see, as on a real line |
| `commsLoss` | a remote I/O node or the network dropping | both ways, for one device (`part`) or every device (no `part`): what the PLC reads per `inputs`, what the devices receive per `outputs` | its inputs per `inputs`, and the `statusTag` bit if one is named |

**A jam is physical.** It touches no tag: the runner pins the body (`SimWorld.pinBody`, the same `pin` holder
the Use key puts on a box) and lets the conveyor and everything behind it do the rest, so boxes back up and
sensors block for real. It catches one body, the first loose one in its zone (in frame order) from `at` on.
Cargo something already holds (a gripper, the pilot, a pin) is not loose and is passed over. A unit load is
caught whole. Clearing the jam is the operator's half: at `until` the body is released where it stands,
on whatever it stands on, so a stopped belt keeps it in front of the eye until the line runs again. A jam
whose zone no cargo reached while it was in effect refuses the run (`... so it jammed nothing`). Only the
run can tell, so this is the one fault checked at the end rather than up front. Size the zone to the box
centre's path. A box is caught the step its centre enters, so a zone that starts at a sensor's beam catches the
box with its front face only just reaching it.

**Comms loss models a configuration, so it says which.** Real platforms differ on what a lost signal reads.
`outputs` is what the devices receive: `off` (the default, and the fault state remote outputs are usually
configured to) or `hold` (the last command, which keeps a motor running through a Stop nobody can hear).
`inputs` is what the program reads: `off` (the default; one controller family zeroes a lost node's inputs) or
`hold` (the last values; another family keeps them). `statusTag` names a program input that reads true while
the link is down and false otherwise. It is the connection-fault bit a real controller gives the program, and the
only way it can tell a lost device from a quiet one when inputs hold. A status tag the program does not read
is refused like any other fault that would touch nothing. A network loss with no `part` acts on every device
whose tags it can find; a scene with none is refused.

**A fault names the device, not its tags.** The runner (`resolveFaults` in sim/projectTestRunner.ts)
finds the tags through what the package declares: its `'tag'` params with a `dir`, read the way the sim
reads them (the param's default when the scene leaves it unset). Renaming a tag in the Inspector does not break the test. The flip side:
a part that speaks tags through anything else (a plain string param, a fixed name) cannot be faulted, and
the run refuses the fault rather than letting it touch nothing. A fault that silently did nothing would make
every check after it pass for the wrong reason. The same holds for an unknown part id, a tag param left blank, or a part whose declared comms switch is off.

**`param` fails one tag of the device.** Without it, `actuatorDead` and `sensorStuck` act on every tag param of
their kind on the part, which on a part with several sensors (a conveyor with an eye per zone, a machine with a
chain switch and a bin switch) is the whole part failing, not one eye. `"param": "eye3Tag"` names the tag param by
its key (the one `catalog` and the Inspector list), so it too survives a renamed tag. It must be a tag param the
part declares, wired, and of the fault's kind: a BOOL `dir: 'out'` one for `sensorStuck`, a `dir: 'in'` one for
`actuatorDead`. Anything else is refused, and the message lists the part's params that would do. A comms loss has
no `param`: it drops the whole connection.

**Faults apply last on their side of the PLC.** A fault is the wire itself failing, so it outranks both what
the device does and what a test `input` writes to the same tag.

**What a check reads during a fault.** A faulted input (stuck, or lost to comms) reads what the PLC reads. What
the device really sensed is a probe's to say (`count` in its zone). A dead actuator's command tag reads what
the program commanded, from the program's own watch: the PLC believes it is driving the motor, which is
exactly what a feedback check has to catch.

**The trace shows the fault.** Every failed check's lead-up (and `--trace`) carries one row per fault,
`actuatorDead(m1)  FALSE, at 1.017s TRUE` (a network loss is `commsLoss(all)`; a jam's row turns true when a box
actually sticks, not when the jam arms), so the cause is printed beside its effects. Trace only: no check
can name it.

**Pair every fault with a recovery check.** Fault handling that latches forever passes every "it stops"
check. Assert what happens after `until` too: the line restarts, or it deliberately stays down until a reset.

In the [start/stop example](../examples/projects/start-stop-motor/), the
[OIP Script motor](../examples/projects/start-stop-motor/parts/demo.motor/behavior.oips)
echoes its `Run` command on `Running`. The PLC program in `plc/program.st` latches `MotorFault`
when `Run` gets no answer for 500 ms or as soon as the `IoFault` connection bit is set.
It evaluates Reset before the fault conditions so a fault that is still present stays active.

`tests/motor-fault.test.json` disables the motor and checks that it needs Reset to restart after the fault clears.
`tests/feedback-lost.test.json` breaks the feedback wire while the motor runs.
`tests/comms-loss.test.json` drops the network and presses Reset during the outage.
Remove the monitor and the first two fail. Ignore `IoFault` or evaluate Reset after
the fault conditions and the third fails.

Jam worked example: [`examples/projects/jam-detect/`](../examples/projects/jam-detect/) has a belt, an infeed
and a photo eye. `plc/program.st` latches `JamAlarm` when the eye stays blocked for 2 s while the belt runs, and stops
the belt and the infeed. `tests/flow.test.json` proves ordinary traffic (each box blocks the eye for well under 2 s)
never trips it. `tests/jam.test.json` jams a box at the eye, restarts too soon (it re-trips), clears the jam and
restarts for good. Remove the detection, drop the "while the belt runs" gate (the alarm can then never be
reset with a box standing at the eye), or delete the fault from the test, and it fails.

## The runner

The editor sends a project snapshot to its test worker. For OIP Script projects,
the [shared Rust loader](../engine/world/src/project/file.rs) binds the project
once. Each [saved trial](../engine/world/src/trials.rs) starts a fresh world.
Scheduled inputs and faults override the same indexed signals the PLC and parts
read. A fast PLC can release several scans in one physics step. The observer
samples intervening changes in release order so a pulse can satisfy a check
even if it is gone by the next frame.

The editor formats the observer's result with the two operands it saw at the
decision point. A flow event can explain a failed check and never changes a
verdict. The linked world can return traces and cargo snapshots. The
[script-capable host](../src/sim/projectTrials.ts) handles JavaScript callbacks,
external program modules, uses of individual hand-device links and layouts
the linked world cannot bind. If a linked trial fails during execution, the
runner reports that error and continues with the next test.

```
npm run test-project -- <project-folder> [--only <file-name-or-path>] [--module <file.wasm> [--manifest <file.json>]] [--list] [--trace <tag,tag,...|all>] [--between <from>,<to>] [--cargo <t,t,...>] [--context <seconds>] [--jobs <n>] [--json] [--junit <file.xml>]
```

| exit | meaning |
|---|---|
| 0 | every check of every test passed (or the folder has no tests) |
| 1 | a check failed: a verdict on the program |
| 2 | usage / IO: bad arguments, no such folder, `--only` matching no test (it lists the tests there) |
| 3 | the project failed to load (a missing program file, a broken part) or a test could not run (an invalid spec, a fault the scene cannot apply, a jam that caught nothing): not a verdict on the program. It outranks 1, so a mutation script that reads 1 as "caught" is never fooled by a broken copy |

Each test starts a fresh simulation using the same [physics plan](guided-physics.md)
as Play. Supported lines run directly in Rust. Machines that need general 3D
contact use the Rust contact module. `check-flow` uses the same rules, including when a live
interaction requires the engine to create general contact bodies mid-run.

`--only` first looks for an exact test name or file name, with or without `.test.json`. If none
matches, it lists and runs all substring matches. For example, `--only lane2-full` selects an exact
match without also running `lane2-full-logic`. To run one file directly, pass its path relative to the
project folder or the working directory, as in `--only controls/no-start.test.json`.

The editor runs only tests listed in the manifest. The CLI also runs unlisted `tests/*.test.json`
files and reports them. **`--list` writes to `project.json`.** It registers unlisted files in the manifest
before starting the run.

`--module prog.wasm` substitutes a [controller module](controller-module.md) for the current run
without changing the project program. Supply `prog.json` beside the module or name it with
`--manifest`. The same checks as Play apply. An invalid module produces exit code 3.

`--junit report.xml` writes one JUnit test case per test. Failed checks appear as failures and
tests that could not run appear as errors. Each case includes its checks as output.

Part code runs sandboxed, as in the app: the runner locks the realm down before any part is built
([part-sandbox.md](part-sandbox.md)).

### The standalone runner

Run `npm run build-test-project` to create `packages/test-project/dist/oip-test-project.mjs`
and the bundled dependencies' licenses. The JavaScript file runs with Node.js 22 or later and
does not require a checkout of this repository.

```
node oip-test-project.mjs <project-folder> --module build/program.wasm --junit results.xml
```

It reads the same folders and takes the same options, and its records are those of `npm run test-project`
(`node scripts/check-test-project-package.mjs` runs both on the example projects and compares, in `npm run check`).
The command (scripts/lib/testProjectCli.mjs) and what it runs (src/editor/project/projectTestKit.ts) are one copy for
both; only how the kit is loaded differs (vite in the repository, the bundle in the package). It is not published yet.

**`--cargo 5,10.5` lists every live cargo body at those times**: id, part (or `-` for a spawned box), kind, tint
(`#e01010 (red)`), centre in world metres, tilt from upright and heading about +Y (`yawDeg`), in whole degrees. The heading is the plan
direction of the body's more nearly level edge: a part's `rotationY` for an upright body, and the way its edges run
for one tilted on a cross slope, such as a chute falling away from a sorter. A spawned box has no part id, so a `pose` probe's `yaw` cannot follow it, and its heading here is how
to see a case turn through a divert. It is the headless answer to "where
are the boxes", which is what you need to place a `count` zone or a `passed` gate, and close-together times follow a
box that tips or falls. `--json` carries it as `cargo` per test, and the agent's `run_test` takes the same times as
`cargo`. Samples are sorted by requested time, including duplicate requests. A request at zero
observes the first completed step. Velocity uses the difference from the preceding step's centre and
is absent on a body's first appearance.
Deforming parcels also report `shellBounds` with `min` and `max` as world `[x, y, z]` in metres, rounded to 0.1 mm.
Subtract `min[1]` from `max[1]` for the current vertical span. Tilt affects this measurement. Rigid cargo omits
the field, including a parcel while held rigidly.
The `touching` column names what each body's shape is within 5 mm of (sim/cargoContacts.ts), not what carries it: a
body riding one deck also lists a second deck or a frame that lies up to 5 mm under it. The query uses the actual collision geometry and includes stationary bodies.

**Why a check failed is printed with it.** A failed test runs a second time to show the tag changes leading up
to each check's `failedAt`. The `--context` window defaults to 3 seconds. Set it to 0 to turn this off.
Each row starts with the value held going into that window, followed by each change and its time.
The terminal abbreviates long rows. `--trace` follows chosen tags (or
`all`) through the whole run instead, and names any it never saw published. With `--between 220,230` the printed
trace covers those sim seconds only: each tag's value going in, then every change in them. `--json` prints the verdicts, the
lead-up of each failed check and the trace as one object, for an agent to read rather than scrape. This is how an
agent that cannot look at a running scene sees what the program did.

**Each test says how fast it ran**: `ran 720s in 72.8s, 9.9x real time (sim 45.3s, checks 27.1s, setup 0.4s)`, and
`--json` carries the three times as `timing` per test, in milliseconds. `sim` is the physics steps and the program's
scans, `checks` is reading each step's values and judging them, and `setup` is building the world and the program.
Supported projects run in the linked Rust world, including `--trace`, `--context` and `--cargo`. Its
[trial observers](../engine/world/src/trials/) bind the names read by assertions and traces before stepping.
Use a named trace such as `--trace 'Totals[9999]'` to follow a specific element of a large PLC array.
`--trace all` lists the public tag table, including block outputs. PLC arrays longer than 512 elements
remain accessible by name and individual tags published by parts still appear.
The script host runs tests that need JavaScript callbacks, and a controller module from the command line. Both paths return
the same trace and cargo formats. The JSON report sets `timing.linked` for linked runs.

**Tests that would take long run several at a time**, each on a worker thread that opens the folder again
(scripts/lib/projectTestWorker.mjs). A worker takes about as long to open the folder as the command took to start,
so with three tests or more the first runs alone, and the rest go to workers only when at its speed they would take
more than twice that. `--jobs <n>` sets how many run at a time and skips the estimate; `--jobs 1` runs them one
after another. Each test steps a world of its own, so its result is the same either way, and the report keeps the
folder's order.

`test-project` runs the project's tests: the specs `project.json` lists under `tests`, plus every `tests/*.test.json`
it does not list (all of them, when it lists none). Per test: load the project (same codec + part baking
as `validate-project`), then `runProjectTest(contacts, project, spec)` builds a `SimWorld`, compiles the
scene's ST program (`LocalPlcLink`), and steps both forward at that scene's fixed step rate
(`simHz`: 60 Hz unless the scene names another, up to 1000; the same rate the editor's Play uses), evaluating
the checks. Exit codes as in the table above. Same vite-`ssrLoadModule` shape as `validate-project.mjs`.

**The PLC↔sim seam is the part tag bus**, and nothing else. There is no declarative binding table (see
[DEVICE-IO.md](../src/plc/DEVICE-IO.md) and the header of `plc/bindings.ts`).
`SimWorld` itself casts sensor beams (`world.ts` tickBehaviors) and lets each part write its
detections/state as tags, so it runs headless, and the runner wires:

- **part → PLC:** `world.behaviorTagWrites()` (every part's writes, in the order Play's scan reads them) as the ST
  program's inputs;
- **PLC → part:** the ST outputs (plus scheduled test `inputs`) pushed via `setBehaviorInputTags`;
- **Before the program's first scan** (the run's first step) a tag a part publishes reads as the part published it,
  not as the program's copy of it, which still holds the variable's start value. So a normally closed input reads
  TRUE from the first sample and `always` + `equals: true` holds over the whole run.
- **checks** sample the union of part tags + the PLC's own variables (`link.watch`) + the test
  stimulus, so a check can assert on a sensor detection, a conveyor's running flag, or an ST coil
  by name.

**What a test input reaches.** An input is written into the tag table both sides read: the program sees it as an
input, and the parts get it with the program's outputs (on a clash the input wins). An input on a tag a part writes
(a sensor's `dir: 'out'` tag) outranks the part the same way: from its `at` the program and the checks read the
input's value, whatever the part senses, until a later input on the tag replaces it. The tag never goes back to the
part within the run, so it forces the signal for the rest of the run. To fail a sensor for a stretch and hand it back,
use a `sensorStuck` fault with `until` (and `param` for one sensor of several). But a part's command tag does not
follow just any value on the bus. The first-party parts read a tag that takes the device out of hand mode (a
conveyor's or a box spawner's `runTag`; a diverter's, blade stop's or chain transfer's command; the params marked
`autoWhenDriven`) only while the part's comms are on and the tag is driven, meaning it is an output of the attached
program (`ctx.tagDriven`). The runner marks driven exactly the program's outputs (`setBehaviorDrivenTags(plc.outputs)`
in projectTestRunner.ts), as Play does. A test input is not a driver. So the part ignores an input on a command tag
that no program output drives, and stays in hand mode: a belt keeps running at its authored speed, a diverter
keeps its `diverted` param. To command a device from a test, drive a program input that the program turns into that
output. Holding a source is the common case: to stop a spawner so the line drains before the last checks, give the
program a hold input (`Packs_Run := Line_Auto AND NOT Feed_Hold;`) and set it from the test. Tags that are not commands are read whenever the param names one and comms are on, driven or not: an analog
setpoint (`setpointFor`, a conveyor's `speedTag`) or a despawner's `blockTag`, which is why a test can block a
despawner directly. A blank tag param un-wires the part: it reads and writes nothing, the wiring check leaves it out,
and a blank command tag is never driven, so that part runs on its own params whatever the program does.

**`check-wiring` and the Problems dock count the tests as wiring.** The CLI finds a project's specs the way this runner does (listed, and
unlisted `tests/*.test.json`), and a tag a check reads (as its `tag` or a right-hand `{ "tag": ... }` operand)
counts as read, while a tag an input drives (or a `commsLoss` fault's `statusTag`) counts as written. So a feedback
tag only a test reads, or a despawner's block tag only a test drives, is not an "unread" / "undriven" warning, and
the report says who covers it (`Lane1Blocked: nothing in the scene writes it; written by tests/lane-full.test.json`).
The dock applies the same rule (`coverByTests`, core/project/projectTestTags.ts) to the tests the project keeps, and
drops the covered row.

The editor, command line and standalone viewer share the [project runner](../src/sim/projectTestRunner.ts).
The [Rust scheduler](../engine/observations/src/schedule.rs) orders inputs, fault boundaries,
device presses and recorded actions. Equal times keep their file order within each phase.
The runner delivers a press before the scan and a recorded write after it.
[Rust checks](../engine/observations/src/checks.rs) compare each sampled tag or probe and track
time windows across scans and steps. A branch keeps open intervals and the first decisive sample.
[TestEvaluator](../src/core/project/projectTest.ts) binds the names and formats the verdicts.
A caller can bind a motion reader to inspect a test without changing its inputs or verdict.

Worked example: [`examples/projects/start-stop-motor/`](../examples/projects/start-stop-motor/) is a
start/stop seal-in circuit with `tests/start-stop.test.json` asserting the momentary Start latches
the motor, the seal-in holds after the button releases, and Stop drops it. `npm run test-project --
examples/projects/start-stop-motor` passes; break the latch in `plc/program.st` and the "still running after
release" check fails with the observed value.

## Flow facts

Most of the time lost building a line goes on physical problems no check names: a box falls off a belt, a pusher tips
a box that is coasting to a stop, a tumbling box flickers an eye into a second edge (and a tracking queue slips one
box), a box sits still while the belt under it runs. The sim reports these as **flow facts**: what happened, when,
where and to which part. Facts, never verdicts. An accumulating line holds boxes still on purpose, and that is
listed too, for the reader to weigh; a fact never fails a test and never changes an exit code.

| kind | when | names |
|---|---|---|
| `inside` | a part spawns a body that reaches more than 5 mm into a solid: a deck, a frame, the floor. The solver pushes it out or holds it there, so a spawner set too low shows here at the moment it spawned | the part that spawned it, and in `against` each solid with how far the body reached into it (`depth` is the deepest, m) |
| `through` | something the sim moves directly reaches more than 5 mm into another part's solid, or the floor: a driven link of a machine (an arm, a pusher, a carrier), or a load a gripper holds. These bodies are posed, not pushed, so nothing stops them and the run shows no other sign. One record per pair, reported when it starts and again, same `id`, with its `duration` (`ongoing` when the run ended first); a pass of the same pair within 30 s of the last is counted in it (`count`), as a loop's carriers pass one chute after another. Only a body that moved on the step is asked, so a link parked inside a solid ends its record when it stops. A machine's own solids are not asked about, nor the holder's for a held load | the moving part, its `link` (or the held `cargo`), `against` the solid, `depth` the deepest it reached (m), and `seated` when one part is seated on the other (its `parent`) |
| `dropped` | a box (not a pallet) that was clear of the floor for 0.2 s reaches it (bottom below 0.03 m) and is still there 0.25 s later. Not a box that starts on the floor, one a holder sets down, or one a sink on the floor takes as it lands | the conveyor it was last over (else the part that spawned it), and the height it fell from |
| `lost` | a body is culled below the world (it fell off the edge of the ground) | the same |
| `tipped` | a body's up axis passes 40 degrees from vertical; again only after it has righted itself (under 20) | the conveyor under it, the angle |
| `flicker` | a sensor beam's raw hit (before any normally-closed inversion) reads clear for under 100 ms between two blocked periods by the same body. A short gap between two different boxes is not one; repeats within 1 s are one record with a `count` | the sensor part and beam link, the gap, and the part's BOOL tags that toggled during it (what the program saw) |
| `stalled` | A box stays within 1 cm for 1 s while the surface under it runs. On a flex conveyor, each case uses the speed of its supporting zone. Boxes backing up on the same conveyor share one record until no box has stalled for 2 s. The same `id` gains a `duration` at the end, or `ongoing` if the run ends first. | The conveyor, the first stalled box’s surface speed, the peak simultaneous count (`boxes`) and the solids each box touched when it stopped (`against`). Contacts exclude the conveyor’s own decks, the floor and other cargo. |
| `failed` | a robot's job ends on a failed step: a checked Grip that held nothing 0.3 s after it closed, a Wait for whose limit ran out, a Move to a waypoint the robot lacks. The robot's Fault tag says only that it failed | the robot, the job and step (both counted from 1), and why |

Each record is `{ id, kind, t, at: [x, y, z], cargo?, cargoPart?, part?, ...detail, message }` (`FlowFact` in
`src/core/flow/flowFacts.ts`, where every threshold is a named constant with its reason). The tracker is pure and
deterministic: the same run gives the same facts. It runs after every physics step inside `SimWorld`
(`src/sim/flowFacts.ts`), reading only what the step already computed (the batched pose snapshot, the beam hits the
behaviors were handed, the live conveyor speeds) and, for `through`, a query of the world as the step left it
(`src/sim/drivenContacts.ts`), so it moves nothing: a run's bench-sim fingerprint is the same with
it or without it (`new SimWorld(..., { flowFacts: false })` is the A/B lever). Memory is bounded: state per live
body and per beam, and at most 2000 facts, with a count of any past that.

Where they show up:

- **`test-project`** prints one line per test, `flow facts: 1 tipped, 1 flicker, 2 stalled` (or `none`), whether it
  passed or failed. A test that passes while tipping a box may still hide a physical problem. For a failing test, the facts
  up to its earliest failing check are listed right after that check's lead-up, under `physical facts before the
  failure`. `--json` carries `facts` per test.
- **`npm run check-flow -- <project-folder> [--test <name>] [--seconds 30] [--input <tag>=<value>[@<t>]]... [--json]`**
  runs the scene and its own program and lists the facts grouped by kind. `--test <file>` uses the test's
  inputs, uses, actions, faults and duration without evaluating its checks. Shortening the run with `--seconds`
  skips events that start after the last simulated input step. An `--input` sets a program input the way a test's `inputs` do (e.g.
  `--input Start=true@0.5 --input Start=false@1`), on top of the test's when both are given. Exit 0 whatever the facts, 2
  usage, 3 the project does not load or cannot run.
- **The running app**: the sim worker ships the facts its steps collected on each posted frame (`flowFacts` on the
  `frame` message, `src/sim/protocol.ts`), and `SimClient.flowFacts` (`src/core/flow/flowFactLog.ts`) keeps the latest
  record per id for the run: kept after Stop, cleared by the next Run, and it notifies only when a frame carried a
  fact. The agent tool `get_problems` returns the newest 50 as `flowFacts`, apart from its problems and counts. The
  Problems dock does not list them: it lists what to fix.
- **The in-app Tests overlay** shows the same per-test summary line as `test-project`, and for a failing test the
  facts up to its earliest failing check (`src/editor/project/testFacts.ts`).

The **Events** tab (the **Simulation Events** command) shows physical events from the live run, newest first.
Its badge counts events even while another tab is open. A red dot means a breakpoint is enabled. Click a row to select the
part and frame the recorded location from the direction you are looking, between 1.5 and 6 m away. Search by part name, id or `#` followed by a cargo id. Choose **Export JSON** to download the
filtered rows, overflow count, session breakpoints and most recent hit. The tracker keeps up to 2,000 records.

**Record** beside the simulation controls opens settings, storage use and export. Recording starts
automatically with Play unless disabled. The control reads **REC** during capture and **Recording off**
when disabled. During a run, choose **Replay** from the dropdown to show the timeline under the toolbar.
When paused or stopped with recorded samples, click **Replay** directly or use its arrow for settings and export.
Manual pause leaves the timeline as it is. A breakpoint opens it and Resume closes it.
The view stays at the live pause until you choose a sample. Selecting an event row only focuses the camera and selects the part. Use the row's
rewind button, a coloured timeline marker or the slider to pause and seek. The amber Replay label
shows how far back you are and stays visible across dock changes. The camera stays movable. Step between samples or play back at
0.1× to 2×. **Return to live** restores the paused present. Resume continues from there. Only the viewport
and the replay controls show history. The controller, external links and ordinary Watch remain live.
Stop keeps the recording until the next run, project change or part definition session. Replay uses the
current scene, so review before editing the layout.

**Inspect simulation step** opens the replay inspector. While you drag the slider the viewport shows
samples. When you stop, a worker reconstructs the nearest physics step and checks the run through
the next recorded checkpoint or the end. The step number appears when verification succeeds.
You can step in either direction one physics tick at a time. The inspector shows the sampled
Watch values beside the reconstructed PLC values. Without a Watch selection it lists up to
64 PLC variables. **Pin values** keeps one column for comparison across steps or branches
until you clear it or leave replay. If input capture ended, or verification fails, the available samples still play.

**Create branch** continues from a verified step in an isolated simulation. This starts after the
selected step and before commands logged at that boundary. Later inputs from the original run
are excluded. Use **Step** or **Play branch** to advance. The branch can run past the recording.
For a single local PLC, pause the branch and open **Branch program** to try a compatible edit.
**Apply to branch** keeps the existing memory and wiring. The project program and live PLC
remain unchanged. **Back to recording** returns to the step you branched from. Seeking elsewhere,
leaving replay or resuming the original run discards the branch. Exports use the original recording.

**Resume from here** takes the paused simulation back to the verified step and removes the later
recording. Everything then works as in any run: move or pin boxes, press buttons, walk, force
variables, edit the program online and press **Play** to record on. Forces and the attached program
are the ones of that step. Scene and program edits made later stay in the project. A later
program edit has to be applied again. If the state cannot be reproduced, a notice says so and the
simulation stays where it was. The button is off for a stopped run, a branch and a shared run you follow.
Projects with JavaScript parts do not offer it.
An external PLC is not rewound. It keeps its present state and its current values are sent again.

The recorder targets 20 samples per second, skipping samples when busy. A dedicated worker encodes the
Live Share frame format with snapshots every five simulation seconds. Whole segments expire after ten
simulation minutes or when the estimated packet storage exceeds 64 MiB (16 MiB with a coarse primary
pointer). This budget excludes worker and playback scratch space. Poses interpolate between samples.
Values hold until their next sample. Gaps hold the last frame. The first 64 Watch names are selected
when recording starts. The **Recorded Watch values** table uses the editor's latest PLC update
at each sample and can miss short pulses.
Use a breakpoint for a specific transition. Events continue to be logged with recording off.

Beside the sampled frames, the recording keeps every change of a tag between the parts and the controllers,
exact to the step (`src/core/live/tagChanges.ts`). That covers what the parts are handed (the program's outputs and
the links' values) and what each part writes (sensors, feedback). The [Rust session](../engine/world/src/session/tags.rs)
and the script host's `BehaviorBus` capture each transition at the step boundary. The editor and
[`record-project`](cli.md) retain one-step pulses between samples. Both hosts send batches
of at most 16,384 changes before the next frame when a large bank changes together.
Long names and text values can make a batch smaller. The history is capped at 500,000
changes. When older frames expire, or past the cap, the oldest changes are folded into the values they left, and the
history says from which time it is exact. When recording resumes, the Rust session supplies the current
values as a new baseline. The script host retains the latest values while recording is off.

The same Watch selection also has a scan history. The controller checks the selected variables
after each completed scan, including several releases in one physics step. The agent tool
`inspect_recording` lists the exact intervals in `scans.ranges`. Ask `inspect_recording` with `signal` and
`source: "plc"` to read one of them. A concurrent `trace_tags` can watch different variables.
The recording retains up to eight intervals, 100,000 changes and two million UTF-16 units of names
and text in the changes. A program replacement or restarting capture starts a new interval.
Each publication holds up to 4,096 changes and 65,536 UTF-16 units. Overflow discards that batch,
counts the lost changes in `changesOmitted` and starts a new interval at the next baseline.
An unsupported or oversized selection sets `unavailable`. Coverage ends at the last observed
controller boundary, which can precede the last physics frame.

**Save recording** downloads the retained range. Choose **Save clip** to set the start and end in seconds.
The 128 MiB file limit includes the header, frame packets and any replay inputs. If the selected
range exceeds it, choose a shorter clip or leave **Include replay data** off.
The local `.oiprec` file contains a JSON header followed by binary frames, including sampled signals and
the available events in range. The header's `tags` holds the exact tag history for the clip: `exactFrom`, `start` (each
tag's value at the clip's start) and `changes`, as `[time, tag, value, part?]` rows with `part` present when a part
wrote the tag. The optional `scans.ranges` contains the selected PLC values at each retained
interval's start (`initial`), its `from` and `to`, any `missing` names and the changes
as `[time, scan, tag, value]`. Each scan number counts releases in execution order starting
at one when capture begins. Clipping updates the initial values and preserves the scan numbers.
Special REALs use `{"real":"-0"}` and the same form for NaN and both infinities.
The ordinary recording contains no scene assets or resumable physics state. From the repository
root, run `node scripts/read-recording.mjs run.oiprec` to print a summary and one JSON line per sample, with each
tag change as a line of its own (`"change": true`) before the first sample after it.
Each selected variable change has its own line with `scan` and a zero-based `range`.
Add a cargo id as the last argument for just that trajectory and Watch values. For a deforming parcel the sample
includes `shellBounds` beside `position` in either listing. The same field appears in replayed cargo state.

### Saving a recorded run as a project test

Give the agent tool `manage_test` (`action: "from_run"`) a name and explicit checks, for example

```json
{
  "name": "Dock stop opens the contact",
  "duration": 6,
  "checks": [{ "at": 2.5, "tag": "EStopDock", "equals": false }]
}
```

Use `inspect_recording` (`includeInputs: true`) to choose times for the recording at hand. The agent tool divides completed
step counts by the recorded rate. It requires that rate when creating a test. Duration defaults to
the recorded prefix. A longer duration runs on without new interventions. If capture cut off early,
extending past the cutoff requires `allowPartial`. The test uses the project's current program,
library and layout. It carries no scene copy or recorded program. Its checks must pass before it
is kept. Check `saved` in the result. A failed check or a project change during the test prevents saving.

Buttons and switches become `uses`. The optional `actions` array stores other interventions, each with
`at` in seconds and a `type`. Actions at the same time keep their order. PLC actions follow the scans due
for completed steps and precede the next physics step.

| Type | Additional fields |
|---|---|
| `writePlcVars` | `values` maps variable names to one-time values |
| `forceTag` | `name` and `value` for a single manual write |
| `setForces` | `forces` replaces the full held table. An empty object releases all forces |
| `controlMachinePlc` | `name` is the virtual PLC name. Choose `stop`, `start`, `restart`, `disconnect` or `connect` for `action` |
| `freezeBody`, `holdBody` | Authored cargo `partId` and a boolean `frozen` or `held` |
| `moveBody` | Authored cargo `partId`, `position` and `rotation` (unit quaternion or null) |
| `setHoldTarget` | Authored cargo `partId`, `position` and `rotationY` |
| `setPilotBody` | `position` as an XYZ triple in metres, or null to leave |
| `cameraResult` | What a Vision Camera read. `partId` and `taken` (simulated seconds of the picture), then any of `reads` (labels that came into view), `boxes` (a count) and `box` (`x`, `y`, `angle`, `length`, `width`, `height`, `label`). A test has no picture to read, so it gives the result |

PLC action values are booleans, finite numbers or strings. The runner refuses a missing target.
Use the exact virtual PLC name from **Machine PLC**. In a run with virtual PLCs, `$project`
addresses the project PLC. For example, a test can interrupt traffic
on a receiver's network while the receiver keeps scanning.

```json
{
  "actions": [
    { "at": 2, "type": "controlMachinePlc", "name": "ReceiverPLC", "action": "disconnect" },
    { "at": 5, "type": "controlMachinePlc", "name": "ReceiverPLC", "action": "connect" }
  ]
}
```

`stop` suspends scans and `start` resumes them with the saved PLC state. `restart` resets
the PLC to its initial state and starts scanning again. The operation applies to all programs
on that virtual PLC. The other controllers and the simulation clock keep running.

Runtime body IDs, external process images, dispenser commands and mid-run scene or program changes
are reported as unsupported. Inspect the first 50 omissions and the total before choosing
`allowPartial: true` to test just the supported interventions.

**Deterministic replay check.** Run `node e2e/verify-reproduce.mjs` to capture a minute of the
palletizing demo in Chromium and reproduce it in locked-down Node with the same Rust Wasm build.
The live PLC has its own worker. Node scans inline. Add `--bench` for alternating headless measurements
with and without input capture. These timings exclude compilation, rendering and browser messaging.

Input capture starts with Play when recording is enabled. Stop keeps the in-memory log until
the next run, project load, part definition session or editor close. Read it through
`SimClient.readRun()` or use the [agent tools](agent-tools.md). It holds the starting scene and
ordered commands at the number of completed physics steps. It can include program source and external
writes. The worker keeps repeated writes. Pause, stepping and speed only affect scheduling.
A force or write follows the scans due for the completed step, including scans already requested on
the PLC thread. Classify new worker messages in `src/sim/runInputs.ts`.

Once per simulated second the worker hashes the typed controller memory before the next scan can
start, then the cargo poses, linear and angular velocities and observable part outputs after physics.
Replay reports the first mismatching checkpoint and checks the final world separately. An earlier
difference can escape detection between checks or inside a script or solver. Use the same app and part
versions. These checks do not establish compatibility across builds or physics backends.

The log reserves an estimated 64 MiB for inputs and checks in addition to the starting scene. Reaching
that limit or switching off recording ends capture and keeps the prefix. So does attaching an external controller
module in the script worker. Restart to capture from the beginning. The visual timeline and `.oiprec` export remain
independent. The input log stays in memory and is left out of a saved recording unless **Include replay data** is
ticked.

**What was done by hand.** The worker notes each intervention at the step it took effect: a box frozen, held, moved,
picked up or put down, a button or dispenser operated, a variable forced or written
([core/flow/interventions.ts](../src/core/flow/interventions.ts)). Scene edits, tag ownership, a link's writes and the
person walking are not noted. The replay strip marks them with a diamond, apart from the events' dots, and repeats of
one action on one target within a second are one mark (a drag is many moves). An event on the same box or part after
one says so under its details (**After: Froze Case 2 at 2.03 s**), and so do `get_simulation_events` and
`get_simulation_events`. When input capture stops (the input log's limit, a fault, a compiled controller module in the script worker, or recording
turned off), the strip says **Exact replay until** that time, with the reason on hover, and hatches the track after it.

**A replayable recording.** With **Include replay data**, the file's header also holds `replay`: the app build it was
saved on and the input log, which carries the starting scene with its part code and the PLC program source. Share such a
file only where the program may go. The log runs from the start of the run to the first checkpoint at or after the
clip's end, at most a simulated second past it, so the whole clip replays and the replay is still checked at its end.
`npm run replay-recording -- run.oiprec` replays it locked down, without the editor, and prints `verified`, the
checkpoints checked and the first mismatch; it exits 1 when the replay does not match. Add `--at 14.8,14.825` for the
state at those times, as `inspect_recording` (`times`) gives it (`--include`, `--variables`, `--match`, `--cargo`, `--parts`,
`--window`). A file saved on another build can replay differently: the answer says `sameBuild: false`, and a mismatch
then names the build as the likely reason. `read-recording` lists the replay data's build, length and input count, never
its contents.

The reproduction gate exercises the agent bridge before and after Stop. It checks a timer edit
against the original run and verifies that the next Play and a project change clear the log.

An event's actions open from the **⋯** button at the end of its row or
by right-clicking it. Ignore its kind on one component, on a particular sensor beam when available,
or everywhere. **Ignore rules** lists the project's rules and lets you remove them. **Show ignored events**
reveals the matching rows and replay markers without enabling pauses. Ignore rules take precedence
over general and repeat breakpoints. They do not affect PLC change or zone arrival breakpoints.
Rules are undoable project edits shared with collaborators. The visibility toggle is local. Ignored
events still count toward the 2,000-record limit and remain in recordings and agent queries. Everywhere else
that lists events marks them instead of dropping them: `test-project`, `check-flow` and the Tests overlay
count them apart in the summary (`2 stalled, 3 ignored`) and tag their lines `(ignored)`. `check-flow --json`
lists their ids in `ignoredIds`, and `get_problems` gives each one `ignored: true`. Facts never decide a test,
so a rule changes what is listed, never a verdict.
The Events JSON download follows the current filters.

Open **Events → Breakpoints → Add breakpoint** to choose a category. The panel lists only configured
rules. The Events tab shows a red dot
when a breakpoint is enabled. Personal rules are remembered locally by the same project key as Watch (document ID
when available, otherwise the project name). Agent settings and hit history are session-only.
Breakpoints do not change the shared project or the PLC program. Right-click a Watch row or a
Scene Tree component to start with its key or component selected. Right-click a bound Inspector tag
to pause on a change, choose a Boolean edge or open the custom builder. A quick choice arms the
breakpoint immediately if the key is valid. Otherwise the builder explains what needs attention.

**On trigger** defaults to **Pause simulation**. Choose **Log only** to record hits in Events and
mark them with a diamond on the recording timeline without interrupting playback or a step request.
The breakpoint list shows a pause icon or a diamond beside each rule. Both actions count hits and
capture PLC values. If a physical event matches both actions, it pauses and appears once in Events.
The latest 2,000 hit markers are retained for the run.

Search across inputs, outputs and internal names. Suggestions include the declared type when known,
connected components and the current value during a run. Arrow keys move through the matches,
Enter selects one and Escape closes the list. The picker shows up to 60 matches at a time.
It resolves capitalization and single-instance aliases to the controller's watch keys.
For compact arrays the picker shows one example per column and its declared index range.
Type a specific cell such as `Eye[9999]` or `Cells[-1].Ready` to watch that element and find its connected components.

- Choose a PLC change, rising edge or falling edge to compare consecutive samples. Edges require
  Boolean values. An initial value alone does not count as an edge.
- Choose **PLC comparison** for a number, Boolean or single-quoted string. Add rows and choose
  whether all or any must match. Ordered comparisons require numbers. **Within range** includes both
  bounds. For a Boolean, choose **Remains TRUE for...** or **Remains FALSE for...** to set a hold.
- **Structured Text condition** accepts a read-only subset such as
  `MotorRunning AND NOT Fault AND Count >= 10`. It supports parentheses, comparisons,
  Boolean operators, fields and fixed array indices. Calls, assignments and arithmetic are unavailable.
  The builder flags unknown names, incompatible operands and non-Boolean results before saving.
  A key available only in the live watch table must be selected during a run.
- A comparison or expression triggers once when true, after any continuous hold in simulation seconds.
  Replay seeks to the start of the hold. The condition must become false before it can trigger again.
  **Simulation time** triggers on the first step at or beyond the chosen time.
  PLC and time rules can have names. **Trigger only once** disables the rule after a hit.
  Check it again to rearm it.
- **Product ? Falls to the floor** triggers on a confirmed drop. The defaults cover any product
  anywhere. Choose a product type or restrict Location to the last conveyor, or to the spawning
  component when there was no conveyor. A tip can also filter by product. Stalls are grouped by
  conveyor and share a duration. **Trigger only once** disables an event rule after its first hit.
- **Equipment** covers sensor flicker and robot failures. **Advanced** covers overlap at spawn,
  passing through a solid and falling below ground. **Simulation** triggers at a chosen time.
- **Zone** watches entry or exit for one
  detection zone per rule, optionally for a single cargo ID. Multiple rules can watch different
  zones or both transitions on one zone. An exit means a previously observed
  product is absent at the next zone sample, including when it was removed.

From an event's actions, choose **Pause when this happens again** to match that event on the same component
and link, regardless of cargo ID. The panel also lists PLC change and arrival rules set by an agent. Uncheck a rule to suspend it, or remove it with the cross.
The pencil edits a custom rule. An unavailable component or watch key is flagged beside the rule.
The builder rejects duplicate conditions. Hit counts measure triggers in the current run, survive a
rename and reset at the next start. **Disable all** suspends every rule. **Restore enabled** resumes the checked rules.
**Clear all** removes the rules and asks for confirmation when custom or agent-set rules would go too.

A red dot in the Scene Tree and Inspector marks a component with an enabled rule. When a rule pauses the simulation,
the editor selects the matching components. **Focus component** frames them in the viewport.
The pause banner shows the rule, pause time, hit count and sampled values for PLC conditions.
A red marker on the recording timeline marks the pause. **Rewind 2 s** seeks back from the pause,
limited to the available history. **Step** and **Resume** return to live simulation. **Replay from here** plays
from the event start or shows the last sample if the recording ends there. The highlighted Events row marks
the current pause. Click a breakpoint row to focus its associated components when available.
**Resume**, Stop or stepping past the hit dismisses the banner and
keeps the last hit in the run log. **Set by agent** identifies rules configured through the agent tools.

Breakpoints trigger at the first step that confirms a matching event. Its start time can be earlier, for example
when a box has been still for the selected stall duration. Merged episodes trigger once. A zone watches arrivals
by cargo id, including bodies present on the first observed step. A PLC breakpoint compares the exact watch key
once per physics step. A change that reverses within a step is invisible. Monitoring a variable can slow large
programs because the worker synchronizes the controller and reads its memory each step. Zone and variable hits
appear alongside physical events in the Events panel. Pausing the simulation does not pause
an external controller.

The demo cell gives a stall per row at the row former's blade stop, which is the accumulation it is built for, and
a flicker per row as a case settles against the stop. A box line that runs off the end of its belt gives a `dropped`
per box. Collecting facts costs a small fraction of a step even with a thousand cargo bodies in the scene.
`e2e/verify-flow-facts.mjs` gates the app side.

## Physical gotchas

A test runs real physics, so a program that is right on paper can still meet what a real line does:

- **A push on a coasting box can tip it.** A pusher or diverter that fires while the box is still coasting to a
  stop (the line stopped by a lane-full or a Stop mid-push) hits a box that is decelerating rather than riding at
  belt speed, and it can rotate or fall over instead of sliding off cleanly.
- **A tumbling box can flicker an eye.** A box that rocks or tips under a beam can clear and re-block it in a few
  milliseconds, which a program reads as a second rising edge: a second box counted, a second divert queued. A
  program that counts edges should debounce its eyes, for example count a new edge only after the beam has been
  clear for about 150 ms (a TON on the clear state), as a real one would. Both of these show up as flow facts (above): a `tipped` and a
  `flicker` naming the eye and the tag that toggled, listed before the failure they lead to.
- **Test it.** Write a test that stops the line mid-push (drive `Stop`, or block the lane's full eye, timed to happen
  while a box is under the diverter) and checks the counts and the alarm afterwards: `always` the sorted counts
  never exceed the spawned count, and, once restarted, each box still reaches its lane (a `passed` probe per lane).

## In the app

The editor runs a project's tests in place: run all, red/green per check (`sim.runTests`,
`TestResultsOverlay.tsx`). The agent's `run_test` uses the same run. Run Project Tests is in the Simulation menu
on the desktop, the Project menu in a browser, and the command palette.
Play and the test batch compile the same [physics plan](guided-physics.md)
from the open project and its part library.

Choose **New Project Test…** to open the [test dialog](../src/editor/components/AddToProjectDialog.tsx).
Paste a test or drop a `.json` file. The dialog validates it like `manage_test` (`action: "save"`) and warns about unreachable
inputs and existing tests it would replace. **Copy prompt** includes the test format, scene details,
PLC tags, program text and test names. Review that content before sharing it with an assistant.
After a run, the bin beside a test name removes it after confirmation. Adding or removing a test
creates no undo step.

The editor starts a dedicated worker (`projectTests.worker.ts`) with a copy of the project and any
additional registered parts. Closing the results overlay cancels the run and terminates the worker.
If the worker cannot start, the same loop (`projectTestsLoop.ts`) runs on the page and blocks the
editor during each test. `verify-project-tests-ui.mjs` checks worker startup and cancellation.

## Test limits

Tests use declarative JSON. A check can compare a tag or probe against another value, tag or probe.
Checks are independent. A time window uses simulated seconds, so to check behavior until a button
press, use the scheduled time of that input as `until`. Tests can replay operator actions in the
simulation. They do not drive the editor UI.
