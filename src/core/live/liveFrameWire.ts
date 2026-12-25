// The live-share wire format: a running sim's frames (BoxFrame, core/frame.ts) as compact binary messages, for viewers
// who draw a sharer's run without simulating it (docs/live-share.md).
//
// A worker frame is ~330 KB as JSON on the demo, but only 15-20 of its ~1,100 bodies move in a frame, so a message
// carries what changed since the last one: bodies added, changed or gone, the poses that moved, and the per-part
// records whose value changed. Measured on the demo with the line running, that is ~1 KB a frame. The body-to-part
// list the worker resends whole on every spawn (sim/frameWire.ts) travels here as one record per body, because
// resent whole it was ~170 KB.
//
// Poses are quantised: position to 0.1 mm, rotation as the smallest three quaternion components in 16 bits. A body
// is sent when its quantised pose moved past a small threshold, so a resting body costs nothing. The sharer's PLC
// variables (its watch table, what annotations and the Watch panel read) travel the same way, as changes. The encoder keeps
// a mirror of what a decoder holds, and `snapshot()` writes that mirror whole, so a viewer joining late applies the
// latest snapshot and then every delta after it. Deltas carry a sequence number and a decoder refuses a gap.

import { shellBounds } from '../cargoSnapshot'
import type { BoxFrame, CargoDeformation, CargoShapeRef, FrameDressing } from '../frame'
import { PARCEL_VERTICES } from '../parcelMesh'
import { replayJsonView } from '../replayState'
import { forEachWatchValue, watchHas, watchKeyCount } from '../watchTable'
import { initialPose, PoseBatch, readPoses } from './poseCodec'

const VERSION = 1
export const LIVE_DELTA = 1
export const LIVE_SNAPSHOT = 2

/** metres per position unit */
const POS_UNIT = 1e-4

// Leaf fields hold one value per part. Rounding small pose changes limits live traffic.
const NESTED_FIELDS = ['joints', 'subPoses', 'copySpeeds', 'lamps', 'squash', 'values', 'displays', 'tags', 'beamHits', 'marks'] as const
const LEAF_FIELDS = ['basePoses', 'conveyorSpeeds', 'conveyorMotion'] as const
type RecordField = (typeof NESTED_FIELDS)[number] | (typeof LEAF_FIELDS)[number]

interface BodyMeta {
  halfExtents: [number, number, number]
  color: [number, number, number]
  kind: number
  caps: number | null
  partId: string | null
  shape: string | null
}

interface BodyState extends BodyMeta {
  /** quantised position, POS_UNIT */
  pos: Int32Array
  quat: Float32Array
}

interface EncodedBody extends BodyMeta {
  id: number
  seen: number
  packed: Int32Array
}

// Keep numbers directly. A moving robot changes several axes every packet.
// JSON text gives compound values a stable comparison and owns a copy of them.
type StoredValue = number | string
type RecordMirror = Map<RecordField, Map<string, StoredValue | Map<string, StoredValue>>>

function storeValue(value: unknown, scale: number): StoredValue {
  const v = scale ? round(value, scale) : value
  return typeof v === 'number' && Number.isFinite(v) ? v : JSON.stringify(v)
}

function readValue(value: StoredValue): unknown {
  return typeof value === 'number' ? value : JSON.parse(value)
}

/** no program attached: one object, so two frames without one compare the same */
const NO_WATCH: Readonly<Record<string, LiveWatchValue>> = Object.freeze({})

/** a PLC variable's value as the watch table holds it */
export type LiveWatchValue = number | boolean | string

/** the JSON tail of a message: record changes, dressings, shape refs, PLC variable changes (null = gone) */
interface Tail {
  r?: Record<string, Record<string, unknown>>
  w?: Record<string, LiveWatchValue | null>
  d?: { full: readonly FrameDressing[] } | { length: number; changed: [number, FrameDressing][] } | null
  s?: Record<string, CargoShapeRef | null>
  /** The code printed on each box, by body id, where it changed (null = none now). */
  l?: Record<string, string | null>
  /** Number of parcel meshes after the JSON. Zero clears them, omission retains them. */
  m?: number
}

type Meshes = Map<number, CargoDeformation>
const COORDINATES = 3 * PARCEL_VERTICES

