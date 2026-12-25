import { type NativeBeams, type NativeLinks, nativeLiveOf, nativePublicationOf } from '../../core/cargoChanges'
import type { BoxFrame } from '../../core/frame'
import type { PictureTicket } from '../api'
import type { MachineLink } from '../scene/bodyPoses'
import type { SheetTile } from '../scene/assets'
import type { Rect } from '../scene/projection'
import { rowOf, type ScenePort, type SceneTable } from '../scene/table'
import { compactAttachments } from './nativeAttachments'

export interface NativeMouse3dDevice {
  readonly id: number
  readonly vendorId: number
  readonly productId: number
  readonly name: string
}

export type NativeMouse3dEvent =
  | ({ readonly kind: 'connect' } & NativeMouse3dDevice)
  | { readonly kind: 'disconnect'; readonly id: number }
  | { readonly kind: 'report'; readonly id: number; readonly reportId: number; readonly data: Uint8Array }

interface NativeHost {
  token: string
  bench?: boolean
  /** the graphics API the host draws with, for the stats overlay */
  graphics?: string
  /** The native window updates this when it changes monitors. */
  refreshMs?: number
  /** Answers within the call, with the reply or with what went wrong. */
  query?: (sequence: number, buffer: ArrayBuffer, offset: number, length: number) => ArrayBuffer | string
  /** Sends a small binary command batch over CEF IPC without touching HTTP. */
  submit?: (sequence: number, buffer: ArrayBuffer, offset: number, length: number) => Promise<ArrayBuffer>
  /** Native OS Raw Input 3D mouse stream on supported desktop platforms. */
  mouse3d?: {
    devices(): NativeMouse3dDevice[]
    subscribe(listener: (event: NativeMouse3dEvent) => void): () => void
  }
  picks?: { direct: number; ordered: number; reused: number; concurrent: number; previews: number }
  drag?: { binds: number; roots: number; moves: number; rows: number; bytes: number }
  forwarded?: number
  bytesSaved?: number
  metrics?: Float64Array
  motion?: { frames: number; cargo: number; rigs: number; sharedRigs: number; direct: number }
  idle?: () => Promise<void>
  /** The host calls this when the editor's own layer loses the GPU. The viewport may not draw for a while. */
  lost?: () => void
  loseDevice?: () => Promise<void>
  devices?: number
  flushProject?: () => Promise<void>
  /** A folder to import, or null when none was picked. Chromium's folder field asks about an upload to a site. */
  pickFolder?: () => Promise<FileSystemEntry | null>
  /** Native window caption commands for unified one-row chrome (apps/native/src/chromium/frame.rs). */
  window?: {
    minimize: (panel?: string) => void
    toggleMaximize: (panel?: string) => void
    close: (panel?: string) => void
    setPanelChrome: (panel: string, on: boolean) => void
  }
}
declare global {
  interface Window { __oipNative?: NativeHost }
}

export interface NativeImage {
  id: number
  targets: number[]
  cancel(): void
}

/** The host reads its packaged file directly. All pages using the image
 * consume one ticket together, even when they bind different mip sizes. */
