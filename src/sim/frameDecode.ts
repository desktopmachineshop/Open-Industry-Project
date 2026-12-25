import { lineDisplays } from './sinkReadout'
import type { BoxFrame, CargoShapeRef, FrameDressing } from '../core/frame'
import type { RigColumns } from '../core/cargoChanges'

/** The frame's records keyed by part id, each of which crosses only as far as it changed. */
export const FRAME_RECORDS = ['joints', 'subPoses', 'copySpeeds', 'lamps', 'squash', 'values', 'displays', 'tags', 'basePoses', 'conveyorSpeeds', 'conveyorMotion', 'beamHits', 'marks'] as const
export type FrameRecordField = (typeof FRAME_RECORDS)[number]
export type FrameRecords = Pick<BoxFrame, FrameRecordField>

/** Sparse updates are keyed. A dense bank reuses the previous key order.
 * A string encodes Boolean values, one '0' or '1' per slot. */
interface CellUpdate {
  set?: Record<string, unknown>
  values?: string | readonly unknown[]
}

export interface RecordPatch extends CellUpdate {
  drop?: readonly string[]
  cells?: Record<string, CellUpdate>
}

type Row<V> = Readonly<Record<string, V>>
type Packed = NonNullable<CellUpdate['values']>

function copyRow<V>(names: readonly string[], base: Row<V>, packed?: Packed): Record<string, V> {
  const next: Record<string, V> = Object.create(null)
  if (typeof packed === 'string') {
    for (let i = 0; i < names.length; i++) next[names[i]!] = (packed[i] === '1') as V
  } else if (packed) {
    for (let i = 0; i < names.length; i++) next[names[i]!] = packed[i] as V
  } else {
    for (const key of names) next[key] = base[key]!
  }
  return next
}

const DEFER_AT = 256
const MAX_EDITS = 64

// A frame can outlive the decoder's next update. Share the baseline and
// retain a bounded set of changes, never a chain of preceding frames.
class Column<V> {
  private expanded?: Row<V>

  constructor(
    readonly names: readonly string[],
    readonly base: Row<V>,
    readonly packed?: Packed,
    readonly edits?: Record<string, unknown>,
  ) {}

  copy(): Record<string, V> {
    const next = copyRow(this.names, this.base, this.packed)
    if (this.edits) Object.assign(next, this.edits)
    return next
  }

  get value(): Row<V> { return this.expanded ??= this.copy() }
}

type Sample<V> = Row<V> | Column<V> | undefined

/** Keep the ordinary record interface for consumers and structured clones.
 * The editor usually reads the watch arena without listing either PLC image. */
export function withProcessImage<T extends object, I, O>(
  frame: T, inputs: Sample<I>, outputs: Sample<O>,
): T & { inputs: Row<I>; outputs: Row<O> } {
  const i = inputs ?? {}
  const o = outputs ?? {}
  if (!(i instanceof Column) && !(o instanceof Column)) return { ...frame, inputs: i, outputs: o }
  return {
    ...frame,
    get inputs() { return i instanceof Column ? i.value : i },
    get outputs() { return o instanceof Column ? o.value : o },
  }
}

/** Receiving half of delta-encoded record columns: returns a new object whenever a record changes. */
export class RecordDecoder<V> {
  private names?: string[]
  private base?: Row<V>
  private pending?: Column<V>

  get value(): Row<V> | undefined { return this.pending?.value ?? this.base }

  accept(whole: Row<V> | undefined, patch: RecordPatch | undefined, kept: boolean): Row<V> | undefined {
    this.update(whole, patch, kept, false)
    return this.value
  }

  /** Validate every frame now. Defer expanding a wide process image until a reader asks. */
  capture(whole: Row<V> | undefined, patch: RecordPatch | undefined, kept: boolean): Sample<V> {
    this.update(whole, patch, kept, true)
    return this.pending ?? this.base
  }