/** A pose can stay still while vertices move. Keep a private copy for late snapshots. */
function meshUpdate(rows: BoxFrame['deformations'], previous: Meshes | undefined, bodies: Map<number, EncodedBody>): Meshes | undefined {
  if (!rows?.length) return undefined
  const next: Meshes = new Map()
  let changed = rows.length !== previous?.size
  for (const { id, positions } of rows) {
    if (next.has(id) || !bodies.has(id) || positions.length !== COORDINATES) throw Error('live frame: invalid parcel mesh')
    const old = previous?.get(id)
    let same = true
    for (let k = 0; k < COORDINATES; k++) {
      const v = positions[k]!
      if (!Number.isFinite(v)) throw Error('live frame: invalid vertex')
      if (old && old.positions[k] !== v) same = false
    }
    if (old && same) next.set(id, old)
    else {
      next.set(id, { id, positions: positions.slice() })
      changed = true
    }
  }
  return changed ? next : previous
}

// Old readers finish after the string. Only a changed mesh needs a new vertex block.
function writeTail(w: Writer, tail: Tail, meshes?: Meshes, previous?: Meshes) {
  if (meshes !== previous) tail.m = meshes?.size ?? 0
  if (Object.keys(tail).length) {
    const bytes = replayJsonView(tail)
    w.varint(bytes.length)
    w.raw(bytes)
  } else w.varint(0)
  if (meshes && meshes !== previous) for (const [id, mesh] of meshes) {
    w.varint(id)
    const fresh = previous?.get(id) !== mesh
    w.u8(fresh ? 1 : 0)
    if (fresh) for (const v of mesh.positions) w.f32(v)
  }
}

function readMeshes(r: Reader, count: number, previous: Meshes | undefined, bodies: Map<number, BodyState>): Meshes | undefined {
  if (!Number.isInteger(count) || count < 0 || count > bodies.size) throw Error('live frame: invalid mesh count')
  if (!count) return undefined
  const next: Meshes = new Map()
  for (let i = 0; i < count; i++) {
    const id = r.varint()
    const fresh = r.u8()
    if (id > 0xffffffff || !bodies.has(id) || next.has(id) || fresh > 1) throw Error('live frame: invalid parcel mesh')
    if (!fresh) {
      const old = previous?.get(id)
      if (!old) throw Error('live frame: missing parcel mesh')
      next.set(id, old)
    } else {
      const positions = new Float32Array(COORDINATES)
      for (let k = 0; k < positions.length; k++) {
        const v = r.f32()
        if (!Number.isFinite(v)) throw Error('live frame: invalid vertex')
        positions[k] = v
      }
      next.set(id, { id, positions })
    }
  }
  return next
}

export class LiveFrameEncoder {
  private seq = 0
  private simTime = 0
  private readonly bodies = new Map<number, EncodedBody>()
  private meshes?: Meshes
  private readonly records: RecordMirror = new Map()
  private dressings: string[] | null = null
  private dressingObjs: FrameDressing[] = []
  private readonly shapeRefs = new Map<string, CargoShapeRef>()
  private labels = new Map<number, string>()
  /** the column the last diff was taken against: a new layout brings a new one */
  private labelsOf: BoxFrame['labels']
  private readonly watch = new Map<string, LiveWatchValue>()
  /** the table the last diff was taken against */
  private watchOf: object | null = null

  // A small angle error moves every downstream link. Keep roughly float32
  // angular precision on replay without increasing the live stream size.
  private readonly poseScale: number

  constructor(destination: 'live' | 'recording' = 'live') {
    this.poseScale = destination === 'recording' ? 1e7 : 1e4
  }

  private scale(field: RecordField): number {
    if (field === 'joints' || field === 'basePoses' || field === 'subPoses') return this.poseScale
    // The conveyor speed is integrated from the last change. Rounding it
    // accumulates error for the rest of the command.
    return field === 'copySpeeds' || field === 'beamHits' ? 1e4 : 0
  }

  /** the sequence number of the last message encode() returned */
  get lastSeq(): number {
    return this.seq
  }

