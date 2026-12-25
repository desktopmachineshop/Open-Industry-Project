import type { BoxFrame, CargoShapeRef, FrameBeamHit, FrameDressing } from '../core/frame'
import type { BehaviorBus, PartFrameChanges } from './behaviorBus'
import { dressingDelta } from './cargoDressings'
import {
  FRAME_RECORDS,
  sameIds,
  type FrameRecordField,
  type FrameRecords,
  type FrameWireFields,
  type RecordPatch,
} from './frameDecode'
import { PartFrames } from './partFrames'
import { signalNames } from './signalNames'

export {
  changesRigLayout,
  FRAME_RECORDS,
  FrameWireDecoder,
  RecordDecoder,
  withProcessImage,
  type FrameRecordField,
  type FrameRecords,
  type FrameWireFields,
  type RecordPatch,
} from './frameDecode'

// Most active photo eyes change only distance. Keep the last scalar values
// without retaining a live color or serializing an entire record on each hit.
interface SingleRay {
  name: string
  hit: boolean
  distance: number
  r: number
  g: number
  b: number
}

// Joint commands compare at display precision. Tag changes retain signed
// zero, which can affect the PLC's next calculation or recorded memory.
type ScalarRow = Readonly<Record<string, number | boolean | string>>
interface RowSnapshot {
  keys: readonly string[]
  row: ScalarRow
}
type Snapshot = string | number | boolean | SingleRay | RowSnapshot

function rowSnapshot(row: ScalarRow, previous: RowSnapshot | undefined, tags: boolean): RowSnapshot {
  if (previous?.row === row) return previous
  const keys = (tags && signalNames(row)) || Object.keys(row)
  if (previous && keys.length === previous.keys.length) {
    let i = 0
    for (; i < keys.length; i++) {
      const k = keys[i]!
      if (previous.keys[i] !== k) break
      const a = row[k]!, b = previous.row[k]!
      if (tags ? !Object.is(a, b) : a !== b && (Number.isFinite(a) || Number.isFinite(b))) break
    }
    if (i === keys.length) return previous
  }
  return { keys, row: Object.isFrozen(row) ? row : { ...row } }
}

function singleRay(record: Record<string, FrameBeamHit>, previous: SingleRay | undefined): SingleRay | undefined {
  const names = Object.keys(record)
  if (names.length !== 1) return
  const name = names[0]!
  const ray = record[name]!
  if (ray.marks) return
  const { hit, distance, color } = ray
  const r = color[0], g = color[1], b = color[2]
  if (!Number.isFinite(distance) || !Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return
  if (typeof previous === 'object' && previous.name === name && previous.hit === hit && previous.distance === distance &&
      previous.r === r && previous.g === g && previous.b === b) return previous
  return { name, hit, distance, r, g, b }
}

/**
 * One record (a value per key) as it crosses: whole, as a patch on the copy the receiver holds, 'kept' when that
 * copy is still right, or 'none' when there is no record.
 *
 * Change is judged per entry by content, as the dressings are, since the world's records are live objects. A patch
 * is used only while the keys keep their order: a new key goes out with the whole record, so the receiver's copy
 * lists its keys as the sender's does. Scalar PLC values compare exactly.
 */
export class RecordEncoder {
  constructor(private readonly field?: FrameRecordField) {}

  private sent: Map<string, Snapshot> | null = null

  reset(): void {
    this.sent = null
  }

  encode<V>(record: Readonly<Record<string, V>> | undefined, changed?: ReadonlySet<string>): { whole: Readonly<Record<string, V>> } | { patch: RecordPatch } | 'kept' | 'none' {
    if (!record) {
      this.sent = null
      return 'none'
    }
    if (this.sent && changed?.size === 0) return 'kept'
    const keys = changed && this.sent && changed.size < this.sent.size ? changed : Object.keys(record)
    const full = Array.isArray(keys)
    let whole = this.sent === null || (full && this.sent.size < keys.length)
    const sent = this.sent ??= new Map<string, Snapshot>()
    let set: Record<string, unknown> | undefined
    let drop: string[] | undefined
    // Drives on the same ramp share a readout. Snapshot it once per run of
    // identical entries. Never reuse a snapshot across frame boundaries.
    let previous: unknown
    let previousJSON = ''
    for (const key of keys) {
      if (!full && !Object.hasOwn(record, key)) {
        if (sent.delete(key)) (drop ??= []).push(key)
        continue
      }
      const value = record[key]
      // PLC values are mostly numbers and booleans. Snapshot mutable records and non-finite numbers as JSON.
      const had = sent.get(key)
      let snapshot: Snapshot
      const ray = this.field === 'beamHits' ? singleRay(value as Record<string, FrameBeamHit>, had as SingleRay | undefined) : undefined
      if (ray) snapshot = ray
      else if (this.field === 'joints' || this.field === 'tags') {
        snapshot = rowSnapshot(value as ScalarRow, had as RowSnapshot | undefined, this.field === 'tags')
      } else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) snapshot = value
      else {
        if (value !== previous) {
          previous = value
          previousJSON = JSON.stringify(value) ?? ''
        }
        snapshot = previousJSON
      }
      if (Object.is(had, snapshot)) continue
      sent.set(key, snapshot)
      if (had === undefined) whole = true
      if (!whole) (set ??= {})[key] = value
    }
    if (full && sent.size > keys.length) {
      for (const key of sent.keys()) {
        if (Object.prototype.propertyIsEnumerable.call(record, key)) continue
        sent.delete(key)
        if (!whole) (drop ??= []).push(key)
      }
    }
    if (whole) return { whole: record }
    if (!set && !drop) return 'kept'
    return { patch: { ...(set ? { set } : {}), ...(drop ? { drop } : {}) } }
  }
}

