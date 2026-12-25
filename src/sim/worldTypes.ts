// SimWorld's internal records - live cargo, unit loads, body holders, part groups, behavior records, rig
// instances - and the small helpers that build, compare or read them. Internal to src/sim (world.ts re-exports
// ContactModule).
import type { SquashEdges } from '../core/rig/rigSquash'
import type { LocalPoseGroup } from '../core/rig/poseGroups'
import type { Body as PhysicalBody } from './rigidWorld'
export type { ContactModule } from './contactModule'
import type { FrameBeamHit } from '../core/frame'
import type { CargoMarkValue, PartPackage } from '../core/parts/partPackage'
import type { BehaviorInput } from './embeddedBehavior'
import type { LogicTags } from './signalNames'
import type { TravelBinding } from './travelCount'
import type { DeckCurve } from './deckCurve'
import type { CargoPiece } from '../core/cargoBody'
import type { PrintedCode } from '../core/codes/printedCode'
import type { BeamBounds, BeamEmitter } from './cargoSensing'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import { packageRev } from '../core/parts/partRegistry'
import { copySubPose, subPoseEq } from '../core/rig/rigPose'
import type { Quat, RigParams, SubPose, Vec3 } from '../core/rig/rigPose'
import type { PartInstance } from '../core/types'


/** The world's step counter, shared by reference with the owners that stamp or cache by step (SimWorld advances it
 *  once per step(), after the solver). */
export interface StepClock {
  step: number
}

/** A null component preserves the current position or rotation. */
export type PlaceBody = (id: number, pos: Vec3 | null, rot: Quat | null) => void

/** The box a tool grips with: its frame in the world, half size and centre. */
export interface GripTool {
  pos: Vec3
  quat: Quat
  half: Vec3
  offset: Vec3
}

export interface LiveBox {
  /** Set only while the physics body is a deformable shell. */
  soft?: boolean
  /** Set for a polybag, loose or held. */
  bagFill?: number
  id: number
  body: PhysicalBody
  /** OIP body identifier used by the batched pose reader. */
  key: number
  hx: number
  hy: number
  hz: number
  kind: number
  /** scene part this body belongs to (authored or promoted); null for transient spawner boxes */
  partId: string | null
  /** sRGB 0..1 tint sent to the renderer's per-instance color */
  color: [number, number, number]
  /** sim-time (s) when this item was created - for cycle-time measurement */
  spawnTime: number
  /** the mass (kg) and friction its own body is built with: what a split rebuilds it from */
  mass: number
  friction: number
  /** The unit load this piece is part of (ctx.join), or null. While it is, `body`/`key` are the unit's (one rigid
   *  compound for the whole load) and `local` is this piece's fixed pose in it; everything that reads poses goes
   *  through the batched snapshot, which composes the two (snapshotBoxes), so a piece is still drawn, counted and
   *  sensed where it stands. */
  unit: UnitLoad | null
  local: { p: Vec3; q: Quat } | null
  /** facts machines left on it (ctx.mark); a unit's own marks apply on top (marksOf) */
  marks: Readonly<Record<string, CargoMarkValue>> | null
  /** the kinds of the product attributes its package declares (a mark of one must match), null for a bare body */
  attrTypes: Record<string, 'boolean' | 'number' | 'string'> | null
  /** the unit load whose own piece this is (a load that stacks itself, core/frame unitPieces), else null. Such a piece
   *  is no scene part (partId null), but its frame row names the load, so a click on it selects the load. */
  ownerId: string | null
  /** the package id of the unit load this piece anchors (the first piece of a load a unit-load part stacked or
   *  holds, or the unit load that stacks on its pallet for a load ctx.join made on one), else null. ctx.zone's `part` filter matches it
   *  too, so a load counts once under its own product. */
  load: string | null
  /** the product it is: the package id of the cargo part it was placed or spawned as (a kind-only spawn is the
   *  built-in part of its kind). What ctx.zone's `part` filter matches. */
  product: string
  /** what it is, as a key into the registry's refs (core/frame.ts cargoRefKey; a part with its own body: its shape key,
   *  core/cargoBody.ts cargoShapeKey, which a unit join or split rebuilds its collider from). Absent for a body nothing
   *  made as a product (a test's spawnBoxAt). */
  shapeKey?: string
  /** the code printed on it when it was made: a later mark does not print it again. Absent for none. */
  code?: PrintedCode
  /** CARGO_CAP_* bits (core/frame.ts cargoCapsOf): what it is to the machines around it, read instead of its kind */
  caps: number
  /** the pieces of its own shape a beam is cast against, in its frame (a pallet's deck, blocks and runners, a tote's
   *  walls, a part's own pieces: core/beamCast.ts rayPieces), or null for a body that is the box it looks like */
  pieces: readonly CargoPiece[] | null
  /** the slot of an assembly this piece fills (partPackage.ts AssemblyDecl), absent otherwise. On a fixed assembly,
   *  and in a fixture's hold slot, it is joined to the base's load, and this is cleared when it is taken out or the
   *  load apart. On a loose one it is its own body. */
  seat?: string
  /** the frame id of the base whose slot `seat` is. The base is in the same load (not always its anchor: a
   *  product's base sits in its fixture's load), or for a loose assembly is another body (CargoFlow.snapAssemblies). */
  seatOn?: number
}