  /** A delta from the previous frame and PLC variables. Supply poseRows only for an unchanged
   *  cargo layout and metadata, in row order, including all movement since the last encode.
   * A recording worker patch omits unchanged fields and includes removals as explicit undefined. */
  encode(f: BoxFrame, watch: Readonly<Record<string, LiveWatchValue>> | null = null, poseRows?: Uint32Array, patch?: Partial<BoxFrame>): Uint8Array {
    this.seq++
    this.simTime = f.simTime
    const w = new Writer()
    w.u8(VERSION)
    w.u8(LIVE_DELTA)
    w.varint(this.seq)
    w.f64(f.simTime)

    const metaChanged: EncodedBody[] = []
    const count = poseRows?.length ?? f.count
    const poses = new PoseBatch(count)
    for (let j = 0; j < count; j++) {
      const i = poseRows ? poseRows[j]! : j
      const id = f.ids[i]!
      let b = this.bodies.get(id)
      if (!b) {
        b = { ...metaOf(f, i), id, seen: this.seq, packed: initialPose() }
        this.bodies.set(id, b)
        metaChanged.push(b)
      } else {
        b.seen = this.seq
        if (!sameMeta(b, f, i)) {
          Object.assign(b, metaOf(f, i))
          metaChanged.push(b)
        }
      }
      poses.push(b, f, i)
    }
    // Marking the mirror during the pose pass avoids building a set of all ids every frame.
    const gone: number[] = []
    // Pose-only updates retain every body. A full frame marks every survivor again.
    if (!poseRows) for (const b of this.bodies.values()) if (b.seen !== this.seq) gone.push(b.id)
    w.varint(gone.length)
    for (const id of gone) {
      this.bodies.delete(id)
      w.varint(id)
    }
    w.varint(metaChanged.length)
    for (const b of metaChanged) writeMeta(w, b.id, b)
    poses.write(w, this.bodies, false)

    const tail: Tail = {}
    // Initialize every mirror on the first frame to keep snapshot field order stable.
    const fields = this.seq === 1 ? undefined : patch
    const r = this.diffRecords(f, fields)
    if (r) tail.r = r
    const d = !fields || Object.hasOwn(fields, 'dressings') ? this.diffDressings(f.dressings) : undefined
    if (d !== undefined) tail.d = d
    const s = this.newShapeRefs(metaChanged, f)
    if (s) tail.s = s
    const l = !fields || Object.hasOwn(fields, 'labels') ? this.diffLabels(f) : null
    if (l) tail.l = l
    const wd = this.diffWatch(watch)
    if (wd) tail.w = wd
    const previous = this.meshes
    if (!fields || Object.hasOwn(fields, 'deformations')) this.meshes = meshUpdate(f.deformations, previous, this.bodies)
    writeTail(w, tail, this.meshes, previous)
    return w.bytes()
  }