/** worker side: one per worker, `reset()` whenever the world is rebuilt or dropped */
export class FrameWireEncoder {
  private sentPartIds: readonly (string | null)[] | null = null
  private dressingToken?: object
  private sentDressings: string[] | null = null // per-entry JSON of what the client holds; null = it holds none
  private sentShapes: readonly (string | null)[] | null = null
  private sentLoads: readonly (string | null)[] | null = null
  private sentShapeRefs = new Set<string>()
  private lastShapeRefs: Readonly<Record<string, CargoShapeRef>> | undefined
  private readonly records = new Map(FRAME_RECORDS.map((field) => [field, new RecordEncoder(field)]))
  private parts = new PartFrames()
  private lastMarks?: BoxFrame['marks']

  private fixed?: object

  /** Fixed layouts can report the exact immutable rows they replaced. A
   * new reader, or one that missed a publication, needs the complete image. */
  encodeFixed(frame: FrameRecords, changed: Partial<Record<FrameRecordField, Record<string, unknown>>>,
    from: object, to: object): FrameWireFields {
    const whole = this.fixed !== from
    this.fixed = to
    const out: FrameWireFields = {}
    if (whole) {
      for (const encoder of this.records.values()) encoder.reset()
      for (const field of FRAME_RECORDS) if (frame[field])
        (out as Record<string, unknown>)[field] = { ...frame[field] }
      return out
    }
    const kept: FrameRecordField[] = []
    for (const field of FRAME_RECORDS) {
      if (!frame[field]) continue
      const set = changed[field]
      if (set) (out.recordPatches ??= {})[field] = { set }
      else kept.push(field)
    }
    out.recordsKept = kept
    return out
  }

  /** The frame template replaces its marks snapshot on every cargo mark edit. */
  encodeParts(bus: BehaviorBus, marks: BoxFrame['marks'], snapshot = false): FrameWireFields {
    const changes = bus.drainFrameChanges()
    // Reattaching an existing id can change the order without changing any values.
    if (!changes) for (const encoder of this.records.values()) encoder.reset()
    const outputs = this.parts.update(bus, changes)
    const records = this.encodeRecords({ ...outputs, marks }, changes)
    if (snapshot) this.lastMarks = marks
    return records
  }

  /** a frame's records by part, each as far as it changed since the last frame */
  encodeRecords(frame: Partial<FrameRecords>, changes?: PartFrameChanges): FrameWireFields {
    this.fixed = undefined
    const marksKept = !!changes && !!frame.marks && frame.marks === this.lastMarks
    this.lastMarks = undefined
    const out: FrameWireFields = {}
    let kept: FrameRecordField[] | undefined
    let patches: Partial<Record<FrameRecordField, RecordPatch>> | undefined
    for (const [field, encoder] of this.records) {
      if (field === 'marks' && marksKept) {
        (kept ??= []).push(field)
        continue
      }
      // Marks belong to cargo and can change independently of any part call.
      const changed = field === 'marks' ? undefined : field === 'beamHits' ? changes?.beams
        : field === 'lamps' || field === 'squash' ? changes?.lamps
        : field === 'tags' ? changes?.tags
        : field === 'conveyorSpeeds' || field === 'conveyorMotion' ? changes?.speeds : changes?.commands
      const sent = encoder.encode(frame[field] as Readonly<Record<string, unknown>> | undefined, changed)
      if (sent === 'none') continue
      if (sent === 'kept') (kept ??= []).push(field)
      else if ('patch' in sent) (patches ??= {})[field] = sent.patch
      else {
        // The encoder edits its working tables in place between publications.
        ;(out as Record<string, unknown>)[field] = { ...sent.whole }
      }
    }
    if (kept) out.recordsKept = kept
    if (patches) out.recordPatches = patches
    return out
  }

