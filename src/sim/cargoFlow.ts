// The product flow through the running line: cargo spawned and despawned by parts (ctx.spawn / ctx.despawn, the line
// completions measurements() counts), the product state behaviors put on it (ctx.mark / dress / join), and authored
// unit loads seeded at the first step. It works on the cargo through the registry and finds each part's zones in the
// sensor registry. SimWorld owns one; tickBehaviors hands it each behavior's requests in call order.
import { CARGO_CAP_LOAD_BASE, CARGO_KIND_BOX, CARGO_KIND_PALLET, CARGO_KIND_PART, CARGO_KIND_TOTE, DEFAULT_DRESS_OPACITY, cargoRefKey, kindSpawnRef, cargoFriction, viewFriction, cargoView, partChildren, partQuat, unitMembers, unitPieces, unitStart } from '../core/frame'
import type { CargoPiece } from '../core/cargoBody'
import { codedParams, printing } from '../core/codes/printedCode'
import type { CargoView, FrameDressing, UnitStart } from '../core/frame'
import { composePose } from '../core/cargoAssembly'
import type { Pose } from '../core/cargoAssembly'
import { cargoPiecesBounds } from '../core/cargoBody'
import { geometry, vecAt } from '../core/cargoGeometry'
import { fitLoad } from '../core/cargoWrap'
import type { WrapBody } from '../core/cargoWrap'
import type { AssemblySlot, CargoMarkValue } from '../core/parts/partPackage'
import { isCargoPackage, unitPiecesOf } from '../core/parts/partPackage'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import { reportPartDiagnostic } from '../core/parts/partDiagnostics'
import { getPackage, listPackages } from '../core/parts/partRegistry'
import { hexToRgb } from '../core/math'
import type { PartInstance } from '../core/types'
import { BOX_MASS, TOTE_MASS } from '../core/types'
import { palletFootprint } from '../core/pallet'
import { toteSizeOf } from '../core/tote'
import type { BodyHolds } from './bodyHolds'
import { AssemblyStation } from './assemblyStation'
import { anyAssemblySlots } from './assemblyBodies'
import { filmWeb, LoadFitCache, loadInZone, markPiece, packageMaterialColor, startAttributes, writeMarks } from './cargoLoads'
import { GRID_MIN_ROWS, type CargoRegistry } from './cargoRegistry'
import type { ZoneBox } from './cargoSensing'
import type { CargoOp } from './embeddedBehavior'
import { motionTrig } from '../core/motionTrig'
import { massOf } from './cargoPort'
import type { SensorRegistry } from './sensorRegistry'
import type { BehaviorRecord, LiveBox, PartGroup, RigInstance, StepClock } from './worldTypes'

/** one ctx.spawn request as the behavior runtime hands it over (embeddedBehavior.ts SpawnReq) */
export interface SpawnRequest {
  part?: string
  params?: Record<string, number | boolean | string>
  kind?: 'box' | 'pallet' | 'tote'
  size?: [number, number, number]
  color?: [number, number, number]
  mass?: number
  offset?: [number, number, number]
  /** its turn about the vertical from the part's heading (ctx.spawn `yaw`) */
  yaw?: number
  /** a rotation applied before the heading; the lowest corner then stands at the point */
  tumble?: Quat
  /** Called once the item exists. An item with it waits until its space is clear. */
  placed?: () => void
  /** facts the item starts with (ctx.spawn `marks`) */
  marks?: Record<string, CargoMarkValue>
  /** the point is where the item's underside stands, whatever the product (ctx.spawn `base`) */
  base?: true
}

interface UnitRows {
  part: PartInstance
  start: UnitStart
  filed: number[]
  stacked: number[]
}

const enum UnitAction { DressAndMark, Dress, Join }
const enum SpawnAction { NotCargo = -2, Unknown, Kind, Product, Unit }

export class CargoFlow {
  /** authored unit loads still to be joined / marked / dressed: at the first step, once every body exists */
  private unitsPending = true
  /** unit loads rebuilt mid-run (an edit while running), to be seeded again at the next step */
  private readonly unitsRebuilt = new Set<string>()
  /** where each wrapping behavior's film roll stood last tick (x/z in its load's frame), which says which way it is
   *  passing the load.
   *  Weak, so a record a rebuild replaced is not kept for the rest of the run. */
  private readonly webRollPrev = new WeakMap<BehaviorRecord, [number, number]>()
  private readonly loadFits = new WeakMap<ZoneBox, LoadFitCache>()
  private station?: AssemblyStation

