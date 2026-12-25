// Cargo columns and load metadata shared by complete frames and worker publications.
import { capsOfKind, type BoxFrame, type CargoShapeRef } from '../core/frame'
import { PendingRows, PoseStream, type CargoChanges } from '../core/cargoChanges'
import type { CargoMarkValue } from '../core/parts/partPackage'
import { marksOf } from './worldTypes'
import type { LiveBox, UnitLoad } from './worldTypes'

/** The last published pose columns and the columns fixed at spawn. Ownership, marks and loads can change in place. */
export class FrameTemplate {
  rev = -1
  buffer: ArrayBufferLike = new ArrayBuffer(0)
  positions?: Float32Array
  quats?: Float32Array
  shapes?: (string | null)[]
  shapeRefs?: BoxFrame['shapeRefs']
  partIds: (string | null)[] = []
  readonly authored: LiveBox[] = []
  marks?: BoxFrame['marks']
  marksDirty = true
  private loads?: (string | null)[]
  private loadLayout = -1
  loadsDirty = true

  /** Loads can change without changing row order. Keep the last table immutable
   * for both synchronous readers and publications that still refer to it. */
  loadsFor(rev: number, boxes: readonly LiveBox[]) {
    if (rev !== this.loadLayout || this.loadsDirty) {
      this.loads = undefined
      for (let i = 0; i < boxes.length; i++) {
        const load = boxes[i]!.load
        if (load !== null) (this.loads ??= new Array<string | null>(boxes.length).fill(null))[i] = load
      }
      this.loadsDirty = false
      this.loadLayout = rev
    }
    return this.loads
  }

  readonly stream = new PoseStream()
  private readonly pending = new PendingRows()
  private observed = false
  private columns = 0

  /** A repeated read of the same snapshot contributes no additional rows. */
  observe(changes?: CargoChanges, columns = 3): void {
    this.observed = true
    if (changes) {
      this.columns |= columns
      this.pending.addSnapshot(changes)
    }
  }

  /** The native snapshot reports position (1) and rotation (2) differences.
   * Accumulate both across skipped publications. */
  get changedColumns(): number { return this.observed ? this.columns : 3 }

  moved(count: number, shared = false): Uint32Array | undefined {
    if (!this.observed) this.pending.add(undefined)
    this.observed = false
    this.columns = 0
    return this.pending.take(count, shared)
  }
}

function writeAppearance(out: ReturnType<typeof layoutViews>, i: number, box: LiveBox): void {
  out.caps[i] = box.caps
  out.ids[i] = box.id
  out.kinds[i] = box.kind
  out.colors[i * 3] = box.color[0]
  out.colors[i * 3 + 1] = box.color[1]
  out.colors[i * 3 + 2] = box.color[2]
  out.halfExtents[i * 3] = box.hx
  out.halfExtents[i * 3 + 1] = box.hy
  out.halfExtents[i * 3 + 2] = box.hz
}

/** Borrow pose columns only when a pose changed since the previous publication. */
export function buildFrame(
  template: FrameTemplate,
  rev: number,
  boxes: readonly LiveBox[],
  source: { motionColumns(): Pick<BoxFrame, 'positions' | 'quats'> },
  units: ReadonlySet<UnitLoad>,
  dressings: BoxFrame['dressings'],
  simTime: number,
  shapeRefs: ReadonlyMap<string, CargoShapeRef> = new Map(),
  shared = false,
  publication = false,
): BoxFrame {
  const count = boxes.length
  // The worker transfers these columns together. Keep the byte columns last for float alignment.
  const bytes = count * Float32Array.BYTES_PER_ELEMENT
  const rebuild = template.rev !== rev || shared !== !!template.positions
  const columns = rebuild ? 3 : template.changedColumns
  const rows = template.moved(count, shared)
  const moved = rebuild ? undefined : rows
  // The worker publishes immutable blocks. Readers can retain any frame across a pause,
  // replay or export. Never overwrite a block after handing it to another thread.
  if (rebuild) {
    template.buffer = shared ? new SharedArrayBuffer(7 * bytes + 2 * count) : new ArrayBuffer(14 * bytes + 2 * count)
    template.positions = template.quats = undefined
  }
  let buffer = template.buffer
  let positions: Float32Array, quats: Float32Array
  const native = columns ? source.motionColumns() : undefined
  if (shared) {
    positions = columns & 1 ? sharePoses(native!.positions, template.positions, moved, 3) : template.positions!
    quats = columns & 2 ? sharePoses(native!.quats, template.quats, moved, 4) : template.quats!
    template.positions = positions
    template.quats = quats
  } else {
    if (columns & 1) new Float32Array(buffer, bytes, count * 3).set(native!.positions)
    if (columns & 2) new Float32Array(buffer, 4 * bytes, count * 4).set(native!.quats)
    if (!rebuild) buffer = buffer.slice(0)
    positions = new Float32Array(buffer, bytes, count * 3)
    quats = new Float32Array(buffer, 4 * bytes, count * 4)
  }
  const { ids, halfExtents, colors, kinds, caps } = layoutViews(buffer, count, shared)
  if (rebuild) {
    template.authored.length = 0
    const layout = writeLayout({ ids, halfExtents, colors, kinds, caps }, boxes, shapeRefs, template.authored)
    template.partIds = layout.partIds
    template.shapes = layout.shapes
    template.shapeRefs = layout.shapeRefs
    if (!shared) template.buffer = buffer.slice(0)
    template.rev = rev
  }
  const loadTable = template.loadsFor(rev, boxes)
  const shapes = publication ? template.shapes : template.shapes?.slice()
  const partIds = publication ? template.partIds : template.partIds.slice()
  const loads = publication ? loadTable : loadTable?.slice()
  // Joins, splits and adoptions change rev. Mark writes can also change
  // the attributes of an entire unit without moving any of its pieces.
  let marks = template.marks
  if (!publication || rebuild || template.marksDirty) {
    let next: Record<string, Record<string, CargoMarkValue>> | undefined
    for (const box of template.authored) {
      const m = marksOf(box)
      if (m && Object.keys(m).length) (next ??= {})[box.partId!] = { ...m }
    }
    for (const u of units) if (u.partId && Object.keys(u.marks).length) (next ??= {})[u.partId] = { ...u.marks }
    marks = next
    template.marks = publication ? next : undefined
    template.marksDirty = !publication
  }
  const refs = template.shapeRefs
  const frame: BoxFrame = { count, ids, positions, quats, halfExtents, colors, kinds, caps, partIds, simTime, ...(dressings ? { dressings } : {}), ...(marks ? { marks } : {}), ...(shapes ? { shapes } : {}), ...(refs ? { shapeRefs: refs } : {}), ...(loads ? { loads } : {}) }
  template.stream.publish(frame, moved)
  return frame
}

