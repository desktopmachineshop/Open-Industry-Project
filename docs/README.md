# Documentation

For setup and pull request checks, see [Contributing](../CONTRIBUTING.md). The
[step-by-step guides](https://www.openindustryproject.org/guides/) cover PLC connections
and building a part from a model.

## Start here

- [Technical overview](technical-overview.md) - the scene format, physics, parts and command-line tools
- [Architecture](architecture.md) - how the browser, desktop and headless tools run a project
- [Core API](core-api.md) - persistent sessions, transactional edits, simulations and experiments
- [Part author's guide](part-authoring-guide.md) - building a custom part with OIP Script
- [Moving a JavaScript part to OIP Script](javascript-migration.md) - preserving PLC connections and testing the replacement
- [Sim-ready models](sim-ready-models.md) - a rig written into a glTF model's nodes, imported as a whole part
- [Projects](projects.md) - what a project holds, how it is saved, and how older ones load
- [Versioning and migrations](versioning.md) - rolling CalVer build identities, decoupled compatibility levels and migrations
- [Command-line tools](cli.md) - the headless CLIs, PLC oracles and PLC-in-the-loop runs
- [Project tutorials](project-tutorials.md) - write a guided exercise and check each step
- [End-to-end tests and budgets](e2e-and-budgets.md) - choose a test server and check load time, memory and draw calls

## Simulation and rendering

- [Simulation engine](unified-engine.md) - fixed steps, signal ownership, compiled parts and checkpoints
- [Rebuilding the engine](../CONTRIBUTING.md#rebuilding-the-engine) - which Rust changes require a new WebAssembly build
- [Simulation clock](sim-clock.md) - how the PLC and physics advance together
- [Guided physics](guided-physics.md) - which conveyor layouts can use guided motion
- [Contact physics and recording compatibility](physics-migration.md) - general collisions, live edits and replay
- [Industrial physics](industrial-physics.md) - contact models, measurements and limitations
- [Factory runtime](factory-world.md) - how the simulation and renderer share a scene
- [Factory simulation checks](factory-checkpoints.md) - reproduce and interpret the measurements
- [World motion](world-motion.md) - how the simulation publishes positions for the viewport and tests
- [Renderer](renderer-parity.md) - the Rust viewport, WebGPU, WebGL 2 and GPU checks
- [Instancing](webgpu-instancing.md) - how repeated parts share geometry and update when edited
- [Industrial rendering](industrial-fidelity.md) and [floor reflections](floor-reflections.md) - materials, lighting and visual comparisons

## Parts and the part SDK

- [OIP Script execution](oip-runtime.md) - how the runtime schedules parts, handles signals and reloads logic
- [Part SDK vocabulary](sdk-vocabulary.md) - terms used in part definitions
- [Procedural geometry](procedural-geometry.md) - building a part's shape from parameters
- [Part gizmos](part-gizmos.md) - the handles a part gives the editor
- [Custom part capabilities](custom-part-capability-surface.md) - which data and operations a part can access
- [SDK geometry flexibility](sdk-geometry-flexibility.md) - render flags and the geometry context
- [Seam resolvers](seam-resolvers.md) - geometry the host computes across neighbouring parts
- [Part sources](part-sources.md) - why every part a project uses is the project's own copy
- [Parts shelf](parts-shelf.md) - sharing parts between projects
- [Cargo bodies](cargo-bodies.md) - cargo that declares its own shape: drums that roll, totes that nest
- [Inline checkweigher](checkweigher.md) and [two-platform pallet scale](pallet-scale.md) - example setups, PLC signals and tests
- [Part sandbox](part-sandbox.md) - how untrusted part code runs

## Snapping and placement

- [Snap connectors](part-snap-connectors.md) - how all snap types describe a connection
- [Snap surfaces](part-snap-surfaces.md), [edges](part-snap-edges.md), [edge mounts](part-snap-edge-mount.md),
  [chains](part-snap-chain.md), [stairs](part-snap-stairs.md) and [cuts](part-snap-cuts.md)
- [Placement staging](placement-staging.md) - the placement preview is the real part
- [Conveyor incline](conveyor-incline.md) - inclined roller conveyors and the yaw-only gizmo

## Editor and scene model

- [Document and run](document-and-run.md) - what counts as an edit, and what a run owns
- [Scene composition](scene-composition.md) - parts, groups and soft parenting, and why reuse goes through parts
- [Scene-change consumers](scene-change-consumers.md) - how the editor limits updates to affected parts
- [Annotations](annotations.md) - labels pinned to a place in the scene, optionally showing a live PLC tag
- [Project tests](project-tests.md) - regression tests for a project's control logic

## PLC

- [Structured Text coverage](st-conformance.md) - supported constructs, differences and limitations
- [Controller modules](controller-module.md) - the module interface, limits and [manifest schema](controller-module.schema.json)
- [Ladder](ladder.md) - IEC ladder as a front end on the ST engine
- [Sequential Function Chart and Function Block Diagram](plc-diagrams.md) - editing, execution and PLCopen XML exchange
- [Motion control](motion-control.md) - the servo model and the PLCopen motion blocks
- [PLC typed storage](plc-typed-storage.md) - how the engine lays out a controller's memory
- [Device I/O](../src/plc/DEVICE-IO.md) - how parts and external PLCs exchange signals

## Desktop, collaboration and agents

- [Desktop editor](native-desktop.md) - the Rust + CEF app for Windows, Linux and macOS with native rendering and physics
- [Standalone Rust simulation](native-world.md) - run projects and saved tests without the editor
- [Factory scene preparation](native-loading.md) - prepare and upload repeated stations
- [Desktop services](native-services.md) - local MCP, Live Link, folder grants, and TCP PLC sockets
- [Native replay](native-replay.md) and [PLC benchmarks](native-plc-bench.md) - comparing native and WebAssembly execution
- [Collaborative editing](collab.md) - live rooms and invite links
- [Live share](live-share.md) - follow a running simulation or watch a controller
- [Live link](live-link.md) - connect a local program to the desktop editor
- [Vision Camera](vision-camera.md) - read labels and find boxes from a camera in the scene
- [Embedded viewer](../viewer/README.md) - replay the palletizing demo in a page or MCP app
- [Agent tools](agent-tools.md) - what an AI agent may do to the open editor, over MCP

## Maintainer notes

- [Collaboration server](../server/DEPLOY.md) - deployment, backups and room recovery
- [Hosting](cdn-runbook.md) - the Cloudflare Pages setup and its measurements