  /**
   * `boxes` is the registry's cargo list; `holds` says which cargo a person carries (never despawned); `sensors`
   * holds each part's zones; `rigs` are the running rigs a film web hangs from; `partGroups` names the package a
   * behavior's part came from; `clock` + `hz` give the sim time of a completion or a mark.
   */
  constructor(
    private readonly cargo: CargoRegistry,
    private readonly boxes: readonly LiveBox[],
    private readonly holds: BodyHolds,
    private readonly sensors: SensorRegistry,
    private readonly rigs: readonly RigInstance[],
    private readonly partGroups: ReadonlyMap<string, PartGroup>,
    private readonly clock: StepClock,
    private readonly hz: number,
  ) {}

  captureFlow() {
    const pending = this.unitsPending
    const rebuilt = [...this.unitsRebuilt]
    const completed = this.completed, seconds = this.cycleSeconds
    // The first resumed web needs the roll's previous point in the load's frame.
    const rolls = new Map<number, [number, number]>()
    this.rigs.forEach(({ rec }, i) => {
      const point = this.webRollPrev.get(rec)
      if (point) rolls.set(i, [...point])
    })
    return (flow: CargoFlow) => {
      flow.unitsPending = pending
      flow.unitsRebuilt.clear()
      for (const id of rebuilt) flow.unitsRebuilt.add(id)
      flow.restoreCompletions(completed, seconds)
      for (const [i, point] of rolls) flow.webRollPrev.set(flow.rigs[i]!.rec, [...point])
    }
  }

  restoreCompletions(count: number, seconds: number): void {
    this.cargo.lifecycle.wasm.life_totals(count, seconds)
  }

  /** line completions so far (measurements' completedTotal) */
  get completed(): number {
    return this.cargo.lifecycle.wasm.life_completed()
  }

  /** their summed cycle time, s */
  get cycleSeconds(): number {
    return this.cargo.lifecycle.wasm.life_seconds()
  }

  /** whether authored unit loads wait to be seeded at this step (the first one, or after a mid-run rebuild) */
  get seedDue(): boolean {
    return this.unitsPending || this.unitsRebuilt.size > 0
  }

  /** a unit-load part rebuilt mid-run: seed it again at the next step (before the first, everything is pending) */
  noteUnitRebuilt(partId: string): void {
    if (!this.unitsPending) this.unitsRebuilt.add(partId)
  }

  // C-despawn: remove the cargo inside each requested zone (a sink). Each removal counts as a line completion.
  fulfillDespawns(b: BehaviorRecord, names: string[]): void {
    const zones = b.partId ? this.sensors.zonesOf(b.partId) : undefined
    if (!zones) return
    const set = new Set(names)
    for (const z of zones) {
      if (!set.has(z.name)) continue
      // Remove in descending order so the lower rows keep their indices. Query again for each zone.
      const rows = this.sensors.rowsInZone(z)
      if (!rows.length) continue
      const d = this.cargo.lifecycle.data(4 * rows.length)
      let at = 0
      for (const i of rows) {
        const box = this.boxes[i]!
        d[at++] = i
        d[at++] = box.id
        d[at++] = +this.holds.personHeld(box)
      }
      const n = this.cargo.lifecycle.wasm.despawn(this.clock.step / this.hz)
      for (let i = 0; i < n; i++) this.cargo.removeBox(d[at + i]!)
    }
  }

  /** leave marks on a piece (cargoLoads markPiece); a mark refused for its declared kind is reported at this step */
  private markPiece(box: LiveBox, marks: Readonly<Record<string, CargoMarkValue>>, by?: BehaviorRecord): boolean {
    const target = box.unit ?? box
    const before = target.marks
    markPiece(box, marks, by, this.clock.step / this.hz)
    if (before === target.marks) return false
    this.cargo.frameTemplate.marksDirty = true
    return true
  }

  /** the package a behavior's part was placed from (its scene part's packageId; else the record's own key) */
  private packageIdOf(b: BehaviorRecord): string | null {
    const part = b.partId ? this.partGroups.get(b.partId)?.sigPart : undefined
    const id = (part as { packageId?: unknown } | undefined)?.packageId
    return typeof id === 'string' ? id : b.key
  }