/**
 * A unit load (ctx.join): a pallet and everything standing on it as one dynamic body, a static compound of each
 * piece's own shape at its offset from the anchor (the pallet). It is what wrapping or strapping does to a load on a
 * real line, and it is also cheaper than the loose pieces (one body for sixteen) and cannot shed a case. The pieces
 * stay in the cargo list (CargoRegistry.boxes), so rows, zone counts and beams are still per piece; only who owns
 * the body changes. A split (splitUnit) gives each piece its own body back where it stands.
 */
export interface UnitLoad {
  body: PhysicalBody
  key: number
  /** pieces, anchor first */
  members: LiveBox[]
  /** marks on the load as a whole (a mark made while joined is stored here, and applies to every piece) */
  marks: Readonly<Record<string, CargoMarkValue>>
  /** the attribute kinds its own product type declares (an authored unit load), else absent */
  attrTypes?: Record<string, 'boolean' | 'number' | 'string'>
  /** the authored unit-load part it came from (its marks are that part's live attributes), else absent */
  partId?: string
}

/** The one holder of a live cargo body (BodyHolds.holders). `grip` is a rig gripper - `rig` null for the bare
 *  grabBody message API, which has no gripper to empty. `pilot` is the walk-mode carry (dynamic, gravity off,
 *  velocity-driven); `pin` is the Use-key pin and the gizmo drag's freeze (kinematic, steered by moveBody). */
export type BodyHolder =
  | { kind: 'grip'; rig: Pick<RigInstance, 'grips' | 'settleSteps'> | null; gripper: string }
  | { kind: 'pilot'; partId: string }
  | { kind: 'pin' }

/** CargoRegistry appends increasing ids and splices removals, so gaps do not disturb the order. */
export function boxById(boxes: readonly LiveBox[], id: number): LiveBox | undefined {
  let lo = 0
  let hi = boxes.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const box = boxes[mid]!
    if (box.id === id) return box
    if (box.id < id) lo = mid + 1
    else hi = mid
  }
  return undefined
}

/** the marks on a piece: its own, with its unit's on top; null when it has none */
export function marksOf(box: LiveBox): Readonly<Record<string, CargoMarkValue>> | null {
  const u = box.unit?.marks
  if (!u || Object.keys(u).length === 0) return box.marks
  return box.marks ? { ...box.marks, ...u } : u
}

/** everything the sim created for one scene part, so a live edit can rebuild just that part */
export interface PartGroup {
  signature: string
  /** what `signature` was last computed from, so a live edit that left this part untouched (same object,
   *  same resolved neighbours, same package rev) skips re-serialising it (updateScene) */
  sigPart?: PartInstance
  sigKey?: string
  sigRev?: number
  bodies: PhysicalBody[]
  conveyorKeys: number[]
  boxIds: number[]
  /** a cargo part whose body went when its product became one body (AssemblyDecl.becomes): it is gone for the rest
   *  of the run, and a live edit does not build it again (updateScene) */
  spent?: boolean
  /** the behaviors and rigs this part's build attached */
  behaviors?: BehaviorRecord[]
  rigs?: RigInstance[]
}

