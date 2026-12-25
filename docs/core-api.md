# OIP Core API

The [TypeScript entry point](../src/sim/coreApi.ts) opens projects, edits drafts
and runs experiments without an editor, renderer or network service. OIP Script
defines equipment. IEC programs control it. A Core client chooses the project,
the proposed changes, the interventions and the evidence to collect.

## Try it

From the repository root with Node 24 and the project dependencies installed, run

```sh
node examples/core/verify.mjs
node examples/core/verify.mjs 2
python examples/core/factory.py
npm run --silent core -- --schema
```

[verify.mjs](../examples/core/verify.mjs) edits the Jam Detection example in memory,
compares belt speeds, injects a stuck sensor and branches a run. The injected failure
is intentional. [factory.py](../examples/core/factory.py) uses the Python standard
library to place 20 conveyors in one edit and check a controller before committing.

For an interactive session run `node scripts/core.mjs examples/projects/jam-detect`.
The initial reply names the loaded session. With no path the process waits for
`{"op":"open"}` or an open request containing a project. Paste these requests
one per line into a process started with the Jam Detection path.

```jsonl
{"op":"begin","session":"s1","revision":0}
{"op":"edit","session":"s1","draft":"d1","edits":[{"op":"update","id":"belt","params":{"speed":1.3}}]}
{"op":"validate","session":"s1","draft":"d1"}
{"op":"test","session":"s1","draft":"d1","trace":["Eye","BeltRun"]}
{"op":"commit","session":"s1","draft":"d1"}
{"op":"start","session":"s1"}
{"op":"step","session":"s1","run":"r1","steps":30}
{"op":"checkpoint","session":"s1","run":"r1"}
{"op":"restore","session":"s1","checkpoint":"c2"}
{"op":"inspect","session":"s1","runs":["r1","r3"],"tags":["BeltRun"]}
{"op":"close","session":"s1"}
```

Handles in the transcript assume a fresh process. Clients should read the returned
handles. A commit changes the session in memory. Only the host persists the output
of `save`. The command never overwrites its input. EOF releases the engine and workers.

## Contract

The [request types and JSON Schema](../src/sim/apiSchema.ts) share the same
operation names. `capabilities` returns version 1, the schema, supported backends,
faults, binary operations and the maximum worker count. The schema describes
the envelopes, edits and device actions. Nested project documents, part manifests,
programs, test specs and logs use their existing readers for full semantic checks.
The machine-readable response type for operation K is `CoreReply<K>`.

Each response includes `elapsedMs` and either `{ok:true,value}` or
`{ok:false,error:{code,message,path?,index?,handle?,diagnostics?}}`. Request errors can name
a field path. An invalid bulk edit includes its zero-based index when known.
Other codes include `invalid_project`, `unknown_handle`, `unknown_draft`,
`revision_conflict`, `validation_failed`, `execution_failed` and `disposed`.
The line protocol adds `invalid_json` and `host_failed`. A recoverable error
leaves the process available for the next request.

A completed test can fail an assertion. Inspect `value.passed`, each row's
`ok`, and its `error` or check evidence. A failed check includes its observed
value in `detail` and the failure time where known. Flow facts describe what
happened to cargo and never affect the verdict. Wall-clock timings are diagnostic
and never advance the simulation.

A line can also contain an array of requests. Replies have the same order.
Each request stands alone. Use one `edit` and a draft for atomic changes.
The host executes requests serially, including concurrent calls from TypeScript.
Keep arguments unchanged until their replies arrive. Use `sweep` for parallel work.

### Projects and transactions

| Operation | Arguments and result |
| --- | --- |
| `open` | Optional `project` as a JSON document or serialized JSON. Returns `session`, `revision`, name and repairs. Omit it for a new empty scene. |
| `compilePart` | `manifest` and `behavior` produce the [part validator](../src/sim/validatePart.ts) result with diagnostics and a package on success. This leaves all projects unchanged. |
| `catalog` | With a session, lists available package IDs. Supply `packageId` to get its parameter schema. |
| `project` | Returns the full authored snapshot. In process this is an immutable reference. |
| `save` | Returns serialized project JSON by default, or ZIP bytes for `format:"oip"` using the normal folder codec and PLC file splitter. |
| `begin` | Optional expected `revision`. Returns a session-local `draft` handle. |
| `edit` | Requires `draft` and a nonempty `edits` array. Applies in order, returning I/O reports. Failure discards the whole batch and keeps earlier batches. |
| `validate` | Returns `valid`, `errors` and structured `diagnostics` with part IDs, source lines and columns where available. Pass `backend: 'linked'` to also compile the linked plan for this revision. A rejected binding returns a `linked_binding` diagnostic. The check uses the plan cache and creates no run. |
| `commit` | Validates the draft and replaces the document if its base revision is current. Returns the new revision. A failed commit leaves the draft available. |
| `rollback` | Discards one draft. Existing plans, checkpoints and runs stay usable. |
| `stats` | Revision, handle counts, builds and cache hits for layouts and linked plans, idle controller count. |
| `close` | Releases the session, including all its runs and checkpoints. |