  /** Resolve authored children and stacked pieces to the live registry rows. */
  seedAuthoredUnits(parts: readonly PartInstance[]): void {
    const only = this.unitsPending ? null : this.unitsRebuilt
    this.unitsPending = false
    const rowOf = new Map<string, number>()
    const ownRows = new Map<string, number[]>()
    this.boxes.forEach((box, i) => {
      if (box.partId) rowOf.set(box.partId, i)
      if (box.ownerId) {
        let rows = ownRows.get(box.ownerId)
        if (!rows) ownRows.set(box.ownerId, (rows = []))
        rows.push(i)
      }
    })
    const kids = partChildren(parts)
    const loads: UnitRows[] = []
    for (const part of parts) {
      if (only && !only.has(part.id)) continue
      const start = unitStart(part)
      if (!start) continue
      const filed = unitMembers(parts, part.id, kids).map((m) => rowOf.get(m.id)).filter((i): i is number => i !== undefined)
      loads.push({ part, start, filed, stacked: ownRows.get(part.id) ?? [] })
    }
    this.unitsRebuilt.clear()
    this.applyUnits(loads)
  }

  /** Rust schedules all fits before any join changes a body's pose. */
  private applyUnits(loads: UnitRows[]): void {
    if (!loads.length) return
    const bodies = this.cargo.wrapBodies()
    const size = loads.reduce((n, load) => n + 3 + 4 * (load.filed.length + load.stacked.length), 0)
    const data = geometry.data(size)
    let at = 0
    for (const { start, filed, stacked } of loads) {
      data[at++] = +start.join
      data[at++] = filed.length
      data[at++] = stacked.length
      for (const source of [filed, stacked]) for (const row of source) {
        const box = this.boxes[row]!
        data[at++] = row
        data[at++] = bodies[row]!.pos[1]
        data[at++] = box.caps & CARGO_CAP_LOAD_BASE
        data[at++] = +!!box.unit
      }
    }
    const n = geometry.wasm.unit_plan()
    // Fitting and joining reuse the geometry buffer.
    const plan = geometry.data(size).slice(0, n)
    for (let i = 0; i < plan.length;) {
      const action = plan[i++]!
      const { part, start } = loads[plan[i++]!]!
      const count = plan[i++]!
      const rows = Array.from(plan.subarray(i, i + count))
      i += count
      if (action === UnitAction.Join) {
        const unit = this.cargo.joinRows(rows)
        if (unit) {
          writeMarks(unit, start.marks)
          unit.attrTypes = start.types
          if (part.id) unit.partId = part.id
          continue
        }
      } else {
        this.dressUnit(rows, start, bodies, part.type === 'part' ? part.packageId : null)
        if (action === UnitAction.Dress) continue
      }
      for (const row of rows) this.markPiece(this.boxes[row]!, start.marks)
    }
  }

  private dressUnit(rows: number[], start: UnitStart, bodies: readonly WrapBody[], product: string | null): void {
    const a = rows[0]!
    const anchor = this.boxes[a]!
    this.cargo.setLoad(anchor, product)
    if (!start.dress.length) return
    const box = fitLoad(a, rows, bodies, (anchor.caps & CARGO_CAP_LOAD_BASE) !== 0)
    for (const d of start.dress) this.cargo.setDressing({ anchor: anchor.id, id: d.id, min: [...box.min], max: [...box.max], color: [...d.color], opacity: d.opacity })
  }

  /** Seat pieces after machine movement. A live edit can remove the last
   * declaration, in which case the planner still clears detached seats. */
  snapAssemblies(): void {
    const slots = anyAssemblySlots()
    if (!slots && !this.station) return
    this.station ??= new AssemblyStation()
    this.station.snap(this.cargo, this.boxes, this.holds.holders,
      (root, marks) => this.markAssembly(root, marks), base => this.finishProduct(base))
    if (!slots) this.station = undefined
  }

  /** a load's assembly marks, kept as its slots are (core/cargoAssembly.ts assemblyMarks), on the load or the lone
   *  base. Written only when one differs, so a base nothing has changed on costs a read. */
  private markAssembly(root: LiveBox, marks: Readonly<Record<string, boolean>>): void {
    const have = root.unit ? root.unit.marks : root.marks
    const next: Record<string, CargoMarkValue> = {}
    for (const k of Object.keys(marks)) if ((have?.[k] === true) !== marks[k]) next[k] = marks[k]!
    if (Object.keys(next).length === 0) return
    this.cargo.frameTemplate.marksDirty = true
    writeMarks(root.unit ?? root, next)
  }

  /** the slot a seated piece is in, and the base whose slot it is; null for a piece in no slot */
  private seatOf(piece: LiveBox): { base: LiveBox; slot: AssemblySlot } | null {
    if (piece.seat === undefined || piece.seatOn === undefined || !piece.unit) return null
    const base = piece.unit.members.find((m) => m.id === piece.seatOn)
    const slot = base && getPackage(base.product)?.assembly?.slots.find((s) => s.name === piece.seat)
    return base && slot ? { base, slot } : null
  }

