import type { ProbeFrame } from '../core/project/projectProbe'
import { motionTrig } from '../core/motionTrig'
import { capturePhysics } from './physicsCheckpoint'
import { captureOutputs } from './partCheckpoint'
import type { CheckpointDecline } from './checkpointIssue'
import { ContactLoader } from './contactLoader'
import { ContactWorld, type ContactOptions } from './contactWorld'
import { PhysicsStep, type PhysicsPlan } from './physicsStep'
import { stepWorld, type WorldPhases } from './runHost'
import { transferLine } from './lineTransfer'
import { applyInput, type Direct } from './runInputs'
import { applyPackageEdit, type PackageEdit } from './scenePatch'
import type { Body } from './rigidWorld'
import { startAttributes } from './cargoLoads'
import { codedParams } from '../core/codes/printedCode'
import { CARGO_KIND_BOX, viewFriction, cargoRefKey, cargoView, kindSpawnRef, partQuat } from '../core/frame'
import { unitPieces } from '../core/frame'
import type { BoxFrame } from '../core/frame'
import type { CargoPiece } from '../core/cargoBody'
import { FlowFactTracker, type BreakpointHit, type FlowBreakpoints, type FlowFact } from '../core/flow/flowFacts'
import type { TagChange } from '../core/live/tagChanges'
import type { TagBatch } from './tagLog'
import { lineMeasurements, type Measurements, type SimCore } from '../core/simCore'
import { hexToRgb } from '../core/math'
import { bedOf, faceHandleOfPkg, pathHandleOfPkg, rigInclineRad, sdkSpurCorners } from '../core/parts/partGeometry'
import type { SpurConveyorView } from '../core/parts/partGeometry'
import { addDrawnColliders } from './partColliders'
import { resolvePartParams, rigUsesSquash } from '../core/geometry/geometryEval'
import { clearPartDiagnostics, reportPartDiagnostic } from '../core/parts/partDiagnostics'
import type { ParamValue } from '../core/parts/partApi'
import { conveyorSpeedParams } from '../core/conveyor/conveyorDirection'
import { conveyorSurfaceFriction, packageSurfaceFriction } from '../core/conveyor/conveyorFriction'
import type { GuardOpenings } from '../core/guards/guardOpenings'
import type { GuardExtents } from '../core/guards/guardExtents'
import type { StructureConnections } from '../core/structureConnections'
import { structureCutGeo } from '../core/structureCuts'
import type { GuardRun } from '../core/guards/guardRuns'
import { resolveScene, simResolvedKey } from '../core/scene/sceneResolve'
import type { ResolvedContext } from '../core/scene/sceneResolve'
import { beltDeckSubsLocal, conveyorDeckSubs } from '../core/geometry/collisionShapes'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import type { BeltSegmentSpec } from '../core/types'
import type { PartPackage, RigGeometry } from '../core/parts/partPackage'
import { isCargoPackage, rigJointsJson } from '../core/parts/partPackage'
import { PackagePlacements, reloadComponentPart } from './componentReload'
import { compileDevice } from './deviceCompiler'
import * as behavior from './embeddedBehavior'
import { getPackage, registerNewScenePackages, registerScenePackages } from '../core/parts/partRegistry'
import { isOipScript } from '../core/parts/oipSource'
import { linkHalfExtents, pitchCapMessage, posableArraysJson } from '../core/rig/rigPose'
import { partRootQuat, partTilted } from '../core/rig/partRoot'
import type { Quat, RigParams } from '../core/rig/rigPose'
import type { Vec3 } from '../core/rig/rigPose'
import type {
  BuildingPart,
  SdkPart,
  PartInstance,
  PartType,
  SceneJSON,
  SimRate,
} from '../core/types'
import {
  BOX_FRICTION,
  BOX_MASS,
  CONVEYOR_BODY_THICKNESS,
  CONVEYOR_FRICTION,
  BELT_FRICTION,
  GROUND_SIZE,
  toSimRate,
} from '../core/types'
import { BehaviorBus } from './behaviorBus'
import type { FrameWireEncoder } from './frameWire'
import { BUILDING_FRICTION, GROUND_FRICTION } from './bodyFactory'
import { buildingBoxes, groundHalfExtent } from './buildingColliders'
import { EditWake } from './cargoWake'
import { DECK_AXES } from './conveyorContacts'
import { attachRigConveyors } from './rigConveyors'
import { hashBytes } from '../core/replayState'
import { hashWorld } from './replayState'
import { buildFrame } from './frameBuild'
import { partOutputs } from './partFrames'
import { InvalidBody } from './rigidWorld'
import { buildRigBodies } from './rigBuild'
import type { RigBodySink } from './rigBuild'
import { publishRigPoses, RigPoseReader, type RigPoseRequest } from './rigPoseReader'
import { MotionReader, type MotionRequests } from './motionReader'
import { ZoneWatches } from './zoneWatches'
import { cargoContacts } from './cargoContacts'
import { behaviorRecord, marksOf, partPackageRev, partSignature } from './worldTypes'
import type { BehaviorRecord, ContactModule, LiveBox, PartGroup, RigBody, RigInstance, StepClock, UnitLoad } from './worldTypes'

export type { ContactModule } from './worldTypes'

/** the part's bundle of neighbour-derived inputs a builder may need (resolveScene); mirrors buildPart's arg. */
interface PartBuildContext {
  ctx?: ResolvedContext
}

/**
 * Builds the physics bodies for one part into the world's current PartGroup.
 * The sim-side analogue of render's PartVisualFactory: one entry per part type
 * that has a physical footprint. The discriminant on the registry key
 * guarantees the `part` cast inside each builder.
 */
type PartBuilder = (world: SimWorld, part: PartInstance, ctx: PartBuildContext) => void

const CULL_Y = -5
/** Coerce a `function`-belt's `segments` param (a numberList → number[][] of [length, tiltDeg] rows) to
 *  BeltSegmentSpec[], or null when it's absent/empty/malformed (the part is then treated as a flat deck). */
function parseBeltSegments(v: unknown): BeltSegmentSpec[] | null {
  if (!Array.isArray(v) || v.length === 0) return null
  const out: BeltSegmentSpec[] = []
  for (const row of v) {
    if (!Array.isArray(row) || typeof row[0] !== 'number' || typeof row[1] !== 'number' || !(row[0] > 0)) return null
    out.push({ length: row[0], tiltDeg: row[1] })
  }
  return out
}

/**
 * The running physics world: one Rust factory, the scene's parts built into it, and the step that drives them. It is
 * the composition root of src/sim's run-time owners - the conveyor facet table, the part bodies, the cargo registry,
 * the holds, the pilot's capsule, the sensors, the rigs, the behavior bus and the cargo flow, each of which keeps its
 * own state - and wires each to the others it needs. What stays here is what ties them together: building a part
 * (each builder below files into the owners), the step (cull, tickBehaviors, the drives, the facet sync, the solver),
 * the live-edit reconcile (updateScene), the public message API, and teardown.
 */
export class SimWorld implements SimCore<BoxFrame> {
  /**
   * Sim-side build dispatch - the mirror of render/parts/registry.ts. One entry
   * per part type with a physical footprint; types with no bodies (group) are
   * absent and build to nothing. An SDK part's bodies come from its
   * package (addSdkPart), whether or not it has a physical footprint.
   */
  private static readonly partBuilders = new Map<PartType, PartBuilder>([
    ['building', (w, p) => w.addBuilding(p as BuildingPart)],
    ['part', (w, p, c) => w.addSdkPart(p as SdkPart, c.ctx?.openings, c.ctx?.extents, c.ctx?.structConn, c.ctx?.guardRun)],
  ])