  /** a new world's first frame must carry both in full */
  reset(): void {
    this.parts = new PartFrames()
    this.fixed = undefined
    this.lastMarks = undefined
    for (const encoder of this.records.values()) encoder.reset()
    this.sentPartIds = null
    this.sentDressings = null
    this.dressingToken = undefined
    this.sentShapes = null
    this.sentLoads = null
    this.sentShapeRefs = new Set()
    this.lastShapeRefs = undefined
  }

  encode(
    partIds: readonly (string | null)[],
    dressings: readonly Readonly<FrameDressing>[] | undefined,
    shapes?: readonly (string | null)[],
    shapeRefs?: Readonly<Record<string, CargoShapeRef>>,
    loads?: readonly (string | null)[],
  ): FrameWireFields {
    const idsKept = this.sentPartIds !== null && sameIds(this.sentPartIds, partIds)
    // A rebuilt layout can have the same values. Keep its new identity for subsequent frames.
    this.sentPartIds = partIds
    return { ...(idsKept ? { partIdsKept: true as const } : { partIds }), ...this.encodeDressings(dressings), ...this.encodeShapes(shapes, shapeRefs), ...this.encodeLoads(loads) }
  }

  private encodeShapes(shapes: readonly (string | null)[] | undefined, refs: Readonly<Record<string, CargoShapeRef>> | undefined): FrameWireFields {
    let out: FrameWireFields = {}
    if (refs && refs !== this.lastShapeRefs) {
      this.lastShapeRefs = refs
      const fresh = Object.entries(refs).filter(([key]) => !this.sentShapeRefs.has(key))
      for (const [key] of fresh) this.sentShapeRefs.add(key)
      if (fresh.length) out = { shapeRefsNew: Object.fromEntries(fresh) }
      // Each box with a code of its own brings a reference. Send the table whole once most of what the client holds is
      // for cargo that has gone, or it would grow for as long as the line runs.
      if (this.sentShapeRefs.size > 2 * (shapes?.length ?? 0) + 64) {
        this.sentShapeRefs = new Set(Object.keys(refs))
        out = { shapeRefs: refs }
      }
    }
    if (!shapes) {
      this.sentShapes = null // absent on the wire = no body has its own shape this frame
      return out
    }
    const kept = this.sentShapes !== null && sameIds(this.sentShapes, shapes)
    this.sentShapes = shapes
    return { ...out, ...(kept ? { shapesKept: true as const } : { shapes }) }
  }

  private encodeLoads(loads: readonly (string | null)[] | undefined): FrameWireFields {
    if (!loads) {
      this.sentLoads = null // absent on the wire = no body anchors a load this frame
      return {}
    }
    const kept = this.sentLoads !== null && sameIds(this.sentLoads, loads)
    this.sentLoads = loads
    return kept ? { loadsKept: true } : { loads }
  }

  private encodeDressings(dressings: readonly Readonly<FrameDressing>[] | undefined): FrameWireFields {
    if (!dressings) {
      this.dressingToken = undefined
      this.sentDressings = null // absent on the wire = the client drops its copy
      return {}
    }
    const delta = dressingDelta(dressings)
    const prev = this.sentDressings
    const rows = delta?.from === this.dressingToken ? delta?.rows : undefined
    if (delta && delta.token === this.dressingToken) return { dressingsPatch: { length: dressings.length, changed: [] } }
    this.dressingToken = delta?.token
    // Only a direct successor has known changes. Mutable inputs, skipped
    // snapshots and layout changes require a complete content comparison.
    const json = this.sentDressings = prev ?? []
    const changed: [number, Readonly<FrameDressing>][] = []
    const count = rows?.length ?? dressings.length
    for (let j = 0; j < count; j++) {
      const i = rows ? rows[j]! : j
      const d = dressings[i]!
      const value = JSON.stringify(d)
      if (json[i] !== value) {
        json[i] = value
        if (prev) changed.push([i, d])
      }
    }
    json.length = dressings.length
    if (!prev) return { dressings }
    if (changed.length === json.length && json.length > 0) return { dressings } // all of it moved: send it plainly
    return { dressingsPatch: { length: json.length, changed } }
  }
}