  /** everything seated on `root` in its load, and on those in turn */
  private ridersOf(root: LiveBox): LiveBox[] {
    if (!root.unit) return []
    const members = root.unit.members
    const d = geometry.data(4 * members.length)
    let at = 0
    for (const m of members) {
      d[at++] = m.id
      d[at++] = m.seatOn ?? 0
    }
    const n = geometry.wasm.riders(root.id, members.length)
    return Array.from(d.subarray(at, at + n), (i) => members[i]!)
  }

  /**
   * Take a seated piece out of its load. A component with nothing on it comes out alone. Anything held in a
   * fixture's slot, and any piece with others seated on it, comes out as one load with all of them (a product lifted
   * out of its fixture).
   *
   * A load has one set of marks, so what was marked while a product stood in its fixture is on both. Out of a
   * fixture's slot the marks go with what was held: it leaves with all of them but the fixture's own, and the
   * fixture is left with the marks it had as a bare part and what its slots say now. So a fixture never hands one
   * product's marks to the next.
   */
  private liftSeated(piece: LiveBox): boolean {
    const seat = this.seatOf(piece)
    const unit = piece.unit
    if (!unit) return false
    const anchor = unit.members[0]!
    const riders = this.ridersOf(piece)
    const held = seat?.slot.hold === true
    if (!held && riders.length === 0) return this.cargo.unseat(piece, [piece])
    const bare = anchor.marks ? { ...anchor.marks } : null
    if (!this.cargo.liftOut(piece, riders)) return false
    if (held) {
      anchor.marks = bare
      if (anchor.unit) anchor.unit.marks = {}
    }
    this.station ??= new AssemblyStation()
    this.station.split(anchor, piece, held)
    return true
  }

  /**
   * What a hand takes when it takes hold of `box` (a drag, a pin, a grab): the base of an assembled load takes the
   * whole load; a seated piece comes out of it (liftSeated); a piece of any other load takes the load apart.
   */
  takeOut(box: LiveBox): void {
    const unit = box.unit
    if (!unit) return
    const d = geometry.data(unit.members.length)
    for (let i = 0; i < unit.members.length; i++) d[i] = +(unit.members[i]!.seat !== undefined)
    const action = geometry.wasm.take_action(unit.members.indexOf(box))
    if (action === 1 || (action === 2 && !this.liftSeated(box))) this.cargo.splitUnit(unit)
  }

  /** Resolve contacts before lifting. Changing one fixture changes the
   * member list seen by every other contact on that same fixture. */
  gripTargets(picked: LiveBox[]): LiveBox[] {
    const members: LiveBox[] = []
    const index = new Map<LiveBox, number>()
    for (const piece of picked) {
      if (index.has(piece)) continue
      for (const m of piece.unit?.members ?? [piece]) {
        index.set(m, members.length)
        members.push(m)
      }
    }
    const d = geometry.data(3 * members.length + picked.length)
    let at = 0
    for (const m of members) {
      const seat = this.seatOf(m)
      d[at++] = index.get(m.unit?.members[0] ?? m)!
      d[at++] = seat ? index.get(seat.base)! : -1
      d[at++] = +!!seat?.slot.hold
    }
    for (const p of picked) d[at++] = index.get(p)!
    const targets = geometry.data(geometry.wasm.grip_targets(members.length)).slice()
    const anchors: LiveBox[] = []
    for (let i = 0; i < targets.length; i += 2) {
      const root = members[targets[i]!]!
      if (targets[i + 1] && !this.liftSeated(root)) {
        const anchor = root.unit?.members[0] ?? root
        if (!anchors.includes(anchor)) anchors.push(anchor)
      } else anchors.push(root)
    }
    return anchors
  }

  /**
   * A finished product becomes one body (AssemblyDecl.becomes): the base and everything on it go, and a body of the
   * named part stands where they were, with the product's marks, moving as it did, and in the same fixture slot if
   * the product was held in one. Left for a later step while a hand or gripper holds the product itself, since the
   * holder's record of it names the base.
   */
  private finishProduct(base: LiveBox): void {
    const decl = getPackage(base.product)?.assembly
    const pkg = decl?.becomes ? getPackage(decl.becomes.part) : undefined
    if (!decl?.becomes || !pkg || !isCargoPackage(pkg) || pkg.unit) return
    const riders = this.ridersOf(base)
    const plan = this.station!.finish(base, riders.length, this.holds.holders.has(base.id), this.seatOf(base))
    if (!plan || (plan.seat && !this.liftSeated(base))) return
    const marks: Record<string, CargoMarkValue> = { ...(base.marks ?? {}), ...(base.unit?.marks ?? {}) }
    Object.assign(marks, plan.marks)
    this.swapBody(base, riders, pkg.id, composePose(poseOf(base), plan.offset), marks, plan.seat)
  }