/** One attached custom-part behavior script. Drives a deck's surface velocity and/or a rig's joints. */
/** The FK inputs a rig last applied, as owned values (the behavior runtime replaces/reuses its output
 *  objects each tick, so only frozen flat tables can be kept) - the idle-rig skip in RigDriver.drive
 *  re-runs FK only when the current commands differ from this snapshot. */
export interface AppliedRigInputs {
  mobile: boolean
  joints: Record<string, number>
  grips: Record<string, boolean>
  subPoses: Record<string, SubPose>
  rx: number
  ry: number
  rz: number
  yaw: number
}

/** value-equality for the flat command records a behavior replaces each tick (fresh object, usually
 *  identical content; identity comparison would report every tick as a change) */
export function flatRecEq(a: Record<string, number | boolean | string> | undefined, b: Record<string, number | boolean | string>): boolean {
  // the same table handed again: a PLC whose outputs did not change hands back the one it built last (LocalPlcLink)
  if (a === b) return true
  let n = 0
  if (a) for (const k in a) {
    if (!Object.is(a[k], b[k]) || !Object.hasOwn(b, k)) return false
    n++
  }
  for (const _ in b) n--
  return n === 0
}

export const EMPTY_SUBPOSES: Record<string, SubPose> = Object.freeze({})

export function subPosesEq(a: Record<string, SubPose> | undefined, b: Record<string, SubPose>): boolean {
  const ka = a ? Object.keys(a) : []
  if (ka.length !== Object.keys(b).length) return false
  for (const k of ka) {
    const y = b[k]
    const x = a![k]
    if (!x || !y || !subPoseEq(x, y)) return false
  }
  return true
}

/** own-value snapshot of the FK inputs about to be applied - see AppliedRigInputs */
export function snapshotRigInputs(rec: Pick<BehaviorRecord, 'joints' | 'grips' | 'subPoses' | 'mobile'>, rootPos: [number, number, number], rootYaw: number): AppliedRigInputs {
  let subPoses: Record<string, SubPose> | undefined
  if (rec.subPoses) {
    for (const k in rec.subPoses) {
      if (Object.hasOwn(rec.subPoses, k)) (subPoses ??= {})[k] = copySubPose(rec.subPoses[k]!)
    }
  }
  // Frozen flat commands are already snapshots. Nested subposes still need a deep copy.
  const joints = rec.joints && Object.isFrozen(rec.joints) ? rec.joints : { ...rec.joints }
  const grips = rec.grips && Object.isFrozen(rec.grips) ? rec.grips : { ...rec.grips }
  return { joints, grips, subPoses: subPoses ?? EMPTY_SUBPOSES, mobile: !!rec.mobile, rx: rootPos[0], ry: rootPos[1], rz: rootPos[2], yaw: rootYaw }
}