  /** Everything a decoder holds after the last encode(), for a viewer starting from nothing. */
  snapshot(): Uint8Array {
    const w = new Writer()
    w.u8(VERSION)
    w.u8(LIVE_SNAPSHOT)
    w.varint(this.seq)
    w.f64(this.simTime)
    w.varint(0)
    w.varint(this.bodies.size)
    const poses = new PoseBatch(this.bodies.size)
    for (const [id, b] of this.bodies) {
      writeMeta(w, id, b)
      poses.push(b)
    }
    poses.write(w, this.bodies, true)
    const r: Record<string, Record<string, unknown>> = {}
    for (const [field, parts] of this.records) {
      const out: Record<string, unknown> = {}
      for (const [pid, v] of parts) {
        out[pid] = v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [k, readValue(x)])) : readValue(v)
      }
      r[field] = out
    }
    const tail: Tail = { r }
    if (this.dressings !== null) tail.d = { full: this.dressingObjs }
    if (this.shapeRefs.size) tail.s = Object.fromEntries(this.shapeRefs)
    if (this.labels.size) tail.l = Object.fromEntries(this.labels)
    if (this.watch.size) tail.w = Object.fromEntries(this.watch)
    writeTail(w, tail, this.meshes)
    return w.bytes()
  }

  private diffRecords(f: BoxFrame, fields?: Partial<BoxFrame>): Tail['r'] | null {
    let out: Record<string, Record<string, unknown>> | null = null
    const put = (field: string, pid: string, v: unknown): void => {
      ;((out ??= {})[field] ??= {})[pid] = v
    }
    for (const field of LEAF_FIELDS) {
      if (fields && !Object.hasOwn(fields, field)) continue
      const scale = this.scale(field)
      const now = (f[field] ?? {}) as Record<string, unknown>
      let mirror = this.records.get(field)
      if (!mirror) this.records.set(field, (mirror = new Map()))
      for (const [pid, v] of Object.entries(now)) {
        const value = storeValue(v, scale)
        if (Object.is(mirror.get(pid), value)) continue
        mirror.set(pid, value)
        put(field, pid, readValue(value))
      }
      for (const pid of [...mirror.keys()]) {
        if (pid in now) continue
        mirror.delete(pid)
        put(field, pid, null)
      }
    }
    for (const field of NESTED_FIELDS) {
      if (fields && !Object.hasOwn(fields, field)) continue
      const scale = this.scale(field)
      const now = (f[field] ?? {}) as Record<string, Record<string, unknown>>
      let mirror = this.records.get(field)
      if (!mirror) this.records.set(field, (mirror = new Map()))
      for (const [pid, rec] of Object.entries(now)) {
        let m = mirror.get(pid) as Map<string, StoredValue> | undefined
        let change: Record<string, unknown> | null = null
        if (!m) {
          mirror.set(pid, (m = new Map()))
          change = {}
        }
        for (const [name, v] of Object.entries(rec)) {
          const value = storeValue(v, scale)
          if (Object.is(m.get(name), value)) continue
          m.set(name, value)
          ;(change ??= {})[name] = readValue(value)
        }
        for (const name of [...m.keys()]) {
          if (name in rec) continue
          m.delete(name)
          ;(change ??= {})[name] = null
        }
        if (change) put(field, pid, change)
      }
      for (const pid of [...mirror.keys()]) {
        if (pid in now) continue
        mirror.delete(pid)
        put(field, pid, null)
      }
    }
    return out
  }

  /** undefined = unchanged; null = gone */
  private diffDressings(dressings: readonly Readonly<FrameDressing>[] | undefined): Tail['d'] | undefined {
    if (!dressings) {
      if (this.dressings === null) return undefined
      this.dressings = null
      this.dressingObjs = []
      return null
    }
    const json = dressings.map((d) => JSON.stringify(d))
    const prev = this.dressings
    this.dressings = json
    this.dressingObjs = json.map((t) => JSON.parse(t) as FrameDressing)
    if (prev === null) return { full: this.dressingObjs }
    const changed: [number, FrameDressing][] = []
    for (let i = 0; i < json.length; i++) if (json[i] !== prev[i]) changed.push([i, this.dressingObjs[i]!])
    if (!changed.length && json.length === prev.length) return undefined
    return { length: json.length, changed }
  }

  private diffWatch(watch: Readonly<Record<string, LiveWatchValue>> | null): Record<string, LiveWatchValue | null> | null {
    let out: Record<string, LiveWatchValue | null> | null = null
    const now = watch ?? NO_WATCH
    // the table is replaced when new values arrive, a few times a second: the same one again holds nothing new
    if (now === this.watchOf) return null
    this.watchOf = now
    forEachWatchValue(now, (k, v) => {
      if (Object.is(this.watch.get(k), v)) return
      this.watch.set(k, v)
      ;(out ??= {})[k] = v
    })
    // a key that went: only another program's table has other keys
    if (this.watch.size !== watchKeyCount(now)) {
      for (const k of [...this.watch.keys()]) {
        if (watchHas(now, k)) continue
        this.watch.delete(k)
        ;(out ??= {})[k] = null
      }
    }
    return out
  }

  private diffLabels(f: BoxFrame): Record<string, string | null> | null {
    if (f.labels === this.labelsOf) return null
    this.labelsOf = f.labels
    let changed: Record<string, string | null> | null = null
    const next = new Map<number, string>()
    for (let i = 0; i < f.count; i++) {
      const label = f.labels?.[i] ?? null
      if (label !== null) next.set(f.ids[i]!, label)
      if ((this.labels.get(f.ids[i]!) ?? null) !== label) (changed ??= {})[f.ids[i]!] = label
    }
    this.labels = next
    return changed
  }

  /** Reads the frame's references only when a body has one that is not known yet. */
  private newShapeRefs(bodies: readonly EncodedBody[], frame: Pick<BoxFrame, 'shapeRefs'>): Tail['s'] | null {
    let out: NonNullable<Tail['s']> | null = null
    for (const { shape } of bodies) {
      const ref = shape === null || this.shapeRefs.has(shape) ? undefined : frame.shapeRefs?.[shape]
      if (!ref) continue
      this.shapeRefs.set(shape!, ref)
      ;(out ??= {})[shape!] = ref
    }
    // Each box with a code of its own brings a reference. Drop those of cargo that has gone once they are most of the
    // table, or it would grow for as long as the line runs.
    if (out && this.shapeRefs.size > 2 * this.bodies.size + 64) {
      const live = new Set(Array.from(this.bodies.values(), b => b.shape))
      for (const key of this.shapeRefs.keys()) {
        if (live.has(key)) continue
        this.shapeRefs.delete(key)
        out[key] = null
      }
    }
    return out
  }
}

