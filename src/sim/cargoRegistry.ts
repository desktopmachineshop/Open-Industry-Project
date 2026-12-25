// The live cargo: every dynamic cargo body (SimWorld's `boxes`), the unit loads joined from them, the dressings on
// loads, and the per-step caches read over them - the batched pose snapshot and the rows-by-floor-cell grid. Cargo
// is created, removed, joined and split only here, and every add/remove bumps `boxesRev`, which is what keys the
// caches: nothing outside can change the list behind them. SimWorld owns one.
import { CargoDressings } from './cargoDressings'
import { motionTrig } from '../core/motionTrig'
import { CargoGeometry } from '../core/cargoGeometry'
import { appendShape, type Piece, type Body, type Shape, type RigidWorld } from './rigidWorld'
import { CARGO_KIND_PALLET, CARGO_KIND_TOTE, capsOfKind, cargoKindProduct } from '../core/frame'
import type { CargoShapeRef, FrameDressing } from '../core/frame'
import { composePose, relativePose } from '../core/cargoAssembly'
import type { ParamValue } from '../core/parts/partApi'
import type { CargoMarkValue } from '../core/parts/partPackage'
import type { WrapBody } from '../core/cargoWrap'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import { buildPalletShape, buildPartCargoShape, buildToteShape, destroyBody, makeBoxShape, makeCargoBody } from './bodyFactory'
import { cargoKindPieces } from '../core/beamCast'
import type { CargoPiece } from '../core/cargoBody'
import { registryRevision } from '../core/parts/partRegistry'
import { anyAssembly, assemblyColliders, assemblyMarkNames, cargoLayer } from './assemblyBodies'
import type { BodyHolds } from './bodyHolds'
import { refreshWrapBodies, wrapBodies, writeMarks } from './cargoLoads'
import { FrameTemplate } from './frameBuild'
import { CargoColumns } from './cargoColumns'
import { NativeGrid } from './nativeGrid'
import { CargoActivity } from './cargoActivity'
import { CargoSlots } from './cargoSlots'
import { CargoMotion } from './cargoMotion'
import { ParcelBodies } from './parcelBodies'
import { createSoftParcel } from './softParcel'
import type { BeamBounds } from './cargoSensing'
import { LAYER_MOVING } from './layers'
import type { GripTool, LiveBox, PartGroup, StepClock, UnitLoad } from './worldTypes'

/** Small regions use a direct scan below this row count. */
export const GRID_MIN_ROWS = 64

export class CargoRegistry {
  readonly lifecycle = new CargoGeometry()
  readonly frameTemplate = new FrameTemplate()
  private probeReader?: CargoColumns
  readonly slots: CargoSlots
  readonly removedIds: number[] = []
  readonly motion: CargoMotion
  readonly parcels: ParcelBodies
  /** every live cargo body, in creation order (the frame's row order); read anywhere, written only here */
  readonly boxes: LiveBox[]
  /** bumped on every boxes add/remove so a cached beam snapshot can't outlive the list it indexes */
  private boxesRev = 0
  private movedDuringStep = false
  readonly activity = new CargoActivity()
  private deckReach = 0
  /** every live unit load (ctx.join) */
  readonly units = new Set<UnitLoad>()
  /**
   * Dressings on loads (ctx.dress), by the frame id of the anchor body (the pallet the load stands on) and then by
   * the dressing's id. A machine grows one (CargoFlow.fulfillCargoOps); an authored unit load gets its own at the first
   * step (CargoFlow.seedAuthoredUnits). It is the load's from then on, so it goes where the anchor goes, and
   * removeBox drops it with the anchor. Run state, like the cargo it is on.
   */
  readonly dressings = new CargoDressings()
  private changedRows = new Uint32Array(1)
  /** Joining, splitting or adopting a product changes the solver layout. */
  private layoutRev = -1
  private motionRev = -1
  private supplied?: readonly { row: number; pose: Float32Array; state: Float32Array }[]
  readonly changes = this.activity.poses
  horizontal = false
  private cullRevision = -1
  private gridPoseRevision = -1
  /** (step, boxesRev) the cached step snapshot was taken at - see stepSnapshot() */
  private stepSnapStep = -1
  private stepSnapRev = -1
  private stepSnap = new Float32Array(0)
  /** wrapBodies' answer, kept while the snapshot it was read from is the step's, with the row each entry was read
   *  for and the step it was made on */
  private wrapKept: { gen: number; step: number; bodies: WrapBody[]; boxes: LiveBox[] } | null = null
  /** a step is running (beginStep..endStep): a pose write then leaves the step's snapshot as it is (placeBody) */
  private stepping = false
  /** the pallet colliders (bodyFactory buildPalletShape), built once per size (mm) and shared by every pallet body
   *  of that size */
  private readonly palletShapes = new Map<string, Shape>()
  /** the tote colliders (bodyFactory buildToteShape), built once per size (half-mm) and shared the same way */
  private readonly toteShapes = new Map<string, Shape>()
  /** a part's own body shape per shape key (core/cargoBody.ts), built on its first body and shared like the pallet's */
  private readonly partShapes = new Map<string, Shape>()
  /** what each body is (its product and params) by key, for the frame: the view draws a part's own visual from it, and
   *  the editor makes a selected spawned body that part */
  readonly shapeRefs = new Map<string, CargoShapeRef>()
  /** set by removeAll: a disposing world lets go of each unit's body with its last piece instead of splitting it */
  private disposing = false
  /** some body has been put on an assembly layer (relayer), so one may still be on it when no part is an assembly */
  private layered = false
  /** the part registry's revision the bodies' layers were last read at (beginStep) */
  private layerRev = registryRevision()