export async function prepareImages(url: string, size: number, roughness: boolean,
  tiles?: readonly SheetTile[]): Promise<NativeImage[] | undefined> {
  const path = url.split(/[?#]/, 1)[0]!
  if (!/^\/(models|textures|part-assets)\/[\w./-]+\.webp$/.test(path) || path.includes('..')) return
  const base = '/__native/' + window.__oipNative!.token + '/texture/'
  const post = (key: string, body?: Uint8Array<ArrayBuffer>) =>
    fetch(base + key, { method: 'POST', mode: 'same-origin', redirect: 'error', body })
  const coords = tiles?.flatMap(t => [t.column, t.row])
  if (coords && (coords.length > 128 || coords.some(n => !Number.isInteger(n) || n < 0 || n > 255))) return
  const result = await post(size + (tiles ? '/t' : roughness ? '/r' : '/c') + path,
    coords && new Uint8Array(coords)).catch(() => undefined)
  if (result?.status !== 200) return
  const first = Number(await result.text()), length = tiles?.length ?? 1
  if (!Number.isSafeInteger(first) || first <= 0 || first + length - 1 > 0xffffffff) return
  return Array.from({ length }, (_, i) => ({
    id: first + i, targets: [], cancel() { void post('cancel/' + (first + i)).catch(() => {}) },
  }))
}

// The sequence belongs to the document. Retrying a failed viewport mounts a new viewer.
let sequence = 0
const word = new Uint32Array(1)
const scalar = new Float32Array(word.buffer)
function f32(value: number) {
  scalar[0] = value
  return word[0]!
}

type Argument = number | ArrayBufferView

interface Reference {
  id: number
  saved: number
  bodies?: { offset: number; rows: Uint32Array; positions: Float32Array; rotations: Float32Array }
  rigs?: { offset: number; end: number; rows: Uint32Array; poses: Float64Array; adjustments: Float64Array }
}

interface Packet {
  bytes: Uint8Array<ArrayBuffer>
  reference?: Reference
}

type Submission = Packet | { bytes: Blob; reference?: undefined }
const blobThreshold = 64 * 1024
const binaryType = { type: 'application/octet-stream' }

function separate(part: Argument): part is ArrayBufferView<ArrayBuffer> {
  return typeof part !== 'number' && part.byteLength > blobThreshold &&
    part.byteLength % 4 === 0 && part.buffer instanceof ArrayBuffer
}

/** Pack the scene compiler's columns once at submission. The producer can reuse its
 * scratch arrays as soon as draw or ray returns. All blocks start on a word boundary. */
class Batch {
  private parts: Argument[] = []
  private reference?: Reference
  bytes = 0
  displayOnly = true

  get hasPublication() { return !!this.reference }

  publication(id: number, rows: Uint32Array, frame: BoxFrame, rotate: boolean) {
    if (this.reference) return false
    const n = rows.length || frame.count
    const p = 3 * n, q = rotate ? 4 * n : 0
    // Reserve this publication before applying any edits. Keep the immutable
    // columns until acknowledgment in case this sample has been evicted.
    this.reference = { id, saved: (p + q) * 4 - 12,
      bodies: { rows, offset: this.bytes + 8, positions: frame.positions, rotations: rotate ? frame.quats : noRotations } }
    this.add(27, id, rows, p, q)
    return true
  }

  rigs(id: number, mapped: Uint8Array, rows: Uint32Array, poses: Float64Array, adjustments: Float64Array) {
    if (this.reference && (this.reference.id !== id || this.reference.rigs)) return false
    const count = poses.length / 7
    let ordinary = 0
    for (let i = 0; i < count; i++) if (!mapped[rows.length ? rows[i]! : i]) ordinary++
    if (ordinary === count) return false
    const other = ordinary ? new Float64Array(7 * ordinary) : noLinks
    if (ordinary) for (let i = 0, at = 0; i < count; i++) {
      if (mapped[rows.length ? rows[i]! : i]) continue
      for (let j = 0; j < 7; j++) other[at++] = poses[7 * i + j]!
    }
    const offset = this.bytes + 8
    const ref: Reference = this.reference ??= { id, saved: -8 }
    ref.saved += poses.byteLength - other.byteLength - 4
    this.add(32, count, rows, other, adjustments)
    // The scene port can reuse all three arrays for a pick before acknowledgement.
    ref.rigs = { offset, end: this.bytes + 8, rows: rows.slice(), poses: poses.slice(), adjustments: adjustments.slice() }
    return true
  }

  add(...args: Argument[]) {
    // Only camera, lighting, grid and tool commands leave every pick row unchanged.
    const op = args[0]
    this.displayOnly &&= typeof op === 'number' && ((op >= 9 && op <= 14) || op === 22 || op === 23 || op === 48 || op === 49 || op === 51)
    for (const arg of args) {
      this.parts.push(arg)
      this.bytes += 4 + (typeof arg === 'number' ? 0 : Math.ceil(arg.byteLength / 4) * 4)
    }
  }

  take(): Packet
  take(post: true): Submission
  take(post = false): Submission {
    const reference = this.reference
    this.reference = undefined
    // Blob snapshots large mesh and texture views directly. Picks and
    // retryable publications need one addressable array in command order.
    let size = this.bytes + (reference ? 8 : 0)
    if (post && !reference && size > blobThreshold) {
      for (const part of this.parts) if (separate(part)) size -= part.byteLength
    }
    const blocks: BlobPart[] | undefined = size < this.bytes ? [] : undefined
    const bytes = new Uint8Array(size)
    const words = new Uint32Array(bytes.buffer)
    let i = 0, start = 0
    if (reference) {
      words[i++] = 28
      words[i++] = reference.id
    }
    for (const part of this.parts) {
      if (typeof part === 'number') words[i++] = part
      else {
        words[i++] = part.byteLength
        if (blocks && separate(part)) {
          blocks.push(bytes.subarray(start, i * 4), new Uint8Array(part.buffer, part.byteOffset, part.byteLength))
          start = i * 4
          continue
        }
        bytes.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), i * 4)
        i += Math.ceil(part.byteLength / 4)
      }
    }
    this.parts.length = this.bytes = 0
    this.displayOnly = true
    if (blocks) {
      blocks.push(bytes.subarray(start))
      return { bytes: new Blob(blocks, binaryType) }
    }
    return { bytes, reference }
  }
}

const noPages = new Uint32Array(0)
const noRotations = new Float32Array(0)
const noLinks = new Float64Array(0)

/** Only an expired reference needs the original pose bytes. Keep the entire batch
 * in its original order, including slot changes before motion and the final pick. */