  /**
   * Swap `old`, and `also` (the bodies that go with it), for one body of part `pkgId` standing at `to`: moving as `old`
   * did, with `marks` over the new part's starting attributes, in the fixture slot `seat` names if it was held in one,
   * and as old as `old`. An item's age runs from when it first entered the line, whatever it becomes, so a cycle time
   * covers the whole trip. The old bodies go as spent (their part is not built again by an edit of this run) and not
   * as finished: nothing here counts a completion. Undefined when the new body could not be made.
   */
  private swapBody(
    old: LiveBox,
    also: readonly LiveBox[],
    pkgId: string,
    to: Pose,
    marks: Record<string, CargoMarkValue>,
    seat: { base: LiveBox; slot: string; local: Pose } | null,
  ): LiveBox | undefined {
    const velocity = this.cargo.rowVelocity(this.boxes.indexOf(old))
    for (const m of [...also, old]) {
      const i = this.boxes.indexOf(m)
      if (i >= 0) this.cargo.removeBox(i, true)
    }
    const born = this.spawnBody(pkgId, to.p, to.q, marks)
    if (!born) return undefined
    born.spawnTime = this.cargo.lifecycle.wasm.life_inherit(born.id)
    born.marks = { ...(born.marks ?? {}), ...marks }
    const row = this.boxes.indexOf(born)
    if (!seat) this.cargo.putRow(row, to.p, to.q, velocity)
    else if (this.cargo.seatRow(this.boxes.indexOf(seat.base), row, seat.slot, seat.local) && born.unit) writeMarks(born.unit, born.marks)
    return born
  }

  // ctx.become: every item in the zone turns into product `part` where it stands (swapBody). Left as it is: an item
  // that already is that product, a piece of a unit load or of a product being built (not one item on its own), and
  // one a gripper or a hand holds, whose holder's record names its body.
  private becomeInZone(b: BehaviorRecord, z: ZoneBox, part: string): void {
    const pkg = getPackage(part)
    const refuse = (why: string): void => {
      if (b.partId) reportPartDiagnostic({ source: 'step', partId: b.partId, message: `become '${part}' skipped: ${why}`, simTime: this.clock.step / this.hz })
    }
    if (!pkg) return refuse('no such part in this project')
    if (pkg.unit) return refuse('a unit load is not one item')
    if (!isCargoPackage(pkg)) return refuse('it is not cargo')
    // the bodies first: each swap below removes and adds rows
    const items = this.sensors.rowsInZone(z).map((i) => this.boxes[i]!)
    const d = geometry.data(items.length * 4)
    let at = 0
    for (const item of items) {
      d[at++] = +(item.product === pkg.id)
      d[at++] = +!!item.unit
      d[at++] = +this.holds.holders.has(item.id)
      d[at++] = +this.holds.personHeld(item)
    }
    const count = geometry.wasm.become_rows()
    for (const row of d.slice(0, count)) {
      const item = items[row]!
      this.swapBody(item, [], pkg.id, poseOf(item), { ...(item.marks ?? {}) }, null)
    }
  }

  /** a cargo body of part `packageId` as it would be if placed at this pose, with its authored attributes as marks. A
   *  code printed on it shows its value in `marks`. */
  private spawnBody(packageId: string, at: Vec3, turn: Quat, marks: Record<string, CargoMarkValue>): LiveBox | undefined {
    const view = cargoView({ id: '', type: 'part', packageId, position: [at[0], at[1], at[2]], rotationY: 0, params: {} } as PartInstance)
    return view ? this.createPiece(packageId, {}, view, at, turn, { marks }) : undefined
  }

