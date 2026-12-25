// The sensing parts' world geometry and the per-tick queries over the cargo: each sensor rig's beam rays and each
// sink's detection zones (measured when the part is built), the beam cast that feeds `input.beams` and the zone count
// that feeds ctx.zone / zoneAge / marked. The geometry tests themselves are cargoSensing.ts's; this keeps what they
// are cast from and reads the cargo through the registry's step caches. SimWorld owns one.
import { geometry, vecAt } from '../core/cargoGeometry'
import { attributeCode, labelRow, type PrintedCode } from '../core/codes/printedCode'
import type { ZoneWatches } from './zoneWatches'
import type { FrameBeamHit, ZoneMix, ZoneTally } from '../core/frame'
import { CARGO_KIND_BOX, cargoKindName, cargoLabel } from '../core/frame'
import type { PartPackage } from '../core/parts/partPackage'
import type { ParamValue } from '../core/parts/partApi'
import type { Vec3 } from '../core/rig/rigPose'
import type { SdkPart } from '../core/types'
import type { BodyHolds } from './bodyHolds'
import type { CargoRegistry } from './cargoRegistry'
import { GRID_MIN_ROWS } from './cargoRegistry'
import { beamReading, bodyInZone, castBeamRows, PILOT_BODY_RADIUS, rigBeams, rigZones } from './cargoSensing'
import type { BeamBounds, BeamEmitter, ZoneBox } from './cargoSensing'
import { NativeSensors } from './nativeSensors'
import { ParcelBeams } from './parcelBeams'
import type { PilotCapsule } from './pilotCapsule'
import { marksOf } from './worldTypes'
import type { LiveBox, RigInstance, StepClock } from './worldTypes'

/** The code a head can see on a box: the one its settings ask for, else the attribute it shows by itself. A soft parcel
 *  shows none. */
export function printedOn(box: LiveBox): PrintedCode | null {
  if (box.code) return box.code
  const text = box.soft || box.kind !== CARGO_KIND_BOX ? null : cargoLabel(box.kind, marksOf(box) ?? {})
  return text === null ? null : attributeCode([box.hx, box.hy, box.hz], text)
}

/** Shared only during one poll. A cache hit never needs a sorted candidate list. */
class SensorRegion {
  end = 0
  snap!: Float32Array
  revision = Infinity
  private near: readonly number[] | null | undefined
  private x0 = 0
  private z0 = 0
  private x1 = 0
  private z1 = 0

  reset(snap: Float32Array): void {
    this.snap = snap
    this.near = null
    this.revision = Infinity
  }

  cover(cargo: CargoRegistry, x0: number, z0: number, x1: number, z1: number): void {
    this.x0 = x0
    this.z0 = z0
    this.x1 = x1
    this.z1 = z1
    this.near = undefined
    this.revision = cargo.regionRevision(x0, z0, x1, z1)
  }

  candidates(cargo: CargoRegistry): readonly number[] | null {
    if (this.near === undefined) this.near = cargo.rowsNear(this.x0, this.z0, this.x1, this.z1)
    return this.near
  }
}

function rowInZone(z: ZoneBox, snap: Float32Array, i: number, box: LiveBox): boolean {
  const o = i * 7
  return bodyInZone(z, snap[o]!, snap[o + 1]!, snap[o + 2]!, snap[o + 3]!, snap[o + 4]!, snap[o + 5]!, snap[o + 6]!, box.hx, box.hy, box.hz)
}