  // Cargo rows by floor cell, so a zone count or beam run (per behavior per tick) need not scan every row. A scene
  // with hundreds of cargo rows (a stocked rack line, unit loads at a dock) would otherwise cost rows x queries.
  // Built from the batched snapshot on first use in a step and kept while the step / boxesRev key holds. A query
  // returns ascending row indices, so it visits rows in the scan's own order: every sum, count and
  // tie-break comes out exactly as the full scan's (the golden trace does not move). Below GRID_MIN_ROWS, or for a
  // query spanning too many cells, the plain scan is cheaper and is what runs.
  readonly grid: NativeGrid
  private rowGridRev = -1
  private refitAll = false

  /** A full refit invalidates every hit. Still seed the cache on a layout rebuild. */
  get gridRefitAll(): boolean {
    return this.refitAll
  }

  /** Latest pose change in a sensor footprint. Hash collisions only cause extra polls.
   * Call after ensureRowGrid so the stamps and the candidate list cover the same snapshot. */
  regionRevision(x0: number, z0: number, x1: number, z1: number): number {
    return this.system.module.region_revision(this.system.world, x0, z0, x1, z1)
  }

  /**
   * `boxes` is the list this registry fills (the holds read it too); `clock` + `hz` stamp spawn times and key the
   * caches by step; `holds` lets go of a piece before its unit is taken apart and forgets a body that leaves;
   * `partGroups` is the world's, kept accurate when a part's cargo body is removed.
   */
  constructor(
    private readonly system: RigidWorld,
    private readonly clock: StepClock,
    private readonly hz: number,
    boxes: LiveBox[],
    private readonly holds: BodyHolds,
    private readonly partGroups: ReadonlyMap<string, PartGroup>,
  ) {
    this.grid = new NativeGrid(system)
    this.boxes = boxes
    this.slots = new CargoSlots(system, boxes)
    this.motion = new CargoMotion(system, this.slots,
      id => holds.holders.has(id), (id, pos, rot) => this.placeBody(id, pos, rot))
    this.parcels = new ParcelBodies(system, (box, pos, rot, speed, spin) => {
      const shape = this.cargoShape(box.kind, box.hx, box.hy, box.hz)
      const body = makeCargoBody(system, shape, ...pos, rot, box.mass, box.friction)
      if (body) this.setBodyVelocity(body, speed, spin)
      return body
    }, box => {
      this.boxesRev++
      this.activity.invalidate()
      this.relayer(box)
    })
  }

  /** Rust restores the original body keys, membership and logical ids. Reconnect
   * the SDK objects without spawning, seating or claiming a second time. */
  captureRows() {
    const saved = structuredClone({
      boxes: this.boxes.map(({ body: _body, unit: _unit, ...row }) => row),
      units: Array.from(this.units, ({ body: _body, members, ...unit }) =>
        ({ ...unit, members: members.map(m => m.id) })),
      groups: Array.from(this.partGroups, ([id, { boxIds, spent }]) => ({ id, boxIds, spent })),
      removed: this.removedIds,
      dressings: this.dressings.snapshot(),
      refs: this.shapeRefs,
      shapes: this.partShapes,
      layered: this.layered,
      deckReach: this.deckReach,
    })
    return (target: CargoRegistry) => {
      const rows = structuredClone(saved)
      target.slots.invalidate()
      target.boxes.length = 0
      for (const row of rows.boxes)
        target.boxes.push({ ...row, body: target.system.body(row.key)!, unit: null })
      const births = target.lifecycle.data(target.boxes.length * 2)
      for (let i = 0; i < target.boxes.length; i++) {
        const box = target.boxes[i]!
        births[i * 2] = box.id
        births[i * 2 + 1] = box.spawnTime
      }
      target.lifecycle.wasm.life_restore()
      for (const row of rows.units) {
        const members = row.members.map(id => target.slots.get(id)!)
        const unit = { ...row, body: target.system.body(row.key)!, members }
        target.units.add(unit)
        for (const member of members) member.unit = unit
      }
      for (const { id, boxIds, spent } of rows.groups) {
        const group = target.partGroups.get(id)!
        group.boxIds = boxIds
        group.spent = spent
      }
      for (const id of rows.removed) target.removedIds.push(id)
      for (const dressing of rows.dressings ?? []) target.dressings.set(dressing)
      target.shapeRefs.clear()
      for (const [key, ref] of rows.refs) target.shapeRefs.set(key, ref)
      for (const [key, shape] of rows.shapes) target.partShapes.set(key, shape)
      target.layered = rows.layered
      target.deckReach = rows.deckReach
      target.boxesRev++
      target.activity.invalidate()
      target.resetSnapshot()
    }
  }

  takeMotion(box: LiveBox, tool?: GripTool): void {
    this.motion.release(box)
    if (box.soft && !(tool && this.parcels.hang(box, tool))) this.parcels.take(box)
  }

  /** how many cargo bodies this world has created (measurements' spawnedTotal) */
  get spawnedTotal(): number {
    return this.slots.spawned
  }

  /** Only survivors need bodies. Gaps belong to cargo that already left. */
  restoreRows(ids: Uint32Array, spawned: number, build: (row: number) => number): void {
    if (this.spawnedTotal) throw Error('Expected an empty cargo registry')
    for (let row = 0; row < ids.length; row++) {
      const id = ids[row]!
      if (id > spawned) throw Error('Invalid cargo sequence')
      this.slots.skipTo(id - 1)
      if (build(row) !== id) throw Error('Could not restore cargo ' + id)
    }
    this.slots.skipTo(spawned)
  }