  // ctx.mark / dress / join: each on the cargo in a named zone of the calling part, in call order. ctx.markHit: on the
  // body a beam of the part hit this step.
  fulfillCargoOps(b: BehaviorRecord, ops: CargoOp[]): boolean {
    let marked = false
    const zones = b.partId ? this.sensors.zonesOf(b.partId) : undefined
    for (const op of ops) {
      if (op.op === 'massHit') {
        const box = b.beamBoxes?.[op.beam]
        if (box && op.kg >= 0.01 && op.kg <= 2000 && box.mass !== op.kg && massOf(box) !== undefined &&
            box.body.system.setMass(box.key, op.kg)) {
          box.mass = op.kg
          this.cargo.activity.invalidate()
        }
        continue
      }
      if (op.op === 'markHit') {
        const box = b.beamBoxes?.[op.beam]
        if (box && this.markPiece(box, { [op.key]: op.value }, b)) marked = true
        continue
      }
      const z = zones?.find((zz) => zz.name === op.zone)
      if (!z) continue
      if (op.op === 'mark') {
        for (const i of this.sensors.rowsInZone(z)) {
          if (this.markPiece(this.boxes[i]!, { [op.key]: op.value }, b)) marked = true
        }
      } else if (op.op === 'dress') {
        this.dressLoad(b, z, op)
      } else if (op.op === 'join') {
        const load = this.zoneLoad(z)
        if (load && load.rows.length > 1) {
          const unit = this.cargo.joinRows(load.rows)
          // A load put together on a pallet in the line (an empty pallet, then cases placed on it) is a unit load
          // once joined, so a filter on the unit load product counts it as it counts one spawned or placed whole.
          const anchor = this.boxes[load.rows[0]!]!
          if (unit && anchor.load === null && (anchor.caps & CARGO_CAP_LOAD_BASE) !== 0) this.cargo.setLoad(anchor, unitLoadOn(anchor.product))
        }
      } else if (op.op === 'become') {
        this.becomeInZone(b, z, op.part)
      }
    }
    return marked
  }

  private zoneLoad(z: ZoneBox) {
    const rows = this.sensors.rowsInZone(z)
    const snap = this.cargo.stepSnapshot()
    if (this.boxes.length < GRID_MIN_ROWS) return loadInZone(rows, snap, this.boxes)
    let cache = this.loadFits.get(z)
    if (!cache) {
      cache = new LoadFitCache()
      this.loadFits.set(z, cache)
    }
    return loadInZone(rows, snap, this.boxes, this.cargo, cache)
  }

  // ctx.dress: fit the dressing to the load in the zone and grow it up to the requested height. It never shrinks,
  // so a film carriage coming back down on a second pass leaves it as it is.
  private dressLoad(
    b: BehaviorRecord,
    z: ZoneBox,
    op: Extract<CargoOp, { op: 'dress' }>,
  ): void {
    const load = this.zoneLoad(z)
    if (!load || !load.box) return
    const a = load.rows[0]!
    const anchor = this.boxes[a]!
    const fit = load.box
    // the requested height, in the anchor's frame (a load on a conveyor stands level, so height is height)
    const limit = op.upTo === undefined ? Infinity : b.pos[1] + op.upTo - load.anchor.pos[1]
    const have = this.cargo.dressings.get(anchor.id, op.id)
    const d = geometry.data(12)
    d.set(fit.min)
    d.set(fit.max, 3)
    if (have) {
      d.set(have.min, 6)
      d.set(have.max, 9)
    }
    if (!geometry.wasm.grow_dressing(limit, !!have)) return
    const next: FrameDressing = {
      anchor: anchor.id,
      id: op.id,
      min: vecAt(d),
      max: vecAt(d, 3),
      color: packageMaterialColor(this.packageIdOf(b), op.material),
      opacity: op.opacity ?? DEFAULT_DRESS_OPACITY,
    }
    if (op.web) {
      const web = filmWeb(this.rigs, this.webRollPrev, b, op.web, load.anchor, next)
      if (web) next.web = web
    }
    this.cargo.setDressing(next)
  }

