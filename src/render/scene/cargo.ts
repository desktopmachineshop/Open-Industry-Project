import { partPatchesSince, PoseCursor } from '../../core/cargoChanges'
import { changedCargoRows } from '../../core/beamCast'
import { CARGO_KIND_BOX, CARGO_KIND_PALLET, CARGO_KIND_PART, CARGO_KIND_TOTE, cargoKindName, type BoxFrame, type CargoShapeRef } from '../../core/frame'
import { column, fromTRS, ident, times } from '../../core/geometry/affine'
import { quatToYXZ } from '../../core/math'
import { bagRestPositions, PARCEL_VERTICES } from '../../core/parcelMesh'
import type { PartPackage } from '../../core/parts/partPackage'
import { getPackage, registryRevision } from '../../core/parts/partRegistry'
import type { Vec3, Quat } from '../../core/rig/rigPose'
import type { BoxPick } from '../api'
import { cargoBoxMesh } from '../parts/cargoBoxMesh'
import { palletMesh } from '../parts/palletMesh'
import { toteMesh } from '../parts/toteMesh'
import { BagMesh } from './bagMesh'
import { boxCode, labelMatrix, labelSurface, type BoxCode, type CodeCell } from './codeLabel'
import { CARGO_BOX_TEXTURES, PALLET_TEXTURES, POLYBAG_TEXTURES, PRESENT_PAPERS, PRESENT_RELIEF } from './cargoTextures'
import { Film } from './film'
import { quad } from './labels'
import { mesh, ParcelMesh, type Mesh } from './mesh'
import type { Target } from './piece'
import { product, type Product, type ProductPiece } from './product'
import { rustCargoCarryMatrix } from './sceneMeshKernel'
import { CAST, FRONT, RECEIVE, TINT, finish, physical, linear, tiled, type Surface } from './surface'
import { rowOf, type SceneTable, type Instance } from './table'
import type { Template, Templates } from './templates'

interface LivePoses {
  frame?: BoxFrame
  version: number
  carry?: { body: Body; time: number; remaining: number; model: number[]; yaw: number }
}

class Body {
  pkg?: PartPackage
  ref?: CargoShapeRef
  /** Its mesh holds its colour, so a new one needs a new mesh. */
  painted = false
  /** The code printed on it. */
  code?: CodeCell
  /** Picks the wrapping of a present. Unset on any other body. */
  wrap?: number
  readonly slots: { item: Instance<Target>; local?: number[]; tinted: boolean; dressing?: boolean }[] = []
  private version = -1
  private base: number[]
  private orientation: Quat

  constructor(readonly id: number, readonly partId: string | null, readonly kind: number, public tint: Vec3,
    readonly size: Vec3, readonly shape: string | null, readonly soft: boolean, public seen: number,
    public row: number, private live: LivePoses, model: number[], rotation: Quat, readonly label: string | null) {
    this.base = model
    this.orientation = rotation
  }

  get manualPose() { return this.soft || this.live.carry?.body === this }

  get model() {
    const f = this.live.frame
    if (f && this.row >= 0 && this.version !== this.live.version) {
      this.version = this.live.version
      if (!this.matches(f, this.row)) this.setPose(f, this.row)
    }
    const held = this.live.carry
    return held?.body === this ? held.model : this.base
  }

  get yaw() {
    void this.model
    const held = this.live.carry
    return held?.body === this ? held.yaw : quatToYXZ(...this.orientation)[1]
  }

  matches(f: BoxFrame, row: number) {
    const t = row * 3, r = row * 4, p = f.positions, q = f.quats
    const m = this.base, a = this.orientation
    return p[t] === m[12] && p[t+1] === m[13] && p[t+2] === m[14] &&
      q[r] === a[0] && q[r+1] === a[1] && q[r+2] === a[2] && q[r+3] === a[3]
  }

  setPose(f: BoxFrame, row: number) {
    const p = f.positions, q = f.quats, t = 3 * row, r = 4 * row
    const a = this.orientation
    a[0] = q[r]!
    a[1] = q[r+1]!
    a[2] = q[r+2]!
    a[3] = q[r+3]!
    this.base = fromTRS([p[t]!, p[t+1]!, p[t+2]!], a)
  }
}

export type FilmAnchor = Pick<Body, 'model' | 'soft' | 'slots'>