export interface BehaviorRecord {
  handle: number
  /** Index in RigDriver's parallel rig and activity arrays, updated on removal. */
  rigIndex?: number
  /** a gripper is commanded closed: its rig looks for cargo on every step, called or not */
  gripsOn?: boolean
  /** counts the times this part's rig wrote what the part reads back (its measured joints, what its grippers hold) */
  feedbackRev?: number
  /** {@link feedbackRev} as it stood when the inputs this part waits on were last found unchanged: equal, the rig has
   *  written nothing since, and the read-back is not compared (SimWorld.tickBehaviors) */
  calmRev?: number
  /** what this part senses with, looked up once per change of the sensor and load-cell registries */
  sense?: { rev: number; emitters: BeamEmitter[] | undefined; plain: boolean }
  /** conveyor surface entry (deck parts); absent for a joint-only rig behavior */
  entry?: Extract<ConveyorEntry, { kind: 'linear' }>
  /** All of this part's conveying-deck entries (a flat deck has one; a rig can have several, e.g. a curved
   *  conveyor's fanned segments). Driven each tick by ctx.setSurfaceVelocity (linear) or setArcSurfaceVelocity
   *  (arc); mutated in place so the live contact listener reads the new velocity without a map rebuild. */
  conveyorEntries?: ConveyorEntry[]
  /** was this behavior's deck moving last tick? A resting box on a stopped conveyor sleeps, and a
   *  sleeping body gets no contact callbacks, so when the conveyor later starts, the surface velocity would
   *  never reach it. Tracked so tickBehaviors can wake cargo on the stopped→running edge (see there). */
  wasConveying?: boolean
  /** ...and per deck, for a part that runs its decks at their own speeds (ctx.setSurfaceSpeed with an array: an
   *  accumulating bed's zones). The part as a whole never stops there, so its edge above never fires, while the
   *  zone that restarts is exactly the one whose cargo went to sleep. */
  wasDeckConveying?: boolean[]
  /** Last per-deck commands for stall observations. The entry speed alone feeds interlocks. */
  zoneSpeeds?: number[]
  /** a rig conveyor's deck bodies (one per `conveys` link), which it drives through `conveyorEntries` but does
   *  not hold as `body` - what the stopped→running wake has to search above (see wakeCargoOn) */
  deckBodies?: PhysicalBody[]
  /** A surface drive whose single deck follows a rig joint. */
  movingDeck?: boolean
  /** the link each of `deckBodies` was built from, in the same order: what a cargo snapshot names a deck by */
  deckLinks?: string[]
  /** for each of `deckBodies`, the curve of decks it lies inside (deckCurve.ts), or null; absent when none does. A
   *  deck speed turns such a deck's cargo with the curve. */
  deckCurves?: (DeckCurve | null)[]
  /** for each of `deckBodies`, whether it ran on a drive of its own (ctx.setDeckDrive) last tick, for its
   *  stopped->running wake; absent while the part gives none */
  wasOwnDriveRunning?: boolean[]
  /** a posable conveying array's decks, one per copy (a cross-belt sorter's carriers): each driven only by
   *  ctx.setSurfaceSpeed(speed, link, i), never by the part-wide surface commands. `was` is each copy's last
   *  running state, for the stopped->running wake. */
  copyDecks?: { link: string; entries: Extract<ConveyorEntry, { kind: 'linear' }>[]; bodies: PhysicalBody[]; was: boolean[] }[]
  pos: [number, number, number]
  fwd: [number, number, number]
  /** the deck body this script drives - held so a keyed part can be torn down on reload; absent for a joint-only rig */
  body?: PhysicalBody
  /** package id for a hot-reloadable scripted part, or null for an anonymous/test part */
  key: string | null
  /** scene part id - routes this part's joint output to its render visual; absent for anonymous/test parts */
  partId?: string
  /** latest joint commands from the script this step (rig), captured in tickBehaviors for the frame */
  joints?: Record<string, number>
  /** host-applied (clamped) joint pose from the previous tick, fed back as ctx.measured.joints for
   *  closed-loop control. Written in RigDriver.drive after FK; rig parts only. */
  measuredJoints?: Record<string, number>
  /** gripper held-state from the previous tick (true = actually carrying cargo), fed back as
   *  ctx.measured.grips so a behavior can confirm a pick. Written in handleGrips; rig parts only. */
  heldGrips?: Record<string, boolean>
  /** for each gripper holding cargo, how far its load reaches from the gripper along the gripper's X, either side (m):
   *  what a clamp's pads close to (the robot controller's grip joint). Written in handleGrips; rig parts only. */
  heldWidths?: Record<string, number>
  /** latest gripper open/close commands this step (rig), captured in tickBehaviors */
  grips?: Record<string, boolean>
  /** latest emissive lamp states this step (rig setEmissive/ctx.lamps), captured for the frame (render-only) */
  lamps?: Record<string, boolean>
  squash?: SquashEdges
  /** effective param values the behavior reported this step (ctx.report): what it is actually using for
   *  each of its own params, published from the expression that computed it. Carried to the frame so the
   *  Inspector can read out the number the part acted on instead of re-deriving it from the tag table. */
  values?: Record<string, number | boolean>
  /** latest named display values this step (ctx.display): what this part's own screens/labels show.
   *  Carried to the frame beside `values`; a name the behavior stops publishing stops appearing,
   *  which is how a screen goes blank rather than stale. */
  displays?: Record<string, number | boolean | string>
  /** latest sensor-beam results this step (beam link name → nearest-cargo hit), captured in tickBehaviors
   *  for the frame: the same castBeam output handed to the behavior as ctx.sense */
  beamHits?: Record<string, FrameBeamHit>
  /** the same readings in the order of the part's emitters: each is replaced only when its beam reads something new */
  beamList?: FrameBeamHit[]
  /** every beam read clear at its full range on the last cast, so a step with nothing near them casts none
   *  (SensorRegistry.nothingNear) */
  beamsClear?: boolean
  /** the box the part's beams lie in, with the emitters it was measured from (SensorRegistry.nothingNear) */
  beamBounds?: BeamBounds
  /** the cargo body each beam hit this step, for the beams that hit one (ctx.markHit marks it); absent when none did */
  beamBoxes?: Record<string, LiveBox>
  /** latest free-form link pose overrides this step (rig setSubPose), captured in tickBehaviors */
  subPoses?: Record<string, SubPose>
  /** a posable conveying array's copy speeds this tick (ctx.setSurfaceSpeed(speed, link, i)), by link; {} when the
   *  part has conveying copies and ran none, so the view stops their belts */
  copySpeeds?: Record<string, number[]>
  /** the surface travel the host counts for the part, once it has asked (ctx.countTravel, travelCount.ts) */
  counter?: TravelBinding
  /** latest PLC tags this script wrote this step (ctx.writeTag/writeNumber), captured for the frame. Written by
   *  BehaviorBus.setPartTags only, which refuses a write outside the parts phase. */
  readonly tags?: Record<string, number | boolean | string>
  /** Live writer slots. Only the parts phase can change them. */
  logicTags?: LogicTags
  /** set once the behavior has driven its base (ctx.drive) - the live root pos/fwd has moved off the saved
   *  scene pose, so the frame must emit a basePose for this part and RigDriver.drive must compose from it */
  mobile?: boolean
  /** reusable per-tick input struct handed to behavior.stepDirect - allocated once, fields overwritten each
   *  tick (no per-tick object churn). The runtime copies every field into its own persistent state, so it's
   *  safe to reuse / share references (b.pos, the tag tables) here. */
  input?: BehaviorInput
  /** a reactive part's last inputs, and whether it is waiting for one to change (sim/partSleep.ts) */
  sleep?: import('./partSleep').SleepState
}