All operations after opening require `session` except discovery and part compilation.
Pass `draft` to catalog, project, save, validate, plan, start, test or sweep to work
on a proposal. Run and checkpoint handles identify their own snapshot. A commit
does not implicitly run tests. A client can decide which checks are necessary
before accepting a draft. Start a fresh draft to reapply a stale proposal.

[ProjectEdit](../src/core/api/author.ts) supports the following changes.

- `define` compiles a manifest and behavior in the project's library. A replacement
  rechecks existing placements. Pass source in its original format.
- `add` takes a stable `id`, `packageId`, optional `name`, `parent`, `position`
  in world metres, yaw `rotation` in radians and named `params`. Tag parameters
  wire equipment. `update` takes an ID and pose or parameter changes.
  Moving a parent carries its descendants. `remove` takes `ids` and removes subtrees.
- `program` sets IEC `source`, optional `scanMs` and a [controller table](../src/core/controller.ts).
  Omitting the table preserves it. Passing null clears it.
  `assignIo` assigns addresses or imports `csv` and optionally takes `poll` register bases.
- `settings` sets the project name, `simHz` or [scene controllers](../src/core/scene/scenePlcs.ts)
  in `plcs`. The API never opens equipment connections. `tests` replaces the saved specs.

### Execution and inspection

`plan` pins a revision or draft and returns a handle. `start` accepts a plan or a
draft, defaulting to the current document. Both report the chosen `backend`.
OIP Script scenes, buildings and controller-only runs use the linked Rust engine when it can bind
the project. A layout that needs a script host picks `general` at bind time.
To require a particular backend, pass `backend` to `plan`. An explicit choice
is final. Every start owns its clocks, mutable
physics and PLC memory. `step` takes a positive integer `steps` and optional `tags`.
It returns step, Hz, scan count, world and PLC hashes and selected tag values.
`inspect` reads several `runs` in order without advancing them. Missing tags
are omitted. The first PLC scan follows the parts' first step.

`input` takes one typed command under `input` and applies it at the current
boundary. Both backends accept `usePart`, `dispense`, `setDrivenTags`, `setTags`, `forceTag`, `setForces`,
`writePlcVars`, `controlMachinePlc`, `setScanPeriod`, `rebindProgram`, `applyProgram`,
`freezeBody` and `moveBody` on supported layouts. The linked backend also accepts `cameraResult`, a Vision
Camera's reading, because a run without a view has no picture. A failed simulation step requires a new
run or a restore.

For an external controller, `setDrivenTags` supplies the complete list of
command names under `tags`, including individual elements such as `Eye[9999]`.
Include any local PLC outputs that should remain connected. Send the list at
attachment and when the wiring changes. `setTags` then supplies the external
image as an object mapping names to values. A bound false bit and an unbound
bit have distinct `driven` results. An empty external image clears all
overrides, while an empty name list disconnects the command inputs.
Both commands participate in checkpoint restore and replay.