// Retained products can change row when a different product leaves.
function motion(before: BoxFrame, from: number, frame: BoxFrame, to: number) {
  const a = before.quats, b = frame.quats, r = from * 4, s = to * 4
  if (a[r] !== b[s] || a[r+1] !== b[s+1] || a[r+2] !== b[s+2] || a[r+3] !== b[s+3]) return 2
  const p = before.positions, q = frame.positions, i = from * 3, j = to * 3
  return p[i] !== q[j] || p[i+1] !== q[j+1] || p[i+2] !== q[j+2] ? 1 : 0
}

const identity = ident()
const box = mesh(cargoBoxMesh())
// The left half of the carton texture has sample bar codes, which a decoder could take for the real one.
const plainBox = mesh({ ...cargoBoxMesh(), uvs: cargoBoxMesh().uvs.map((v, i) => i % 2 || v >= .5 ? v : v + .5) })

function isBag(ref: CargoShapeRef | undefined) {
  const geometry = ref && getPackage(ref.packageId)?.geometry
  return geometry?.kind === 'cargo' && geometry.cargoKind === 'bag'
}
const byte = (c: number) => Math.min(255, Math.max(0, Math.round(c * 255)))
const hex = ([r, g, b]: Vec3) => '#' + ((byte(r) << 16) | (byte(g) << 8) | byte(b)).toString(16).padStart(6, '0')
/** A coloured box takes the white paper, because its colour multiplies the paper's own. */
const paperOf = (wrap: number, r: number, g: number, b: number) =>
  r === 1 && g === 1 && b === 1 ? Math.imul(wrap, 0x9e3779b1) >>> 30 : 0
const sameTint = (b: Body, f: BoxFrame, o: number) =>
  b.tint[0] === f.colors[o] && b.tint[1] === f.colors[o + 1] && b.tint[2] === f.colors[o + 2]

/** The same stable ids, shared shapes and pose stream serve authored cargo, Play and replay. */
export class Cargo {
  readonly bodies = new Map<number, Body>()
  private ordered: Body[] = []
  private live: LivePoses = { version: 0 }
  private owners?: Map<string, Body[]>
  private products = new WeakMap<Template, Product>()
  private shapes = new Map<string, Mesh>()
  private cardboard?: [Surface, Surface]
  /** Draw new boxes as Christmas presents. Factory.setPresents rebuilds the ones already there. */
  presents = false
  private papers: Surface[] = []
  private wood?: Surface
  private bagFilm?: Surface
  private film: Film
  private version = 0
  private poses = new PoseCursor()
  private moved = new Uint32Array(0)
  private library = -1
  private previous?: BoxFrame
  private pending = new Set<Promise<void>>()
  get pendingModels() { return this.pending.size }
  settled() { return Promise.allSettled(this.pending) }

  constructor(private table: SceneTable<Target>, private templates: Templates, private wake: () => void) {
    this.film = new Film(table)
  }

  pick(id: number): BoxPick | null {
    const b = this.bodies.get(id)
    if (!b) return null
    const { model: m, size, partId, kind, shape } = b
    const product = shape ? this.previous?.shapeRefs?.[shape] : undefined
    const rotationY = b.yaw
    return { frameId: id, partId, position: [m[12]!, m[13]!, m[14]!], rotationY, size: [...size], kind: cargoKindName(kind),
      color: hex(b.tint), ...(product ? { product } : {}) }
  }

  get current() { return this.previous }

  /** The draw row and frame row of each soft body. The desktop host moves the film with its body between frames. */
  filmRows(): Uint32Array {
    const rows: number[] = []
    for (const { id } of this.previous?.deformations ?? []) {
      const b = this.bodies.get(id)
      if (b?.soft && b.row >= 0) for (const { item } of b.slots) rows.push(rowOf(item), b.row)
    }
    return Uint32Array.from(rows)
  }

  /** Spread each physical displacement over its simulation interval. Spend that
   * time at the camera rate and stop at the last confirmed position on contact. */
  carry(id: number, yaw: number, dt: number, timeScale: number) {
    const body = this.bodies.get(id), frame = this.previous
    let held = this.live.carry
    if (!frame || !body || body.soft) return this.drop()
    if (!held || held.body !== body || frame.simTime < held.time) {
      this.drop()
      held = this.live.carry = {
        body, time: frame.simTime, remaining: 0, model: body.model, yaw: NaN,
      }
      // Keep the solver row, but exclude these slots from native playback.
      this.table.bodies.invalidate()
    }
    // Limit catch-up after a stall. Desktop samples normally span 50 to 67 ms.
    const remaining = Math.min(.08, held.remaining + (frame.simTime - held.time) / timeScale)
    held.time = frame.simTime
    // Finish on the exact sample even when the frame intervals differ by rounding.
    held.remaining = remaining - dt > 1e-6 ? remaining - dt : 0
    const i = 3 * body.row, p = frame.positions
    const m = held.model
    if (held.yaw === yaw && m[12] === p[i] && m[13] === p[i+1] && m[14] === p[i+2]) return
    const target: Vec3 = [p[i]!, p[i+1]!, p[i+2]!]
    held.yaw = yaw
    held.model = rustCargoCarryMatrix(column(m, 3), target, dt, remaining, !!held.remaining, yaw)
    for (const slot of body.slots) this.table.touch(slot.item)
  }