function retry({ reference, bytes }: Packet) {
  if (!reference) throw Error('Missing native pose reference')
  const { bodies, rigs, id } = reference
  const column = (rows: Uint32Array, source: Float32Array, width: number) => {
    if (!rows.length || !source.length) return source
    const values = new Float32Array(rows.length * width)
    for (let i = 0; i < rows.length; i++) {
      const start = rows[i]! * width
      values.set(source.subarray(start, start + width), i * width)
    }
    return values
  }
  const result = new Uint8Array(bytes.length + reference.saved + 8)
  new Uint32Array(result.buffer).set([29, id])
  let src = 8, dst = 8
  const replace = (offset: number, end: number, ...args: Argument[]) => {
    result.set(bytes.subarray(src, offset), dst)
    dst += offset - src
    const batch = new Batch()
    batch.add(...args)
    const data = batch.take().bytes
    result.set(data, dst)
    dst += data.length
    src = end
  }
  // SceneTable flushes the body columns before the links.
  if (bodies) {
    const { rows, positions, rotations, offset } = bodies
    replace(offset, offset + 20 + rows.byteLength, 21, rows, column(rows, positions, 3), column(rows, rotations, 4))
  }
  if (rigs) replace(rigs.offset, rigs.end, 20, rigs.rows, rigs.poses, rigs.adjustments)
  result.set(bytes.subarray(src), dst)
  return result
}

// Keep large uploads out of DevTools network events. Under automation a
// 20 MB geometry batch took 642 ms as raw POST data and 78 ms as a Blob.
function upload(bytes: Submission['bytes']) {
  return !(bytes instanceof Blob) && bytes.byteLength > blobThreshold ? new Blob([bytes], binaryType) : bytes
}

class BeamBindings {
  readonly slots = new Set<object>()
  private sources?: NativeBeams
  private links?: NativeLinks
  private revision = -1
  private mounts = -1
  private sent = new Float64Array(0)

  current<T>(table: SceneTable<T>, sources?: NativeBeams, links?: NativeLinks) {
    return sources === this.sources && links === this.links && this.revision === table.revision && this.mounts === table.beamRevision
  }

  bind<T>(batch: Batch, table: SceneTable<T>, sources?: NativeBeams, links?: NativeLinks) {
    if (this.current(table, sources, links)) return
    const before = this.slots.size
    this.slots.clear()
    this.sources = sources
    this.links = links
    this.revision = table.revision
    this.mounts = table.beamRevision
    const index = new Map<string, Map<string, number>>()
    sources?.forEach(([id, name], i) => {
      let part = index.get(id)
      if (!part) index.set(id, part = new Map())
      part.set(name, i)
    })
    const rows: number[][] = []
    for (const [slot, mount] of table.beams) {
      const source = index.get(mount.part)?.get(mount.name)
      if (source === undefined) continue
      let link = -1
      if (mount.link) {
        const range = links?.[mount.part]
        if (!range || range[1] !== mount.link.count) continue
        link = range[0] + mount.link.index
      }
      this.slots.add(slot)
      rows.push([rowOf(slot), source, link, ...mount.shape])
    }
    if (before || rows.length) {
      const values = new Float64Array(rows.sort((a, b) => a[0]! - b[0]!).flat())
      if (this.sent.length !== values.length || !this.sent.every((value, i) => value === values[i])) {
        batch.add(35, values)
        this.sent = values
      }
    }
  }
}

/** Binary edits and camera requests for the native wgpu surface. The canvas stays
 * transparent and handles the same pointer, keyboard and capture events as on web. */
export class NativeViewer implements ScenePort {
  private readonly batch = new Batch()
  private readonly camera = new Float32Array(16)
  private viewport?: number[]
  private moved = false
  private pages = 1
  private dirty = true
  private frame?: Promise<void>
  private pending?: Packet
  private error?: Error
  private lost = false
  private benchmarkDevice?: number
  private metrics: Float64Array = new Float64Array(0)
  private received = 0
  private layout?: NativeLinks
  private bound?: readonly MachineLink<unknown>[]
  private mapped?: Uint8Array
  private sharedRigId = 0
  private liveId = 0
  private liveBodies = 0
  private scrolling = false
  private speeds?: BoxFrame['conveyorSpeeds']
  private rollerRevision = -1
  private readonly beams = new BeamBindings()
  private direct = false
  private driving = false
  private lastSubmit = 0
  private stream?: number
  private lastPick?: { words: number[]; hits: Float32Array }
  private readThrough = 0
  private displaySequence = 0
  private arranged = 0
  private anchorRows = new Uint32Array(0)
  private anchorCount = 0
  private anchorSent = true // the host starts with nothing to follow
  private filmRows = new Uint32Array(0)
  private gizmoStart = 0
  private gizmoEnd = 0
  private readonly gizmoCenter = new Float32Array(3)
  private gizmoRows = new Uint32Array(0)
  private gizmoCount = 0
  private gizmoSent = true // the host starts with no tracked gizmo

  private readonly markLost = () => { this.lost = true }

  private constructor(private host: NativeHost) {}