  private update(whole: Row<V> | undefined, patch: RecordPatch | undefined, kept: boolean, defer: boolean): void {
    if (whole || (!patch && !kept)) {
      this.base = whole
      this.names = undefined
      this.pending = undefined
    } else if (patch) {
      // Reuse the key order until a signal is added or removed.
      const names = this.names ??= Object.keys(this.base ?? {})
      const wide = defer && names.length >= DEFER_AT
      if (patch.values !== undefined) {
        const values = patch.values
        if (!this.base || values.length !== names.length || patch.drop || patch.set) throw Error('Invalid signal column')
        if (typeof values === 'string' && /[^01]/.test(values)) throw Error('Invalid Boolean signal column')
        if (wide) this.pending = new Column(names, this.base, values)
        else {
          this.base = copyRow(names, this.base, values)
          this.pending = undefined
        }
        return
      }
      const changed = patch.set && Object.keys(patch.set)
      if (!patch.drop && changed) {
        if (sameIds(names, changed)) {
          this.base = patch.set as Row<V>
          this.pending = undefined
          return
        }
        const base = this.base
        if (wide && base && changed.length <= MAX_EDITS && changed.every(key => Object.hasOwn(base, key))) {
          const edits = Object.assign(Object.create(null), this.pending?.edits, patch.set)
          if (Object.keys(edits).length <= MAX_EDITS) {
            this.pending = new Column(names, base, this.pending?.packed, edits)
            return
          }
        }
      }
      const next = this.pending?.copy() ?? copyRow(names, this.base ?? {})
      for (const key of patch.drop ?? []) {
        delete next[key]
        this.names = undefined
      }
      if (changed) for (const key of changed) {
        if (!(key in next)) this.names = undefined
        next[key] = patch.set![key] as V
      }
      this.pending = undefined
      this.base = next
    }
  }
}

/** Keep poses from a pending live edit out of a newer machine layout. */
export function changesRigLayout(type: string) {
  return type === 'start' || type === 'update' || type === 'updatePatch' || type === 'reloadPackage'
}

export interface FrameWireFields extends Partial<FrameRecords> {
  rigs?: RigColumns
  /** If present, outlet display rows carry counts and cycles at this sample time. */
  outletTime?: number
  /** the records the client's copy of is still right ({@link FRAME_RECORDS}) */
  recordsKept?: readonly FrameRecordField[]
  /** the records that changed in part, as what to change in the client's copy */
  recordPatches?: Partial<Record<FrameRecordField, RecordPatch>>
  partIds?: readonly (string | null)[]
  partIdsKept?: true
  dressings?: readonly Readonly<FrameDressing>[]
  dressingsPatch?: { length: number; changed: [number, Readonly<FrameDressing>][] }
  shapes?: readonly (string | null)[]
  shapesKept?: true
  shapeRefs?: Record<string, CargoShapeRef>
  shapeRefsNew?: Record<string, CargoShapeRef>
  loads?: readonly (string | null)[]
  loadsKept?: true
  labels?: readonly (string | null)[]
  labelsKept?: true
}

// Keep per-part lookup and structured cloning on plain enumerable records.
// Only an actual read of a wide row builds its individual tag properties.
function tagRows(rows: Row<unknown>): Row<unknown> {
  const result: Record<string, unknown> = Object.create(null)
  let delayed = false
  for (const key of Object.keys(rows)) {
    const row = rows[key]
    if (row instanceof Column) {
      delayed = true
      Object.defineProperty(result, key, { enumerable: true, get: () => row.value })
    } else result[key] = row
  }
  return delayed ? result : rows
}