export class SensorRegistry {
  /** counts the changes to which parts have beams and zones: what a part senses with is looked up again after one */
  rev = 0
  private readonly beamQueries = new WeakMap<BeamEmitter, {
    origin: Vec3; dir: Vec3; range: number; revision: number; box: LiveBox | null; distance: number
  }>()
  // C-sensing: world-space beam rays per sensor part. Each tick tickBehaviors casts them against cargo and feeds the
  // nearest hit to the behavior as `input.beams`. Measured at the rest pose when the part is built; a beam on a
  // link that moves (a photo-eye on a wrapper's film carriage) is re-aimed from the link's pose each time
  // RigDriver.drive poses the rig, so it is cast from where the link stood at the end of the last step.
  private readonly beamsByPartId = new Map<string, BeamEmitter[]>()
  private readonly zoneQueries = new WeakMap<ZoneBox, { revision: number; rows: number[] }>()
  private readonly zoneScratch: number[] = []
  // C-despawn: precomputed world-space detection/removal zones per part (sinks are static). Each tick counts cargo
  // inside (→ ctx.zone) and removes it on ctx.despawn.
  private readonly zonesByPartId = new Map<string, ZoneBox[]>()
  /** summed age (sim seconds since each body was created) of the cargo the last countZone() counted
   *  (→ ctx.zoneAge()) - a field rather than a second return so the per-tick zone poll allocates nothing */
  lastZoneAge = 0
  /** how many of the bodies the last countZone() counted carry each truthy mark (→ ctx.marked); null when none did,
   *  so a zone of unmarked cargo allocates nothing */
  lastZoneMarks: Record<string, number> | null = null
  /** the last countZone()'s count and summed age by product (package id) and by kind name, for ctx.zone's filter;
   *  null when the zone was empty, so an empty zone allocates nothing */
  lastZoneMix: ZoneMix | null = null
  /** the cargo body the last castBeam() hit, or null when it was clear or saw only the pilot (→ ctx.markHit) */
  readonly lastBeamHit: { box: LiveBox | null } = { box: null }

  /** `boxes` is the registry's cargo list; `holds` says which cargo a person carries; `pilot` is a body beams see */
  constructor(
    private readonly cargo: CargoRegistry,
    private readonly boxes: readonly LiveBox[],
    private readonly holds: BodyHolds,
    private readonly pilot: PilotCapsule,
    private readonly clock: StepClock,
    private readonly hz: number,
    private readonly zones: ZoneWatches,
    native = false,
  ) {
    if (native) this.native = new NativeSensors(cargo, pilot)
  }

  readonly native?: NativeSensors
  private active?: NativeSensors
  private parcels?: ParcelBeams

  beginParts(moved: readonly RigInstance[]) {
    if (!this.native) return
    this.native.prepare(this.rev, this.beamsByPartId, moved)
    this.active = this.native
  }

  endParts() { this.active = undefined }

  // C-sensing: the world-space ray (origin + unit dir) for each beam link of a sensor rig, at its rest pose. A static
  // sensor keeps it for the part's lifetime; a beam on a moving link is re-aimed by RigDriver.drive.
  collectBeams(part: SdkPart, geo: Extract<PartPackage['geometry'], { kind: 'rig' }>, scale: number, resolvedParams: Record<string, ParamValue>): void {
    const beams = rigBeams(part, geo, scale, resolvedParams)
    if (beams.length) this.beamsByPartId.set(part.id, beams)
    this.rev++
  }

  // C-despawn: precompute the world-space detection/removal zone box for each `zone` link of a sink part (sinks are
  // static). Each tick countZone() feeds ctx.zone() and fulfillDespawns() removes cargo on ctx.despawn().
  collectZones(part: SdkPart, geo: Extract<PartPackage['geometry'], { kind: 'rig' }>, scale: number): void {
    const zones = rigZones(part, geo, scale)
    if (zones.length) this.zonesByPartId.set(part.id, zones)
    for (const zone of zones) this.zoneQueries.set(zone, { revision: -1, rows: [] })
    this.rev++
  }

  /** a part's beam emitters (live: RigDriver.drive re-aims them in place), or undefined when it has none */
  beamsOf(partId: string): BeamEmitter[] | undefined {
    return this.beamsByPartId.get(partId)
  }

  /** a part's zones, or undefined when it has none */
  zonesOf(partId: string): readonly ZoneBox[] | undefined {
    return this.zonesByPartId.get(partId)
  }