  static async create(canvas: HTMLCanvasElement, bytes: Uint8Array, _copies: undefined, _resolution: undefined,
    shadow: number, reflections: boolean, ao: boolean) {
    const host = window.__oipNative!
    host.forwarded = host.bytesSaved = 0
    if (host.bench) {
      host.picks = { direct: 0, ordered: 0, reused: 0, concurrent: 0, previews: 0 }
      host.drag = { binds: 0, roots: 0, moves: 0, rows: 0, bytes: 0 }
    }
    const viewer = new NativeViewer(host)
    viewer.batch.add(1, canvas.width, canvas.height, shadow, +reflections, +ao, bytes)
    await viewer.send(viewer.batch.take().bytes)
    host.lost = viewer.markLost
    if (host.bench) {
      host.devices = (host.devices ?? 0) + 1
      viewer.benchmarkDevice = host.devices
      host.loseDevice = async () => {
        await viewer.frame
        try { await viewer.send(new Uint8Array([41, 0, 0, 0])) }
        catch (error) { if (!viewer.lost) throw error }
      }
    }
    if (host.bench) host.idle = async () => {
      // A camera or model edit can still be staged in the editor until its next tick.
      await viewer.frame
      await new Promise(requestAnimationFrame)
      await viewer.frame
      if (viewer.error) throw viewer.error
    }
    return viewer
  }

  private path(id: number) { return '/__native/' + this.host.token + '/' + id }
  private forwarded(reference: Reference) {
    this.host.forwarded = (this.host.forwarded ?? 0) + 1
    this.host.bytesSaved = (this.host.bytesSaved ?? 0) + reference.saved
  }

  private post(id: number, body: Submission['bytes'], headers?: Record<string, string>) {
    return fetch(this.path(id), { method: 'POST', mode: 'same-origin', redirect: 'error', body: upload(body), headers })
  }