  private get J() { return this.source instanceof ContactLoader ? this.source.current : this.source }
  /** @internal test hook */
  private get system() { return this.physics.contacts.system }
  private get bodyInterface() { return this.system }
  private get facets() { return this.physics.contacts.facets }
  private get seams() { return this.physics.contacts.seams }
  private get cargo() { return this.physics.contacts.cargo }
  private get holds() { return this.physics.contacts.holds }
  private get boxes() { return this.physics.contacts.boxes }
  private get units() { return this.physics.contacts.units }
  private get holders() { return this.physics.contacts.holders }
  private get rigDriver() { return this.physics.contacts.rigDriver }
  private get sensors() { return this.physics.contacts.sensors }
  private get loadCells() { return this.physics.contacts.loadCells }
  private get bodies() { return this.physics.contacts.bodies }
  private get partGroups() { return this.physics.contacts.partGroups }
  private get flow() { return this.physics.contacts.flow }
  private get flowFacts() { return this.physics.contacts.flowFacts }
  private get driven() { return this.physics.contacts.driven }
  private get pilot() { return this.physics.contacts.pilot }
  private get parts() { return this.physics.contacts.parts }
  /** the attached behaviors, the tag bus, pending uses and the conveyor speeds (behaviorBus.ts) */
  private readonly bus: BehaviorBus
  private readonly placements = new PackagePlacements()
  // The behavior instances of the part being rebuilt at a new pose, in attach order. Its build takes them instead
  // of creating new ones, so the script keeps its state: a spawner dragged during a run would otherwise start over
  // on every drag frame and drop its first item each time.
  private movedBehaviors: number[] = []
  /** the bus's conveyor speeds, read-only: the frame's source, and what conveyorComms / sdkConveyorParity
   *  tests reach through a cast */
  private readonly conveyorSpeeds: Pick<ReadonlyMap<string, number>, 'get'>
  private readonly zones: ZoneWatches
  private readonly tracker?: FlowFactTracker
  /** the scene as authored (parts + their parents): what an authored unit load's membership is read from */
  private scene: SceneJSON
  /** the step counter (stepCount), shared with the cargo registry's step-keyed caches */
  private readonly clock: StepClock = { step: 0 }
  /** how many physics steps this world has taken: 0 until its parts have run once and published their tags */
  get stepCount(): number {
    return this.clock.step
  }
  /** This world's physics step rate (Hz), fixed for its lifetime: the scene's `simHz`, whole Hz within MIN_SIM_HZ..MAX_SIM_HZ.
   *  Everything here that turns steps into seconds reads it (or `dt`) - never DEFAULT_SIM_HZ, which is
   *  only what a scene that names no rate runs at. */
  readonly hz: SimRate
  /** one step of sim time, s (1 / hz): the contact step, the behaviors' ctx.dt, a kinematic move's dt */
  private readonly dt: number
  /** cumulative per-phase step() cost since world build (all ms) - shipped as StepStats.phases so
   *  probes can window-diff where step time goes. beams/zones are subsets of behaviors (the sensing
   *  casts happen inside tickBehaviors); the remaining phases partition step() end to end. */
  get phaseMs() { return this.physics.phaseMs }
  /** The single slowest step() since world build, split by the same phases. Averages hide a stall: one 180 ms
   *  step in a thousand moves the mean by 0.2 ms and is a visible freeze. `step` is its stepCount, `boxes` the
   *  cargo count going in. Only written on a new maximum, so the cost is one compare per step. */
  get worstStep() { return this.physics.worstStep }
  /** steps whose step() alone overran one 60 Hz frame */
  get overBudgetSteps() { return this.physics.overBudgetSteps }
  /** Physics errors accumulated across steps for diagnostics. */
  get physicsErrors() { return this.physics.errors }
  /** per-part cumulative cost (ms since world build), keyed by part id ('#anon' for keyless attaches):
   *  script = this part's behavior.stepDirect body, rig = its RigDriver.drive iteration (FK + kinematic
   *  moves + grips). Lets probes rank which parts the phase totals go to - see e2e/probes/phys-breakdown.mjs. */
  readonly scriptMsByPart = new Map<string, number>()
  readonly rigMsByPart = new Map<string, number>()
  /** the single slowest behavior.stepDirect call (perfParts only): which part, which step. Set against
   *  worstStep.behaviors, it says whether a behaviors-phase stall was a script or the host work around it. */
  readonly worstScriptCall = { ms: 0, partId: '', step: -1 }
  /** Per-part profiling (the two maps above + the `script` phase + the beams/zones sub-phases), off by
   *  default and opt-in via `?perfparts`. Unlike the step-level phase timers (a handful of reads per step,
   *  negligible) these are O(parts): a worker-thread performance.now() is ~350 ns, and a sensor part makes
   *  8 of them per step, ~2.8 us, most of its reported cost. That overhead makes the per-part script floor
   *  look flat and body-independent. Probes turn it on; shipping runs leave it off. */
  perfParts = false
  private readonly physics: PhysicsStep
  private disposed = false

  /** hz: the scene's physics step rate; absent steps at DEFAULT_SIM_HZ; anything else goes through toSimRate.
   *  flowFacts: false skips collecting flow facts (sim/flowFacts.ts): the A/B lever that shows they cost little and
   *  change nothing. */
  constructor(private readonly source: ContactModule | ContactLoader, scene: SceneJSON, opts: ContactOptions & { physicsPlan?: PhysicsPlan; signalMode?: 'indexed' | 'reference'; perfParts?: boolean; hz?: number; flowFacts?: boolean } = {}) {
    // The worker owns its registry. Flow layout and builders both resolve the embedded packages.
    registerScenePackages(scene.packages)
    this.scene = scene
    this.hz = toSimRate(opts.hz)
    this.bus = new BehaviorBus(opts.signalMode, () => this.clock.step / this.hz)
    this.conveyorSpeeds = this.bus.conveyorSpeeds
    this.dt = 1 / this.hz
    this.zones = new ZoneWatches(this.clock, this.hz)
    if (opts.flowFacts !== false) this.tracker = new FlowFactTracker(scene.parts)
    // fresh run, fresh behavior-runtime perf counters (module-global, like this world's own phaseMs)
    this.perfParts = opts.perfParts === true
    behavior.setPerfEnabled(this.perfParts)
    behavior.resetPerfStats()
    const options: ContactOptions = {
      physicsRegion: opts.physicsRegion, benchRaw: opts.benchRaw, benchReferenceSensors: opts.benchReferenceSensors,
      wakeAllParts: opts.wakeAllParts, castAllBeams: opts.castAllBeams,
    }
    this.physics = new PhysicsStep(() => new ContactWorld(this.J, this.scene.parts.length, {
      bus: this.bus, clock: this.clock, hz: this.hz, dt: this.dt, zones: this.zones, tracker: this.tracker,
      phaseMs: this.phaseMs, rigMsByPart: this.rigMsByPart, scriptMsByPart: this.scriptMsByPart,
      worstScriptCall: this.worstScriptCall,
    }, options), {
      clock: this.clock, hz: this.hz, dt: this.dt,
      loader: source instanceof ContactLoader ? source : undefined,
      perfParts: () => this.perfParts, disposed: () => this.disposed,
      prepareCargo: () => this.prepareCargo(), needContacts: () => this.needContacts(),
    })
    try {
      this.physics.line = opts.physicsPlan?.(scene, { hz: this.hz, clock: this.clock, tracker: this.tracker,
        sensors: this.zones, tagLog: this.bus.tagLog })
      if (this.physics.line) {
        for (const part of scene.parts) clearPartDiagnostics(part.id)
      } else {
        this.buildContactBodies()
      }
    } catch (e) {
      this.dispose()
      throw e
    }
  }

  private buildContactBodies(authored?: ReadonlySet<string>): void {
    this.physics.prepare()
    const parts = this.scene.parts
    this.bodies.fitGround(groundHalfExtent(parts, GROUND_SIZE / 2), GROUND_FRICTION)
    this.driven?.setParts(parts)
    const resolved = resolveScene(parts, 'sim')
    for (const part of parts) this.buildPart(part, resolved.get(part.id), authored?.has(part.id))
    this.seams.sync(parts, this.partGroups)
  }

  /** Free manipulation and live edits can introduce contacts outside the
   * compiled layout. Build their bodies once, without replaying the run. */
  private needContacts(): void {
    const line = this.physics.line
    if (!line || this.physics.prepared) return
    try {
      this.buildContactBodies(line.authored)
      const pins = transferLine(line, { bodies: this.bodyInterface, bus: this.bus,
        facets: this.facets, cargo: this.cargo, flow: this.flow, parts: this.bodies, rigs: this.rigDriver })
      this.physics.release()
      for (const id of pins) this.pinBody(id, true)
    } catch (e) {
      this.dispose()
      throw e
    }
  }

  /** A behavior instance for the part being built: the one it had before a move, else a new one (0 = failed). */
  private createBehavior(source: string, paramsJson: string, jointsJson?: string, arraysJson?: string, geometry?: RigGeometry): number {
    return this.movedBehaviors.shift() ?? behavior.create(source, paramsJson, jointsJson, arraysJson, geometry, this.bus.mode, compileDevice)
  }

  /** Rebuild a part whose signature changed. When only its pose differs, its behavior instances carry over. */
  private rebuildPart(group: PartGroup, part: PartInstance, ctx?: ResolvedContext): void {
    const was = group.sigPart
    const moved =
      group.behaviors !== undefined &&
      was !== undefined &&
      was.type === part.type &&
      (was as { packageId?: string }).packageId === (part as { packageId?: string }).packageId &&
      group.sigRev === partPackageRev(part) &&
      (was.params === part.params || JSON.stringify(was.params) === JSON.stringify(part.params))
    const prior = group.behaviors?.length === 1 ? group.behaviors[0] : undefined
    // A moved program keeps its handle, but its new record still needs to
    // claim the old instruction rows and the completed local feedback image.
    const keepLogic = moved && prior && behavior.deviceSpec(prior.handle)?.ops.some(op => op.kind === 'logic')
    const reload = (!moved || keepLogic) && was?.type === 'part' && part.type === 'part' &&
      was.packageId === part.packageId && prior ? this.bus.plan.prepareReload(this.bus, prior) : undefined
    const keepImage = moved && prior && part.type === 'part' && !behavior.sensorOnly(prior.handle) &&
      isOipScript(getPackage(part.packageId)?.behavior ?? '')
    if (moved) {
      this.movedBehaviors = group.behaviors!.map((b) => b.handle)
      this.bus.detach(group.behaviors!)
      group.behaviors = undefined
    }
    this.destroyPart(part.id)
    try {
      this.buildPart(part, ctx)
      if (reload || keepImage) {
        const records = this.partGroups.get(part.id)?.behaviors
        if (records?.length === 1) {
          const next = records[0]!
          if (keepImage) {
            const { tags, joints, lamps, values, displays, subPoses, copySpeeds } = prior
            Object.assign(next, { tags, joints, lamps, values, displays, subPoses, copySpeeds })
          }
          reload?.(next)
        }
      }
    } finally {
      // any the new build did not take
      for (const handle of this.movedBehaviors) behavior.destroy(handle)
      this.movedBehaviors = []
    }
  }