  private readonly batch = new SensorRegion()
  private readonly single = new SensorRegion()
  private readonly zoneRegion = new SensorRegion()

  /** Adjacent rays within one attachment can share a lookup. Keep separate
   * arrays intact and combine individual rays with the same floor footprint. */
  beamCandidates(emitters: readonly BeamEmitter[], first: number): SensorRegion {
    const batch = this.batch
    if (this.active) {
      batch.end = emitters.length
      return batch
    }
    const link = emitters[first]!.link
    const cargo = this.cargo
    const snap = cargo.stepSnapshot()
    batch.reset(snap)
    let end = first + 1
    if (link !== undefined) while (end < emitters.length && emitters[end]!.link === link) end++
    else {
      const a = emitters[first]!
      while (end < emitters.length) {
        const b = emitters[end]!
        if (b.link !== undefined || a.origin[0] !== b.origin[0] || a.origin[2] !== b.origin[2] ||
            a.dir[0] * a.range !== b.dir[0] * b.range || a.dir[2] * a.range !== b.dir[2] * b.range) break
        end++
      }
    }
    batch.end = end
    if (this.boxes.length < GRID_MIN_ROWS) return batch
    cargo.ensureRowGrid()
    const reach = cargo.maxRowRadius + 1e-6
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
    for (let i = first; i < (link === undefined ? first + 1 : end); i++) {
      const { origin, dir, range } = emitters[i]!
      const ox = origin[0], oz = origin[2]
      const ex = ox + dir[0] * range, ez = oz + dir[2] * range
      x0 = Math.min(x0, ox, ex)
      x1 = Math.max(x1, ox, ex)
      z0 = Math.min(z0, oz, ez)
      z1 = Math.max(z1, oz, ez)
    }
    batch.cover(cargo, x0 - reach, z0 - reach, x1 + reach, z1 + reach)
    return batch
  }

  /** Active presence rows share the grid and snapshot until a cargo edit. */
  presenceBatch(): Float32Array | null {
    if (this.active || this.pilot.body || this.boxes.length < GRID_MIN_ROWS || this.cargo.parcels.active) return null
    const snap = this.cargo.stepSnapshot()
    this.cargo.ensureRowGrid()
    return this.cargo.gridRefitAll ? snap : null
  }

  castPresence(snap: Float32Array, e: BeamEmitter, bounds: BeamBounds | undefined, prev?: FrameBeamHit): FrameBeamHit {
    if (!bounds || bounds.ranges.length !== 1 || bounds.origins[0] !== e.origin || bounds.dirs[0] !== e.dir || bounds.ranges[0] !== e.range) {
      return this.castBeam(e.origin, e.dir, e.range, prev, e)
    }
    const r = this.cargo.maxRowRadius + 1e-6
    const rows = this.cargo.rowsNear(bounds.x0 - r, bounds.z0 - r, bounds.x1 + r, bounds.z1 + r)
    return castBeamRows(e.origin, e.dir, e.range, this.boxes, snap, rows, null, this.lastBeamHit, prev)
  }