/**
 * A new behavior record with every field present from the start, in one order. Records built from different
 * literals, growing optional fields in whatever order a part's first tick reaches them, end up with several hidden
 * classes, making every read in tickBehaviors (the per-part loop) a megamorphic lookup. One constructor keeps them
 * on one.
 */
export function behaviorRecord(handle: number, pos: [number, number, number], fwd: [number, number, number], key: string | null, init: Pick<BehaviorRecord, 'entry' | 'conveyorEntries' | 'body' | 'partId' | 'joints'> = {}): BehaviorRecord {
  return {
    handle,
    entry: init.entry,
    conveyorEntries: init.conveyorEntries,
    wasConveying: undefined,
    wasDeckConveying: undefined,
    zoneSpeeds: undefined,
    deckBodies: undefined,
    movingDeck: undefined,
    deckLinks: undefined,
    deckCurves: undefined,
    wasOwnDriveRunning: undefined,
    copyDecks: undefined,
    pos,
    fwd,
    body: init.body,
    key,
    partId: init.partId,
    joints: init.joints,
    measuredJoints: undefined,
    heldGrips: undefined,
    heldWidths: undefined,
    grips: undefined,
    lamps: undefined,
    squash: undefined,
    values: undefined,
    displays: undefined,
    beamHits: undefined,
    beamList: undefined,
    beamsClear: undefined,
    beamBounds: undefined,
    beamBoxes: undefined,
    subPoses: undefined,
    copySpeeds: undefined,
    counter: undefined,
    tags: undefined,
    mobile: undefined,
    input: undefined,
    sleep: undefined,
  }
}