  /** build the physics bodies for one part, registering them under its id */
  private buildPart(part: PartInstance, ctx?: ResolvedContext, restoringCargo = false): void {
    const sigKey = simResolvedKey(part.id, ctx)
    const group: PartGroup = {
      signature: partSignature(part, sigKey),
      sigPart: part,
      sigKey,
      sigRev: partPackageRev(part),
      bodies: [],
      conveyorKeys: [],
      boxIds: [],
    }
    // a (re)build starts this part's runtime diagnostics fresh - anything still wrong re-reports
    clearPartDiagnostics(part.id)
    this.bodies.begin(part.id, group)
    this.placements.add(group)
    // Track any speed-bearing part's commanded speed so a spawner can interlock against it ("pause when conveyor
    // stopped"). A conveyor reads stopped until its behavior first commands a speed: its speed param says how fast
    // it would run, not that it runs. Seeded with the param, a spawner dropped one item on the first step onto a
    // belt its program had not started.
    if (conveyorSpeedParams(part).speed) this.bus.setConveyorSpeed(part.id, 0)
    // the bus and the rig list only append, so what this build attaches is what lands past these marks
    const behaviorsFrom = this.bus.behaviors.length
    const rigsFrom = this.rigDriver.rigs.length
    const fileAttached = (): void => {
      if (this.bus.behaviors.length > behaviorsFrom) group.behaviors = this.bus.behaviors.slice(behaviorsFrom)
      if (this.rigDriver.rigs.length > rigsFrom) group.rigs = this.rigDriver.rigs.slice(rigsFrom)
    }
    try {
      // dispatch table mirrors render/parts/registry.ts; types with no physics
      // bodies (sensors, controls, manipulators, floor_marking, group) have no
      // entry and fall through as a no-op.
      // Authored cases are restored from current poses after static bodies exist.
      const builder = restoringCargo ? undefined : SimWorld.partBuilders.get(part.type)
      builder?.(this, part, { ctx })
      fileAttached()
    } catch (e) {
      if (!(e instanceof InvalidBody)) throw e
      fileAttached()
      this.bodies.end()
      this.destroyPart(part.id)
      this.bodies.begin(part.id, { signature: group.signature, sigPart: group.sigPart, sigKey: group.sigKey, sigRev: group.sigRev, bodies: [], conveyorKeys: [], boxIds: [] })
      reportPartDiagnostic({ source: 'build', partId: part.id, message: e.message })
    } finally {
      this.bodies.end()
    }
  }

  get phases(): WorldPhases { return this.physics }

  /** Standalone callers use the same phase order as a run with a controller.
   * After parts have published their tags a threaded scan can overlap physics. */
  step(afterParts?: () => void): void | Promise<void> {
    return stepWorld(this.phases, this.clock.step, afterParts)
  }

  private prepareCargo(): void {
    this.cargo.beginStep()
    if (this.flow.seedDue) this.flow.seedAuthoredUnits(this.scene.parts)
    // Rust checks the sensing snapshot and returns descending rows so removing
    // one product leaves all pending row indices valid.
    const cargo = this.cargo
    const cullSnap = cargo.stepSnapshot()
    const fallen = cargo.fallenRows(CULL_Y)
    if (!fallen) return
    for (const i of fallen) {
      if (this.flowFacts) {
        const box = this.boxes[i]!
        const p = box.body.position
        this.flowFacts.culled(box, p[0], cullSnap[i * 7 + 1]!, p[2])
      }
      cargo.removeBox(i)
    }
  }

  /** PLC→part: hold the latest ST tag values so the next tickBehaviors feeds them to behaviors as inputs.
   *  Value-diffed: a push that changes nothing keeps the current table object, which matters because
   *  behaviors hold tag tables by reference (embeddedBehavior ref-swaps cur/prev - replacing the object
   *  is the change signal). */
  setBehaviorInputTags(tags: Record<string, number | boolean | string>): void {
    this.bus.setInputTags(tags)
    this.physics.line?.setBehaviorInputTags(this.bus.tags)
  }

  /** PLC→part from the links to PLCs outside the app (the main thread's setTags): a layer of its own beside the
   *  program's, so a run with both keeps both (sim/behaviorBus.ts). */
  setBehaviorLinkTags(tags: Record<string, number | boolean | string>): void {
    this.bus.setLinkTags(tags)
    this.physics.line?.setBehaviorInputTags(this.bus.tags)
  }

  /** Record each change at its step. The receiver handles dense bursts
   * before the next drain, which delivers the remaining changes. */
  recordTagChanges(on: boolean, send?: TagBatch): void {
    if (this.physics.line) this.physics.line.recordTagChanges(on, send)
    else this.bus.recordTagChanges(on, send)
  }

  /** the tag changes logged since the last call, oldest first */
  drainTagChanges(): TagChange[] {
    return this.bus.drainTagChanges()
  }

  /** part→PLC: the tags behaviors wrote on the last step, flattened across parts - the in-worker
   *  PLC scan's %I source (PlcHost.interleave). Same order + last-wins as frame().tags, and the
   *  same partId gate, so the scan reads exactly what a main-thread controller would. */
  behaviorTagWrites(): Record<string, number | boolean | string> {
    return this.physics.line?.behaviorTagWrites() ?? this.bus.tagWrites()
  }

  behaviorSignals() { return this.physics.line?.behaviorSignals() ?? this.bus.outputSignals() }

  get behaviorTagRevision(): number {
    const line = this.physics.line
    // A worker may keep the previous image only within one layout.
    return line ? -1 - line.behaviorSignals().revision : this.bus.tagRevision
  }

  /** {@link behaviorTagWrites} as one write at a time, with no table built (BehaviorBus.eachTagWrite). */
  eachBehaviorTagWrite(put: (name: string, value: number | boolean | string) => void): void {
    const line = this.physics.line
    if (!line) return this.bus.eachTagWrite(put)
    const image = line.behaviorSignals()
    for (let i = 0; i < image.names.length; i++) {
      const value = image.read(i)
      if (value !== undefined) put(image.names[i]!, value)
    }
  }

  /** Output ownership: hold the global tag keys the attached controller drives (ctx.tagDriven). */
  setBehaviorDrivenTags(tags: string[]): void {
    const eyes = this.physics.line?.eyes
    if (eyes && tags.some(tag => eyes.has(tag))) this.needContacts()
    this.bus.setDrivenTags(tags)
    this.physics.line?.setBehaviorDrivenTags(tags)
  }

  /** C-interaction: register a pilot-mode "use" on a custom interactive part; ctx.used() reads true next tick. */
  usePart(partId: string, link?: string): void {
    const line = this.physics.line
    if (line) {
      if (line.accepts(partId)) line.usePart(partId)
      return
    }
    this.bus.use(partId, link)
  }

  /** Ask the magazine link `link` of a part for one item, as its behavior would (the node Inspector's Test). */
  dispense(partId: string, link: string): void {
    // a part that waits for its inputs is called for it: the request is not one of them
    for (const b of this.bus.behaviors) if (b.partId === partId && behavior.requestDispense(b.handle, link)) this.bus.poke(partId)
  }

  /** the new box's frame id, or -1 when the physics system has no room left for another body */
  spawnBoxAt(
    x: number,
    y: number,
    z: number,
    hx: number,
    hy: number,
    hz: number,
    yaw = 0,
    mass = BOX_MASS,
    color: [number, number, number] = [1, 1, 1],
  ): number {
    this.needContacts()
    // a box of its size, as a kind-only spawn is (core/frame.ts kindSpawnRef), so selecting it makes it that box
    const ref = kindSpawnRef(CARGO_KIND_BOX, [hx * 2, hy * 2, hz * 2])
    const own = { key: cargoRefKey(ref.packageId, ref.params), product: ref.packageId, params: ref.params as Record<string, ParamValue> }
    return this.cargo.createDynamicBox(x, y, z, hx, hy, hz, yaw, mass, BOX_FRICTION, CARGO_KIND_BOX, null, color, own)
  }

  /**
   * Attach a custom-part behavior script to a deck body. The script's `setSurfaceVelocity` output is
   * applied to a live conveyor entry each tick, so cargo resting on `body` is conveyed by whatever the
   * script computes. Returns false if the script failed to compile (see embeddedBehavior.error()).
   * JavaScript parts run in a web worker in the browser and in the desktop app's embedded Chromium.
   */
  attachBehavior(
    body: Body,
    source: string,
    paramsJson: string,
    position: [number, number, number],
    forward: [number, number, number],
  ): boolean {
    this.needContacts()
    return this.attachBehaviorRecord(body, source, paramsJson, position, forward, null) !== null
  }

  // Core attach: compile the script and wire it to a live conveyor entry on `body`. Returns the record
  // (so a keyed caller can track it) or null if the script failed to compile.
  private attachBehaviorRecord(
    body: Body,
    source: string,
    paramsJson: string,
    position: [number, number, number],
    forward: [number, number, number],
    key: string | null,
  ): BehaviorRecord | null {
    const handle = this.createBehavior(source, paramsJson)
    if (handle <= 0) return null
    const entry: Extract<ConveyorEntry, { kind: 'linear' }> = { kind: 'linear', vx: 0, vy: 0, vz: 0 }
    // a spur prism / scripted flat deck: laid out in part-local space, so the shared deck axes apply
    this.bodies.registerConveyorBody(body, [entry], DECK_AXES)
    const rec = behaviorRecord(handle, position, forward, key, { entry, conveyorEntries: [entry], body })
    this.bus.add(rec)
    return rec
  }