/** What applying a message did: applied, or refused because it does not follow what this decoder holds. */
export type LiveApply = 'applied' | 'gap'

export class LiveFrameDecoder {
  // a new decoder holds what a stream holds before its first message, so it takes delta 1 as a snapshot at 0 would
  private seq = 0
  private simTime = 0
  private readonly bodies = new Map<number, BodyState>()
  private meshes?: Meshes
  private records: Record<string, Record<string, unknown>> = {}
  private dressings: FrameDressing[] | undefined
  private shapeRefs: Record<string, CargoShapeRef> = {}
  private readonly labels = new Map<number, string>()
  private watchVars: Record<string, LiveWatchValue> = {}
  private cached: BoxFrame | null = null

  get lastSeq(): number {
    return this.seq
  }

  apply(msg: Uint8Array): LiveApply {
    const r = new Reader(msg)
    if (r.u8() !== VERSION) throw new Error('live frame: unknown version')
    const type = r.u8()
    const seq = r.varint()
    if (type === LIVE_SNAPSHOT) {
      this.bodies.clear()
      this.meshes = undefined
      this.records = {}
      this.dressings = undefined
      this.shapeRefs = {}
      this.labels.clear()
      this.watchVars = {}
    } else if (type !== LIVE_DELTA) throw new Error(`live frame: unknown message type ${type}`)
    else if (seq !== this.seq + 1) return 'gap'
    this.seq = seq
    this.simTime = r.f64()

    for (let n = r.varint(); n > 0; n--) {
      const id = r.varint()
      this.bodies.delete(id)
      this.labels.delete(id)
      this.meshes?.delete(id)
    }
    if (this.meshes?.size === 0) this.meshes = undefined
    for (let n = r.varint(); n > 0; n--) {
      const id = r.varint()
      const meta = readMeta(r)
      const b = this.bodies.get(id)
      if (b) Object.assign(b, meta)
      else this.bodies.set(id, { ...meta, pos: new Int32Array(3), quat: Float32Array.of(1, 0, 0, 0) })
    }
    r.poses(this.bodies)
    const text = r.str()
    if (text) {
      const tail = JSON.parse(text) as Tail
      if (tail.m !== undefined) this.meshes = readMeshes(r, tail.m, this.meshes, this.bodies)
      if (tail.r) this.applyRecords(tail.r)
      if (tail.d === null) this.dressings = undefined
      else if (tail.d && 'full' in tail.d) this.dressings = tail.d.full.slice()
      else if (tail.d) {
        const next = (this.dressings ?? []).slice(0, tail.d.length)
        for (const [i, d] of tail.d.changed) next[i] = d
        this.dressings = next
      }
      if (tail.s) {
        const next = { ...this.shapeRefs }
        for (const [key, ref] of Object.entries(tail.s)) {
          if (ref) next[key] = ref
          else delete next[key]
        }
        this.shapeRefs = next
      }
      for (const [id, label] of Object.entries(tail.l ?? {})) {
        if (label === null) this.labels.delete(Number(id))
        else this.labels.set(Number(id), label)
      }
      if (tail.w) {
        const next = { ...this.watchVars }
        for (const [k, v] of Object.entries(tail.w)) {
          if (v === null) delete next[k]
          else next[k] = v
        }
        this.watchVars = next
      }
    }
    r.finish()
    this.cached = null
    return 'applied'
  }