  fulfillSpawns(b: BehaviorRecord, spawns: SpawnRequest[]): void {
    // Resolve the entire request list before body creation. Catalogue lookups
    // and material expansion can use the shared stateless geometry scratch.
    const size = 3 + spawns.length * 8
    const d = this.cargo.lifecycle.data(size)
    d.set(b.pos)
    let at = 3
    for (const s of spawns) {
      const pkg = s.part !== undefined ? getPackage(s.part) : undefined
      d[at++] = s.offset?.[0] ?? 0
      d[at++] = s.offset?.[1] ?? 0
      d[at++] = s.offset?.[2] ?? 0
      d[at++] = s.yaw ?? 0
      d[at++] = Number(s.part !== undefined)
      d[at++] = Number(!!pkg)
      d[at++] = Number(!!pkg?.unit)
      d[at++] = Number(!!pkg && isCargoPackage(pkg))
    }
    this.cargo.lifecycle.wasm.spawn_batch(b.fwd[0], b.fwd[2])
    at = 3
    for (const s of spawns) {
      const pkg = s.part !== undefined ? getPackage(s.part) : undefined
      // Recording a birth can grow the lifecycle's Wasm memory.
      const rows = this.cargo.lifecycle.data(size)
      const action = rows[at + 4]!
      const position = vecAt(rows, at), yaw = rows[at + 3]!
      at += 8
      const before = this.boxes.length
      let why: string | null = null
      if (action === SpawnAction.Unknown) why = 'no such part in this project'
      else if (action === SpawnAction.NotCargo) why = 'it is not cargo'
      else if (action === SpawnAction.Kind) {
        const kind = s.kind === 'pallet' ? CARGO_KIND_PALLET : s.kind === 'tote' ? CARGO_KIND_TOTE : CARGO_KIND_BOX
        const body = spawnFields(position, kind, s)
        const [hx, hy, hz] = vecAt(body, 4)
        const own = kindOwn(kind, [hx * 2, hy * 2, hz * 2])
        this.cargo.createDynamicBox(position[0], body[1]!, position[2], hx, hy, hz, yaw, body[7]!, cargoFriction(kind), kind, null, vecAt(body, 8), own)
      } else if (pkg) {
        const params: Record<string, number | boolean | string> = {}
        for (const [k, v] of Object.entries(s.params ?? {})) {
          const t = pkg.params[k]?.type
          const want = t === 'enum' || t === 'color' ? 'string' : t
          if (typeof v === want) params[k] = v
        }
        const load = { id: '', type: 'part', packageId: pkg.id, position, rotationY: yaw, params } as PartInstance
        if (action === SpawnAction.Unit) {
          if (s.placed && !this.unitClear(load)) return
          why = this.spawnUnit(load)
        }
        else {
          const view = cargoView(load)
          if (view) {
            // The first item with no room keeps the ones after it waiting too.
            if (!this.createPiece(pkg.id, params, view, position, yaw, s) && s.placed) return
          } else why = 'it is not cargo'
        }
      }
      s.placed?.()
      if (why && b.partId) reportPartDiagnostic({ source: 'step', partId: b.partId, message: `spawn of '${s.part}' skipped: ${why}`, simTime: this.clock.step / this.hz })
      if (s.marks) {
        const n = geometry.wasm.spawn_marks(this.boxes.length - before, !!this.boxes[before]?.unit)
        for (let i = 0; i < n; i++) this.markPiece(this.boxes[before + i]!, s.marks, b)
      }
    }
  }

  /** A placed product, a spawned product and a unit piece all use the catalogue's collision shape. */
  private createPiece(packageId: string, params: Record<string, number | boolean | string>, view: CargoView, at: Vec3, turn: number | Quat, request?: SpawnRequest, unitPiece = false): LiveBox | undefined {
    const code = printing(view.code, request?.marks)
    params = codedParams(params, code)
    const own = view.body ? { key: view.body.key, pieces: view.body.pieces, product: packageId, params: view.body.params } : { key: cargoRefKey(packageId, params), product: packageId, params }
    // Before spawnFields, which returns the scratch memory this also uses.
    const tumble = request?.tumble && typeof turn === 'number' ? tumbled(turn, request.tumble, view) : undefined
    const fields = spawnFields(at, view.kind, request, view)
    // The space check uses the same scratch memory.
    const d = request?.placed ? fields.slice() : fields
    if (tumble && request!.base) d[1] = at[1] - tumble.floor
    const rotation: number | [number, number, number, number] = tumble?.q ?? (typeof turn === 'number' ? turn : [turn[0], turn[1], turn[2], turn[3]])
    if (request?.placed && !this.clear([at[0], d[1]!, at[2]], rotation, boundsOf([d[4]!, d[5]!, d[6]!], view.kind, view.body?.pieces))) return undefined
    const id = this.cargo.createDynamicBox(at[0], d[1]!, at[2], d[4]!, d[5]!, d[6]!, rotation, d[7]!, viewFriction(view), view.kind, null, vecAt(d, 8), own, view.caps, view.softParcel, view.bagFill)
    if (id < 0) return undefined
    const born = this.boxes[this.boxes.length - 1]!
    born.product = packageId
    if (!unitPiece) startAttributes(born, view)
    if (code) born.code = code
    return born
  }