  /** the new box's frame id, or -1 when the physics system has no room left for another body */
  createDynamicBox(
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
    partId: string | null,
    color: [number, number, number] = [1, 1, 1],
    // what the body is (its product and params, keyed for the frame), and for a part with its own body its pieces
    own?: { key: string; pieces?: readonly CargoPiece[]; product: string; params: Readonly<Record<string, ParamValue>> },
    // CARGO_CAP_* bits; a body that declares none has its kind's (a box, pallet or tote as it always was)
    caps: number = capsOfKind(kind),
    softParcel = false,
    bagFill?: number,
  ): number {
    if (own && !this.shapeRefs.has(own.key)) {
      if (own.pieces) this.partShapes.set(own.key, buildPartCargoShape(own.pieces))
      if (this.shapeRefs.size > 2 * this.boxes.length + 64) this.dropShapeRefs()
      this.shapeRefs.set(own.key, { packageId: own.product, params: own.params })
    }
    const body = softParcel
      ? createSoftParcel(this.system, [hx, hy, hz], mass, [x, y, z],
          typeof rotation === 'number' ? [0, motionTrig.sin(rotation / 2), 0, motionTrig.cos(rotation / 2)] : rotation, friction, LAYER_MOVING, undefined, undefined, bagFill)
      : makeCargoBody(this.system, this.cargoShape(kind, hx, hy, hz, own?.key), x, y, z, rotation, mass, friction)
    if (!body) return -1
    this.boxesRev++
    // A compound can extend beyond its nominal half extents. Bound the rotated
    // local AABB of its pieces about the body origin, including off-centre parts.
    const pieces = own?.pieces ?? cargoKindPieces(kind, hx, hy, hz)
    this.deckReach = Math.max(this.deckReach, Math.hypot(hx, hy, hz) + 0.01)
    if (pieces) for (const p of pieces) {
      const r = p.shape === 'box' ? Math.hypot(...p.half) : Math.hypot(p.radius, p.halfHeight)
      this.deckReach = Math.max(this.deckReach, Math.sqrt(3) * (Math.hypot(...p.pos) + r) + 0.01)
    }
    const id = this.slots.add({ id: 0, body, key: body.id, hx, hy, hz, kind, partId, color: [color[0], color[1], color[2]], spawnTime: this.clock.step / this.hz, mass, friction, unit: null, local: null, marks: null, attrTypes: null, ownerId: null, load: null, product: own?.product ?? cargoKindProduct(kind), ...(own ? { shapeKey: own.key } : {}), caps, pieces })
    const born = this.boxes[this.boxes.length - 1]!
    this.lifecycle.wasm.life_arrive(id, born.spawnTime)
    if (bagFill !== undefined) born.bagFill = bagFill
    if (softParcel) this.parcels.add(born)
    this.relayer(born)
    return id
  }

  /** A box of a random size or with a code of its own brings a reference no other box uses. Drop those of boxes that
   *  have gone. A part's own body keeps its reference, which goes with its collider. */
  private dropShapeRefs(): void {
    const live = new Set(this.boxes.map(b => b.shapeKey))
    for (const key of this.shapeRefs.keys()) if (!live.has(key) && !this.partShapes.has(key)) this.shapeRefs.delete(key)
  }

  /** Put the body `box` is in on the object layer its load and its holder call for (assemblyBodies.ts cargoLayer):
   *  called for every cargo body made, and when a hold on one begins or ends. Nothing to do in a run with no assembly. */
  relayer(box: LiveBox): void {
    if (!this.layered && !anyAssembly()) return
    const layer = cargoLayer(box, this.holds.holders.has(box.id))
    if (layer !== LAYER_MOVING) this.layered = true
    box.body.setLayer(layer)
  }

  private palletShape(hx: number, hy: number, hz: number): Shape {
    const key = `${Math.round(hx * 2000)}x${Math.round(hy * 2000)}x${Math.round(hz * 2000)}`
    let shape = this.palletShapes.get(key)
    if (!shape) {
      shape = buildPalletShape(hx * 2, hz * 2, hy * 2)
      this.palletShapes.set(key, shape)
    }
    return shape
  }

  private toteShape(hx: number, hy: number, hz: number): Shape {
    const key = `${Math.round(hx * 2000)}x${Math.round(hy * 2000)}x${Math.round(hz * 2000)}`
    let shape = this.toteShapes.get(key)
    if (!shape) {
      shape = buildToteShape(hx * 2, hy * 2, hz * 2)
      this.toteShapes.set(key, shape)
    }
    return shape
  }

  /** a cargo piece's collider. A pallet's and a tote's are not their bounding boxes: a pallet carries its fork pockets,
   *  so a truck can put its blades in it (see palletShape), and a tote is open at the top, so cargo can go in it and it
   *  stacks on its foot (toteShape). A part with its own body is its shape by key (partShapes). Every other cargo body
   *  is the box it looks like. */
  cargoShape(kind: number, hx: number, hy: number, hz: number, shapeKey?: string): Shape {
    const own = shapeKey !== undefined ? this.partShapes.get(shapeKey) : undefined
    if (own) return own
    if (kind === CARGO_KIND_PALLET) return this.palletShape(hx, hy, hz)
    if (kind === CARGO_KIND_TOTE) return this.toteShape(hx, hy, hz)
    return makeBoxShape(hx, hy, hz)
  }