  /**
   * Build a flat deck driven by a custom-part script: the simplest end-to-end use of the scripting path.
   * `position` is the deck-top centre; cargo resting on it is conveyed by the script's output. Returns
   * false if the script failed to compile.
   */
  spawnScriptedConveyor(
    position: [number, number, number],
    rotationY: number,
    length: number,
    width: number,
    source: string,
    paramsJson = '{}',
    friction = CONVEYOR_FRICTION,
  ): boolean {
    this.needContacts()
    const [x, y, z] = position
    const hy = 0.05
    const body = this.bodies.addStaticBox(length / 2, hy, width / 2, x, y - hy, z, rotationY, friction)
    // the part's local +X (flow) axis rotated into world space about Y
    const forward: [number, number, number] = [motionTrig.cos(rotationY), 0, -motionTrig.sin(rotationY)]
    return this.attachBehavior(body, source, paramsJson, position, forward)
  }

  /**
   * Build a bent multi-segment belt deck driven by a custom-part script - the per-segment collision twin of
   * spawnScriptedConveyor for a `function`-geometry belt (geometry() builds the matching visual). One compound
   * conveyor body of run boxes + bend prisms (beltDeckSubsLocal), each facet carrying its own tangent; the
   * script's commanded surface velocity is distributed per-facet each tick (see tickBehaviors' `tan` branch),
   * so cargo rides up/over the inclines and a PLC run-gate actually stops it. Returns 'no-runs' when the
   * segments are degenerate (nothing was built, so the caller may build a flat deck instead) and 'script-failed'
   * when the deck was built but the script failed to compile (no fallback: it would add a second deck).
   */
  spawnScriptedBeltConveyor(
    position: [number, number, number],
    rotationY: number,
    segments: readonly BeltSegmentSpec[],
    height: number,
    width: number,
    source: string,
    paramsJson = '{}',
    friction = BELT_FRICTION,
  ): 'built' | 'no-runs' | 'script-failed' {
    this.needContacts()
    const subs = beltDeckSubsLocal(segments, height, width)
    if (subs.length === 0) return 'no-runs'
    const [x, y, z] = position
    // a path bed's surface grip: the caller passes the part's declared surface (a belt, as the belt conveyor is)
    const body = this.bodies.addCompoundConveyor(subs, x, y, z, rotationY, friction)
    // (the deck only; the side-guard static walls are built by addDrawnColliders, which also
    // folds in neighbour-derived openings - the one place guards are built on both the lone and clustered path.)
    const forward: [number, number, number] = [motionTrig.cos(rotationY), 0, -motionTrig.sin(rotationY)]
    const handle = this.createBehavior(source, paramsJson)
    if (handle <= 0) return 'script-failed'
    // the same entry objects addCompoundConveyor registered in the conveyors map - driving them per tick
    // mutates what the live contact listener reads (in place), exactly like a flat deck's single entry.
    const entries: ConveyorEntry[] = []
    const seen = new Set<ConveyorEntry>()
    for (const s of subs) if (s.entry && !seen.has(s.entry)) { seen.add(s.entry); entries.push(s.entry) }
    this.bus.add(behaviorRecord(handle, position, forward, null, { conveyorEntries: entries, body }))
    return 'built'
  }

  /**
   * Build an SDK conveyor whose whole deck is one compound body of facets (conveyorDeckSubs) and attach its
   * behavior - the curve's and the swept deck's analogue of spawnScriptedBeltConveyor. Collecting the facets into
   * one body is what lets the engine suppress the ghost collisions at their seams. The behavior re-drives the
   * same entry objects each tick, so cargo is carried along the deck and a PLC run-gate stops it. Returns false
   * if there are no facets or the script failed to compile.
   */
  private spawnCompoundDeckConveyor(part: SdkPart, pkg: PartPackage): boolean {
    const subs = conveyorDeckSubs(part)
    if (subs.length === 0) return false
    const [x, y, z] = part.position
    // its friction param's grip, else its declared surface's
    const friction = conveyorSurfaceFriction(part)
    const body = this.bodies.addCompoundConveyor(subs, x, y, z, part.rotationY, friction)
    const handle = this.createBehavior(pkg.behavior, JSON.stringify(part.params))
    if (handle <= 0) return false
    const forward: [number, number, number] = [motionTrig.cos(part.rotationY), 0, -motionTrig.sin(part.rotationY)]
    // drive the same entry objects addCompoundConveyor registered (in place), like the belt/flat-deck path
    const entries: ConveyorEntry[] = []
    const seen = new Set<ConveyorEntry>()
    for (const s of subs) if (s.entry && !seen.has(s.entry)) { seen.add(s.entry); entries.push(s.entry) }
    this.bus.add(behaviorRecord(handle, part.position, forward, null, { conveyorEntries: entries, body }))
    return true
  }

  /**
   * Instantiate a custom part from an imported package - the runtime side of the External-IDE+SDK
   * model. Builds the package's geometry/collision and attaches its behavior script. Returns false if
   * the geometry kind is unsupported or the behavior failed to compile.
   */
  spawnFromPackage(pkg: PartPackage, position: [number, number, number], rotationY: number, paramsJson = '{}'): boolean {
    this.needContacts()
    if (pkg.geometry.kind === 'drawn' && pkg.geometry.conveys) {
      // a procedural (geometry()) conveying bed. A belt-shaped one declares a `path` handle on its segments
      // numberList: build the bent per-segment deck so cargo rides its inclines (spawnScriptedBeltConveyor).
      // Any other conveying function part gets a flat deck sized to its declared face-handle params, else the
      // baked bounds. Every geometry-driving param name comes from the package's own handle declarations
      // (pathHandleOfPkg / faceHandleOfPkg); the engine assumes none. Read each value as the instance
      // override, else the package's baked schema default (a belt left at its default segments must still
      // build its bent deck, not silently fall back to flat).
      const overrides = JSON.parse(paramsJson) as Record<string, unknown>
      const resolved = (k: string | undefined): unknown => (k === undefined ? undefined : overrides[k] !== undefined ? overrides[k] : pkg.params[k]?.default)
      const path = pathHandleOfPkg(pkg)
      const face = faceHandleOfPkg(pkg)
      const wv = resolved(path?.widthKey ?? face.widthKey)
      const wid = typeof wv === 'number' && wv > 0 ? wv : pkg.geometry.bounds.width
      const segs = path ? parseBeltSegments(resolved(path.key)) : null
      if (segs && path) {
        const hv = resolved(path.heightKey)
        const height = typeof hv === 'number' && hv > 0 ? hv : pkg.geometry.bounds.top
        const belt = this.spawnScriptedBeltConveyor(position, rotationY, segs, height, wid, pkg.behavior, paramsJson, packageSurfaceFriction(pkg, overrides))
        // only a belt that built nothing falls back to the flat deck; a failed script already has its bent deck
        if (belt !== 'no-runs') return belt === 'built'
      }
      const lv = resolved(face.lengthKey)
      const len = typeof lv === 'number' && lv > 0 ? lv : pkg.geometry.bounds.length
      // the flat fallback still serves belt-bedded parts (the SDK spur belt has no segments): its friction param's
      // grip, else its declared surface's
      const friction = packageSurfaceFriction(pkg, overrides)
      return this.spawnScriptedConveyor(position, rotationY, len, wid, pkg.behavior, paramsJson, friction)
    }
    return false
  }