  /** Whether no item is where a new one would appear. */
  private clear(at: Vec3, turn: number | Quat, bounds: number[]): boolean {
    const q = typeof turn === 'number' ? [0, motionTrig.sin(turn / 2), 0, motionTrig.cos(turn / 2)] : turn
    const poses = this.cargo.stepSnapshot()
    const boxes = this.boxes
    const d = geometry.data((boxes.length + 1) * 13)
    // Bodies hold single precision, so compare the pose this one would have.
    d.set([...at, ...q].map(Math.fround))
    d.set(bounds, 7)
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]!, row = (i + 1) * 13
      for (let k = 0; k < 7; k++) d[row + k] = poses[i * 7 + k]!
      d.set(boundsOf([b.hx, b.hy, b.hz], b.kind, b.pieces), row + 7)
    }
    return !!geometry.wasm.spawn_clear()
  }

  private unitClear(load: PartInstance): boolean {
    return unitPieces([load], load).every(piece => {
      const view = cargoView(piece)
      return !view || piece.type !== 'part' || this.clear(piece.position, partQuat(piece), boundsOf(view.halfExtents, view.kind, view.body?.pieces))
    })
  }

  private spawnUnit(load: PartInstance): string | null {
    const start = unitStart(load)
    const pieces = unitPieces([load], load)
    if (!start || !pieces.length) return 'this unit load stacks nothing of its own: give it `courses` above 0'
    const stacked: number[] = []
    for (const piece of pieces) {
      const view = cargoView(piece)
      if (!view || piece.type !== 'part') return `its piece '${piece.type === 'part' ? piece.packageId : piece.type}' is not cargo in this project`
      const params = piece.params as Record<string, number | boolean | string>
      if (!this.createPiece(piece.packageId, params, view, piece.position, partQuat(piece), undefined, true)) return 'the run has no room for more cargo'
      stacked.push(this.boxes.length - 1)
    }
    this.applyUnits([{ part: load, start, filed: [], stacked }])
    return null
  }
}

/** The item's own bounds about its origin. A custom body need not be centred there. */
function boundsOf([x, y, z]: Vec3, kind: number, pieces: readonly CargoPiece[] | null | undefined): number[] {
  const own = kind === CARGO_KIND_PART && pieces ? cargoPiecesBounds(pieces) : null
  return own ? [...own.min, ...own.max] : [-x, -y, -z, x, y, z]
}

/** The rotation of a tumbled item, and how far its lowest corner is from its origin. */
function tumbled(turn: number, tumble: Quat, view: CargoView): { q: [number, number, number, number]; floor: number } {
  const [x, y, z] = view.halfExtents
  const bounds = view.body && cargoPiecesBounds(view.body.pieces)
  const { min, max } = bounds || { min: [-x, -y, -z], max: [x, y, z] }
  const t = geometry.data(12)
  t[0] = motionTrig.sin(turn / 2)
  t[1] = motionTrig.cos(turn / 2)
  t.set(tumble, 2)
  t.set(min, 6)
  t.set(max, 9)
  geometry.wasm.spawn_tumble()
  return { q: [t[0]!, t[1]!, t[2]!, t[3]!], floor: t[4]! }
}

/** Resolve catalogue dimensions before Rust applies defaults, overrides and base alignment. */
function spawnFields(at: Vec3, kind: number, request?: SpawnRequest, view?: CargoView): Float64Array {
  const floor = request?.base && view?.body ? cargoPiecesBounds(view.body.pieces)?.min[1] : undefined
  const size = view?.halfExtents ?? (kind === CARGO_KIND_PALLET ? palletFootprint(request?.size) : kind === CARGO_KIND_TOTE ? toteSizeOf(request?.size) : request?.size)
  const d = geometry.data(16)
  d.fill(NaN)
  d.set(at)
  if (size) d.set(size, 4)
  d[7] = request?.mass ?? NaN
  if (request?.color) d.set(request.color, 8)
  if (view) {
    d[11] = view.mass
    d.set(hexToRgb(view.color), 12)
    d[15] = floor ?? NaN
  }
  geometry.wasm.spawn_body(kind, !!view, !!request?.base, BOX_MASS, TOTE_MASS)
  return d
}

/** where a body stands now, copied out of the shared body buffer */
function poseOf(box: LiveBox): Pose {
  const p = box.body.position
  const at: Vec3 = [p[0], p[1], p[2]]
  const q = box.body.rotation
  return { p: at, q: [q[0], q[1], q[2], q[3]] }
}

/** what a kind-only spawn is, as createDynamicBox's `own` (core/frame.ts kindSpawnRef) */
function kindOwn(kind: number, size: readonly [number, number, number]): { key: string; product: string; params: Record<string, number | string> } {
  const ref = kindSpawnRef(kind, size)
  return { key: cargoRefKey(ref.packageId, ref.params), product: ref.packageId, params: ref.params as Record<string, number | string> }
}

/** The unit load product that stacks on a pallet of `pallet` (its `unit` names that pallet), the first by id when
 *  several do; null when none does. */
function unitLoadOn(pallet: string): string | null {
  let found: string | null = null
  for (const p of listPackages()) if (unitPiecesOf(p)?.pallet === pallet && (found === null || p.id < found)) found = p.id
  return found
}