  /** `spent`: the body goes because its product became one body, so its part is not built again this run */
  removeBox(index: number, spent = false): void {
    const box = this.boxes[index]
    if (!box) return
    if (box.unit && !this.disposing) this.splitUnit(box.unit)
    this.boxesRev++
    this.motion.forget(box)
    if (this.parcels.any) this.parcels.remove(box)
    if (!this.disposing) this.removedIds.push(box.id)
    const release = this.slots.remove(index)
    this.lifecycle.wasm.life_depart(box.id, spent)
    this.dressings.delete(box.id) // a dressing goes with the pallet it was on
    this.holds.forget(box.id)
    // keep the owning part group's boxIds accurate when a cargo body is culled/despawned
    if (box.partId) {
      const group = this.partGroups.get(box.partId)
      const at = group?.boxIds.indexOf(box.id) ?? -1
      if (group && at >= 0) group.boxIds.splice(at, 1)
      // its last body gone into a finished product, the part is not built again by an edit of the running scene
      if (spent && group && group.boxIds.length === 0 && !this.disposing) group.spent = true
    }
    if (!release) return
    if (box.unit) this.units.delete(box.unit)
    destroyBody(this.system, box.body)
  }

  /** the world is going: remove every cargo body, last first */
  removeAll(): void {
    this.disposing = true
    while (this.boxes.length > 0) this.removeBox(this.boxes.length - 1)
  }

  /**
   * ctx.join: make the pieces at `rows` (anchor first) one unit load. The unit's body is a static compound of each
   * piece's own collider at its offset from the anchor, placed where the anchor stands and carrying on at its
   * speed; the pieces' own bodies go, and each piece rides the unit's from here (LiveBox.unit / local). Refused
   * (null) while something holds a piece, or when the solver cannot build it. A load already joined as exactly these
   * pieces is returned as it is; pieces of other units are taken apart first, so a load re-joined with more on it
   * becomes one unit.
   */
  joinRows(rows: number[]): UnitLoad | null {
    const pieces = rows.map((i) => this.boxes[i]!)
    const plan = this.slots.plan(pieces, false)
    if (!plan || pieces.length < 2) return null
    if (plan === 'unchanged') return pieces[0]!.unit
    for (const root of plan.roots) if (root.unit) this.splitUnit(root.unit)
    const bodies = this.wrapBodies()
    const a = bodies[rows[0]!]!
    const anchor = pieces[0]!
    const shape: Piece[] = []
    const locals: { p: Vec3; q: Quat }[] = []
    let mass = 0
    for (let k = 0; k < pieces.length; k++) {
      const piece = pieces[k]!
      const b = bodies[rows[k]!]!
      const { p: lp, q: lq } = relativePose({ p: a.pos, q: a.quat }, { p: b.pos, q: b.quat })
      locals.push({ p: lp, q: lq })
      appendShape(shape, this.cargoShape(piece.kind, piece.hx, piece.hy, piece.hz, piece.shapeKey), lp, lq)
      mass += piece.mass
    }
    for (const piece of pieces) this.takeMotion(piece)
    const lv = anchor.body.linear
    const vel: Vec3 = [lv[0], lv[1], lv[2]]
    const av = anchor.body.angular
    const spin: Vec3 = [av[0], av[1], av[2]]
    // the loose bodies go before the unit is added, or it would be created overlapping all of them
    for (const p of pieces) destroyBody(this.system, p.body)
    const body = makeCargoBody(this.system, shape, a.pos[0], a.pos[1], a.pos[2], a.quat, mass, anchor.friction)
    if (!body) {
      // The body table is full: put the pieces back as they were rather than lose them
      for (let k = 0; k < pieces.length; k++) {
        const piece = pieces[k]!
        const b = bodies[rows[k]!]!
        const own = makeCargoBody(this.system, this.cargoShape(piece.kind, piece.hx, piece.hy, piece.hz, piece.shapeKey), b.pos[0], b.pos[1], b.pos[2], b.quat, piece.mass, piece.friction)
        if (own) {
          piece.body = own
          piece.key = own.id
          this.relayer(piece)
        }
      }
      this.boxesRev++
      return null
    }
    this.setBodyVelocity(body, vel, spin)
    const unit: UnitLoad = { body, key: body.id, members: pieces, marks: {} }
    this.slots.bind(pieces)
    for (let k = 0; k < pieces.length; k++) {
      const piece = pieces[k]!
      piece.body = body
      piece.key = unit.key
      piece.unit = unit
      piece.local = locals[k]!
    }
    this.units.add(unit)
    this.relayer(anchor)
    this.boxesRev++
    return unit
  }

  /**
   * Put the piece at `pieceRow` in slot `seat` of the assembly base at `baseRow`: at `local` in the base's frame, one
   * rigid body with the base's load (reassemble). The piece comes with its own load when it anchors one (a product
   * set in a fixture with what is assembled on it): every piece of it comes on, each where it stood on the piece. The
   * base may itself be seated in a load (a product in a fixture taking its next component); the load's anchor stays
   * the anchor. Null, and nothing changed, when the piece is held or rides in a load it does not anchor, or when the
   * base rides in a load it is neither the anchor of nor seated in.
   */
  seatRow(baseRow: number, pieceRow: number, seat: string, local: { p: Vec3; q: Quat }): UnitLoad | null {
    const base = this.boxes[baseRow]
    const piece = this.boxes[pieceRow]
    if (!base || !piece || piece === base) return null
    const old = base.unit
    const anchor = old ? old.members[0]! : base
    if (old && anchor !== base && base.seat === undefined) return null
    if (piece.unit && (piece.unit === old || piece.unit.members[0] !== piece)) return null
    const coming = piece.unit ? piece.unit.members : [piece]
    const keep = new Map<LiveBox, { p: Vec3; q: Quat }>()
    for (const m of old?.members ?? []) if (m !== anchor && m.local) keep.set(m, m.local)
    const onAnchor = base === anchor || !base.local ? local : composePose(base.local, local)
    for (const m of coming) keep.set(m, m === piece || !m.local ? onAnchor : composePose(onAnchor, m.local))
    // in its slot before the body is built: which pieces collide is read off the seats (assemblyBodies.ts)
    piece.seat = seat
    piece.seatOn = base.id
    if (!this.reassemble(anchor, keep)) {
      delete piece.seat
      delete piece.seatOn
      return null
    }
    return anchor.unit
  }