  /**
   * Scene builder for a `part` instance (registered in partBuilders): resolve its package from the registry
   * and spawn the scripted deck so it conveys cargo on Play - driving the same thin behavior surface as
   * the desktop authoring loop. An unresolved package (not embedded/registered) is skipped; the part
   * still renders as a fallback deck (createCustomVisual), it just won't simulate. Keyed hot-reload of
   * live scene instances is a later phase; this is anonymous like the other scene builders.
   */
  private addSdkPart(part: SdkPart, openings?: GuardOpenings, extents?: GuardExtents, structConn?: StructureConnections, guardRun?: GuardRun): void {
    const pkg = getPackage(part.packageId)
    if (!pkg) {
      // The render resolves packages on the main thread, so the part still draws. Without this report a conveyor
      // with no package here looks normal and cargo falls through it.
      reportPartDiagnostic({ source: 'build', partId: part.id, packageId: part.packageId, message: `the sim was not given part package "${part.packageId}", so this part has no collision or behavior` })
      return
    }
    if (isCargoPackage(pkg)) {
      // C-cargo: the part is dynamic cargo (a box, pallet or tote, or a rig with its own body, core/cargoBody.ts), one dynamic body through the same pipeline as the built-in
      // box/pallet (frame → instanced batch render, gizmo grab/freeze, pilot carry). No behavior attach:
      // cargo is passive payload (its step is empty by convention).
      const view = cargoView(part)
      if (view) {
        const [px, py, pz] = part.position
        const friction = viewFriction(view)
        const params = codedParams(part.params as Record<string, ParamValue>, view.code)
        const own = view.body
          ? { key: view.body.key, pieces: view.body.pieces, product: part.packageId, params: view.body.params }
          : { key: cargoRefKey(part.packageId, params), product: part.packageId, params }
        const id = this.createDynamicBox(px, py, pz, view.halfExtents[0], view.halfExtents[1], view.halfExtents[2], partQuat(part), view.mass, friction, view.kind, true, part.id, hexToRgb(view.color), own, view.caps, view.softParcel, view.bagFill)
        // a product starts the run carrying its authored attributes, as its marks
        const born = id >= 0 ? this.boxes[this.boxes.length - 1] : undefined
        if (born) born.product = part.packageId
        if (born) startAttributes(born, view)
      }
      return
    }
    if (pkg.unit) {
      // a unit load that stacks itself (core/frame unitPieces): its pallet and cases, as cargo bodies of its own, filed
      // on its part group so a rebuild or a delete takes them with it. Seeded (joined, dressed, marked) at the next step.
      for (const piece of unitPieces(this.scene.parts, part)) {
        const view = cargoView(piece)
        if (!view) continue
        const [px, py, pz] = piece.position
        const friction = viewFriction(view)
        const own =
          piece.type !== 'part'
            ? undefined
            : view.body
              ? { key: view.body.key, pieces: view.body.pieces, product: piece.packageId, params: view.body.params }
              : { key: cargoRefKey(piece.packageId, piece.params), product: piece.packageId, params: piece.params as Record<string, ParamValue> }
        const id = this.createDynamicBox(px, py, pz, view.halfExtents[0], view.halfExtents[1], view.halfExtents[2], partQuat(piece), view.mass, friction, view.kind, true, null, hexToRgb(view.color), own, view.caps, view.softParcel, view.bagFill)
        const born = id >= 0 ? this.boxes[this.boxes.length - 1] : undefined
        if (born) {
          born.ownerId = part.id
          if (piece.type === 'part') born.product = piece.packageId
        }
      }
      this.flow.noteUnitRebuilt(part.id)
    }
    if (pkg.geometry.kind === 'drawn' && pkg.geometry.conveys) {
      const bed = bedOf(part)
      // The deck is shaped by the bed's kind.
      let spawned: boolean
      if (bed?.kind === 'arc' || bed?.kind === 'sweep') {
        // a curve or a swept deck: build its facets into one compound body and attach its behavior, so it both
        // collides and carries cargo along the whole deck. The flat-deck fallback in spawnFromPackage would put a
        // straight box at the origin, missing the shape entirely.
        spawned = this.spawnCompoundDeckConveyor(part, pkg)
      } else if (bed?.kind === 'spur') {
        // a spur: build the parallelogram hull deck. The flat length×width fallback box misses the splay overhang
        // past ±length/2, so cargo crossing the angled discharge/infeed face would fall off a bed that looks solid.
        spawned = this.spawnSdkSpurConveyor(part, pkg, bed.view.spur)
      } else {
        // any other drawn conveying bed (a lone belt, a drawn straight, a deck with no declared bed): a conveying
        // body + behavior.
        spawned = this.spawnFromPackage(pkg, part.position, part.rotationY, JSON.stringify(part.params))
      }
      // tag the just-pushed record with the part id, so any joint output is routed to its visual (decks and beds
      // emit none, harmless)
      if (spawned) {
        const rec = this.bus.last()
        if (rec) {
          rec.partId = part.id
          rec.squash = {}
        }
      } else this.reportAttachFailure(part)
      addDrawnColliders(this.bodies, part, pkg, bed?.guardWalls, openings, extents, guardRun)
    } else if (pkg.geometry.kind === 'drawn') {
      // a non-conveying function part: realize its declared solids, collision:'box' submeshes as AABB
      // boxes, collision:'hull' ones as convex hulls (the general collision channel; a conveying belt
      // instead gets the finer path-aware guard walls in spawnFromPackage). Neither declared ⇒ nothing solid.
      addDrawnColliders(this.bodies, part, pkg)
      // Its behavior runs like any other part's, with no body and no joints: a drawn sign or lamp reads and
      // writes its tags.
      if (!this.attachJointBehavior(part.id, pkg.behavior, JSON.stringify(part.params), part.position, part.rotationY)) this.reportAttachFailure(part)
    } else if (pkg.geometry.kind === 'rig') {
      // The rig and renderer use the same joint transforms for each link.
      const rec = this.attachJointBehavior(part.id, pkg.behavior, JSON.stringify(part.params), part.position, part.rotationY, rigJointsJson(pkg.geometry), posableArraysJson(pkg.geometry), pkg.geometry)
      if (!rec) this.reportAttachFailure(part)
      if (rec) {
        // The bodies are built from the default-resolved params, as the renderer draws the links (rig.ts refresh): a
        // part saved without a size param collides at its default, where it is drawn, not at the link's static
        // size. The driver keeps this object for the run; an edit replaces the part and rebuilds it.
        const params = resolvePartParams(pkg.params, part.params as Record<string, ParamValue>)
        const resolved = { ...part, params } as SdkPart
        // per-instance cut geometry: a platform with a snapped stair opens its railing + carves its deck; a
        // top-connected stair retracts its top handrail. Colliders build from the same cut links the renderer
        // rebuilds its meshes from (structureCutGeo), so the physical footprint can't drift from the visual.
        const geo = structConn ? structureCutGeo(pkg.geometry, part.id, params, structConn) : pkg.geometry
        if (rigUsesSquash(geo, pkg.behavior, params)) rec.squash = {}
        const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
        const inclineRad = rigInclineRad(geo, params)
        const bodies = this.buildRigBodies(geo, part.position, part.rotationY, scale, params as RigParams, pkg.params, inclineRad, openings, extents, guardRun, partTilted(part) ? partRootQuat(part) : undefined,
          this.physics.line?.jointPose(part.id))
        for (const link of geo.links) {
          const capped = pitchCapMessage(link, params as RigParams)
          if (capped) reportPartDiagnostic({ source: 'geometry', partId: part.id, packageId: pkg.id, message: capped })
        }
        this.rigDriver.add({ rec, geo, pkg, pos: part.position, rotationY: part.rotationY, ...(partTilted(part) ? { rootQuat: partRootQuat(part) } : {}), scale, params: params as RigParams, inclineRad, bodies, grips: new Map() })
        this.sensors.collectBeams(resolved, geo, scale, params)
        this.sensors.collectZones(resolved, geo, scale)
        const decks = attachRigConveyors(this.bodies, this.bus, rec, resolved, geo, scale, bodies, inclineRad, pkg.behavior)
        const cells: { name: string; body: Body; he: Vec3 }[] = []
        for (const link of geo.links) {
          if (!link.loadCell) continue
          const body = decks.get(link.name) ?? bodies.find((rb) => rb.name === link.name)?.body
          if (body) cells.push({ name: link.name, body, he: linkHalfExtents(link, params as RigParams) })
        }
        this.loadCells.set(part.id, cells)
      }
    }
  }

  /** A part whose behavior failed to attach: surface the runtime's error (a compile/eval failure) as a
   *  part diagnostic instead of letting the part silently sit inert. `error()` reads empty when the
   *  failure wasn't the script (e.g. degenerate geometry) - then there's nothing to report. */
  private reportAttachFailure(part: SdkPart): void {
    const msg = behavior.error()
    if (msg) reportPartDiagnostic({ source: 'compile', partId: part.id, packageId: part.packageId, message: msg })
  }

  /** Build an SDK spur's parallelogram hull deck (the centre-origin twin of addSpurConveyor's) and attach its
   *  behavior, so the splay overhang past ±length/2 is real conveying deck, not air, and cargo rides the
   *  sheared bed across the merge. A declared belt surface grips like the built-in spur belt (BELT_FRICTION). */
  private spawnSdkSpurConveyor(part: SdkPart, pkg: PartPackage, view: SpurConveyorView): boolean {
    const friction = conveyorSurfaceFriction(part)
    const [px, py, pz] = part.position
    const corners = sdkSpurCorners(view)
    // One prism. The sheared bed's flanks wall rather than convey because the facet declares its
    // running surface (below), not because the geometry hides them: the listener keeps a contact's
    // collision while dropping its conveying, so no narrowed conveying prism over a full-width plain
    // twin is needed.
    const prism = (): { x: number; y: number; z: number }[] => {
      const pts: { x: number; y: number; z: number }[] = []
      for (const c of corners) for (const y of [0, -CONVEYOR_BODY_THICKNESS]) pts.push({ x: c.x, y, z: c.z })
      return pts
    }
    const body = this.bodies.addStaticHull(prism(), px, py, pz, part.rotationY, friction)
    const forward: [number, number, number] = [motionTrig.cos(part.rotationY), 0, -motionTrig.sin(part.rotationY)]
    return this.attachBehavior(body, pkg.behavior, JSON.stringify(part.params), part.position, forward)
  }

  /** Attach a behavior with no deck body or conveyor entry (a rig's, or a drawn part's that conveys nothing),
   *  tracked by part id for the frame. */
  private attachJointBehavior(partId: string, source: string, paramsJson: string, position: [number, number, number], rotationY: number, jointsJson?: string, arraysJson?: string, geometry?: RigGeometry): BehaviorRecord | null {
    const handle = this.physics.line?.takeControl?.(partId) ?? this.createBehavior(source, paramsJson, jointsJson, arraysJson, geometry)
    if (handle <= 0) return null
    const rec = behaviorRecord(handle, position, [motionTrig.cos(rotationY), 0, -motionTrig.sin(rotationY)], null, { partId, joints: {} })
    // Function geometry and robot tools can declare compression in their mesh output.
    if (!geometry) rec.squash = {}
    this.bus.add(rec)
    return rec
  }