/** The references are those of the boxes here. One made earlier for a box that has left is not among them. */
function writeLayout(views: ReturnType<typeof layoutViews>, boxes: readonly LiveBox[], refs: ReadonlyMap<string, CargoShapeRef>, authored?: LiveBox[]) {
  const partIds: (string | null)[] = []
  let shapes: (string | null)[] | undefined
  let shapeRefs: Record<string, CargoShapeRef> | undefined
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i]!
    partIds.push(box.partId ?? box.ownerId)
    if (box.partId) authored?.push(box)
    if (box.shapeKey !== undefined) {
      (shapes ??= new Array<string | null>(boxes.length).fill(null))[i] = box.shapeKey
      const ref = refs.get(box.shapeKey)
      if (ref) (shapeRefs ??= {})[box.shapeKey] = ref
    }
    writeAppearance(views, i, box)
  }
  return { partIds, shapes, shapeRefs }
}

export function cargoLayout(boxes: readonly LiveBox[], refs: ReadonlyMap<string, CargoShapeRef>) {
  const count = boxes.length
  const buffer = new ArrayBuffer(count * (7 * Float32Array.BYTES_PER_ELEMENT + 2))
  const views = layoutViews(buffer, count, true)
  return { count, ...views, ...writeLayout(views, boxes, refs) }
}

function layoutViews(buffer: ArrayBufferLike, count: number, separatePoses: boolean) {
  const bytes = count * Float32Array.BYTES_PER_ELEMENT
  const offset = separatePoses ? bytes : 8 * bytes
  return {
    ids: new Uint32Array(buffer, 0, count),
    halfExtents: new Float32Array(buffer, offset, count * 3),
    colors: new Float32Array(buffer, offset + 3 * bytes, count * 3),
    kinds: new Uint8Array(buffer, offset + 6 * bytes, count),
    caps: new Uint8Array(buffer, offset + 6 * bytes + count, count),
  }
}

function samePoses(next: Float32Array, previous: Float32Array, moved?: Uint32Array, stride = 1) {
  if (moved) {
    for (const row of moved) {
      const end = (row + 1) * stride
      for (let i = end - stride; i < end; i++) if (!Object.is(previous[i], next[i])) return false
    }
  } else {
    for (let i = 0; i < next.length; i++) if (!Object.is(previous[i], next[i])) return false
  }
  return true
}

function sharePoses(next: Float32Array, previous?: Float32Array, moved?: Uint32Array, stride?: number): Float32Array {
  if (previous?.length === next.length && samePoses(next, previous, moved, stride)) return previous
  const copy = new Float32Array(new SharedArrayBuffer(next.byteLength))
  copy.set(next)
  return copy
}

/** The solver's dense columns are borrowed until the next step. Keep WASM
 * memory private and publish immutable columns in the worker's wire format. */
export class ColumnFrames {
  private ids?: Uint32Array
  private layout?: ReturnType<typeof layoutViews> & Pick<BoxFrame, 'partIds' | 'shapes'>
  private positions?: Float32Array
  private quats?: Float32Array
  private stream = new PoseStream()
  private unchanged = new Uint32Array(0)

  snapshot(source: BoxFrame, shared: boolean): BoxFrame {
    const { count } = source
    const bytes = count * Float32Array.BYTES_PER_ELEMENT
    let layout = shared && this.ids === source.ids ? this.layout : undefined
    if (!layout) {
      const buffer = shared ? new SharedArrayBuffer(7 * bytes + 2 * count) : new ArrayBuffer(14 * bytes + 2 * count)
      layout = { ...layoutViews(buffer, count, shared), partIds: source.partIds.slice(), shapes: source.shapes?.slice() }
      layout.ids.set(source.ids)
      layout.kinds.set(source.kinds)
      layout.halfExtents.set(source.halfExtents)
      layout.colors.set(source.colors)
      for (let i = 0; i < count; i++) layout.caps[i] = source.caps?.[i] ?? capsOfKind(source.kinds[i]!)
    }
    const positions = shared ? sharePoses(source.positions, this.positions) : new Float32Array(layout.ids.buffer, bytes, 3 * count)
    const quats = shared ? sharePoses(source.quats, this.quats) : new Float32Array(layout.ids.buffer, 4 * bytes, 4 * count)
    if (!shared) {
      positions.set(source.positions)
      quats.set(source.quats)
    }
    const frame = { ...source, ...layout, positions, quats }
    const same = layout === this.layout && positions === this.positions && quats === this.quats
    this.stream.publish(frame, same ? this.unchanged : undefined)
    this.ids = shared ? source.ids : undefined
    this.layout = shared ? layout : undefined
    this.positions = shared ? positions : undefined
    this.quats = shared ? quats : undefined
    return frame
  }
}