`applyProgram` edits the running program in place. Pass the complete Structured Text
as `source`. The run keeps its variables, timers, forces and physics, and the next
scan uses the new code. With `warm: true` only `RETAIN` variables keep their values.
The edit can add variables, which start at their initial values. It has to keep the
existing variables, the declared I/O and the tasks
([details](plc-typed-storage.md#added-variables)). In a general run it cannot add
variables. An edit the controller
cannot take returns `invalid_edit` and leaves the run as it was. A syntax error names
its line and column. To try a fix on a failure, step to just before it, take one
checkpoint, and for each attempt restore it, apply the source and step on. A linked run
needs no checkpoint: `restore` takes the step itself.
The project keeps its own program until a draft changes it.

For an attached PLC, `rebindProgram` replaces the controller's selection of
part signals. Pass the exact declared spelling under `wired.inputs` and
`wired.outputs`. A sole program instance also accepts its unambiguous bare
names. Specify `controller` for a named controller. The command retains
declared scalar I/O, completes pending scans and keeps PLC state and forces.
The selection is available on local controllers without machine parameters,
peer connections or program links. Update the complete driven list when
changing which tags a part should read. `setScanPeriod` sets the project
program's scan period in seconds. Explicitly scheduled tasks retain their
own intervals. A missing controller, a network-only slot or a controller
with fixed wiring rejects a selection before completing any pending scan.

```ts
await api.request({ op: 'input', session, run, input: {
  type: 'rebindProgram', wired: { inputs: ['Lamp[9999]'], outputs: ['Eye[9999]'] },
} })
await api.request({ op: 'input', session, run, input: { type: 'setDrivenTags', tags: ['Eye[9999]'] } })
await api.request({ op: 'input', session, run, input: { type: 'setScanPeriod', periodSec: 0.02 } })
```

| Backend | Scope |
| --- | --- |
| `linked` | Rust world plan for OIP Script projects. Adds `fieldInput` for a held PLC input and `reloadPackage` for run-local OIP Script logic. A transfer requiring a script host reports an error. |
| `general` | The script-capable fixed-step engine, including SES parts and named hand-device links. |

`motion` returns independent `Uint32Array` cargo IDs and `Float32Array` poses
in row order. Each pose contains XYZ in metres followed by the XYZW quaternion.
On either backend `frame` also includes shape and device data. The CLI encodes each
typed array as `{type,base64}`. In-process clients receive typed arrays directly.

`checkpoint` returns a handle, step, method and optional fallback reason.
`restore` creates a new run from that checkpoint. Call it repeatedly to branch.
Method `copy` stores the state itself, so a restore costs the same at any step.
Method `replay` stores the inputs up to the step, runs them again from the start and
verifies the result. Its cost grows with the step number. Runs that cannot be copied
use it.

On a linked run, `restore` also takes `run` and `step` in place of `checkpoint`. It
creates a new run at that earlier step and leaves the first one as it is. No checkpoint
has to be saved beforehand, and the run may have failed since. The result is the state before
any inputs given at that step, so repeat or change them on the new run. Linked runs keep up to
16 MiB of copies as they step, and the restore continues from the nearest one, checking
the recorded digests on the way. To debug a failure, read the step number in its error, restore a
step shortly before it, apply the fix and step on. General runs refuse a step.
`recording` exports the run from either backend. Pass the complete object as
`log` to `replay` for a new verified instance. Linked recordings include the
pinned project, step rate, ordered commands, one checkpoint per simulated
second and both final hashes. Each automatic recording check precedes commands
submitted at that step. The final hashes include commands at the last step.
The Rust verifier reconstructs the recorded revision independently of the
currently open project. Keep logs with the matching engine version.
Replay accepts self-contained API recordings and refuses external modules,
structural scene edits and incomplete logs. Compare hashes within one backend and
version. `release` drops one `handle` for a run, plan or checkpoint.

### Reload OIP Script in a linked run

Use `compilePart` to build the initial package, put it in `project.packages`
and place it in the scene. Open the project and choose `backend: 'linked'` on
`plan`. Pass the returned plan handle to `start`. For a running instance, send
the existing **package ID** and complete replacement **source text**. The
[sorter benchmark](../scripts/bench-core-reload.mjs) includes a working client.

```ts
const edit = await api.request({
  op: 'input', session, run,
  input: { type: 'reloadPackage', pkg: { id, behavior } },
})
if (!edit.ok) throw Error(JSON.stringify(edit.error))
const step = await api.request({ op: 'step', session, run, steps: 1 })
if (!step.ok) throw Error(step.error.message)
const frame = await api.request({ op: 'frame', session, run })
if (!frame.ok) throw Error(frame.error.message)
console.log(step.value.scans, frame.value.tags?.[partId])
```

`partId` identifies one placement. Read its output tags from `frame` for
the current step. A PLC input read through `step` or `inspect` can still show
the preceding image. The PLC period and the world step can differ.

The linked Rust world compiles the source and checks every placement before
installing it. The next step runs the new logic even with unchanged inputs.
The run retains its clock, PLC memory, device state and physics. Ordered ports,
array sizes, local feedback, parameters, typed state layout, machine modes,
geometry and physical components must remain compatible. To change the binding
or persist a successful edit, use `define` in a draft and commit it.
Start a new plan to run that revision. On rejection the Core API compares
declarations with the pinned project and reports the first differing field
when visible in the compiled declaration, such as `geometry.links[0].name`.
The linked engine also checks the typed storage layout.

- A general run, a package with no placement, non-OIP source or extra package
  fields return `invalid_request` with the field path. Pass only `id` and `behavior`.
- A compiler error returns `invalid_edit` with package diagnostics, including
  the source location when available. An incompatible binding returns
  `execution_failed`. A rejected edit leaves the last accepted code and
  recording intact. Correct the source and retry on the same run.
- Only this run changes. Its recording keeps the original project and each
  accepted source edit at the current step in submission order. A checkpoint
  taken after an edit includes it even before the next step. Older checkpoints,
  sibling runs, the plan and the authored revision keep their own state.
  A JSON round trip through `recording` and `replay` preserves the same boundaries.

### Verification and experiments

`test` uses saved tests or a supplied `specs` array in the
[project test format](project-tests.md). Request `trace` tag names and `cargo`
sample times in seconds to collect evidence. Tests use the linked world
when it supports the project and the requested observations. Unsupported
cases run in the general engine. A failing assertion is final on either backend.

`sweep` runs variants against one `test` or a fixed `seconds` duration
(default 10). Each variant has a unique `name` and can override `params`
by part ID or add `inputs`, `uses`, `actions` and `faults`.
Supported faults include `sensorStuck`, `actuatorDead`, `commsLoss` and
physical `jam`. Results preserve request order, including individual errors.
Completed trials include final hashes, measurements, check outcomes and flow counts.
The schedule must allow at least one step. Inputs, uses, actions and faults
need a simulation boundary before the last observation. For example, at
60 Hz an input at 0.999 seconds is too late for a one-second trial.
Within a worker, eligible variants share a linked Rust project plan.
Each starts with fresh simulation state. Parameter changes bind a fresh
layout. Projects with JavaScript callbacks and operations on individual hand
devices use the general engine, where compatible variants can share a
verified prefix before the first changed event. A failed check or simulation
error stays with its variant. The Node adapter retains workers across calls with `jobs`
from 2 to 8. Default 1 executes in the session itself. Each worker holds its
own copy of the latest project, so larger pools require more memory.
Closing a session retires any workers still holding one of its revisions.

## Embedding and ownership

```ts
import { createCore } from './src/sim/coreApi'
import { lockdownRealm } from './src/core/realmLockdown'

if (!lockdownRealm()) throw Error('Sandbox unavailable')
const api = await createCore()
try {
  const reply = await api.request({ op: 'open' })
  if (!reply.ok) throw Error(reply.error.message)
  const { session } = reply.value
  console.log(await api.request({ op: 'stats', session }))
} finally {
  await api.dispose()
}
```

Use the repository's Vite graph in a dedicated realm. The Node helper
[`openCore`](../scripts/lib/core.mjs) starts Vite once, locks the realm,
declares the shipped catalog, and installs parallel workers. Other hosts must
provide built-ins before opening older projects that depend on them. Use
`request` for typed callers, `dispatch` for unknown data and `openFiles` for
an archive, legacy document bytes or folder entries. A legacy multi-scene
document must first be split using the [project reader](projects.md).
A [controller module](controller-module.md) runs in a linked plan where the
host can give it a worker of its own, as in the editor. Node has none, so
validation there reports a program error. No request grants filesystem or network access.

An embedding can pass a `parallel` adapter to `createCore`. Its
`run(batch, session)` receives a checked project snapshot and must return
one row per variant in order. Workers call `runExperiments` with `jobs: 1`
in their own locked realms. The optional `release(session)` frees resources
when the session closes or the host shuts down.

The [document layer](../src/core/api/author.ts) owns immutable project snapshots,
drafts and revision checks. The [plan cache](../src/sim/apiPlans.ts) keys
layout compilation on the ordered parts and package collections. Changes to
test schedules, controller source or clock settings preserve that layout.
Equipment edits retain unaffected placement objects and cached parameter checks.
A changed layout rebuilds the coupled physics plan because guards, feeds and
sensor dependencies can cross part boundaries. Each world binds its own bodies.
Compiled PLCs return to a bounded idle cache only when their run releases them.
Registry scopes select the project's own definitions for each synchronous call.

The [Rust plan](../engine/world/src/instance.rs) shares a prepared factory and
controller images across native instances. The [WebAssembly adapter](../src/sim/webProjectInstances.ts)
uses the same commands. A saved test and a linked plan for the
same revision share one binding. A new revision needs a new binding because
it includes the program, clock and test definitions. Rust owns step order,
signal exchange and physics.
The general runtime uses the existing fixed-step host and project checkpoint
code. The [test series](../src/sim/apiTests.ts) serves the editor and MCP.
The [experiment runner](../src/sim/experiments.ts) also backs `sweep-project`.

### Adapters and migration

| Client | Shared implementation | Responsibility of the client |
| --- | --- | --- |
| Editor and MCP | [Equipment](../src/core/api/equipment.ts), [subtree removal](../src/core/api/removeEquipment.ts), [I/O assignment](../src/plc/sceneIo.ts) and test series | Check permissions, resolve selection, submit edits through the store and display progress. |
| Folder CLIs | Project reader, part compiler, removal, I/O assignment and experiment runner | Read permitted paths, show diagnostics, persist requested changes and set exit codes. |
| Persistent Node host | Typed operations and immutable session revisions | Choose the initial path, encode binary replies and provide locked workers. |
| Rust and WebAssembly | Bound project plans, fixed steps, branches and saved tests | Supply the catalog and project bytes and own instance lifetimes. |

The session API does not control a live editor or publish a draft to a room.
To migrate another editor operation, move its calculation into the layer that
owns the inputs and call it from both the draft and the store. Keep undo,
collaboration and autosave behind the store's edit gate. To apply a verified
proposal to a live document, the host would also need to compare the current
document with the snapshot it exported before committing one undo step.
The revision in a detached session only detects changes inside that session.

Authoring, general replay and experiment orchestration use the TypeScript
host. New native execution paths should first reproduce the existing test
verdicts and input ordering on the same projects. Keep the general path
available for unsupported scripts and physics transfers.

For reproducible measurements run `node --expose-gc scripts/bench-core.mjs`
and `npm run bench-sim -- examples/projects/jam-detect --seconds 10 --warm 2 --reps 4`.
The first measures editing, setup, retained memory and repeated experiments.
It times 1,000 two-second Jam Detection trials in ten batches after warming up,
checking the world and PLC hashes on every result. Heap samples cover the host
process's main JavaScript isolate after garbage collection. Pass a worker count
as the last argument to measure parallel execution. The second command checks
the existing step benchmark and its fingerprint.

### Measure a linked script edit

Run `node scripts/bench-core-reload.mjs` in the repository root for the
in-process Node adapter. Add `--stdio` to launch the persistent
[JSON-lines host](../scripts/core.mjs) and include request encoding, pipes,
reply serialization and client parsing. Add `--smoke` for a 16-zone check.

Both paths use linked Wasm. The [sorter fixture](../src/sim/fixtures/oipSorter.ts)
has 10,000 zones, 30,002 I/O points and a 100 Hz PLC. After four warmups,
each of 24 samples starts with generating the changed source. It includes
`input` validation, compilation and installation, one `step` with hashes and
`Lane`, then a `frame` request and verification of all 10,000 outputs. One
scan must pass, `Lane` must be zero and only the previously latched zone
9,999 and the new offset may be high.

| Client on Node 24.13.0 | Median | p95 | Median during builds | p95 during builds |
| --- | ---: | ---: | ---: | ---: |
| In-process Core | 10.48 ms | 11.93 ms | 19.79 ms | 22.20 ms |
| Persistent JSON lines | 21.01 ms | 25.71 ms | 31.30 ms | 34.66 ms |

The table measures the full edit through verified outputs on one machine.
The repeat ran during background builds with a refreshed Wasm module.
Both the module and system load changed between runs.
The benchmark reports initial `compilePart`,
`open`, `plan` and `start` together as setup. Host startup, discovery, setup,
the two steps that prepare each latch, restore and replay are outside the
edit samples. No editor, model inference or network service is involved.
After the edits the benchmark checks the input log, restores a checkpoint
and replays a JSON copy of the recording. All three runs must match outputs
and both hashes at step 85 and again after 2,000 more steps.
The [native benchmark](../scripts/verify-engine/benchSorterEdits.mjs) measures
the same workload directly in the release executable.