  /**
   * Put the loose body at `row` at a pose and give it a velocity: a piece set exactly in its place on a loose assembly
   * (CargoFlow.snapAssemblies), moving as its base does so it is not left behind or thrown.
   */
  putRow(row: number, at: Vec3, turn: Quat, velocity: Vec3): void {
    const box = this.boxes[row]
    if (!box || box.unit) return
    if (box.soft) this.parcels.take(box)
    this.placeBody(box.body.id, at, turn)
    this.setBodyVelocity(box.body, velocity, [0, 0, 0])
  }

  /** the linear velocity of the body at `row` (m/s) */
  rowVelocity(row: number): Vec3 {
    const box = this.boxes[row]
    if (!box) return [0, 0, 0]
    const v = this.velocityScratch
    this.motion.velocity(box, v, 0, false)
    return [v[0]!, v[1]!, v[2]!]
  }

  private readonly velocityScratch = new Float32Array(3)

  /**
   * Take pieces out of the load they are seated in (a hand lifting one out): each gets its own body back where it
   * sits, and the load keeps the rest, or its anchor stands alone again. False when `of` is in no load.
   */
  unseat(of: LiveBox, pieces: readonly LiveBox[]): boolean {
    const old = of.unit
    if (!old) return false
    const anchor = old.members[0]!
    const gone = new Set(pieces)
    if (gone.has(anchor)) return false
    const keep = new Map<LiveBox, { p: Vec3; q: Quat }>()
    for (const m of old.members) if (m !== anchor && !gone.has(m) && m.local) keep.set(m, m.local)
    return this.reassemble(anchor, keep)
  }

  /**
   * Take `root` out of the load it is seated in together with `riders`, the pieces seated on it (a product lifted
   * out of its fixture with everything assembled on it): they leave as one load of their own, `root` its anchor,
   * each rider where it was on it and still in its slot. The load they leave keeps the rest. The new load starts with
   * a copy of the old one's marks. False, and nothing changed, when `root` is in no load or anchors it.
   */
  liftOut(root: LiveBox, riders: readonly LiveBox[]): boolean {
    const old = root.unit
    if (!old || old.members[0] === root || !root.local) return false
    const marks = { ...old.marks }
    const from = root.local
    const seats = riders.map((m) => ({ m, seat: m.seat, seatOn: m.seatOn, local: m.local ? relativePose(from, m.local) : null }))
    if (!this.unseat(root, [root, ...riders])) return false
    const keep = new Map<LiveBox, { p: Vec3; q: Quat }>()
    for (const s of seats) if (s.local) keep.set(s.m, s.local)
    // each rider back in its slot before the load is built: which of them collide is read off the seats
    const seated = (on: boolean): void => {
      for (const s of seats) {
        if (on && s.local && s.seat !== undefined) s.m.seat = s.seat
        else delete s.m.seat
        if (on && s.local && s.seatOn !== undefined) s.m.seatOn = s.seatOn
        else delete s.m.seatOn
      }
    }
    if (keep.size > 0) {
      seated(true)
      if (!this.reassemble(root, keep)) seated(false)
    }
    writeMarks(root.unit ?? root, marks)
    return true
  }