/** one rig link's collision body: `id` captured once at build (see RigInstance.bodies) */
export interface RigBody<Body = PhysicalBody, Id = number> {
  key?: number
  name: string
  body: Body
  id: Id
  offset?: Vec3
  /** a posable array instance's index, and its rest place in the link's frame (its array delta) */
  instance?: number
  rest?: Vec3
}

/** One custom rig part in the running world (RigDriver.rigs). */
export interface RigInstance {
  rec: BehaviorRecord
  geo: Extract<PartPackage['geometry'], { kind: 'rig' }>
  /** the package this rig was built from: its behavior + param schema say which lamps its geometry() draws (a
   *  rig's joint behavior carries no package key, so `rec.key` cannot answer that) */
  pkg: PartPackage
  pos: [number, number, number]
  rotationY: number
  /** Full orientation for a fixed base. RigKinematics fills in level parts from their yaw. */
  rootQuat?: Quat
  /** uniform scale about the rig root (the `scale` custom-part param convention; 1 = native) */
  scale: number
  /** instance params - resolves C-paramgeo size/offset overrides in the FK (a length-driven hinge) */
  params: RigParams
  /** whole-bed incline (rad) for an `inclineParam` conveyor rig; 0 for every other rig. Threaded into the
   *  per-step FK so the tilted wall/guard bodies hold their incline each tick (not just at build). */
  inclineRad: number
  /** One registry entry per collision body on a rig. */
  bodies: RigBody[]
  /** Rest offsets by link index. Geometry and parameters live as long as the rig. */
  gripOffsets?: Map<number, Vec3[]>
  /** Link name to Rust slot, retained until the hand opens even if someone takes its load. */
  grips: Map<string, number>
  /** per-rig FK scratch (POSE_STRIDE floats per link), reused every step so the hot path allocates
   *  nothing; owned per instance because two rigs can share one geometry. Filled by RigDriver.drive. */
  poseBuf?: Float64Array
  poseGroup?: LocalPoseGroup
  /** idle-rig skip: the FK inputs last applied (undefined until the first apply) */
  applied?: AppliedRigInputs
  /** idle-rig skip state: 0 = applying (inputs changing), 1 = settle pass done (same pose re-applied
   *  once, link velocities near zero), 2 = parked (bodies asleep, empty closed grippers still poll) */
  settleSteps?: 0 | 1 | 2
}

/**
 * Identity of a part's physics-relevant fields; a change requires reconciling the placement. `resolvedKey` (simResolvedKey) folds in every neighbour-derived
 * input the bodies depend on - side-guard openings, spur end extents, merged guard runs
 * and the stair→platform structure cut - so a
 * conveyor's guard colliders / a platform's cut deck rebuild when a
 * neighbour butts/leaves or a stair snaps, even though its own pose/params are unchanged.
 *
 * A custom part also folds in its package's registration rev (this registry
 * instance's - the worker's), so a hot-reloaded package (registerScenePackages
 * bumped the rev on real content change) rebuilds its parts through this same
 * reconcile - no force-rebuild path, and an unchanged package rebuilds nothing.
 */
export function partSignature(part: PartInstance, resolvedKey = ''): string {
  return JSON.stringify([part.type, part.position, part.rotationY, part.rotationX, part.rotationZ, part.params, partPackageRev(part), resolvedKey])
}

/** the registration rev of a custom part's package (0 for anything else) - the part of a signature that
 *  can change without the part itself changing */
export function partPackageRev(part: PartInstance): number {
  return part.type === 'part' ? packageRev((part as { packageId?: string }).packageId ?? '') : 0
}