  private async send(body: Submission['bytes'], reference?: Reference): Promise<Float64Array> {
    const id = ++sequence
    let bytes: ArrayBuffer
    if (this.host.submit && body instanceof Uint8Array && body.byteLength <= blobThreshold) {
      try {
        bytes = await this.host.submit(id, body.buffer, body.byteOffset, body.byteLength)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith('GPU device lost (')) this.lost = true
        if (reference && message === 'Stale native publication') {
          // A synchronous pick can discover and recover the failed draw first.
          if (!this.pending) return this.metrics
          const original = this.pending
          this.pending = undefined
          return this.send(retry(original))
        }
        throw error instanceof Error ? error : Error(message || 'Native renderer request failed')
      }
    } else {
      const response = await this.post(id, body)
      if (!response.ok) {
        const message = await response.text()
        if (message.startsWith('GPU device lost (')) this.lost = true
        if (reference && response.status === 409 && message === 'Stale native publication') {
          // A synchronous pick can discover and recover the failed draw first.
          if (!this.pending) return this.metrics
          const original = this.pending
          this.pending = undefined
          return this.send(retry(original))
        }
        throw Error(message || 'Native renderer request failed (' + response.status + ')')
      }
      bytes = await response.arrayBuffer()
    }
    if (reference) this.forwarded(reference)
    return this.report(id, new Float64Array(bytes), body instanceof Uint8Array && body.length === 4 && body[0] === 25)
  }

  private report(id: number, data: Float64Array, stats = false) {
    if (data.length < 6) throw Error('Invalid native renderer reply')
    if (id > this.received) {
      this.received = id
      this.metrics = data
      if (this.host.bench) {
        this.host.metrics = data
        if (!stats && data.length === 11) {
          this.host.motion = { frames: data[6]!, cargo: data[7]!, rigs: data[8]!, sharedRigs: data[9]!, direct: data[10]! }
        }
      }
    }
    return data
  }

  geometry(bytes: Uint8Array, clear: boolean, pages: Uint32Array = noPages) {
    this.batch.add(2, bytes, +clear, pages)
    if (clear) this.pages = 1
    for (const page of pages) this.pages = Math.max(this.pages, page + 1)
  }
  drag_poses(op: number, ...columns: (Uint32Array | Float32Array | Float64Array)[]) {
    const start = this.batch.bytes
    this.batch.add(op, ...columns)
    const drag = this.host.drag
    if (drag) {
      drag.bytes += this.batch.bytes - start
      if (op === 38) {
        drag.binds++
        drag.rows += columns[0]!.length
      } else if (op === 39) drag.roots++
      else drag.moves++
    }
  }
  grow(inserts: Uint32Array) { this.batch.add(3, inserts) }
  update(rows: Uint32Array, poses: Float32Array) { this.batch.add(4, rows, poses) }
  materials(rows: Uint32Array, words: Uint32Array) { this.batch.add(5, rows, words) }
  texture_layer(size: number, layer: number, data: Uint8Array) { this.batch.add(6, size, layer, data) }
  texture_white(size: number, layer: number) { this.batch.add(42, size, layer) }
  texture_roughness(size: number, layer: number, samples: Uint16Array) { this.batch.add(43, size, layer, samples) }
  texture_image(id: number, targets: Uint32Array) { this.batch.add(45, id, targets) }
  release_texture_pages() {
    // maps::bound_pages retains through the highest draw page, including page zero.
    this.batch.add(8)
    return this.pages
  }
  sunlight(vp: Float32Array) { this.batch.add(9, vp) }
  set_environment(brightness: number, background: number) { this.batch.add(10, f32(brightness), background) }
  set_grid(interval: number, size: number) { this.batch.add(11, f32(interval), f32(size)) }
  set_motion_time(seconds: number) { this.batch.add(12, f32(seconds)) }
  overlay(vertices: Uint32Array) { this.batch.add(13, vertices) }
  highlight(rows: Uint32Array) { this.batch.add(14, rows) }
  shells(draws: Uint32Array, positions: Float32Array) { this.batch.add(15, draws, positions) }
  deform(draw: number, vertices: Float32Array, sphere: Float32Array) { this.batch.add(16, draw, vertices, sphere) }
  rollers(words: Uint32Array) { this.batch.add(17, words) }
  fabric(rows: Uint32Array, offsets: Uint32Array) { this.batch.add(18, rows, offsets) }
  bind_motion(links: boolean, ends: Uint32Array, slots: Uint32Array, local: Float64Array) {
    // A synchronous pick can rebind links between animation ticks.
    if (links) {
      this.sharedRigId = 0
      this.layout = this.bound = undefined
    }
    const compact = !links && compactAttachments(slots, local)
    if (compact) this.batch.add(36, ends, slots, compact.scales, compact.offsets)
    else this.batch.add(19, +links, ends, slots, local)
  }
  link_poses(rows: Uint32Array, poses: Float64Array, adjustments: Float64Array) {
    if (this.sharedRigId && this.mapped && this.batch.rigs(this.sharedRigId, this.mapped, rows, poses, adjustments)) return
    this.batch.add(20, rows, poses, adjustments)
  }
  body_poses(rows: Uint32Array, positions: Float32Array, rotations: Float32Array) {
    this.batch.add(21, rows, positions, rotations)
  }
  body_publication(rows: Uint32Array, frame: BoxFrame, rotate: boolean) {
    const id = nativePublicationOf(frame)
    return id !== undefined && this.batch.publication(id, rows, frame, rotate)
  }

  beginMotion<T>(frame?: BoxFrame, table?: SceneTable<T>) {
    const live = frame && nativeLiveOf(frame)
    this.sharedRigId = live && live.links === this.layout ? live.id : 0
    this.direct = false
    if (!live || !table) {
      this.rollerRevision = -1
      return false
    }
    const { rollers } = table
    if (this.speeds !== frame.conveyorSpeeds || this.stream !== live.stream) {
      this.speeds = frame.conveyorSpeeds
      this.scrolling = false
      for (const id in this.speeds) if (this.speeds[id]) {
        this.scrolling = true
        break
      }
    }
    if (this.rollerRevision !== rollers.revision) {
      this.batch.add(33, Float64Array.of(frame.simTime), rollers.snapshot())
      this.rollerRevision = rollers.revision
    }
    this.direct = !!this.sharedRigId && !!(frame.count || this.mapped || this.beams.slots.size) &&
      this.bound === table.links.boundLinks && this.beams.current(table, live.beams, live.links) &&
      table.onlyMotion(frame, this.mapped, this.beams.slots)
    // Renew periodically in case a paused worker, lost publication or idle
    // timeout suspended the native reader without an intervening editor tick.
    const continued = this.stream === live.stream
    this.stream = live.stream
    return continued && this.direct && this.driving && performance.now() - this.lastSubmit < 250
  }

  /** Only a live, original frame can lend the viewport its solver row order.
   * The scene and solver both retain their own order across ordinary draws. */
  follow<T>(frame: BoxFrame | undefined, bodies: boolean, bound?: readonly MachineLink<unknown>[], table?: SceneTable<T>) {
    const live = frame && nativeLiveOf(frame)
    if (table) this.beams.bind(this.batch, table, live?.beams, live?.links)
    this.sharedRigId = this.liveId = 0
    if (!live) {
      this.layout = this.bound = undefined
      return
    }
    if (bound !== this.bound || live.links !== this.layout) {
      const map: number[] = []
      if (bound) for (const link of bound) {
        const { source, offset, squash } = link
        if (!source.part) continue
        const range = live.links[source.part.id]
        if (!range || range[1] * 7 !== source.linkPoses.length) continue
        const shrink = squash ? link.compression * squash.amount : 0
        map.push(link.row, range[0] + offset / 7, source.template.scale, shrink, squash?.anchor ?? 0)
      }
      if (map.length || this.mapped) this.batch.add(31, new Float64Array(map))
      this.bound = bound
      this.layout = live.links
      this.mapped = map.length ? new Uint8Array(bound!.length) : undefined
      if (this.mapped) for (let i = 0; i < map.length; i += 5) this.mapped[map[i]!] = 1
    }
    this.liveBodies = bodies ? frame.count : 0
    if (this.liveBodies || this.mapped || this.beams.slots.size) this.liveId = live.id
  }

  /** A dock's splitter is `held` from its press, before the first change of the layout. */
  resize(width: number, height: number, rect: Rect, held = false) {
    const scale = devicePixelRatio
    const left = Math.max(0, Math.round(rect.left * scale))
    const top = Math.max(0, Math.round(rect.top * scale))
    const size = [left, top, Math.max(1, Math.round((rect.left + rect.width) * scale) - left),
      Math.max(1, Math.round((rect.top + rect.height) * scale) - top), width, height,
      Math.ceil(innerWidth * scale), Math.ceil(innerHeight * scale), +held]
    if (this.viewport?.every((v, i) => v === size[i])) return
    this.viewport = size
    this.moved = true
    this.arranged = performance.now()
  }

  /** The page is about to paint a layout that uncovers more of the window. Returns when the scene is there. */
  spread() {
    // After a change of the layout the host keeps the scene under the docks for half a second.
    const now = performance.now()
    if (this.error || now - this.arranged < 400) return
    this.arranged = now
    this.sync(new Uint8Array([46, 0, 0, 0]))
  }

  get busy() { return !!this.frame }
  afterPresent(show: () => void) {
    if (!this.frame) show()
    else void this.frame.then(() => { if (!this.error) show() }).catch(error => { this.error = error })
  }
  canRetain(camera: Float32Array) {
    return !this.dirty && !this.moved && !this.batch.bytes && this.camera.every((v, i) => v === camera[i])
  }
  needsHandoff(frame: BoxFrame, camera: Float32Array) {
    const stream = nativeLiveOf(frame)?.stream
    return !!this.liveId && stream !== undefined && this.stream !== undefined && this.stream !== stream
      && !this.busy && !this.lost && !this.error && this.canRetain(camera)
  }
  /** Draw row and frame row of each soft body, whose film the host moves with the body between editor frames. */
  films(rows: Uint32Array) {
    if (rows.length === this.filmRows.length && rows.every((row, i) => row === this.filmRows[i])) return
    this.filmRows = rows.slice()
    this.dirty = true
  }
  /**
   * The live bodies the follow camera tracks, as rows of the frame, and how many followed items its anchor averages.
   * The host moves the camera with them while it shows solver samples newer than the editor's frame, so a followed
   * box stays still on screen between editor frames. Empty rows stop it.
   */
  anchor(rows: Uint32Array, count: number) {
    if (count === this.anchorCount && rows.length === this.anchorRows.length &&
        rows.every((row, i) => row === this.anchorRows[i])) return
    this.anchorRows = rows.slice()
    this.anchorCount = count
    this.anchorSent = false
    this.dirty = true
  }
  /**
   * The word range and world centre of the transform gizmo in the latest overlay, and the live body rows
   * whose motion shifts it between editor frames. Empty rows or an empty range clear native gizmo tracking.
   */
  gizmo(start: number, end: number, center: readonly [number, number, number], rows: Uint32Array, count: number) {
    const active = rows.length > 0 && start < end
    const nextStart = active ? start : 0
    const nextEnd = active ? end : 0
    const nextCount = active ? count : 0
    const nextRows = active ? rows : noPages
    const cx = active ? Math.fround(center[0]) : 0
    const cy = active ? Math.fround(center[1]) : 0
    const cz = active ? Math.fround(center[2]) : 0
    if (nextStart === this.gizmoStart && nextEnd === this.gizmoEnd && nextCount === this.gizmoCount &&
        cx === this.gizmoCenter[0] && cy === this.gizmoCenter[1] && cz === this.gizmoCenter[2] &&
        nextRows.length === this.gizmoRows.length && nextRows.every((row, i) => row === this.gizmoRows[i])) return
    this.gizmoStart = nextStart
    this.gizmoEnd = nextEnd
    this.gizmoCenter[0] = cx
    this.gizmoCenter[1] = cy
    this.gizmoCenter[2] = cz
    this.gizmoRows = active ? rows.slice() : noPages
    this.gizmoCount = nextCount
    this.gizmoSent = false
    this.dirty = true
  }
  draw(camera: Float32Array, cull: boolean, retain: boolean) {
    if (this.error) throw this.error
    if (retain && this.canRetain(camera)) return false
    this.lastPick = undefined
    this.camera.set(camera)
    this.dirty = false
    this.driving = this.direct && !!this.liveId
    this.lastSubmit = performance.now()
    // Even a stationary load can have moving fabric underneath it.
    if (this.liveId) this.batch.add(this.driving ? 34 : 30, this.liveId,
      this.liveBodies | (this.scrolling ? 0x80000000 : 0))
    // A dock can be dragged through several places while one frame is drawn.
    // Only the last one belongs to this camera.
    if (this.moved) this.batch.add(22, ...this.viewport!)
    this.moved = false
    // Sent with every draw while following: a scene upload starts the host's playback afresh.
    if (this.anchorRows.length || !this.anchorSent) this.batch.add(48, this.anchorCount, this.anchorRows)
    this.anchorSent = true
    // The host forgets the rows whenever it returns to the editor's frame.
    if (this.liveBodies && this.filmRows.length) this.batch.add(51, this.filmRows)
    if (this.gizmoRows.length || !this.gizmoSent) {
      this.batch.add(49, this.gizmoStart, this.gizmoEnd,
        f32(this.gizmoCenter[0]!), f32(this.gizmoCenter[1]!), f32(this.gizmoCenter[2]!),
        this.gizmoCount, this.gizmoRows)
    }
    this.gizmoSent = true
    this.batch.add(23, camera, +cull)
    this.displaySequence = this.batch.displayOnly ? sequence + 1 : 0
    const packet = this.batch.take(true)
    this.pending = packet.reference ? packet : undefined
    this.frame = this.send(packet.bytes, packet.reference).then(() => {}, error => { this.error = error })
      .finally(() => { this.frame = this.pending = undefined })
    return true
  }

  private sync(bytes: Uint8Array<ArrayBuffer>, concurrent = false):
    { ok: true; data: ArrayBuffer } | { ok: false; data: string } {
    if (!this.host.query) throw Error('Native viewport bridge unavailable')
    const result = this.host.query(concurrent ? sequence : ++sequence,
      bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (typeof result !== 'string') return { ok: true, data: result }
    if (result.startsWith('GPU device lost (')) this.lost = true
    return { ok: false, data: result }
  }

  /** Preload the next placement ray without blocking pointer handling. A drop
   * still goes through ray(), including its camera and pending-edit checks. */
  prepareRay(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number) {
    if (this.error || this.driving || this.liveId || this.pending || this.batch.hasPublication) return
    const words = [f32(ox), f32(oy), f32(oz), f32(dx), f32(dy), f32(dz), f32(Infinity)]
    this.lastPick = undefined
    this.dirty ||= this.batch.bytes > 0
    this.batch.add(24, ...words)
    const id = ++sequence
    if (this.host.picks) this.host.picks.previews++
    const body = this.batch.take().bytes
    const request = this.host.submit && body.byteLength <= blobThreshold
      ? this.host.submit(id, body.buffer, body.byteOffset, body.byteLength)
      : this.post(id, body).then(async response => {
        if (!response.ok) throw Error(await response.text() || 'Native preview failed')
        return response.arrayBuffer()
      })
    return request.then(bytes => {
      if (bytes.byteLength % 20) throw Error('Invalid native pick reply')
      if (id === sequence) {
        this.readThrough = id
        this.lastPick = { words, hits: new Float32Array(bytes) }
      }
      return true
    }).catch(error => {
      const message = error instanceof Error ? error.message : String(error)
      if (message.startsWith('GPU device lost (')) this.lost = true
      // This request may include an edit. Let the next frame handle recovery.
      this.error = error instanceof Error ? error : Error(message)
      return false
    })
  }

  ray(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, far: number) {
    const words = [f32(ox), f32(oy), f32(oz), f32(dx), f32(dy), f32(dz), f32(far)]
    // A press can ask about cargo, rig links and whole parts in succession.
    // Only reuse the raw rows. Queries still resolves owners and visibility.
    const previous = this.lastPick
    if (previous && !this.error && !this.batch.bytes && !this.driving && words.every((v, i) => previous.words[i] === v)) {
      if (this.host.picks) this.host.picks.reused++
      return previous.hits.slice()
    }
    const data = this.query(24, ...words)
    if (data.byteLength % 20) throw Error('Invalid native pick reply')
    const hits = new Float32Array(data)
    this.lastPick = { words, hits: hits.slice() }
    return hits
  }

  /** A horizontal drag can rest several parts on different surfaces. Group
   * independent casts while preserving the exact row order within each ray. */
  rays(rays: Float32Array) {
    if (rays.length % 7) throw Error('Invalid native ray group')
    const result: Float32Array[] = []
    for (let start = 0; start < rays.length; start += 64 * 7) {
      const chunk = rays.subarray(start, start + 64 * 7)
      const data = this.query(37, chunk)
      if (data.byteLength % 4) throw Error('Invalid native ray group reply')
      const counts = new Uint32Array(data)
      const hits = new Float32Array(data)
      let at = 0
      for (let i = 0; i < chunk.length; i += 7) {
        const count = counts[at++]
        if (count === undefined || at + count * 5 > hits.length) throw Error('Truncated native ray group reply')
        result.push(hits.subarray(at, at + count * 5))
        at += count * 5
      }
      if (at !== hits.length) throw Error('Unexpected native ray group data')
    }
    return result
  }

  private query(...args: Argument[]) {
    if (this.error) throw this.error
    this.lastPick = undefined
    // A synchronous answer also confirms earlier draws, even if the fetch
    // callback cannot run until this pointer handler returns.
    const settled = !this.frame || this.readThrough === sequence
    const clean = !this.batch.bytes && !this.driving
    const concurrent = clean && !settled && this.displaySequence === sequence
    if (concurrent) {
      // The ray is already in world space. It can arrive before the camera
      // request on the other transport without consuming its sequence.
      this.batch.add(44, ...args)
      const reply = this.sync(this.batch.take().bytes, true)
      if (reply.ok) {
        if (this.host.picks) {
          this.host.picks.direct++
          this.host.picks.concurrent++
        }
        return reply.data
      }
      if (reply.data !== 'Ordered pick required') throw Error(reply.data)
    }
    // A pick must see previous row edits before the editor resolves their owners.
    this.dirty ||= this.batch.bytes > 0 || this.driving
    this.driving = false
    this.batch.add(...args)
    const packet = this.batch.take()
    if (this.host.picks) this.host.picks[clean && settled ? 'direct' : 'ordered']++
    let reply = this.sync(packet.bytes)
    if (!reply.ok && reply.data === 'Pending native retry' && this.pending) {
      const restored = this.sync(retry(this.pending))
      if (!restored.ok) throw Error(restored.data || 'Native draw retry failed')
      this.pending = undefined
      this.report(sequence, new Float64Array(restored.data))
      reply = this.sync(packet.bytes)
    }
    if (!reply.ok && reply.data === 'Stale native publication' && packet.reference) {
      reply = this.sync(retry(packet))
    } else if (reply.ok && packet.reference) this.forwarded(packet.reference)
    if (!reply.ok) throw Error(reply.data || 'Native ray request failed')
    this.readThrough = sequence
    return reply.data
  }

  async frame_stats() {
    // Request counters for a presented frame. An outstanding display-only
    // draw can still share its sequence with a pointer query.
    await this.frame
    return (await this.send(new Uint8Array([25, 0, 0, 0]))).subarray(6)
  }
  capture(camera: Float32Array, width: number, height: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.preview(camera, width, height, noPages)
  }
  async capture_depth(camera: Float32Array, width: number, height: number, far: number, noise: number, seed: number): Promise<Uint16Array<ArrayBuffer>> {
    const bytes = await this.postOffscreen(this.depthPacket(camera, width, height, far, noise, seed), width * height * 2)
    return new Uint16Array(bytes.buffer, bytes.byteOffset, width * height)
  }
  async preview(camera: Float32Array, width: number, height: number, rows: Uint32Array): Promise<Uint8Array<ArrayBuffer>> {
    return this.postOffscreen(this.colorPacket(camera, width, height, rows), width * height * 4)
  }
  /** Draw a picture that the shell takes from the renderer. The reply is empty and comes before the pixels are read. */
  async send_picture(camera: Float32Array, width: number, height: number, to: PictureTicket, depth?: { far: number; noise: number; seed: number }): Promise<void> {
    const packet = depth
      ? this.depthPacket(camera, width, height, depth.far, depth.noise, depth.seed)
      : this.colorPacket(camera, width, height, noPages)
    await this.postOffscreen(packet, 0, { 'X-OIP-Picture': JSON.stringify({ ...to, width, height, depth: !!depth }) })
  }
  private colorPacket(camera: Float32Array, width: number, height: number, rows: Uint32Array): Submission {
    this.beginOffscreen()
    this.batch.add(47, width, height, camera, rows)
    return this.batch.take(true)
  }
  private depthPacket(camera: Float32Array, width: number, height: number, far: number, noise: number, seed: number): Submission {
    this.beginOffscreen()
    this.batch.add(50, width, height, f32(far), f32(noise), seed >>> 0, camera)
    return this.batch.take(true)
  }
  private beginOffscreen() {
    if (this.error) throw this.error
    this.lastPick = undefined
    this.dirty ||= this.batch.bytes > 0 || this.driving
    this.driving = false
  }
  private async postOffscreen(packet: Submission, expectedBytes: number, headers?: Record<string, string>): Promise<Uint8Array<ArrayBuffer>> {
    const id = ++sequence
    const response = await this.post(id, packet.bytes, headers)
    if (!response.ok) {
      const message = await response.text()
      if (message.startsWith('GPU device lost (')) this.lost = true
      if (packet.reference && response.status === 409 && message === 'Stale native publication') {
        return this.postOffscreen({ bytes: retry(packet) }, expectedBytes, headers)
      }
      throw Error(message || 'Native offscreen render failed (' + response.status + ')')
    }
    if (packet.reference) this.forwarded(packet.reference)
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (!headers && bytes.byteLength !== expectedBytes) throw Error('Invalid native offscreen image size')
    return bytes
  }
  draw_calls() { return this.metrics[0] ?? 0 }
  buffer_bytes() { return this.metrics[1] ?? 0 }
  texture_bytes() { return this.metrics[2] ?? 0 }
  get presentedFrames() { return this.metrics[3] ?? 0 }
  device_lost() { return this.lost }
  free() {
    // Recovery starts the next viewer before freeing the old one.
    if (this.host.lost === this.markLost) this.host.lost = undefined
    if (this.benchmarkDevice !== undefined && this.benchmarkDevice === this.host.devices) {
      this.host.idle = undefined
      this.host.loseDevice = undefined
    }
  }
}
