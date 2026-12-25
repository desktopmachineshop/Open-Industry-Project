# AGENTS.md

This is the guide for AI coding agents working in this repo. Claude Code reads it through `CLAUDE.md`, which only
imports it. Human contributors will find it useful too, but [CONTRIBUTING.md](CONTRIBUTING.md) is where they should
start. Keep it short: rules and pointers here,
background in `docs/`. Add a section only when a convention isn't obvious from the code.

Comments in code say what it does and why, briefly: keep the reason for a choice (a measurement, the bug a guard
prevents), and leave dates and "used to" history to the commit message. Don't restate the code, and capitalise a
word only where misreading it causes a bug. Write plain short sentences: no figures of speech ("pays for it", "for
free", "earns its place"), no code cast as a character, no chains of semicolons and dashes. Docs describe the
system as it is: no "Status: shipped" banners or build logs, and a finished plan becomes a description or is deleted.

oip-web is an industrial-automation simulator (conveyors, sensors,
PLCs) with a TypeScript editor, a Rust + CEF desktop app for Windows, Linux and macOS (`apps/native/`), and Rust simulation and
rendering modules compiled to both native code and WebAssembly. See [physics migration](docs/physics-migration.md),
[engine architecture](docs/unified-engine.md) and [desktop app](docs/native-desktop.md). Rebuild WebAssembly
with `npm run build-engine` or `npm run build-renderer` when changing the corresponding Rust source.

## Commands

| Task | Command |
|------|---------|
| Dev server | `npm run dev` (vite, `/` = landing, `/app/` = editor) |
| Unit tests | `npm test` (vitest, `src/**/*.test.ts`, node env) |
| CLI tests | `npm run test:cli` (vitest, `scripts/cli-tests/*.test.{mjs,ts}`, subprocess CLI integration tests) |
| Typecheck | `npm run typecheck` (`tsc -b`) |
| Lint | `npm run lint` (`eslint src`) |
| All PR checks | `npm run check` (every no-browser check CI runs; `-- --quick` skips the build and the collab server) |
| Prod build | `npm run build` (checks models and part sources → tsc → vite build → optimize-assets) |
| Prod preview | `npm run preview:prod` (dist + the real host config) · `npm run preview:slow` (same, throttled) |
| E2E gates | `npm run build && npm run gates` (curated must-pass list) · `npm run gates -- --all` (triage the whole fleet) |
| Live smoke | `npm run smoke-prod` (the deployed site's headers + brotli wasm; runs in deploy-pages.yml) |
| Desktop dev | `npm run native:dev` (Vite HMR inside the Rust + CEF window; `-- --no-rust` skips Cargo rebuild) |
| Desktop build & package | `npm run native:build` (→ `apps/native/target/desktop/`) · `npm run native:installer` (Setup.exe on Windows, .deb and AppImage on Linux) · `npm run native:package` (MSIX, Windows only) · `npm run native:verify` (native parity and live window gates). See [docs/native-desktop.md](docs/native-desktop.md) and [desktop.yml](.github/workflows/desktop.yml) |
| Edge speed | `npm run edge-bench` ([docs/cdn-runbook.md](docs/cdn-runbook.md)) |
| Eager-JS census | `npm run eager-census` (the first-frame JS graph by source module; `-- --no-build`, `-- --top 40`) |
| Step profile | `npm run profile` (where the time goes on reload, after the cover lifts, opening the PLC dock, the ladder face, Problems, Play and Stop, on an 800-part reference line; `-- play dock`, `-- --stations 1000`, `-- --project line.oip`, `-- --no-build`) |
| Dev on prod assets | `OIP_DEV_PROD_ASSETS=1 npm run dev` (serves `/models` + `/textures` from `dist/`) |
| ST oracles | `npm run st-oracle` (MATIEC) · `st-oracle:ed3` (STruC++) · `st-oracle:xml` · `st-oracle:openplc` · `st-oracle:dry`; on Windows `wsl -u root -- bash scripts/oracle-wsl.sh all` |
| PLC in the loop | `npm run openplc-loop` (OpenPLC over Modbus TCP) · `npm run openplc-loop:cells` (OpenPLC as a second controller beside the program) · `npm run s7-loop` (snap7 over S7) |
| Headless CLIs | `catalog`, `check-part`, `add-part`, `edit-part`, `edit-rig`, `remove-part`, `duplicate-parts`, `rename-tag`, `set-program`, `assign-io`, `add-module`, `check-module`, `snap-part`, `solve-robot-pose`, `shot-part`, `shot-project`, `inspect-glb`, `import-model`, `import-urdf`, `validate-project`, `check-st`, `check-wiring`, `check-layout`, `test-project`, `build-test-project`, `check-flow`, `bench-sim`, `replay-recording`, `capabilities`, `build-part-sdk`, `build-parts`, `bake-walls`, `sdk-usage`, `retired-kinds` |

The headless CLIs, the oracles and the PLC loops are documented in [docs/cli.md](docs/cli.md): no browser, real exit
codes, the door an agent or a pre-commit hook uses. Never hand-edit a project's scene.json; use `add-part` /
`edit-part` / `remove-part` / `snap-part --write`.

Prioritize accuracy in the running 3D simulation. Check positions, travel, contacts, transfers, sensor edges
and PLC timing against independent expectations in physical units. For example, prove the box reaches the
beam before checking when it clears. Repeatability and native/Wasm agreement alone cannot show accuracy.

Check routine UI changes in the app or with temporary tests. Keep a few end-to-end checks for essential
workflows and lasting tests for failures people may miss, such as wrong live values, lost work or permission
bypasses. Keep compatibility and performance budgets covered. Check existing coverage before adding a test.
Leave layout and wording to review. Missing UI translations fall back to English and can be contributed separately.

## Hosting

`www.openindustryproject.org` is the `oip-web` Cloudflare Pages project; a push to `main` deploys it
(`deploy-pages.yml`, which then runs `smoke-prod` and `edge-bench`). `public/_headers`, `public/_redirects` and
`public/404.html` are the production config, and [e2e/_edge-server.mjs](e2e/_edge-server.mjs) replays them locally.
**Keep a top-level `404.html`:** without one Pages goes into SPA mode and answers a not-yet-propagated chunk with the
landing at 200, which the `/assets/*` immutable header then pins for a year. DNS is on Cloudflare;
`collab.openindustryproject.org` is an unproxied A record to its own VM. There is one hosting target, so nothing in
the build is host-conditional. Measurements and hosting traps: [docs/cdn-runbook.md](docs/cdn-runbook.md).

## Measuring and budgets

Background for all of this: [docs/e2e-and-budgets.md](docs/e2e-and-budgets.md).

- **Never judge load or asset behaviour from `npm run dev` or `vite preview`.** Neither applies the host config, and
  dev serves unoptimised assets. Use `OIP_DEV_PROD_ASSETS=1 npm run dev`, `npm run preview:prod` / `preview:slow`, or
  the gate [e2e/verify-first-load.mjs](e2e/verify-first-load.mjs).
- **Never judge mobile performance from an emulated phone.** The MOBILE preset in
  [src/render/quality.ts](src/render/quality.ts) is unmeasured; `?bench` ([src/editor/bench.ts](src/editor/bench.ts))
  on a real device is the instrument.
- **`npm run build` fails on a budget** (asset sets in `optimize-assets.mjs`), and **`npm run gates` on a draw
  budget** ([e2e/verify-draw-budget.mjs](e2e/verify-draw-budget.mjs)). Raise one deliberately, in the commit that
  grew it. The eager JS ([scripts/lib/eager-js.mjs](scripts/lib/eager-js.mjs)) has a loose ceiling and a jump check:
  the build fails when the first-frame JS grew more than one change normally adds since the last local build. When it
  fails, run `npm run eager-census` to see which modules; accept intended growth with `npm run eager-check -- --accept`.
- **A budget that improves on its own is unearned until you can name the mechanism**: find what got merged, dropped
  or skipped.
- **A gate that counts the scene waits on `window.__oip.assetsBusy()`**, never a timed wait or a two-sample hold.
- **Typecheck cache:** `tsc -b` caches in `.types/*/tsconfig.tsbuildinfo`, and a stale cache can pass locally while
  CI fails. Near a deploy, delete `.types/` and re-run.

## Vendor boundary (copyright and EULA)

Project policy: minimize any chance of infringing copyright or breaking a vendor's licence. When
a choice is unclear, take the conservative one. Concretely:

- **Build from public standards and generic ideas only**: IEC 61131-3, the PLCopen motion blocks and PLCopen XML 2.01,
  described in our own words (never the standards' text, tables or figures). Project trees, Find, cross-reference and
  tag lists are generic; a vendor's instruction set, data types, language extensions, file format or UI layout is not.
  So the engine has no vendor dialect, no vendor language extensions (PROPERTY, VAR_INST, REFERENCE TO, THIS^,
  AND_THEN), no vendor-flavoured PLCopen export and no vendor motion library's names or ramp shapes; don't add them, or
  a renamed copy.
- **No commercial vendor software in development or testing**: no CODESYS, TwinCAT, Studio 5000 / Emulate, TIA Portal
  or Ignition as an oracle, a test target, a source of fixtures or screenshots, or a side-by-side reference. The oracles
  are open source (MATIEC, STruC++, OpenPLC, snap7, libplctag's ab_server), kept outside the app by the GPL boundary
  (THIRD_PARTY_NOTICES.md).
- **One exception, an interop check**: one of our protocol clients or servers may be run against a vendor runtime the
  tester is licensed to run, to check that the connection works (it connects, finds the tags, values travel both ways
  with the right types). The check tests our side of the wire only. It never decides what a PLC program means, and
  nothing the vendor's software produced (output, exports, screenshots) enters the tree. It is never a benchmark:
  no timing or capacity of the vendor's software is measured or published. Ask before starting a vendor service or
  changing its run mode.
- **No vendor-derived data or behaviour**: nothing captured from a vendor's software, and no behaviour fitted to its
  output. Where IEC leaves a choice open, the engine's rule is ours and documented as ours.
- **Connecting is fine**: protocol clients talk to equipment the user owns (Modbus, OPC UA, S7, SLMP, ADS through the user's
  own TcAdsDll, EtherNet/IP through libplctag). Reading another tool's spellings on input and writing IEC is fine.
- **No vendor's interface either**: a PLC or a compiler that is to run in the app conforms to the app's own interface
  ([docs/controller-module.md](docs/controller-module.md)). What adapts one to it lives outside this repository: no
  adapter, symbol format, runtime contract, build output or name of one goes in the tree. Gated by `vendorNeutral.test.ts`.
- **Claims**: "a subset of IEC 61131-3 ... not certified"; never "compliant", "certified" or a logo. Vendor names only
  to identify a product (THIRD_PARTY_NOTICES.md lists the marks), never as our specification ("as CODESYS does").

## Architecture: layered, with enforced import boundaries

`src/` is split into layers whose dependencies are **enforced by
[eslint.config.js](eslint.config.js)** (`no-restricted-imports`) - a lint error here
means you crossed a layer, not that you used the wrong path:

- **`src/core/`** - headless simulation/scene/PLC logic. **No** DOM, graphics APIs, React, physics bindings,
  or downstream (`sim`/`render`/`editor`) imports. Must stay portable & deterministic;
  this is the code shared with the native surface.
- **`src/sim/`** - commands, snapshots and the script worker. May import only `core`, the Rust simulation modules
  and `plc`. The [Rust world](engine/world/src/lib.rs) runs linked projects natively and in Wasm.
- **`src/render/`** - scene compilation, camera and input. Uses `core`, asset decoders and the Rust renderer. No React or simulation imports.
- **`src/editor/`** - React UI; may use every other layer.
- **`src/plc/`** - Structured-Text PLC engine.
- **`src/collab/`** - Yjs live editing. It drives the editor store, so it may import `editor` and `core`, but not
  `sim`, `render` or `plc`.

When adding code, put it in the lowest layer that can hold it and respect the bans -
e.g. use `core/geometry/affine.ts` for portable transforms.

**The four big classes compose owned state; don't put fields back on them.** `WgpuView`
([view.ts](src/render/wgpu/view.ts)), `EditorController` ([controller.ts](src/editor/controller.ts)),
`SimWorld` ([world.ts](src/sim/world.ts)) and `EditorStore` ([store.ts](src/editor/store/store.ts)) are composition
roots: each area keeps its fields in an object it owns, in its own module, held as a `readonly` field (e.g.
`Session` in wgpu/session.ts, `CameraState` in controller/camera.ts, `CargoRegistry` in sim/cargoRegistry.ts,
`UndoHistory` in storeHistory.ts). An area's functions take their own state plus a narrow dependency type (a
`Pick<...>` of the class, or a small interface), never the whole object. New state goes into the owner of its area,
or a new owner, not onto the class; a member is public only because something outside the class needs it. A field an
e2e script reads or patches by name stays reachable as a forwarding accessor marked `/** @internal test hook */`;
keep those working, and don't add one for anything else. Fields many areas genuinely share (renderer, scene, store,
sim handles) stay on the class. App.tsx mounts the viewport via `createView` (everything else uses `IRenderView`,
render/api.ts), and `SimWorld` is imported only in `src/sim/` and the project-test runner (projectTestRunner.ts);
eslint enforces both.

## Where things live

- **Custom parts** - start with [OIP Script](docs/part-authoring-guide.md#oip-script) for PLC tag logic, edges,
  timers, state machines, physical components, catalog controllers and drawings. See [accumulation conveyor](examples/oip-script/accumulation-conveyor)
  for a beam, drive, encoder and local feedback, [tracked rollers](examples/oip-script/roller-conveyor) for
  typed functions, records, arrays, spatial math and instanced meshes, [belt transfer](examples/oip-script/belt-transfer)
  for sweeps, lofts and slotted plates in `draw`, [blade stop](examples/oip-script/blade-stop) for a joint
  and [profile rail](examples/oip-script/profile-rail) for extrusions, sweeps and meshes.
  Put joints and hand-authored links in `manifest.json`. Edit generated links in the `geometry` block
  of `behavior.oips` ([shelf rack](examples/oip-script/shelf-rack)). See
  [cycle-counter](examples/oip-script/cycle-counter) and `npm run check-part -- --capabilities` (JSON).
  For indexed I/O and persistent state see [array-io](examples/oip-script/array-io) and the
  [Rust runtime](docs/oip-runtime.md). After `npm run native:headless:build`, run `npm run verify-oip` for
  native and Wasm parity. Measure kernels with `npm run bench-oip-script` and full steps with `npm run bench-oip-world`.
  Check a sequence with `npm run check-part -- <folder> --test <folder>/sequence.json --json`.
  Over MCP, use `get_part_sdk({ capabilities: 'oip' })`, `get_part_sdk({ example: 'cycle-counter' })` and `check_part`.
  The JavaScript Part SDK (`behavior.js`, `part.js` and callback types in [packages/part-sdk/](packages/part-sdk/)) is
  frozen at level 63 (`JS_SDK_FROZEN_LEVEL`, enforced by `npm run build-part-sdk -- --check`). Existing JavaScript parts
  run in compatibility mode until support for them ends on February 1, 2027. Keep the
  [authoring guide](docs/part-authoring-guide.md) in step with manifest and OIP Script capabilities.
- **`docs/`** - design docs for the non-obvious systems. Read the matching doc before reworking an area:
  `architecture.md` (one core, two shells), `scene-composition.md`, `part-sandbox.md` (SES + Compartments, folder
  grants, network consent), `ladder.md`, `motion-control.md`, `plc-typed-storage.md`, `renderer-parity.md`
  (scene updates, rendering and GPU verification), `cdn-runbook.md`
  (hosting measurements and texture-residency numbers; read before spending effort on load performance).
- **`apps/native/`** - the Rust + CEF desktop shell for Windows, Linux and macOS (`oip-native` for the DirectX 12, Vulkan or
  Metal viewport and Chromium UI, `oip-headless` for native simulation, replay, and PLC program analysis). Projects with `behavior.js` parts
  run in a script worker inside CEF.
- **Agent tools** in [src/editor/agent/tools.ts](src/editor/agent/tools.ts) are available through the desktop
  [MCP server](apps/native/src/services/mcp.rs) at `http://127.0.0.1:5189/mcp`. The server starts disabled.
  Settings > Connections > Agent connections enables it for the session. Agent edits go through the
  store's own paths, one "Agent: ..." undo step each; a new tool is one entry in `AGENT_TOOLS`. Read
  [docs/agent-tools.md](docs/agent-tools.md) and [docs/native-services.md](docs/native-services.md) first.
- **Live link** ([native service](apps/native/src/services/live.rs) and [editor client](src/editor/links/liveLink.ts))
  shares running program values with local clients. It starts disabled. Settings > Connections > Live link
  enables it for the session. Clients need a token. Writes, forces, run control and program loading have
  separate permissions. [docs/live-link.md](docs/live-link.md) defines the interface. Keep client-specific code
  and formats outside this repository. See `apps/native/services.test.mjs` and
  `cargo test --manifest-path apps/native/Cargo.toml -p oip-native`.
- **Network cameras** ([engine/gige](engine/gige), [native service](apps/native/src/services/cameras.rs) and
  [editor side](src/editor/links/gigeCamera.ts)) show scene cameras to vision software as GigE Vision devices
  ([docs/native-services.md](docs/native-services.md#network-cameras)). The live link and the Vision Camera's
  reader apply the camera's exposure in `applySensor` (partCamera.ts) and the device in `image.rs`: change both together.
  The switch is what the person wants: only the person turns it off, never an error, a reload or an edit. Work from
  public information, never from a licensed copy of the standard.
- **A project's tutorials are data only** ([docs/project-tutorials.md](docs/project-tutorials.md)): a step names a
  place and a condition from the fixed lists in [projectTutorial.ts](src/core/project/projectTutorial.ts). Never give
  the format a selector, a script or an action, and never make a step act for the person. A step's `actions` are not
  that: each is a thing the person does, with a condition that checks it. A step's `view` frames the camera, and a
  ring scrolls the panel its place is in to show it. Those are the exceptions: no step of a tutorial file may edit
  the document or operate the run. An agent's
  walkthrough ([walkthrough.ts](src/editor/tutorial/walkthrough.ts)) may operate the run (`run`: play, pause, stop)
  on the person's press and never edits. `manage_tutorial` turns each `run` into a wait, so the file format never gains
  an action. Start and Restart, which the
  person presses, put the tutorial's `start.program` back as one undo step. A new place or condition
  is an entry in the core list and one in [projectSteps.ts](src/editor/tutorial/projectSteps.ts).
- **The PLC panel is [PlcPanel.tsx](src/editor/components/plc/PlcPanel.tsx)**: it owns the program file and the window
  (text editor, status lines, file menu, the organizer column with `PlcOrganizer` / `LadderView` / `LadderVariables`,
  and the controller's faults). It pops out only from the pop-out button in its header, and a dialog opened from the
  popup mounts in that document ([dialogHost.ts](src/editor/dialogHost.ts)). Ladder chords are the keymap's `ladder`
  mode. The engine reads IEC 61131-3 only; a saved `stDialect` is a compatibility marker that refuses the program at
  run time and keeps its text (docs/projects.md).

## Dev / prod foot-guns

- **SES `lockdown()` runs in the page and the sim worker**, so part code can run sandboxed
  ([docs/part-sandbox.md](docs/part-sandbox.md)). Every intrinsic is frozen, so in any module: never assign a property
  an intrinsic prototype also has (`map.get = ...` throws; use `Object.defineProperty`), and never fill a
  `new Array(n)` hole by hole in a hot loop (~25x slower frozen; `.fill()` first). Unit specs run locked down too,
  except those that fake timers or say `@unlocked-realm`. Anything the host hands part code is a copy, and anything it
  keeps from part code is a `hostCopy`.
- **A project part has one behavior file.** Keep its source format. Saving just the script in a linked folder
  hot reloads compatible changes. An invalid save leaves the last good behavior running.
- **Edit a catalog part's `behavior.oips` or `rig.json` directly.** Run `npm run build-parts` to update
  the compiler cache in `src/core/parts/oipBuiltins.generated.ts`. CI checks it with `--check`.
  If a project has `part.js`, edit that source or a shared module it imports and run
  `npm run build-parts -- <path>`. This writes `behavior.js` and `manifest.json`.
- **JavaScript callbacks run on every step (`step`) or when inputs change (`react`).** A reactive part is not called on a
  step where nothing the host hands it differs from its last call and it did not ask with `ctx.again()`. What it last
  commanded stands ([partSleep.ts](src/sim/partSleep.ts), the authoring guide's "`react`" section). An encoder is
  counted by the host on the steps a part waits through (`ctx.countTravel`,
  [travelCount.ts](src/sim/travelCount.ts)), with one advance a step whether or not the part was called. Anything new the
  host hands a part must be passed to `SleepState.waits` and compared in [Rust](engine/signals/src/reactions.rs), and must make `stillWaiting` (the test that leaves a waiting part
  out before its input is put together) answer false, or a reactive part never hears it change. Only a part that was
  called has its conveyor surfaces written to the physics table (`ConveyorFacets.syncPart`), so nothing else may write
  a surface entry during a run. A first-party reactive part must give the same run with `wakeAllParts`. Gated by
  `partReact.test.ts`.
- **After changing a first-party part, re-record it: `npm run parts:record`.** It runs `scripts/part-corpus.mjs`
  (every shipped part version must still load and behave as recorded; `test-corpus/` is append-only) and, when a model
  or texture changed, `scripts/bake-part-assets.mjs` (`public/part-assets/<sha256>.<ext>`, append-only, never delete
  one). Their tests fail otherwise.
- **Edit `scripts/optimize-assets.mjs` only when the optimizer itself changes.** Asset versions hash its bytes, so any
  edit, even a comment, re-versions every model and texture for every visitor and needs a part-asset re-bake.
- **The PLC runs on the typed engine, built by the Rust compiler (`engine/plc-compiler`).** Read
  [docs/plc-typed-storage.md](docs/plc-typed-storage.md) first. A body is written as a WebAssembly module, and a
  construct the emitter cannot write is a compile error that names it. Semantic correctness is held to external
  open-source IEC compilers (MATIEC and STruC++, `wsl -u root -- bash scripts/oracle-wsl.sh all`), Rust arena layout
  invariants (`layout::verify_record` and `layout::verify_regions`), and hand-verified tests for oracle blind spots
  ([rustBlindSpots.test.ts](src/plc/rustBlindSpots.test.ts)).
  Program text from a room is never evaluated: a name or a literal reaches a body through the constants its imports
  read by index (`wk`), never as code. Measure with `npm run bench-sim -- <project>`
  (fingerprint must not move), A/B in one process for anything under ~20%. Anything a program remembers between scans
  goes in the arena, or is put back in `HostedController::restart` ([controller.rs](engine/plc-host/src/controller.rs)): a second run of a program
  restarts the controller it had, and state left out carries into that run. Gated by `restart.test.ts`.
- **A reader of the open program asks the program worker; it does not check or compile on the page.** Checking costs
  about 19 ms per thousand lines and compiling about 30, and readers run at every pause in typing and every scene
  edit. [programWorkerClient.ts](src/editor/program/programWorkerClient.ts) answers three questions off the main
  thread: `surfaceFor` (what the program declares, for the Inspector's tag fields), `checkFor` (its problems, for the
  text editor's lint) and `factsFor` (all the Problems panel asks, [programFacts.ts](src/editor/program/programFacts.ts)).
  Hand it the program as the store holds it (text, table, scan time): `controllerFor` reads the whole text too. A new
  question is a function of the ask in [programWorkerAsk.ts](src/editor/program/programWorkerAsk.ts), which the worker
  and the page's fallback both call. All three go to one worker ([programService.ts](src/editor/program/programService.ts)),
  one at a time with the lint first, so the program is read once for all of them; a new kind of question joins that
  queue. The worker compiles on the typed engine, as Play does. Play
  still compiles on the page, once per attach.
- **A running program's value table (`plcWatch`) may be a Proxy over a copy of the controller's memory**
  ([core/watchTable.ts](src/core/watchTable.ts), docs/plc-typed-storage.md "The watch table"). `table[key]` and
  `key in table` are fine. Never `Object.keys`, `Object.entries`, spread or `for..in` one: a large program holds
  half a million values. Use `watchKeysOf` / `forEachWatchValue` / `watchKeyCount` / `overlayTable`, and
  `withWatchValue` to show a written value. A block's inputs and own variables are answered by name and not listed. Keep what you derive from the keys per key set (`keySetOf`,
  core/watchKeys.ts), since the table is a new object on every send. A program's own `watch` (and a link's `tagView`)
  is built whole on every read: read it once, or read named values with `LocalPlcLink.tagReader`. In the unit tests
  listing a table throws (`refuseWatchListing`); the app cannot refuse it, since React's dev build lists props. Gated
  by `largeWatchBudget.test.ts` and `watchPlan.test.ts`.
- **Two I/O binding rules are ours, not IEC's** ([src/plc/DEVICE-IO.md](src/plc/DEVICE-IO.md)): the first PLC scan
  follows the parts' first step (so a normally-closed input reads TRUE on scan 1; changing this moves every bench-sim
  fingerprint), and a controller running one program instance also answers to its variables by bare name. Add any
  by-name surface through `LocalPlcLink` (`aliases` / `tagView`), never by matching `Inst.` prefixes yourself.
- **Nothing after the parts phase of a step may write a part's tag.** The [Rust bus](engine/world/src/bus.rs)
  supplies the completed image to the next PLC release. In the script worker, write tags in `tickBehaviors`
  through `BehaviorBus.setPartTags`. A separate [PLC worker](src/sim/plcThread.ts) can start the next scans
  during physics. Writing a tag later would change the result with the number of workers. New scan inputs in
  that host go through `PlcWorldPort` and the [shared buffers](src/sim/plcThreadWire.ts). See
  [device I/O](src/plc/DEVICE-IO.md#the-program-scans-on-a-worker-of-its-own), `plcThread.test.ts` and
  `verify-plc-thread.mjs`.
- **App-level actions live in [src/editor/commands.ts](src/editor/commands.ts)**: label, enablement and behaviour, once.
  The toolbar, overflow, context menu and command palette all render that list. `core/keymap.ts` owns
  chords and joins by id. A command sets `accelerator` (handled by `acceleratorCommand` on desktop) or `keys` (the app binds it), never
  both, or the keystroke fires twice.
- **Only authoring writes the document; operating never does.** The store's edit gate
  ([store.ts](src/editor/store/store.ts) `commit` → `documentChanged`) decides what is an edit: a change to the scene minus
  what the current run owns (`documentOf`). Only that gets undo, autosave, folder writes, room-feed lines or a demo
  fork. Use operates a device and never writes a param ([controller/pilot.ts](src/editor/controller/pilot.ts)
  `idleUsePart`). Run or session state never enters `scene.parts` except as run-owned cargo, marked run-owned before
  the commit that adds it; other session state is store state overlaid in `editTargetViewScene`.
  [docs/document-and-run.md](docs/document-and-run.md). Gated by `verify-run-cargo-not-edits.mjs`,
  `verify-walk-session.mjs` and the "edit gate" block in `store.test.ts`.
- **A reaction to a scene edit must cost what the edit touches, not the scene.** A drag streams ~60 scenes a second.
  In the view a reaction is a `SceneConsumer` ([viewSceneConsumers.ts](src/render/viewport/viewSceneConsumers.ts))
  declaring the parts it `reads` (checked against [SceneDelta](src/core/scene/sceneDelta.ts)) and an idle `audit()`; a pure
  derivation of parts is a `memoParts.ts` memo. [docs/scene-change-consumers.md](docs/scene-change-consumers.md).
  Gated by `verify-interaction-budget.mjs`.
- **Text an editor component shows goes through [src/core/i18n.ts](src/core/i18n.ts)**: one `defineMessages` table
  per file, `t()` while rendering (never at module scope: a locale installs at boot, after modules load), a count as
  a `{ one, other }` plural, a sentence with an element inside as `tNodes` ([i18nNodes.tsx](src/editor/i18nNodes.tsx)).
  Never build a sentence from fragments. What a program or file matches exactly (tags, IEC keywords, part ids,
  units, key names) stays literal, marked `i18n-ok`. `/app/` opts out of browser page translation on purpose; the
  browser's Translator API translates the messages instead ([autoTranslate.ts](src/editor/autoTranslate.ts)), with
  English as the fallback and a Settings choice. `node scripts/i18n-scan.mjs <file>` lists a file's strings.
- **An app shortcut lives in [src/core/keymap.ts](src/core/keymap.ts); never compare `e.key` for one inline.** That
  includes a key a gesture reads while it is in flight (the axis keys, `axisKeyOf`). A key a widget uses for itself
  (Enter to commit a field, arrows in a list, Tab in a menu) is compared in the widget. Spatial keys
  (tools, snapping, WASD) match `e.code` (position, so AZERTY works); the Ctrl family matches `e.key` (undo on the
  printed Z). Modifier matching is exact, so a key held through a modal gesture needs `anyModifiers`, or it goes dead
  under Shift and its keyup is swallowed. `Escape` and the face-snap `Alt` are `fixed`: documented in the table, never
  routed through the resolver. Rebinding goes through `resolveKeymap(overrides)` ([keymapPrefs.ts](src/editor/keymapPrefs.ts)).
- **Rust owns GPU resources.** Update [SceneTable](src/render/scene/table.ts) through its row operations.
  A slot's numeric row can change on growth or compaction. Keep the slot and resolve `rowOf` when submitting.
  Rebuild GPU bindings and recorded commands that reference replaced buffers. Check
  [renderer parity](docs/renderer-parity.md) and the project churn tests before changing resource lifetimes.
- **A project's part definitions live in one place: its library** (`store.userPackages`; on the desktop,
  `<project>/parts/<slug>/`). The registry is derived from it (`adoptProjectLibrary` replaces, never merges); editing
  a built-in forks it into the library; the parts shelf ([docs/parts-shelf.md](docs/parts-shelf.md)) is copied from,
  never read live. Don't add a second home for parts: two homes whose winner is load order leak across projects.
  A project holds one scene and its own copy of every part it uses. Built-ins carry `origin.app` and never
  update automatically. A folder stores the program one file per POU under `plc/` in manifest order.
  Use [projectFormat](src/core/project/project.ts) on save. Projects use version 9 in memory and save as 9,
  10 with device PLCs or 11 with machine parameters. Read [docs/part-sources.md](docs/part-sources.md) and [docs/projects.md](docs/projects.md)
  before changing how parts or projects are stored. In the Catalog ✎ session the document's scene is parked in
  `packageEdit.document`: code that means the document reads `documentSceneOf(state)`. A new project-reading CLI reads
  the folder through `scripts/lib/projectFolderFiles.mjs` and declares built-ins (`scripts/lib/builtIns.mjs`) before
  it validates.
- **A rig link's pose has one resolver**: core `rigWorldPosesInto` / `rigLinkLocalPoseInto`
  ([src/core/rig/rigPose.ts](src/core/rig/rigPose.ts)). Never bake a param-driven offset into a link at build time. Which
  fields a param, joint or script owns is `linkFieldOwnership` (rigLinkOwnership.ts), and the Inspector and gizmo lock what it says.
- **Flow facts are facts, never problems** (core/flow/flowFacts.ts, core/flow/flowFactLog.ts). They reach `get_problems`'
  `flowFacts`, the Tests overlay, `test-project` and `check-flow`, never the Problems dock, an error or warning count, or
  a test verdict, since an accumulating line stalls on purpose. Gated by `verify-flow-facts.mjs`.
- **A CLI or gate that loads modules through vite imports `createServer` from
  [scripts/lib/cliVite.mjs](scripts/lib/cliVite.mjs)**, which turns off the HMR port and file watching. Gated by
  `cliVite.test.ts`.
- **`src/render/` edits force a full page reload in dev** (`oip-render-full-reload` in [vite.config.ts](vite.config.ts)):
  partial HMR on a live WebGL/WebGPU context corrupts it. Don't re-enable HMR for render.
- **`/app/*` is cross-origin isolated (COOP/COEP), in dev and prod**, for SharedArrayBuffer (the PLC worker). Anything
  cross-origin inside the app (iframes, CDN scripts, hot-linked images, fonts) is blocked unless it opts in via
  CORS+CORP; keep app assets same-origin. Vite dev strips headers on 304s (the `coiHeadersOn304` plugin works around
  it; Safari kills the worker otherwise). The app shell is `Cache-Control: no-store`; relaxing it needs a Safari
  re-test (`public/_headers`).
- **"Works in dev, broken in prod" with models or textures**: suspect the prod-only optimizer
  (`scripts/optimize-assets.mjs`) first; it can strip GLB data such as UVs on untextured prims.
- **Stale local builds** can come from a service worker or a dev server. Try a fresh browser profile or restart
  the relevant server. Clearing site data can delete local projects and room ownership tokens.
- **`/app/`'s first frame is static markup** ([app/index.html](app/index.html)'s boot skeleton). styles.css hasn't
  loaded yet, so every rule there names its own `font-family` and `box-sizing` so the handover moves nothing.
- **Pages:** `/` is the landing, `/app/` the editor (deep links like `/app/?scene=demo` must fall back to the app
  shell). `/plc/` is generated by [scripts/lib/plc-page.mjs](scripts/lib/plc-page.mjs) from
  `public/st-capabilities.json`: edit the generator, never `plc/index.html`.

## E2E tests (`e2e/*.mjs`)

Playwright scripts run directly with node (`node e2e/verify-<name>.mjs`); one-off probes are `e2e/_dbg-<name>.mjs`
(gitignored), kept ones move to `e2e/probes/`. Each calls `startServer()` from [e2e/_server.mjs](e2e/_server.mjs),
which handles the server, teardown, the WebGPU error guard and the machine-wide GPU lease. How all of that works:
[docs/e2e-and-budgets.md](docs/e2e-and-budgets.md).

- **Scene screenshots use `cleanShot(page, path)`** from [e2e/_shot.mjs](e2e/_shot.mjs), never `page.screenshot()`
  or a canvas-locator screenshot, which bake in the HUD and overlays. Raw screenshots are for checking UI chrome.
- **For a parallel batch, run `npm run e2e:server` once**; scripts attach to it. `npm run gates` owns its own.
- **A `FAIL` from the GPU guard** records a device error. Check the error in
  [gpuErrorWatch.ts](src/render/gpuErrorWatch.ts) and the commands submitted by the Rust viewer.
- **Headless WebGL uses the real GPU on Windows; the default headless launch never runs WebGPU.** A WebGPU leg
  launches with `launchWebGpu()` ([e2e/_webgpuBrowser.mjs](e2e/_webgpuBrowser.mjs)), never `headless: false`: it
  runs the full browser headless and opens no window. A desktop gate's window opens off screen. `OIP_E2E_SHOW=1`
  shows both, to watch a run. `OIP_E2E_SOFTWARE_GL=1` restores SwiftShader.
- **Check a run's conditions before trusting its timings**: `run-gates` prints CONTENDED RUN when the box was busy.
- **Don't trust a run taken while `src/` is being edited**: HMR (and a render edit's full reload) kills scripts
  mid-evaluate. Let the tree go quiet, or use `npm run preview:prod`.
- **Orphaned processes**. Check the working directory, port and process ID before stopping a leftover test
  server. Leave shared servers and unrelated Node processes running.

## Pull requests

A PR description fills in every section of [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md),
under the template's own headings. `gh pr create --body` replaces the template, so copy the headings into the body.
[pr-template.yml](.github/workflows/pr-template.yml) fails a PR with an empty section and says which
(`PR_BODY=... node scripts/check-pr-body.mjs` is the same check). A PR that changes or removes what an existing test
expects (an assertion, a floor, a budget, a recorded result, a test turned off) also owes a `Test change: <reason>`
line saying why the old expectation was wrong; the same check asks for it. An outside contributor's agent starts
from the `contributing` skill.