  /**
   * Rebuild the body of an assembly base as the base and exactly the pieces of `keep`, each at its given place in the
   * base's frame. A piece of the base's load that `keep` leaves out gets its own body back where it sits; a piece of
   * `keep` that had its own body gives it up. The body is built here, not by joinRows and splitUnit, for three
   * reasons. A seated piece goes where its slot is, not where it stands. The pieces already seated keep their exact
   * places and the load its marks, where a split and a join would measure them again. And a base something holds
   * stays held (a fixture clamped on a carrier, a product being dragged): the new body takes the hold over
   * (BodyHolds.rehold), where joinRows refuses a held piece and a split makes the holder let go.
   *
   * A piece seated on a product that is not whole yet is in the load without a collider (assemblyBodies.ts
   * assemblyColliders), read off the seats as they are when this is called. Its mass counts all the same.
   *
   * False, and nothing changed, when the solver cannot build the shape.
   */
  private reassemble(base: LiveBox, keep: ReadonlyMap<LiveBox, { p: Vec3; q: Quat }>): boolean {
    const old = base.unit
    const members = [base, ...keep.keys()]
    const own: { p: Vec3; q: Quat } = { p: [0, 0, 0], q: [0, 0, 0, 1] }
    const locals = members.map((m) => (m === base ? own : keep.get(m)!))
    const plan = this.slots.plan(members, true)
    if (!plan || plan === 'unchanged') return false
    const { roots, dropped } = plan
    let shape: Shape | null = null
    let mass = 0
    if (members.length > 1) {
      const solid = assemblyColliders(members)
      for (const m of members) mass += m.mass
      if (solid.filter(Boolean).length === 1) {
        // the base alone collides: its own shape is the load's
        shape = this.cargoShape(base.kind, base.hx, base.hy, base.hz, base.shapeKey)
      } else {
        const compound: Piece[] = []
        for (let k = 0; k < members.length; k++) {
          if (!solid[k]) continue
          const m = members[k]!
          const l = locals[k]!
          appendShape(compound, this.cargoShape(m.kind, m.hx, m.hy, m.hz, m.shapeKey), l.p, l.q)
        }
        shape = compound
      }
    }
    for (const m of members) this.takeMotion(m)
    // the base's body as it is now, not as the step's snapshot has it: a gripper may have moved it this step
    const bp = base.body.position
    const bq = base.body.rotation
    const at: Vec3 = [bp[0], bp[1], bp[2]]
    const turn: Quat = [bq[0], bq[1], bq[2], bq[3]]
    const lv = base.body.linear
    const vel: Vec3 = [lv[0], lv[1], lv[2]]
    const av = base.body.angular
    const spin: Vec3 = [av[0], av[1], av[2]]
    const droppedAt = dropped.map((m) => m.local ?? own)
    // the old bodies go first, or the new ones would be made overlapping them: the load's (or the bare base's), and
    // the own body of each piece coming on
    // (a piece that comes on with a load of its own brings that load's body, and its marks)
    const marks: Record<string, CargoMarkValue> = {}
    for (const root of roots) {
      destroyBody(this.system, root.body)
      if (root.unit) {
        this.units.delete(root.unit)
        Object.assign(marks, root.unit.marks)
      }
    }
    // Seated pieces sit inside one another (a housing in its fixture's pocket), so some sub-shape always hovers just
    // over what the product stands on. Merged manifolds would read the product as barely touching and sink it, as
    // they did a tote (bodyFactory makeCargoBody), so an assembled load keeps its contacts apart.
    const body = shape
      ? makeCargoBody(this.system, shape, at[0], at[1], at[2], turn, mass, base.friction)
      : makeCargoBody(this.system, this.cargoShape(base.kind, base.hx, base.hy, base.hz, base.shapeKey), at[0], at[1], at[2], turn, base.mass, base.friction)
    // The body table cannot be full here when a piece came on (two bodies left for one). Taking pieces off needs
    // more bodies than it frees, so on a full table a piece that gets none is put back loose below, as splitUnit does.
    const unit: UnitLoad | null = body && shape ? { body, key: body.id, members, marks } : null
    this.slots.bind(members)
    if (!unit && members.length > 1) this.slots.split(base.id)
    if (unit && old?.attrTypes) unit.attrTypes = old.attrTypes
    if (unit && old?.partId !== undefined) unit.partId = old.partId
    const loose = unit ? dropped : [...new Set([...dropped, ...keep.keys()])]
    const looseAt = unit ? droppedAt : loose.map((m) => keep.get(m) ?? m.local ?? own)
    if (unit) {
      for (let k = 0; k < members.length; k++) {
        const m = members[k]!
        m.body = unit.body
        m.key = unit.key
        m.unit = unit
        m.local = locals[k]!
      }
      this.units.add(unit)
    } else {
      base.unit = null
      base.local = null
      if (old && Object.keys(old.marks).length) base.marks = { ...(base.marks ?? {}), ...old.marks }
      if (body) {
        base.body = body
        base.key = body.id
      }
    }
    if (body) this.setBodyVelocity(body, vel, spin)
    for (let k = 0; k < loose.length; k++) {
      const m = loose[k]!
      const l = looseAt[k]!
      m.unit = null
      m.local = null
      delete m.seat
      delete m.seatOn
      this.holds.forget(m.id)
      const { p, q } = composePose({ p: at, q: turn }, l)
      const mine = makeCargoBody(this.system, this.cargoShape(m.kind, m.hx, m.hy, m.hz, m.shapeKey), p[0], p[1], p[2], q, m.mass, m.friction)
      if (!mine) continue
      m.body = mine
      m.key = mine.id
      this.relayer(m)
      this.setBodyVelocity(mine, vel, [0, 0, 0])
    }
    this.holds.rehold(base)
    if (body) this.relayer(base)
    this.boxesRev++
    return true
  }

  /**
   * Take a unit load apart (a piece removed from it, a hand taking hold of one): every piece gets its own body back,
   * where it stands and at the unit's speed. The unit's marks are left on each piece,
   * so a split load is still known to have been wrapped; a machine that cuts the film marks it otherwise. The marks
   * an assembly in the load kept on it are not: they say what is on a base, and each base that is left reads its own
   * slots again (CargoFlow.snapAssemblies).
   */
  splitUnit(unit: UnitLoad): void {
    if (!this.units.has(unit)) return
    for (const m of unit.members) if (this.holds.holders.has(m.id)) this.holds.letGo(m.id)
    const bodies = this.wrapBodies()
    const lv = unit.body.linear
    const vel: Vec3 = [lv[0], lv[1], lv[2]]
    const poses = unit.members.map((m) => bodies[this.slots.row(m.id)])
    const assembly = assemblyMarkNames(unit.members)
    const left = Object.fromEntries(Object.entries(unit.marks).filter(([k]) => !assembly.has(k)))
    // the unit goes before the pieces are added, or each would be created inside it
    this.slots.split(unit.members[0]!.id)
    this.units.delete(unit)
    destroyBody(this.system, unit.body)
    for (let k = 0; k < unit.members.length; k++) {
      const m = unit.members[k]!
      const pose = poses[k]
      m.unit = null
      m.local = null
      delete m.seat
      delete m.seatOn
      if (Object.keys(left).length) m.marks = { ...(m.marks ?? {}), ...left }
      if (!pose) continue
      const own = makeCargoBody(this.system, this.cargoShape(m.kind, m.hx, m.hy, m.hz, m.shapeKey), pose.pos[0], pose.pos[1], pose.pos[2], pose.quat, m.mass, m.friction)
      if (!own) continue
      m.body = own
      m.key = own.id
      this.relayer(m)
      this.setBodyVelocity(own, vel, [0, 0, 0])
    }
    this.boxesRev++
  }