  // One kinematic box (LAYER_MOVING) per link at its rest world pose (rigBuild buildRigBodies), made by this
  // world's own constructors so each body is filed in the part group being built.
  private buildRigBodies(geo: Extract<PartPackage['geometry'], { kind: 'rig' }>, pos: [number, number, number], rotationY: number, scale = 1, params: RigParams = {}, paramSpecs?: PartPackage['params'], inclineRad = 0, openings?: GuardOpenings, extents?: GuardExtents, guardRun?: GuardRun, rootQuat?: Quat, initial?: Record<string, number>): RigBody[] {
    const sink: RigBodySink = {
      bodyId: body => body.id,
      kinematicBoxQuat: (hx, hy, hz, p, q, friction) => this.bodies.addKinematicBoxQuat(hx, hy, hz, p, q, friction),
      kinematicCylinderQuat: (r, hh, p, q, friction) => this.bodies.addKinematicCylinderQuat(r, hh, p, q, friction),
      staticBox: (hx, hy, hz, x, y, z, rotY, friction) => this.bodies.addStaticBox(hx, hy, hz, x, y, z, rotY, friction),
      staticBoxQuat: (hx, hy, hz, p, q, friction) => this.bodies.addStaticBoxQuat(hx, hy, hz, p[0], p[1], p[2], { x: q[0], y: q[1], z: q[2], w: q[3] }, friction),
      registerConveyor: (body, entries) => this.bodies.registerConveyorBody(body, entries),
    }
    return buildRigBodies(sink, geo, pos, rotationY, scale, params, paramSpecs, inclineRad, openings, extents, guardRun, rootQuat, initial)
  }

  /** Wait before applying an input that can introduce general contact.
   * Pure controller commands and line gestures stay synchronous. */
  prepareInput(msg: Direct): Promise<ContactModule> | undefined {
    const line = this.physics.line
    if (!line || !(this.source instanceof ContactLoader) || this.source.ready) return
    switch (msg.type) {
      case 'setDrivenTags':
        if (!msg.tags.some(tag => line.eyes.has(tag))) return
        break
      case 'moveBody': case 'freezeBody': case 'holdBody':
        if (!line.authored.has(msg.partId)) return
        break
      case 'setPilotBody':
        if (!msg.position) return
        break
      case 'adopt': case 'grabBody': case 'update': case 'updatePatch': case 'reloadPackage': break
      default: return
    }
    return this.source.load()
  }

  applyInput(controller: Parameters<typeof applyInput>[2], message: Direct): void {
    applyInput(this, this.scene, controller, message)
  }

  /** An experiment can branch from a compiled tick without rebuilding the
   * input prefix. The new world retains its ability to accept live edits. */
  captureLocal(): (() => SimWorld) | null {
    const saved = this.physics.line?.capturePlan()
    if (!saved) return null
    const { source, hz } = this
    const flowFacts = !!this.tracker
    const restore = this.bus.captureInputs()
    const restoreZones = this.zones.capture()
    return () => {
      const copy = new SimWorld(source, saved.scene, { hz, flowFacts, physicsPlan: saved.physicsPlan })
      restore(copy.bus)
      restoreZones(copy.zones)
      copy.physics.rustSteps = copy.stepCount
      return copy
    }
  }

  /** A project test has a fixed scene and saves its controller separately. */
  captureContactTrial() {
    const point = this.captureFixedPhysics()
    if (!point) return null
    const { scene, hz } = this
    const flowFacts = !!this.tracker
    return {
      dispose: point.dispose,
      restore() {
        const world = new SimWorld(point.J, scene, { hz, flowFacts })
        try {
          point.restore(world)
          return world
        } catch (error) {
          world.dispose()
          throw error
        }
      },
    }
  }

  /** Restore published rows and solver state without running a parts phase. */
  captureFixedPhysics(decline?: CheckpointDecline) {
    if (this.placements.layoutChanged) { decline?.({ reason: 'input', input: 'reloadPackage' }); return null }
    if (this.physics.line) { decline?.({ reason: 'layout' }); return null }
    if (this.cargo.parcels.any) { decline?.({ reason: 'parcel' }); return null }
    if (this.cargo.motion.mixed) { decline?.({ reason: 'region' }); return null }
    if (this.pilot.body) { decline?.({ reason: 'pilot' }); return null }
    const restoreParts = this.bus.behaviors.length ? this.bus.plan.captureParts(this.bus.behaviors, decline) : undefined
    if (restoreParts === null) return null
    const restoreRigs = this.rigDriver.capture(decline)
    if (!restoreRigs) return null
    const { tags, driven } = this.bus.schedule.lastInputs()
    const restoreOutputs = captureOutputs(this.bus)
    const restoreInputs = this.bus.captureInputs()
    const restoreZones = this.zones.capture()
    const history = this.tracker?.fixedLineHistory()
    const state = capturePhysics({ J: this.J, system: this.system, cargo: this.cargo, flow: this.flow, clock: this.clock })
    return {
      J: state.J, dispose: state.dispose,
      restore(target: SimWorld) {
        state.restore({ J: target.J, system: target.system, cargo: target.cargo, flow: target.flow, clock: target.clock })
        target.setBehaviorDrivenTags(driven)
        target.setBehaviorInputTags({ ...tags })
        restoreOutputs(target.bus, target.cargo)
        restoreParts?.(target.bus, () => target.parts.bindCheckpoint())
        restoreRigs(target.rigDriver)
        restoreZones(target.zones)
        if (history) target.tracker!.restoreFixedLineHistory(history)
        // Writes made after the last completed step are pending for the next scan.
        restoreInputs(target.bus)
      },
    }
  }

  componentState(): string {
    return this.physics.line?.componentState() ?? this.bus.plan.snapshot(this.bus)
  }