  drop() {
    const held = this.live.carry
    if (!held) return
    this.live.carry = undefined
    this.table.bodies.invalidate()
    for (const slot of held.body.slots) this.table.touch(slot.item)
  }

  // One authored load may own several rigid bodies. Unowned spawns never invalidate this index.
  owned(id: string) {
    if (!this.owners) {
      const index = this.owners = new Map<string, Body[]>()
      for (const body of this.bodies.values()) if (body.partId) {
        const bodies = index.get(body.partId)
        if (bodies) bodies.push(body)
        else index.set(body.partId, [body])
      }
    }
    return this.owners.get(id)
  }

  *members(ids: Iterable<string>) {
    for (const id of ids) {
      const bodies = this.owned(id)
      if (bodies) yield* bodies
    }
  }

  refreshProduct(packageId: string) {
    for (const b of this.bodies.values()) if (b.pkg?.id === packageId) {
      b.pkg = undefined
      this.library = -1
    }
  }

  private release(b: Body) {
    if (this.live.carry?.body === b) this.drop()
    // A pending hide retains the old instance until the next draw.
    void b.model
    b.row = -1
    // Film owns the sleeve and its world-space web, even when the anchor is replaced.
    for (const slot of b.slots) if (!slot.dressing) this.table.remove(slot.item)
    if (b.code) this.templates.textures.codes?.release(b.code)
    if (b.partId) this.owners = undefined
    this.bodies.delete(b.id)
  }

  private tint(item: Instance<Target>, tint: Vec3) {
    const c = item.surface.color
    item.color = [c[0] * linear(tint[0]), c[1] * linear(tint[1]), c[2] * linear(tint[2]), c[3]]
  }

  private material(maps: { color: string; normal: string; roughness: string }) {
    const textures = this.templates.textures
    // The pallet packs contact shadows and steel nail heads beside roughness.
    const packed = maps === PALLET_TEXTURES
    return physical(finish(0xffffff, FRONT | CAST | RECEIVE, 1, textures.map(maps.color)), packed ? 1 : 0, 1,
      textures.map(maps.normal), textures.map(maps.roughness, packed ? undefined : 'roughness'))
  }

  private carton(id: number, plain: boolean) {
    if (!this.cardboard) {
      const board = this.material(CARGO_BOX_TEXTURES)
      this.cardboard = [tiled(board, 1, 1), tiled(board, 1, 1, .5)]
    }
    if (plain) return this.cardboard[0]
    // Choose the printed faces by body id. The vertex stage applies the offset
    // so even a mixed stack can share a single WebGL fragment material.
    return this.cardboard[Math.imul(id, 0x9e3779b1) < 0 ? 1 : 0]
  }

  private present(paper: number) {
    return this.papers[paper] ??= this.material({ ...PRESENT_RELIEF, color: PRESENT_PAPERS[paper]! })
  }

  private bagSurface() {
    if (!this.bagFilm) {
      const surface = this.material(POLYBAG_TEXTURES)
      this.bagFilm = { ...surface, flags: surface.flags | TINT }
    }
    return this.bagFilm
  }

  private shape(key: string, build: () => Mesh) {
    let geometry = this.shapes.get(key)
    if (!geometry) {
      geometry = build()
      if (this.shapes.size >= 256) this.shapes.delete(this.shapes.keys().next().value!)
      this.shapes.set(key, geometry)
    }
    return geometry
  }