/** client side: holds the last copies; the array and its entries are shared by consecutive frames, so read-only */
export class FrameWireDecoder {
  partIds: readonly (string | null)[] = []
  dressings: readonly Readonly<FrameDressing>[] | undefined = undefined
  shapes: readonly (string | null)[] | undefined = undefined
  loads: readonly (string | null)[] | undefined = undefined
  labels: readonly (string | null)[] | undefined = undefined
  /** References for the current layout. Identity changes when the table updates. */
  shapeRefs: Readonly<Record<string, CargoShapeRef>> = {}
  /** the frame's records by part: each the last copy, a new object when it changed, absent when the frame has none */
  records: Partial<FrameRecords> = {}
  private readonly recordDecoders = new Map(FRAME_RECORDS.map((field) => [field, new RecordDecoder<unknown>()]))

  private readonly columns = new WeakMap<object, RecordDecoder<unknown>>()
  private wideTags = false

  /** The recorder and view need whole changed rows, including the unchanged cells. */
  private expand(patches: FrameWireFields['recordPatches']) {
    if (!patches?.tags?.cells) return patches
    const { cells, ...tags } = patches.tags
    const set: Record<string, unknown> = Object.assign(Object.create(null), tags.set)
    for (const [id, update] of Object.entries(cells)) {
      const previous = this.recordDecoders.get('tags')!.value?.[id]
      if (!previous || typeof previous !== 'object') throw Error('Missing signal baseline')
      let column = this.columns.get(previous)
      if (!column) {
        column = new RecordDecoder()
        column.accept(previous as Row<unknown>, undefined, false)
      }
      const row = column.capture(undefined, update, false)!
      if (row instanceof Column) this.wideTags = true
      this.columns.delete(previous)
      this.columns.set(row, column)
      set[id] = row
    }
    return { ...patches, tags: { ...tags, set } }
  }

  /** call on every frame message, including ones the caller then drops, or the copies fall a frame behind */
  accept(msg: FrameWireFields): FrameWireFields['recordPatches'] {
    const previous = this.recordDecoders.get('tags')!.value
    let patches = this.expand(msg.recordPatches)
    const records: Record<string, unknown> = {}
    for (const [field, decoder] of this.recordDecoders) {
      const value = decoder.accept(msg[field] as Readonly<Record<string, unknown>> | undefined, patches?.[field], msg.recordsKept?.includes(field) === true)
      if (value) records[field] = value
    }
    if (this.wideTags) {
      const raw = this.recordDecoders.get('tags')!.value
      const view = raw === previous ? this.records.tags : raw && tagRows(raw)
      this.wideTags = raw !== view
      if (view) records.tags = view
      const tags = patches?.tags
      if (tags?.set && this.wideTags) {
        patches = { ...patches, tags: { ...tags, set: tags.set === raw ? view : tagRows(tags.set) } }
      }
    }
    if (msg.outletTime !== undefined && records.displays) {
      records.displays = lineDisplays(records.displays as NonNullable<BoxFrame['displays']>, msg.outletTime)
    }
    this.records = records as Partial<FrameRecords>
    if (msg.partIds) this.partIds = msg.partIds
    // A complete layout drops sampled shapes when their last product leaves.
    if (msg.shapeRefs) this.shapeRefs = msg.shapeRefs
    else if (msg.shapeRefsNew) this.shapeRefs = { ...this.shapeRefs, ...msg.shapeRefsNew }
    if (msg.shapes) this.shapes = msg.shapes
    else if (!msg.shapesKept) this.shapes = undefined
    if (msg.loads) this.loads = msg.loads
    else if (!msg.loadsKept) this.loads = undefined
    if (msg.labels) this.labels = msg.labels
    else if (!msg.labelsKept) this.labels = undefined
    if (msg.dressings) this.dressings = msg.dressings
    else if (msg.dressingsPatch) {
      const { length, changed } = msg.dressingsPatch
      // A patch only follows a full send in the same world; copy so consumers holding last frame see immutable data.
      const next = (this.dressings ?? []).slice(0, length)
      for (const [i, d] of changed) next[i] = d
      this.dressings = next
    } else this.dressings = undefined
    return patches
  }
}

export function sameIds(a: readonly (string | null)[], b: readonly (string | null)[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