  // Cast one world beam against every cargo box; return the nearest hit (or a clear result at full range).
  // `prev` is the beam's last reading, returned as it is when the beam reads the same (castBeamRows).
  castBeam(origin: Vec3, dir: Vec3, range: number, prev?: FrameBeamHit, emitter?: BeamEmitter, batch?: SensorRegion): FrameBeamHit {
    const cargo = this.cargo
    if (this.active && emitter) return this.active.cast(emitter, this.lastBeamHit, prev)
    const snap = batch ? batch.snap : cargo.stepSnapshot()
    const region = batch ?? this.single
    if (!batch) region.reset(snap)
    if (cargo.parcels.active) {
      const parcels = this.parcels ??= new ParcelBeams()
      const rows = region.candidates(cargo)
      parcels.update(cargo)
      return castBeamRows(origin, dir, range, this.boxes, snap, rows, this.pilot.body, this.lastBeamHit, prev, parcels)
    }
    if (!batch && this.boxes.length >= GRID_MIN_ROWS) {
      cargo.ensureRowGrid()
      const reach = cargo.maxRowRadius + 1e-6
      const ox = origin[0], oz = origin[2]
      const ex = ox + dir[0] * range, ez = oz + dir[2] * range
      const x0 = Math.min(ox, ex) - reach, z0 = Math.min(oz, ez) - reach
      const x1 = Math.max(ox, ex) + reach, z1 = Math.max(oz, ez) + reach
      // With every region invalid, cast directly without reading or writing the hit cache.
      if (cargo.gridRefitAll) {
        const rows = cargo.rowsNear(x0, z0, x1, z1)
        return castBeamRows(origin, dir, range, this.boxes, snap, rows, this.pilot.body, this.lastBeamHit, prev)
      }
      region.cover(cargo, x0, z0, x1, z1)
    }
    const pilot = this.pilot.body
    let q = emitter && !pilot ? this.beamQueries.get(emitter) : undefined
    if (q && q.origin === origin && q.dir === dir && q.range === range && q.revision >= region.revision) {
      return beamReading(q.box, q.distance, range, this.lastBeamHit, prev)
    }
    const near = region.candidates(cargo)
    if (!near || !emitter || pilot) return castBeamRows(origin, dir, range, this.boxes, snap, near, pilot, this.lastBeamHit, prev)
    const reading = castBeamRows(origin, dir, range, this.boxes, snap, near, null, this.lastBeamHit, prev)
    if (!q) this.beamQueries.set(emitter, q = { origin, dir, range, revision: -1, box: null, distance: 0 })
    q.origin = origin
    q.dir = dir
    q.range = range
    q.box = this.lastBeamHit.box
    q.distance = reading.distance
    q.revision = cargo.changes.revision
    return reading
  }

  // what nothingNear reads of the step: kept while the step and the cargo list are the same
  private nearStep = -1
  private nearRev = -1
  private nearPilot: { x: number; z: number } | null = null

  /** True when no cargo body and no pilot can be on any of these beams on this step, so each reads clear at its full
   *  range. `rec` holds the box the beams lie in. False on the step that box is measured, or measured again
   *  because a beam was re-aimed: the caller casts then.
   *
   *  A line has far more beams than cargo (832 beams and a dozen boxes on a 420-part sorter), and almost every beam
   *  has nothing near it. Casting each one against every body cost a quarter of the parts phase there.
   *
   *  The grid looks up the footprint widened by the largest radius. A candidate's own
   *  bounding sphere must reach the beams' box in three dimensions. */
  nothingNear(emitters: readonly BeamEmitter[], rec: { beamBounds?: BeamBounds; beamList?: FrameBeamHit[] }): boolean {
    if (this.active) return this.active.clearAgain(emitters, rec.beamList)
    const cargo = this.cargo
    if (cargo.parcels.active) return false
    const n = emitters.length
    let bounds = rec.beamBounds
    let fresh = bounds !== undefined && bounds.ranges.length === n
    if (fresh) {
      for (let i = 0; i < n; i++) {
        const e = emitters[i]!
        if (bounds!.origins[i] !== e.origin || bounds!.dirs[i] !== e.dir || bounds!.ranges[i] !== e.range) {
          fresh = false
          break
        }
      }
    }
    if (!fresh) {
      bounds = { x0: Infinity, y0: Infinity, z0: Infinity, x1: -Infinity, y1: -Infinity, z1: -Infinity, origins: [], dirs: [], ranges: [] }
      for (let i = 0; i < n; i++) {
        const e = emitters[i]!
        const ex = e.origin[0] + e.dir[0] * e.range
        const ey = e.origin[1] + e.dir[1] * e.range
        const ez = e.origin[2] + e.dir[2] * e.range
        bounds.x0 = Math.min(bounds.x0, e.origin[0], ex)
        bounds.x1 = Math.max(bounds.x1, e.origin[0], ex)
        bounds.y0 = Math.min(bounds.y0, e.origin[1], ey)
        bounds.y1 = Math.max(bounds.y1, e.origin[1], ey)
        bounds.z0 = Math.min(bounds.z0, e.origin[2], ez)
        bounds.z1 = Math.max(bounds.z1, e.origin[2], ez)
        bounds.origins.push(e.origin)
        bounds.dirs.push(e.dir)
        bounds.ranges.push(e.range)
      }
      rec.beamBounds = bounds
      return false
    }
    const b = bounds!
    if (this.nearStep !== this.clock.step || this.nearRev !== cargo.listRev) {
      this.nearStep = this.clock.step
      this.nearRev = cargo.listRev
      const body = this.pilot.body
      if (body) {
        const p = body.position
        this.nearPilot = { x: p[0], z: p[2] }
      } else this.nearPilot = null
    }
    const pilot = this.nearPilot
    if (pilot) {
      const r = PILOT_BODY_RADIUS + 1e-6
      if (pilot.x >= b.x0 - r && pilot.x <= b.x1 + r && pilot.z >= b.z0 - r && pilot.z <= b.z1 + r) return false
    }
    return cargo.noRowsNear(b)
  }