  private create(b: Body, ref: CargoShapeRef | undefined, deformation: Float32Array | undefined, polybag: boolean, wrap: number) {
    const { id, partId, size, kind } = b
    const target: Target = { frameId: id, partId: partId ?? undefined }
    if (polybag) {
      // Its mesh carries the colour, so that the label can keep its own.
      b.painted = true
      const film: Vec3 = [linear(b.tint[0]), linear(b.tint[1]), linear(b.tint[2])]
      const build = (points: Float32Array) => new BagMesh(points, size, film)
      const geometry = deformation ? build(deformation)
        : this.shape(['bag', ...size, ...film].join(), () => build(bagRestPositions([size[0] / 2, size[1] / 2, size[2] / 2])))
      const item = this.table.add(target, geometry, this.bagSurface(), undefined, true, deformation ? undefined : b)
      b.slots.push({ item, tinted: false })
      return
    }
    if (deformation) {
      const item = this.table.add(target, new ParcelMesh(deformation), finish(0xffffff, CAST | RECEIVE))
      this.tint(item, b.tint)
      b.slots.push({ item, tinted: true })
      return
    }
    if (kind === CARGO_KIND_PART && ref) {
      const pkg = b.pkg = getPackage(ref.packageId)
      b.ref = ref
      if (pkg) {
        // The collider key is shared across colors. Resolve the visual with this body's tint.
        const color = pkg.cargo?.colorParam ?? 'color'
        const params = { ...ref.params, [color]: '#ffffff' }
        const t = this.templates.get({ type: 'part', id: partId ?? String(id), packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params }, pkg)
        let visual = this.products.get(t)
        if (!visual) this.products.set(t, visual = product(t, color))
        const add = ({ mesh, link, name, surface, local, tinted }: ProductPiece) => {
          const item = this.table.add({ ...target, link, node: name }, mesh, surface, local, true, b)
          if (tinted) this.tint(item, b.tint)
          b.slots.push({ item, local, tinted })
        }
        visual.parts.forEach(add)
        for (const pending of visual.models) {
          const job = pending.then(parts => {
            if (this.bodies.get(id) !== b) return
            parts.forEach(add)
            this.wake()
          }).catch(e => this.report(e)).finally(() => this.pending.delete(job))
          this.pending.add(job)
        }
        return
      }
    }
    const pallet = kind === CARGO_KIND_PALLET, tote = kind === CARGO_KIND_TOTE
    const code = kind === CARGO_KIND_BOX ? boxCode(ref, size, b.label) : null
    const geometry = pallet || tote
      ? this.shape(kind + ':' + size.join(','), () => mesh(pallet ? palletMesh(size[0], size[2], size[1]) : toteMesh(...size)))
      : code && !this.presents ? plainBox : box
    const surface = tote ? finish(0xffffff) : pallet
      ? this.wood ??= this.material(PALLET_TEXTURES)
      : this.presents ? this.present(paperOf(b.wrap = wrap, ...b.tint)) : this.carton(id, !!code)
    const local = geometry === box || geometry === plainBox ? fromTRS(undefined, undefined, times(size, 0.5)) : undefined
    const item = this.table.add(target, geometry, surface, local, true, b)
    this.tint(item, b.tint)
    b.slots.push({ item, local, tinted: true })
    if (code) this.print(b, target, code)
  }

  /** The label goes on once the encoder is loaded. */
  private print(b: Body, target: Target, code: BoxCode) {
    const codes = this.templates.textures.codes
    if (!codes) return
    const add = () => {
      const cell = codes.take(code.type, code.text)
      if (!cell) return
      b.code = cell
      const local = labelMatrix(code.place)
      b.slots.push({ item: this.table.add(target, quad, labelSurface(cell), local, true, b), local, tinted: false })
    }
    const loading = codes.ready()
    if (!loading) return add()
    const job = loading.then(() => {
      if (this.bodies.get(b.id) !== b) return
      add()
      this.wake()
    }).catch(e => this.report(e)).finally(() => this.pending.delete(job))
    this.pending.add(job)
  }

  private report(error: unknown) {
    if (!this.templates.assets.signal.aborted) console.warn('Cargo drawing load failed', error)
  }

  /** Recordings may reuse their transfer buffers and do not publish dirty rows.
   * Compare against the owned poses and fall through on any change to the body layout. */
  private poseChanges(frame: BoxFrame) {
    const { count, ids, partIds, kinds, shapes, labels, halfExtents: half } = frame
    if (this.moved.length < count) this.moved = new Uint32Array(count)
    let n = 0
    for (let i = 0; i < count; i++) {
      const b = this.ordered[i]!, t = 3 * i
      if (b.id !== ids[i] || b.soft || b.kind !== kinds[i] || b.partId !== (partIds[i] ?? null) ||
          b.shape !== (shapes?.[i] ?? null) || b.label !== (labels?.[i] ?? null) || (b.kind === CARGO_KIND_PART && b.shape && b.ref !== frame.shapeRefs?.[b.shape]) ||
          b.size[0] !== 2 * half[t]! || b.size[1] !== 2 * half[t + 1]! || b.size[2] !== 2 * half[t + 2]! ||
          !sameTint(b, frame, t)) return
      if (!b.matches(frame, i)) this.moved[n++] = i
    }
    return this.moved.subarray(0, n)
  }