  private applyRecords(diff: Record<string, Record<string, unknown>>): void {
    const leaf = new Set<string>(LEAF_FIELDS)
    for (const [field, parts] of Object.entries(diff)) {
      const cur = (this.records[field] = { ...(this.records[field] ?? {}) })
      for (const [pid, v] of Object.entries(parts)) {
        if (v === null) delete cur[pid]
        else if (leaf.has(field)) cur[pid] = v
        else {
          const rec = { ...((cur[pid] as Record<string, unknown> | undefined) ?? {}) }
          for (const [name, x] of Object.entries(v as Record<string, unknown>)) {
            if (x === null) delete rec[name]
            else rec[name] = x
          }
          cur[pid] = rec
        }
      }
    }
  }

  /** The sharer's PLC variables as last sent; a new object when one changed, so a reader can compare by identity. */
  watch(): Readonly<Record<string, LiveWatchValue>> {
    return this.watchVars
  }

  tag(part: string, name: string): unknown {
    const tags = this.records.tags?.[part] as Record<string, unknown> | undefined
    return tags && Object.hasOwn(tags, name) ? tags[name] : undefined
  }

  /** One historical position without rebuilding a whole frame for each trajectory point. */
  position(id: number): [number, number, number] | null {
    const p = this.bodies.get(id)?.pos
    return p ? [p[0]! * POS_UNIT, p[1]! * POS_UNIT, p[2]! * POS_UNIT] : null
  }

  /** Single-cargo recording queries can skip reconstructing the other bodies. */
  shellBounds(id: number) {
    const mesh = this.meshes?.get(id)
    return mesh && shellBounds(mesh)
  }

  /** The frame as the worker would have posted it, from what this decoder holds. The same object until the next apply. */
  frame(): BoxFrame {
    if (this.cached) return this.cached
    const n = this.bodies.size
    const ids = new Uint32Array(n)
    const positions = new Float32Array(n * 3)
    const quats = new Float32Array(n * 4)
    const halfExtents = new Float32Array(n * 3)
    const colors = new Float32Array(n * 3)
    const kinds = new Uint8Array(n)
    const caps = new Uint8Array(n)
    const partIds: (string | null)[] = Array(n).fill(null)
    const shapes: (string | null)[] = Array(n).fill(null)
    let anyCaps = false
    let anyShape = false
    let i = 0
    for (const [id, b] of this.bodies) {
      ids[i] = id
      for (let k = 0; k < 3; k++) {
        positions[i * 3 + k] = b.pos[k]! * POS_UNIT
        halfExtents[i * 3 + k] = b.halfExtents[k]!
        colors[i * 3 + k] = b.color[k]!
      }
      quats.set(b.quat, i * 4)
      kinds[i] = b.kind
      if (b.caps !== null) {
        caps[i] = b.caps
        anyCaps = true
      }
      partIds[i] = b.partId
      shapes[i] = b.shape
      if (b.shape !== null) anyShape = true
      i++
    }
    const frame: BoxFrame = { count: n, ids, positions, quats, halfExtents, colors, kinds, partIds, simTime: this.simTime }
    if (anyCaps) frame.caps = caps
    if (anyShape) {
      frame.shapes = shapes
      frame.shapeRefs = this.shapeRefs
    }
    if (this.labels.size) frame.labels = Array.from(ids, (id) => this.labels.get(id) ?? null)
    for (const field of [...NESTED_FIELDS, ...LEAF_FIELDS]) {
      const rec = this.records[field]
      if (rec && Object.keys(rec).length) (frame as unknown as Record<string, unknown>)[field] = rec
    }
    if (this.dressings) frame.dressings = this.dressings
    if (this.meshes) frame.deformations = Array.from(this.meshes.values())
    this.cached = frame
    return frame
  }
}

function metaOf(f: BoxFrame, i: number): BodyMeta {
  return {
    halfExtents: [f.halfExtents[i * 3]!, f.halfExtents[i * 3 + 1]!, f.halfExtents[i * 3 + 2]!],
    color: [f.colors[i * 3]!, f.colors[i * 3 + 1]!, f.colors[i * 3 + 2]!],
    kind: f.kinds[i]!,
    caps: f.caps ? f.caps[i]! : null,
    partId: f.partIds[i] ?? null,
    shape: f.shapes?.[i] ?? null,
  }
}

function sameMeta(a: BodyMeta, f: BoxFrame, i: number): boolean {
  const k = i * 3
  return (
    a.kind === f.kinds[i] &&
    a.caps === (f.caps ? f.caps[i] : null) &&
    a.partId === (f.partIds[i] ?? null) &&
    a.shape === (f.shapes?.[i] ?? null) &&
    a.halfExtents[0] === f.halfExtents[k] &&
    a.halfExtents[1] === f.halfExtents[k + 1] &&
    a.halfExtents[2] === f.halfExtents[k + 2] &&
    a.color[0] === f.colors[k] &&
    a.color[1] === f.colors[k + 1] &&
    a.color[2] === f.colors[k + 2]
  )
}