  /** Cache only geometry. Occupant ages, holds, marks and breakpoints are
   * evaluated in row order on every poll, even when no body moved. */
  private occupants(z: ZoneBox, snap: Float32Array): number[] {
    const cargo = this.cargo
    const rev = cargo.changes.revision
    const saved = this.zoneQueries.get(z)
    if (saved && (saved.revision === rev || cargo.changes.since(saved.revision)?.length === 0)) {
      saved.revision = rev
      return saved.rows
    }

    let near: readonly number[] | Uint32Array | null = null
    let count = this.boxes.length
    const native = this.active
    if (native || count >= GRID_MIN_ROWS) {
      cargo.ensureRowGrid()
      // An overlapping body can have its centre up to one bounding radius outside the zone.
      const grow = z.overlap ? cargo.maxRowRadius : 0
      const reach = z.inv ? Math.hypot(z.hx, z.hy, z.hz) : 0
      const ex = (z.inv ? reach : Math.abs(z.hx * z.cos) + Math.abs(z.hz * z.sin) + 1e-6) + grow
      const ez = (z.inv ? reach : Math.abs(z.hx * z.sin) + Math.abs(z.hz * z.cos) + 1e-6) + grow
      const region = this.zoneRegion
      region.reset(snap)
      region.cover(cargo, z.cx - ex, z.cz - ez, z.cx + ex, z.cz + ez)
      if (saved && saved.revision >= region.revision) {
        saved.revision = rev
        return saved.rows
      }
      if (native) {
        count = native.zoneRows(z, ex, ez)
        near = cargo.grid.rows
      } else {
        near = region.candidates(cargo)
        if (near) count = near.length
      }
    }

    const query = count <= 64 ? saved : undefined
    if (saved && !query) saved.revision = -1
    const rows = query?.rows ?? this.zoneScratch
    const refine = !native || z.inv
    let length = 0
    for (let k = 0; k < count; k++) {
      const i = near ? near[k]! : k
      if (!refine || rowInZone(z, snap, i, this.boxes[i]!)) rows[length++] = i
    }
    if (rows.length !== length) rows.length = length
    if (query) query.revision = rev
    return rows
  }

  /** Product operations also see held cargo. Copy matches since removals can reuse the grid's scratch rows. */
  rowsInZone(z: ZoneBox): number[] {
    return this.occupants(z, this.cargo.stepSnapshot()).slice()
  }