  private retainPoses() {
    if (!this.live.frame) return
    // An authored or reordered frame can reuse a simulation row for a new body.
    for (const body of this.ordered) void body.model
    this.table.detach(this.ordered)
    this.live.frame = undefined
  }

  private moveRows(frame: BoxFrame, rows: ArrayLike<number>) {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!
      const b = this.ordered[row]!
      b.setPose(frame, row)
      for (const s of b.slots) this.table.touch(s.item)
    }
    this.previous = frame
  }

  /** The authored frame shares its id column only on a pose edit.
   * Share the dirty rows with idle sensors after updating the transforms. */
  authored(frame: BoxFrame) {
    this.retainPoses()
    const before = this.previous
    const current = this.library === registryRevision()
    if (before === frame && current) return
    const rows = before ? changedCargoRows(before, frame) : null
    if (current && before && rows && frame.ids === before.ids) {
      this.poses.read(frame)
      this.moveRows(frame, rows)
      this.film.apply(frame.dressings, this.bodies)
    } else this.apply(frame, true)
    return { before, rows }
  }

  private sameShells(before: BoxFrame, frame: BoxFrame) {
    const old = before.deformations, next = frame.deformations
    if (!next?.length) return !old?.length
    if (!old || old.length !== next.length) return false
    for (let i = 0; i < next.length; i++) {
      const shell = next[i]!
      if (old[i]!.id !== shell.id || shell.positions.length !== PARCEL_VERTICES * 3 || !this.bodies.get(shell.id)?.soft) return false
    }
    return true
  }
  apply(frame: BoxFrame, authored = false) {
    const before = this.previous
    const rows = this.poses.read(frame)
    const revision = registryRevision()
    // A published delta guarantees stable identities and appearance. Shell vertices and
    // dressing geometry have their own timelines and can change without a pose update.
    const published = before && partPatchesSince(before, frame) ? before : undefined
    const stable = this.ordered.length === frame.count && this.library === revision
    if (stable && published && published.ids === frame.ids && published.halfExtents === frame.halfExtents &&
        published.kinds === frame.kinds && published.colors === frame.colors && published.partIds === frame.partIds &&
        published.shapes === frame.shapes && published.shapeRefs === frame.shapeRefs &&
        published.labels === frame.labels &&
        this.sameShells(published, frame)) {
      if (frame.deformations) for (const { id, positions } of frame.deformations) {
        this.table.deform(this.bodies.get(id)!.slots[0]!.item, positions)
      }
      if (published.positions !== frame.positions || published.quats !== frame.quats) {
        this.live.frame = frame
        this.live.version++
        if (frame.deformations?.length !== frame.count) this.table.bodies.stage(this.ordered, frame, rows, published.quats !== frame.quats)
      }
      this.previous = frame
      this.film.apply(frame.dressings, this.bodies)
      return
    }
    if (!published) {
      this.retainPoses()
      if (stable && !frame.deformations?.length && !before?.deformations?.length) {
        const changed = rows ?? this.poseChanges(frame)
        if (changed) {
          this.moveRows(frame, changed)
          this.film.apply(frame.dressings, this.bodies)
          return
        }
      }
    }
    this.layout(frame, revision, authored, published)
    this.previous = frame
    this.film.apply(frame.dressings, this.bodies)
  }

  private layout(frame: BoxFrame, revision: number, authored: boolean, published?: BoxFrame) {
    // A queued update refers to the old layout. The next complete pose
    // sample supersedes it, including rotations from an earlier step.
    const pending = published && this.table.bodies.detach(this.ordered)
    if (published && this.moved.length < frame.count) this.moved = new Uint32Array(frame.count)
    let moved = 0, rotated = !!pending
    const libraryChanged = this.library !== revision
    this.library = revision
    const seen = ++this.version
    const deformations = frame.deformations?.length ? new Map(frame.deformations.filter(d => d.positions.length === PARCEL_VERTICES * 3).map(d => [d.id, d.positions])) : undefined
    const { positions: p, halfExtents: half, quats: q } = frame
    for (let i = 0; i < frame.count; i++) {
      const id = frame.ids[i]!, partId = frame.partIds[i] ?? null, kind = frame.kinds[i]!
      const t = 3 * i, r = 4 * i, shape = frame.shapes?.[i] ?? null, label = frame.labels?.[i] ?? null
      const sx = half[t]! * 2, sy = half[t + 1]! * 2, sz = half[t + 2]! * 2
      const prior = this.ordered[i]
      let b = prior?.id === id ? prior : this.bodies.get(id)
      const deformation = deformations?.get(id)
      const ref = shape && kind === CARGO_KIND_PART ? frame.shapeRefs?.[shape] : undefined
      const replaced = b && kind === CARGO_KIND_PART && ((libraryChanged && b.pkg !== (ref && getPackage(ref.packageId))) ||
        (b.ref !== ref && JSON.stringify(b.ref) !== JSON.stringify(ref)))
      if (b && (replaced || b.kind !== kind || b.partId !== partId || b.shape !== shape || b.label !== label || !!deformation !== b.soft ||
          (b.painted && !sameTint(b, frame, t)) ||
          (b.wrap !== undefined && paperOf(b.wrap, ...b.tint) !== paperOf(b.wrap, frame.colors[t]!, frame.colors[t + 1]!, frame.colors[t + 2]!)) ||
          (!deformation && (sx !== b.size[0] || sy !== b.size[1] || sz !== b.size[2])))) {
        this.release(b)
        b = undefined
      }
      if (b) {
        if (published && !pending && !deformation) {
          const change = motion(published, b.row, frame, i)
          if (change) this.moved[moved++] = i
          if (change === 2) rotated = true
        }
        b.row = i
        if (kind === CARGO_KIND_PART) b.ref = ref
      }
      const tint: Vec3 = b && sameTint(b, frame, t) ? b.tint :
        [frame.colors[t]!, frame.colors[t + 1]!, frame.colors[t + 2]!]
      if (b && !deformation && b.tint === tint && (published || b.matches(frame, i))) {
        b.seen = seen
        this.ordered[i] = b
        continue
      }

      if (!b) {
        const rotation: Quat = [q[r]!, q[r + 1]!, q[r + 2]!, q[r + 3]!]
        const model = fromTRS([p[t]!, p[t + 1]!, p[t + 2]!], rotation)
        b = new Body(id, partId, kind, tint, [sx, sy, sz], shape, !!deformation, seen, i, this.live, model, rotation, label)
        if (partId) this.owners = undefined
        this.bodies.set(id, b)
        // Authored ids differ from the run's. The run numbers authored cargo from 1 in scene order,
        // so the authored row gives a present the same paper before, during and after Play.
        this.create(b, ref ?? (shape ? frame.shapeRefs?.[shape] : undefined), deformation, kind === CARGO_KIND_BOX && !!shape && isBag(frame.shapeRefs?.[shape]), authored ? i + 1 : id)
      } else {
        b.seen = seen
        if (!published) b.setPose(frame, i)
        for (const { item, tinted } of b.slots) {
          if (tinted && tint !== b.tint) this.tint(item, tint)
          if (deformation) {
            b.size[0] = sx
            b.size[1] = sy
            b.size[2] = sz
            this.table.deform(item, deformation)
            if (tint !== b.tint) this.table.move(item, identity)
          } else this.table.touch(item)
        }
        b.tint = tint
      }
      this.ordered[i] = b
    }
    this.ordered.length = frame.count
    if (this.bodies.size !== frame.count) {
      for (const b of this.bodies.values()) if (b.seen !== seen) this.release(b)
    }
    if (!published) return
    this.live.frame = frame
    this.live.version++
    // For a few moving rows, writing the instances costs less than
    // rebuilding the binding. A rotation needs a full basis as well.
    if (pending || moved * (rotated ? 3 : 5) > frame.count) {
      this.table.bodies.stage(this.ordered, frame, undefined, rotated)
    } else {
      for (let i = 0; i < moved; i++) {
        const body = this.ordered[this.moved[i]!]!
        for (const s of body.slots) this.table.touch(s.item)
      }
    }
  }

  clear() {
    this.table.bodies.detach(this.ordered)
    this.live.frame = undefined
    for (const b of this.bodies.values()) this.release(b)
    this.pending.clear()
    this.ordered.length = 0
    this.previous = undefined
    this.poses = new PoseCursor()
    this.film.apply(undefined, this.bodies)
  }
}