function writeMeta(w: Writer, id: number, b: BodyMeta): void {
  w.varint(id)
  for (const v of b.halfExtents) w.f32(v)
  for (const v of b.color) w.f32(v)
  w.u8(b.kind)
  w.u8(b.caps === null ? 0 : 1)
  if (b.caps !== null) w.u8(b.caps)
  w.nstr(b.partId)
  w.nstr(b.shape)
}

function readMeta(r: Reader): BodyMeta {
  const halfExtents: [number, number, number] = [r.f32(), r.f32(), r.f32()]
  const color: [number, number, number] = [r.f32(), r.f32(), r.f32()]
  const kind = r.u8()
  const caps = r.u8() ? r.u8() : null
  return { halfExtents, color, kind, caps, partId: r.nstr(), shape: r.nstr() }
}

function round(v: unknown, scale: number): unknown {
  if (typeof v === 'number') return Math.round(v * scale) / scale
  if (Array.isArray(v)) return v.map(x => round(x, scale))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, round(x, scale)]))
  return v
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

class Writer {
  private buf = new Uint8Array(1024)
  private view = new DataView(this.buf.buffer)
  private n = 0

  private room(k: number): void {
    if (this.n + k <= this.buf.length) return
    let size = this.buf.length * 2
    while (size < this.n + k) size *= 2
    const next = new Uint8Array(size)
    next.set(this.buf.subarray(0, this.n))
    this.buf = next
    this.view = new DataView(next.buffer)
  }

  u8(v: number): void {
    this.room(1)
    this.buf[this.n++] = v
  }

  raw(data: Uint8Array): void {
    this.room(data.length)
    this.buf.set(data, this.n)
    this.n += data.length
  }

  f32(v: number): void {
    this.room(4)
    this.view.setFloat32(this.n, v, true)
    this.n += 4
  }

  f64(v: number): void {
    this.room(8)
    this.view.setFloat64(this.n, v, true)
    this.n += 8
  }

  varint(v: number): void {
    this.room(8)
    while (v >= 0x80) {
      this.buf[this.n++] = (v % 0x80) | 0x80
      v = Math.floor(v / 0x80)
    }
    this.buf[this.n++] = v
  }

  /** a string or null: length + 1, 0 = null */
  nstr(s: string | null): void {
    if (s === null) return this.varint(0)
    const b = utf8Encoder.encode(s)
    this.varint(b.length + 1)
    this.raw(b)
  }

  bytes(): Uint8Array {
    return this.buf.slice(0, this.n)
  }
}

class Reader {
  private readonly view: DataView
  private n = 0

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  private need(k: number): void {
    if (this.n + k > this.buf.length) throw new Error('live frame: message ends early')
  }

  finish(): void {
    if (this.n !== this.buf.length) throw Error('live frame: unexpected trailing data')
  }

  u8(): number {
    this.need(1)
    return this.buf[this.n++]!
  }

  poses(bodies: Map<number, BodyState>): void {
    const count = this.varint()
    this.n += readPoses(this.buf, this.n, count, bodies)
  }

  f32(): number {
    this.need(4)
    const v = this.view.getFloat32(this.n, true)
    this.n += 4
    return v
  }

  f64(): number {
    this.need(8)
    const v = this.view.getFloat64(this.n, true)
    this.n += 8
    return v
  }

  varint(): number {
    let v = 0
    let scale = 1
    for (;;) {
      const b = this.u8()
      v += (b & 0x7f) * scale
      if (b < 0x80) return v
      scale *= 0x80
      if (scale > 2 ** 49) throw new Error('live frame: varint too long')
    }
  }

  private bytesOf(len: number): string {
    this.need(len)
    const s = utf8Decoder.decode(this.buf.subarray(this.n, this.n + len))
    this.n += len
    return s
  }

  str(): string {
    return this.bytesOf(this.varint())
  }

  nstr(): string | null {
    const len = this.varint()
    return len === 0 ? null : this.bytesOf(len - 1)
  }
}