  // Count the cargo a zone holds (→ ctx.zone()), leaving their summed age in lastZoneAge.
  countZone(z: ZoneBox, part?: string): number {
    const watching = this.zones.beginZone(part, z)
    const now = this.clock.step / this.hz
    const rows = this.occupants(z, this.cargo.stepSnapshot())
    this.lastZoneAge = 0
    this.lastZoneMarks = null
    this.lastZoneMix = null
    if (!rows.length) {
      if (watching) this.zones.finishZone(watching, z, now)
      return 0
    }

    // Names stay on the host. Each row supplies its identity, birth time,
    // holder and the numeric labels that should receive its count and age.
    const products = new Map<string, number>()
    const kinds = new Map<string, number>()
    const marks = new Map<string, number>()
    let labels = 0
    const input: number[] = []
    const label = (group: Map<string, number>, key: string) => {
      let index = group.get(key)
      if (index === undefined) group.set(key, index = labels++)
      input.push(index)
    }
    for (const i of rows) {
      const box = this.boxes[i]!
      const holder = this.holds.personHeld(box) ? 2 : +this.holds.gripHeld(box)
      const start = input.length
      input.push(box.id, box.spawnTime, holder, 0)
      if (holder === 2) continue
      label(products, box.product)
      if (box.load) label(products, box.load)
      label(kinds, cargoKindName(box.kind))
      const mk = box.marks || box.unit ? marksOf(box) : null
      if (mk) for (const key in mk) {
        const v = mk[key]
        if (v !== false && v !== 0 && v !== '') label(marks, key)
      }
      input[start + 3] = input.length - start - 4
    }
    const at = labels * 3 + 1
    const d = geometry.data(at + input.length)
    d.set(input, at)
    const n = geometry.wasm.zone_counts(now, labels)
    const totals = (group: Map<string, number>) => {
      const out: Record<string, ZoneTally> = {}
      for (const [name, index] of group) {
        const i = 1 + index * 3
        const tally: ZoneTally = { n: d[i]!, age: d[i + 1]! }
        if (d[i + 2]) tally.held = d[i + 2]!
        out[name] = tally
      }
      return out
    }
    this.lastZoneAge = d[0]!
    if (n) this.lastZoneMix = { products: totals(products), kinds: totals(kinds) }
    if (marks.size) {
      const out: Record<string, number> = {}
      for (const [key, index] of marks) out[key] = d[1 + index * 3]!
      this.lastZoneMarks = out
    }
    if (watching) {
      for (const id of d.slice(at, at + n)) this.zones.visitZone(watching, z, id, now)
      this.zones.finishZone(watching, z, now)
    }
    return n
  }

  /** What a reading head sees of the code printed on a box: its text, or '' when the label is blank or for another
   *  attribute, is outside the zone, is turned away, or has something in front of it. The head is in the middle of
   *  the top of the zone (label_sight in the cargo-geometry crate). */
  readCode(zone: ZoneBox, box: LiveBox, attribute: string): string {
    const code = printedOn(box)
    if (!code?.text || code.attribute !== attribute) return ''
    const row = this.boxes.indexOf(box) * 7
    if (row < 0) return ''
    const pose = this.cargo.stepSnapshot().subarray(row, row + 7)
    const d = geometry.data(28)
    d.set([zone.cx, zone.cy, zone.cz, zone.hx, zone.hy, zone.hz, ...(zone.inv ?? [zone.cos, zone.sin, 0, 0]), ...pose,
      ...labelRow([box.hx, box.hy, box.hz], code)])
    if (!geometry.wasm.label_sight(code.face, zone.inv !== undefined)) return ''
    const seen = this.castBeam(vecAt(d), vecAt(d, 3), d[6]!)
    return !seen.hit || this.lastBeamHit.box === box ? code.text : ''
  }

  /** drop a part's beams and zones (it is rebuilt or deleted) */
  forget(partId: string): void {
    this.rev++
    this.beamsByPartId.delete(partId)
    this.zonesByPartId.delete(partId)
  }

  /** drop every sensor's geometry (the world is going) */
  clear(): void {
    this.rev++
    this.beamsByPartId.clear()
    this.zonesByPartId.clear()
  }
}