  private setBodyVelocity(body: Body, v: Vec3, w: Vec3): void {
    this.system.velocity(body.id, v, w)
  }

  setDressing(d: FrameDressing): void {
    this.dressings.set(d)
  }

  /** every live cargo body as the load measure sees it (core/cargoWrap), row for row with this.boxes. Kept while the
   *  step's snapshot stands (a body's half extents never change), so every product-state op of a step shares one:
   *  a wrapper dressing its load on every step otherwise made four arrays for each cargo body in the scene. Read
   *  only, and only within the call that asked: on a later step the same entries hold the new poses. */
  wrapBodies(): WrapBody[] {
    const snap = this.stepSnapshot()
    const kept = this.wrapKept
    if (kept !== null && kept.gen === this.changes.revision) return kept.bodies
    const step = this.clock.step
    // A list from an earlier step is held by nobody (every op reads it within its call), so its entries are updated
    // in place for the rows that hold the same body. One made again within this step is new, since an op may still
    // hold the one it replaces (a join re-reads the list while the op that asked for it runs).
    if (kept !== null && kept.step !== step) {
      const delta = this.changes.since(kept.gen)
      refreshWrapBodies(kept.bodies, kept.boxes, this.boxes, snap, delta)
      kept.gen = this.changes.revision
      kept.step = step
      return kept.bodies
    }
    this.wrapKept = { gen: this.changes.revision, step, bodies: wrapBodies(this.boxes, snap), boxes: [...this.boxes] }
    return this.wrapKept.bodies
  }

  /**
   * Set a cargo body's position, rotation or both, and wake it: a gizmo drag, a gripper carrying its load, the pilot
   * turning what it holds. Every cargo pose write outside the solver goes through here (eslint bans the raw calls
   * elsewhere in src/sim). A write between steps makes the cached snapshot stale, so the next step fills afresh (see
   * frameSnapshot). A write during a step leaves it as it is: the step's consumers all read the poses the step began
   * with.
   */
  placeBody(id: number, pos: Vec3 | null, rot: Quat | null): void {
    if (this.motion.mixed) this.motion.releaseBody(id)
    this.system.place(id, pos, rot)
    this.activity.invalidate()
    if (!this.stepping) {
      this.stepSnapStep = -1
      if (this.parcels.active) this.parcels.invalidate()
    } else this.movedDuringStep = true
  }

  /** SimWorld.step brackets the step with these, so placeBody knows which side of one a write is on */
  beginStep(): void {
    this.stepping = true
    this.activity.begin()
    this.parcels.releaseFree(this.holds.holders)
    this.movedDuringStep = false
    // a part made an assembly, or no longer one, while the run goes on: every body's layer is read again
    if (this.layerRev !== registryRevision()) {
      this.layerRev = registryRevision()
      if (this.layered || anyAssembly()) {
        const seen = new Set<number>()
        for (const box of this.boxes) {
          if (seen.has(box.key)) continue
          seen.add(box.key)
          this.relayer(box)
        }
      }
    }
  }

  endStep(): void {
    this.stepping = false
    if (this.removedIds.length) this.removedIds.length = 0
    this.activity.invalidate()
    if (this.parcels.active) this.parcels.invalidate()
  }

  /** Retain just the rows that TypeScript consumers read across solver allocations. */
  private snapshotBoxes(): void {
    const n = this.boxes.length
    const rebuild = this.layoutRev !== this.boxesRev || this.motionRev !== this.motion.revision
    if (rebuild) {
      if (this.stepSnap.length < n * 7) {
        let cap = 64
        while (cap < n) cap *= 2
        this.stepSnap = new Float32Array(cap * 7)
        this.changedRows = new Uint32Array(cap + 1)
      }
      this.layoutRev = this.boxesRev
      this.motionRev = this.motion.revision
      this.supplied = this.motion.bindRows(this.boxes)
    }
    const dirty = this.changedRows
    const count = this.system.sample(this.boxes, rebuild, this.stepSnap, dirty, this.supplied)
    this.stepSnapStep = this.clock.step
    this.stepSnapRev = this.boxesRev
    this.changes.update(n, rebuild, dirty, count)
    const mask = rebuild ? 3 : dirty[count]!
    this.horizontal = (mask & 4) !== 0 && !this.supplied && !this.units.size
    this.frameTemplate.observe(this.changes, mask & 3)
  }

  /**
   * The snapshot every per-box consumer before the solver shares in one step: cull, beam casts, zone counts and
   * despawns, load cells, cargo ops, flow facts, the gripper's grab search. Keyed by (step, boxesRev), so a spawn or
   * despawn mid-step re-reads rows for the shifted list, and a pose written between steps re-reads them (placeBody).
   */
  stepSnapshot(): Float32Array {
    if (this.stepSnapStep !== this.clock.step || this.stepSnapRev !== this.boxesRev) this.snapshotBoxes()
    return this.stepSnap
  }