  stateHash(): number {
    if (this.physics.line) return this.physics.line.stateHash()
    let hash = hashWorld(this.stepCount, this.cargo, this.bus.behaviors, this.conveyorSpeeds)
    if (this.cargo.parcels.active) {
      for (const { positions, id } of this.cargo.parcels.borrow()) {
        hash = hashBytes(new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength), hash ^ id)
      }
    }
    return hash
  }

  publicationFrame(shared: boolean, encoder: FrameWireEncoder) {
    if (this.physics.line) return this.physics.line.publication(shared, encoder)
    const frame = this.cargoFrame(shared, true)
    const records = encoder.encodeParts(this.bus, frame.marks, true)
    const commands = records.joints ?? records.recordPatches?.joints?.set
    if (commands) records.rigs = publishRigPoses(commands, id => this.partGroups.get(id)?.rigs?.[0], shared)
    return { frame, records }
  }

  /** Index in the local solver instance. Valid only until this world is disposed. */
  get contactWorldId(): number | undefined {
    return this.disposed || this.physics.line ? undefined : this.system.world
  }

  /** Borrowed with the matching contact world for compiling solver bindings. */
  get contactRigs(): readonly RigInstance[] {
    return this.disposed || this.physics.line ? [] : this.rigDriver.rigs
  }

  /** Borrow the initial solver bindings for export before the first step. */
  initialBindings() {
    if (this.contactWorldId === undefined || this.stepCount) throw Error('Expected a fresh contact world')
    return {
      behaviors: this.bus.behaviors, boxes: this.boxes, contactRigs: this.contactRigs,
      sources: this.physics.contacts.contactSources(),
      cargo: this.cargo as Pick<typeof this.cargo, 'shapeRefs' | 'cargoShape'>,
      facets: this.facets as Pick<typeof this.facets, 'slotsFor'>,
      sensors: this.sensors as Pick<typeof this.sensors, 'beamsOf' | 'zonesOf'>,
      loadCells: this.loadCells as Pick<typeof this.loadCells, 'bindingsOf'>,
    }
  }

  /** Each reader tracks its own last publication, including across a part reload. */
  bindRigPoses(requests: readonly RigPoseRequest[]): RigPoseReader {
    return new RigPoseReader(requests, id => this.disposed ? undefined
      : this.physics.line ? this.physics.line.findRig(id) : this.partGroups.get(id)?.rigs?.[0])
  }

  bindMotion(requests: MotionRequests): Pick<MotionReader, 'read'> {
    const reader = this.physics.line?.bindMotion(requests)
    if (!reader) return this.bindContactMotion(requests)
    let contacts: MotionReader | undefined
    return { read: () => this.physics.line ? reader.read() : (contacts ??= this.bindContactMotion(requests)).read() }
  }

  private bindContactMotion(requests: MotionRequests): MotionReader {
    return new MotionReader(requests, this.bindRigPoses(requests.links), this.cargo, this.bus, () => {
      if (this.disposed) throw new Error('Simulation has been disposed')
      return this.clock.step / this.hz
    })
  }

  get cargoCount(): number { return this.physics.line?.count ?? this.boxes.length }

  probeFrame(parts: readonly string[]): ProbeFrame {
    if (this.physics.line) return this.physics.line.probeFrame(parts)
    const frame = this.cargo.probeFrame(this.clock.step / this.hz)
    if (!parts.length) return frame
    const { byId, unique } = this.bus.partIndex()
    const records = unique ? parts.flatMap(id => byId.get(id) ?? []) : this.bus.behaviors
    return Object.assign(frame, partOutputs(records, this.conveyorSpeeds, this.bus.conveyorMotion))
  }

  frame(shared = false): BoxFrame {
    return this.physics.line?.snapshot(shared) ?? Object.assign(this.cargoFrame(shared), partOutputs(this.bus.behaviors, this.conveyorSpeeds, this.bus.conveyorMotion))
  }

  private cargoFrame(shared: boolean, publication = false): BoxFrame {
    const c = this.cargo
    c.frameSnapshot()
    const frame = buildFrame(c.frameTemplate, c.listRev, this.boxes, c, this.units, c.dressings.snapshot(),
      this.clock.step / this.hz, c.shapeRefs, shared, publication)
    if (this.cargo.parcels.active) frame.deformations = this.cargo.parcels.takeFrame()
    return frame
  }

  /** each cargo row's marks (ctx.mark, markHit, product attributes), index-aligned with frame(); null for a row with
   *  none. The frame carries marks only for authored parts, and a test's `marked` filter reads spawned cargo too */
  cargoMarks(): (Readonly<Record<string, number | boolean | string>> | null)[] {
    return this.physics.line?.cargoMarks() ?? this.boxes.map((b) => marksOf(b))
  }

  /** What each cargo body touches, by frame id (cargoContacts.ts). For a test run's snapshots only: it runs a
   *  collision query per body. */
  cargoContacts(): Map<number, string[]> {
    return this.physics.line?.cargoContacts() ?? cargoContacts(this.physics.contacts.contactSources())
  }

  /** Each cargo row's frame id and linear velocity in m/s (x, y, z), index-aligned with frame(). A unit load's pieces
   *  read the load's body, so a piece on a spinning load shows the load's centre velocity. */
  cargoVelocities(): { ids: Uint32Array; velocities: Float32Array } {
    return this.physics.line?.cargoVelocities() ?? this.cargo.velocities()
  }

  /** cumulative stepDirect cost split from the behavior runtime - merged into StepStats.phases
   *  (scriptTags/scriptSetup/scriptBody, subsets of phases.script) for the perf probes */
  scriptPerf(): { scriptTags: number; scriptSetup: number; scriptBody: number } {
    return behavior.perfStats()
  }

  /** Live body counts for perf probes (worker frame step-stats): total bodies incl. statics, and awake
   *  rigid bodies - plus how many behavior scripts and rigs the per-step loops actually iterate, so a
   *  probe can turn the phase totals into per-part costs. */
  bodyStats(): { rustSteps?: number; bodies: number; active: number; behaviorCount: number; rigCount: number } {
    const line = this.physics.line
    if (line) return { rustSteps: this.physics.rustSteps, bodies: line.count, active: line.active,
      behaviorCount: line.deviceCount, rigCount: line.rigCount }
    return {
      ...(this.physics.rustSteps && { rustSteps: this.physics.rustSteps }),
      bodies: this.system.count,
      active: this.system.activeCount,
      behaviorCount: this.bus.behaviors.length,
      rigCount: this.rigDriver.rigs.length,
    }
  }

  /** Aggregate twin measurements derived from the deterministic sim state. See core/simCore.ts. */
  measurements(): Measurements {
    return this.physics.line?.measurements() ?? lineMeasurements(this.clock.step / this.hz, this.cargo.spawnedTotal, this.boxes.length,
      this.flow.completed, this.flow.cycleSeconds)
  }

  /** The recorded scene remains the starting version. Later edits build on
   * the current packages, including changes made before a checkpoint. */
  reloadPackage(edit: PackageEdit): SceneJSON {
    if (this.disposed) return this.scene
    this.needContacts()
    const { previous, pkg, scene } = applyPackageEdit(this.scene, edit)
    registerScenePackages([pkg])
    if (previous === pkg || this.placements.reload(this.bus, previous, pkg)) this.scene = scene
    else {
      // An authored cargo body may survive a definition change with its old
      // shape. A fresh world would build that body from the new definition.
      this.placements.layoutChanged = true
      this.updateScene(scene)
    }
    return this.scene
  }

  /**
   * Reconcile the running world with an edited scene: rebuild only the parts
   * that were added, removed, or changed, leaving spawned boxes (and untouched
   * parts) in place so the simulation keeps flowing while you edit.
   */
  updateScene(scene: SceneJSON, syncPackages = false): void {
    if (this.disposed) return
    this.needContacts()
    // Part hot-reload (running-sim half): a package was edited (HMR / authoring), so refresh the worker's
    // registry from the scene's embedded packages - the caller embedded fresh registry copies. registerPackage
    // only bumps a package's rev when its content actually changed, and partSignature folds that rev in, so
    // the changed package's parts (and only those) rebuild through the ordinary reconcile below. Gated by
    // `syncPackages` because ordinary live edits stream stale embedded snapshots (per drag frame) that are
    // not worth content-diffing - and must never overwrite a hot-reloaded package with an older copy.
    if (syncPackages) registerScenePackages(scene.packages)
    // A live edit can introduce a package the worker was never told about, e.g. dragging the first box
    // into a scene that had no cargo (so oip.box was never embedded at Play). Register any such new id
    // (register-if-absent) so addSdkPart can resolve it and build the body; without this the part silently
    // fails to spawn and a dragged-in cargo box renders invisible. Never replaces a known package, so it's
    // safe on every ordinary update (the syncPackages path above owns hot-reload replacement).
    else registerNewScenePackages(scene.packages)
    this.scene = scene
    this.tracker?.setParts(scene.parts)
    this.driven?.setParts(scene.parts)
    const incoming = new Set(scene.parts.map((p) => p.id))
    const resolved = resolveScene(scene.parts, 'sim')
    const wake = new EditWake(this.cargo)
    let structural = false
    for (const id of [...this.partGroups.keys()]) {
      if (!incoming.has(id)) {
        wake.include(this.partGroups.get(id))
        this.destroyPart(id)
        structural = true
      }
    }
    for (const part of scene.parts) {
      const group = this.partGroups.get(part.id)
      const ctx = resolved.get(part.id)
      if (!group) {
        this.buildPart(part, ctx)
        wake.include(this.partGroups.get(part.id))
        structural = true
      } else if (this.isLiveCargo(part, group)) {
        // an authored/promoted box or pallet already has a dynamic body whose
        // transform is owned by physics; never rebuild it from the (stale) authored
        // pose mid-run, or an edit elsewhere would teleport a box that's mid-flight
        continue
      } else if (group.spent) {
        // a piece whose product became one body stays gone until the next run: built again from its part, it would
        // stand in the line a second time
        continue
      } else {
        const sigKey = simResolvedKey(part.id, ctx)
        const sigRev = partPackageRev(part)
        // the same part object (a patched update keeps untouched parts' identity), neighbours and package
        // rev as last time cannot have a different signature - skip the stringify
        if (group.sigPart === part && group.sigKey === sigKey && group.sigRev === sigRev) continue
        const signature = partSignature(part, sigKey)
        if (group.signature !== signature && !reloadComponentPart(this.bus, group, part, sigKey)) {
          // signature mismatch (pose/params/neighbours/stair-cut - or a custom part's package rev) → rebuild
          wake.include(group)
          this.rebuildPart(group, part, ctx)
          wake.include(this.partGroups.get(part.id))
          structural = true
        } else {
          group.signature = signature
          group.sigPart = part
          group.sigKey = sigKey
          group.sigRev = sigRev
        }
      }
    }
    // a building grown, moved or added mid-run takes the floor with it
    const groundChanged = this.bodies.fitGround(groundHalfExtent(scene.parts, GROUND_SIZE / 2), GROUND_FRICTION)
    if (structural || groundChanged) {
      this.seams.sync(scene.parts, this.partGroups)
      wake.apply(this.bodyInterface, groundChanged)
    }
  }

  /** The flow facts added or updated since the last call (the worker ships them on each frame; protocol.ts). A fact
   *  that is still unfolding (a stall) comes again under its id when it ends. */
  drainFlowFacts(): FlowFact[] {
    return this.tracker?.drain() ?? []
  }

  setFlowBreakpoints(config: FlowBreakpoints, log?: (hit: BreakpointHit) => void): void {
    this.zones.onZoneLog = log
    this.zones.watchZones(config.zones)
    if (this.tracker) {
      this.tracker.onLog = log
      this.tracker.breakpoints = config
    }
  }

  takeFlowBreakpoint(): BreakpointHit | undefined {
    const zone = this.zones.zoneHit
    this.zones.zoneHit = undefined
    return this.tracker?.takeBreakpoint() ?? zone
  }

  /** Every flow fact of this run so far, and how many were not kept past the cap. `finish` closes what is still going
   *  (a stall), as the end of a run does: call it once, when nothing will step again. */
  flowFactsOf(opts?: { finish?: boolean }): { facts: readonly FlowFact[]; overflow: number } {
    if (!this.tracker) return { facts: [], overflow: 0 }
    if (opts?.finish) this.tracker.finish(this.clock.step / this.hz)
    return { facts: this.tracker.facts(), overflow: this.tracker.overflow }
  }

  /** @internal test hook: remove cargo row `index` (CargoRegistry.removeBox) */
  private removeBox(index: number): void {
    this.cargo.removeBox(index)
  }

  /** @internal test hook: take a unit load apart (CargoRegistry.splitUnit) */
  private splitUnit(unit: UnitLoad): void {
    this.cargo.splitUnit(unit)
  }

  private isLiveCargo(part: PartInstance, group: PartGroup): boolean {
    // built-in box/pallet or a C-cargo custom part - one recognizer (core/frame cargoView)
    return cargoView(part) !== null && group.boxIds.length > 0
  }

  /**
   * A hand (a drag, a pin, the pilot, a bare grab) takes hold of `box`: what that does to the load it is joined in.
   * An assembled product (CargoFlow.snapAssemblies) is handled as the thing it is: taken by its base it stays whole,
   * and a seated piece comes off alone, the rest staying on the base. Any other load comes apart, piece by piece.
   */
  private takeOut(box: LiveBox): void {
    this.flow.takeOut(box)
  }

  /**
   * Teleport a cargo part's live body (gizmo grab while running). Position only by
   * default so a moved box keeps its tumble; pass a rotation quaternion to also set
   * its full orientation (the editor composes it from the part's YXZ rotations, so
   * tilt rings work on live cargo). Velocity is zeroed so the grabbed body stays
   * put instead of flinging away.
   */
  moveBody(partId: string, position: [number, number, number], rotation: [number, number, number, number] | null): void {
    if (this.disposed) return
    if (this.physics.line && !this.physics.line.authored.has(partId)) return
    this.needContacts()
    const group = this.partGroups.get(partId)
    if (!group) return
    for (const boxId of group.boxIds) {
      const box = this.cargo.slots.get(boxId)
      if (!box) continue
      this.takeOut(box) // a hand moving one piece takes it out of its load
      if (box.soft) this.cargo.parcels.take(box)
      const id = box.body.id
      this.cargo.placeBody(id, position, rotation)
      this.bodyInterface.velocity(id, [0, 0, 0])
    }
  }

  /**
   * Freeze/unfreeze a cargo part's live body for a gizmo grab. Frozen, it goes
   * kinematic so gravity and conveyor contacts can't fight the drag; released, it
   * returns to dynamic and settles from where it was placed. Velocity is zeroed
   * both ways so it neither drifts while held nor keeps stale momentum on release.
   * A pin is a holder like any other (BodyHolds.claim): pinning a box a robot carries takes it out of the gripper,
   * and unpinning releases only a pin - a body something else holds is left to it.
   */
  freezeBody(partId: string, frozen: boolean): void {
    if (this.disposed) return
    if (this.physics.line && !this.physics.line.authored.has(partId)) return
    this.needContacts()
    const group = this.partGroups.get(partId)
    if (!group) return
    for (const boxId of [...group.boxIds]) {
      const box = this.cargo.slots.get(boxId)
      if (!box) continue
      const pinned = this.holders.get(boxId)?.kind === 'pin'
      if (frozen && !pinned) this.takeOut(box) // pinning one piece takes it out of its load
      if (frozen && !pinned) this.holds.claim(box, { kind: 'pin' })
      else if (!frozen && pinned) this.holds.drop(boxId)
    }
  }

  /**
   * Pin/unpin one live cargo body by its body id (a project test's `jam` fault): the same `pin` holder
   * {@link freezeBody} uses, so the body goes kinematic where it stands and everything behind it backs up against
   * it for real. Unlike freezeBody it reaches spawned boxes too, which have no part id. A unit load is pinned whole,
   * as a jammed pallet would be. Pinning refuses a body something already holds (a gripper, the pilot, a pin) -
   * held cargo is not loose on a conveyor to jam - and unpinning releases only a pin. Returns whether it acted.
   */
  pinBody(bodyId: number, pinned: boolean): boolean {
    if (this.disposed) return false
    if (this.physics.line) return this.physics.line.pinBody(bodyId, pinned)
    const box = this.cargo.slots.get(bodyId)
    if (!box) return false
    const holder = this.holders.get(bodyId)
    if (pinned) {
      if (holder) return false
      this.holds.claim(box, { kind: 'pin' })
      return true
    }
    if (holder?.kind !== 'pin') return false
    this.holds.drop(bodyId)
    return true
  }

  /**
   * Pilot carry: hold/release a cargo part. Unlike the gizmo grab (which goes
   * kinematic + teleports), the held body stays *dynamic* with gravity off and is
   * velocity-driven toward the hold point in {@link driveHeldBodies} - so a
   * conveyor, guard, or wall under the hold point stops it instead of it
   * teleporting through. Released, gravity returns and it drops from where it sits.
   * The pick-up takes the body from whoever held it (BodyHolds.claim) - off an AGV's forks, out of a robot's
   * gripper, off a pin - so the pilot is never left steering a body another holder keeps teleporting.
   */
  holdBody(partId: string, held: boolean): void {
    if (this.disposed) return
    if (this.physics.line && !this.physics.line.authored.has(partId)) return
    this.needContacts()
    const group = this.partGroups.get(partId)
    if (!group) return
    if (!held) {
      this.holds.dropPilotPart(partId)
      return
    }
    for (const boxId of [...group.boxIds]) {
      const box = this.cargo.slots.get(boxId)
      if (box) this.takeOut(box) // picking one piece up takes it out of its load
      if (box && this.holders.get(boxId)?.kind !== 'pilot') this.holds.claim(box, { kind: 'pilot', partId })
    }
    // seed the target at the body's current pose so it doesn't lurch before the
    // first setHoldTarget arrives
    const box = this.cargo.slots.get(group.boxIds[0]!)
    const p = box?.body.position
    if (p) this.holds.holdTarget(partId, p[0], p[1], p[2])
    else this.holds.holdTarget(partId, 0, 0, 0)
  }

  /** update where a pilot-held part should chase to (its hold point in front of the camera) */
  setHoldTarget(partId: string, position: [number, number, number], rotationY: number): void {
    if (this.disposed || this.physics.line) return
    this.holds.setHoldTarget(partId, position, rotationY)
  }

  /**
   * Track the walking pilot with a kinematic capsule so the player's body can
   * shove cargo. `position` is the pilot's feet (null when the pilot leaves: tear
   * the body down). The capsule is created at the first position so it doesn't
   * sweep in from the origin and fling everything in its path; thereafter
   * PilotCapsule.drive eases it to the latest target each step.
   */
  setPilotBody(position: [number, number, number] | null): void {
    if (this.disposed) return
    if (this.physics.line && !position) return
    this.needContacts()
    this.pilot.set(position)
  }

  /**
   * Manipulator grip: take a live body (by its frame body id) kinematic so a
   * gripper can carry it. Transient spawner bodies stay transient (no scene
   * part), so a live edit's updateScene leaves them be - no scene pollution,
   * unlike the pilot carry. Refuses a body something already holds, like a rig
   * gripper's own search does.
   */
  grabBody(bodyId: number): void {
    if (this.disposed) return
    this.needContacts()
    if (this.holders.has(bodyId)) return
    const box = this.cargo.slots.get(bodyId)
    if (box) this.takeOut(box) // a bare grab by body id takes one piece out of its load
    if (box) this.holds.claim(box, { kind: 'grip', rig: null, gripper: '' })
  }

  /** set a grabbed body's full kinematic pose (gripper transform) each step */
  setGrabbedPose(bodyId: number, position: [number, number, number], quat: [number, number, number, number]): void {
    if (this.disposed || this.physics.line) return
    this.holds.setGrabbedPose(bodyId, position, quat)
  }

  /** release a grabbed body back to dynamic (gravity takes over from where it sits); only a grip - a body the
   *  pilot or a pin holds is theirs to release */
  releaseBody(bodyId: number): void {
    if (this.disposed || this.physics.line || this.holders.get(bodyId)?.kind !== 'grip') return
    this.holds.letGo(bodyId)
  }

  /** bind an existing live body to a newly-authored part so updateScene leaves it be */
  adopt(bodyId: number, partId: string): void {
    if (this.disposed) return
    this.needContacts()
    const box = this.cargo.slots.get(bodyId)
    if (!box) return
    this.cargo.adopt(box, partId)
    this.bodies.adoptBox(partId, bodyId)
  }

  private destroyPart(id: string): void {
    const group = this.partGroups.get(id)
    if (!group) return
    this.placements.remove(group)
    // its grippers let go first: a body still held by a removed rig stays kinematic and can't be grabbed again
    for (const rig of group.rigs ?? []) this.holds.releaseRig(rig)
    this.bodies.destroyBodies(group)
    // its scripts stop with it: a stale one would keep writing its old PLC tags
    if (group.behaviors) this.bus.remove(group.behaviors)
    if (group.rigs) this.rigDriver.remove(group.rigs)
    this.sensors.forget(id)
    this.bus.deleteConveyorSpeed(id) // a speed-bearing part no longer exists to interlock against
    this.loadCells.set(id, []) // its platforms' bodies are gone
    this.holds.forgetPart(id)
    for (const boxId of [...group.boxIds]) {
      const i = this.boxes.findIndex((b) => b.id === boxId)
      if (i >= 0) this.cargo.removeBox(i)
    }
    this.bodies.forget(id)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.placements.clear()
    this.physics.dispose()
  }

  /** four static perimeter walls + the interior column grid; visibility booleans are viewing aids only */
  private addBuilding(part: BuildingPart): void {
    for (const b of buildingBoxes(part)) this.bodies.addStaticBox(b.hx, b.hy, b.hz, b.x, b.y, b.z, part.rotationY, BUILDING_FRICTION)
  }

  private createDynamicBox(
    x: number,
    y: number,
    z: number,
    hx: number,
    hy: number,
    hz: number,
    rotation: number | [number, number, number, number], // yaw, or a full orientation quat (tilted authored cargo)
    mass: number,
    friction: number,
    kind: number,
    cargoPart: boolean,
    partId: string | null,
    color: [number, number, number] = [1, 1, 1],
    own?: { key: string; pieces?: readonly CargoPiece[]; product: string; params: Readonly<Record<string, ParamValue>> },
    caps?: number,
    softParcel?: boolean,
    bagFill?: number,
  ): number {
    const id = this.cargo.createDynamicBox(x, y, z, hx, hy, hz, rotation, mass, friction, kind, partId, color, own, caps, softParcel, bagFill)
    if (id < 0) return -1
    if (cargoPart) this.bodies.fileBox(id)
    return id
  }
}