  /**
   * The frame's snapshot, taken after the solver. The step counter has already moved on, so these are the poses the
   * next step begins with, unless something moves a body (placeBody) or changes the list (boxesRev) first. Kept as
   * that step's snapshot, which saves the next step a second fill of every body.
   */
  frameSnapshot(): void {
    // A second frame between steps must not advance the pose revision. A gap wakes every parked beam.
    if (this.stepping) return this.snapshotBoxes()
    this.stepSnapshot()
    this.frameTemplate.observe()
  }

  probeFrame(time: number) {
    return (this.probeReader ??= new CargoColumns(true)).read(this, time)
  }

  /** Borrow the same ordered rows as the spatial queries until the next step or heap growth. */
  motionColumns() {
    return this.system.motionColumns(this.boxes.length)
  }

  /** Borrow the contact scratch span until the next solver call. A region
   * supplies actual velocities even when its collision proxy is stationary. */
  private velocityRows(full: boolean): Float32Array {
    this.stepSnapshot()
    const n = this.boxes.length
    const { module, world } = this.system
    if (!module.cargo_velocities(world, n, full)) throw Error('Cargo velocity layout mismatch')
    const length = n * (full ? 8 : 4)
    const ptr = module.scratch(world, length)
    const data = new Float32Array(module.memory.buffer, ptr, length)
    if (this.supplied) {
      const start = n * (full ? 2 : 1), stride = full ? 6 : 3
      for (const sample of this.supplied) data.set(sample.state.subarray(7, 7 + stride), start + stride * sample.row)
    }
    return data
  }

  velocities() {
    const data = this.velocityRows(false)
    const n = this.boxes.length
    return { ids: new Uint32Array(data.buffer, data.byteOffset, n).slice(), velocities: data.slice(n) }
  }

  /** Ids, anchors and six velocity components for the recording digest. */
  motionBytes(): Uint8Array {
    const data = this.velocityRows(true)
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }

  /** Called once per step after reading the snapshot, before any removals. */
  fallenRows(limit: number): Uint32Array | undefined {
    const changes = this.changes
    const delta = changes.since(this.cullRevision)
    this.cullRevision = changes.revision
    if (!this.boxes.length || delta?.length === 0) return
    const { module, world } = this.system
    const count = module.cargo_fallen(world, limit, delta?.length ?? -1)
    if (!count) return
    // Releasing a joined load can reuse scratch before the next removal.
    const ptr = module.scratch(world, count)
    return new Uint32Array(module.memory.buffer, ptr, count).slice()
  }

  ensureRowGrid(): void {
    this.stepSnapshot()
    if (this.gridPoseRevision === this.changes.revision) return
    const layout = this.rowGridRev !== this.boxesRev
    const delta = layout ? undefined : this.changes.since(this.gridPoseRevision)
    this.gridPoseRevision = this.changes.revision
    this.refitAll = !delta && !layout
    this.grid.update(this.boxes.length, this.gridPoseRevision, delta)
    if (layout) this.rowGridRev = this.boxesRev
  }

  /** A join can change a load without adding or removing any rows. */
  setLoad(box: LiveBox, product: string | null): void {
    if (box.load === product) return
    box.load = product
    this.frameTemplate.loadsDirty = true
  }

  /** A newly authored owner changes the identity reported by flow facts even for a sleeping box. */
  adopt(box: LiveBox, partId: string): void {
    box.partId = partId
    this.boxesRev++
  }

  /** changes whenever a body is added, removed or adopted */
  get listRev(): number {
    return this.boxesRev
  }

  /** How far a beam can reach into a neighbouring cell. */
  get maxRowRadius(): number {
    return this.slots.maxRadius
  }

  /** The final contact test reads live body bounds. A joined body spans multiple
   *  rows and an in-step pose write can be newer than the sensing snapshot. */
  deckRows(bounds: Float64Array): readonly number[] | null {
    if (this.boxes.length < GRID_MIN_ROWS || this.units.size || this.movedDuringStep) return null
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity
    for (let o = 0; o < bounds.length; o += 6) {
      x0 = Math.min(x0, bounds[o]!)
      z0 = Math.min(z0, bounds[o + 2]!)
      x1 = Math.max(x1, bounds[o + 3]!)
      z1 = Math.max(z1, bounds[o + 5]!)
    }
    const r = this.deckReach
    return this.rowsNear(x0 - r, z0 - r, x1 + r, z1 + r)
  }

  /** Candidate rows in ascending order, valid until the next query. Null means scan every row. */
  rowsNear(x0: number, z0: number, x1: number, z1: number): readonly number[] | null {
    if (this.boxes.length < GRID_MIN_ROWS) return null
    this.ensureRowGrid()
    return this.grid.rowsNear(x0, z0, x1, z1)
  }

  /** Test candidate spheres against the beam group in three dimensions.
   *  The floor grid alone includes bodies on every shelf. */
  noRowsNear(bounds: BeamBounds): boolean {
    this.ensureRowGrid()
    const { x0, y0, z0, x1, y1, z1 } = bounds
    return !!this.system.module.cargo_clear(this.system.world, this.maxRowRadius + 1e-6, x0, y0, z0, x1, y1, z1)
  }

  dispose(): void {
    // the cache's own references (keep): the bodies are gone, so this frees the shapes
    for (const shapes of [this.palletShapes, this.toteShapes, this.partShapes]) {
      shapes.clear()
    }
    this.resetSnapshot()
    this.stepSnap = new Float32Array(0)
    this.changedRows = new Uint32Array(1)
  }

  /** A drive can sample before native restore. Rebind the restored layout on the next read. */
  resetSnapshot(): void {
    this.stepSnapStep = this.layoutRev = -1
    this.supplied = undefined
  }
}
