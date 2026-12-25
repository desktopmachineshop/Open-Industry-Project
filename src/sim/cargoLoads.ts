// Product state and unit loads, the stateless half: a piece's marks, the load standing in a zone, a film web's
// path, and composing a unit's pieces into the pose rows. CargoRegistry (cargoRegistry.ts) holds the units, dressings and rows themselves.
import { resolveRigPoses } from './rigKinematics'
import { fitLoad, webCorner, wrapAnchor, wrapLoad, wrapReach } from '../core/cargoWrap'
import type { CargoChanges } from '../core/cargoChanges'
import type { CargoRegistry } from './cargoRegistry'
import type { FilmBox, WrapBody } from '../core/cargoWrap'
import { CARGO_CAP_LOAD_BASE } from '../core/frame'
import type { CargoView, FrameDressing } from '../core/frame'
import type { CargoMarkValue } from '../core/parts/partPackage'
import { reportPartDiagnostic } from '../core/parts/partDiagnostics'
import { getPackage } from '../core/parts/partRegistry'
import { POSE_STRIDE, qApply, qConjugate, rigLinkIndex } from '../core/rig/rigPose'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import type { BehaviorRecord, LiveBox, RigInstance, UnitLoad } from './worldTypes'

/** every live cargo body as the load measure sees it (core/cargoWrap), row for row with boxes */
export function wrapBodies(boxes: readonly LiveBox[], snap: Float32Array): WrapBody[] {
  const out: WrapBody[] = []
  for (let i = 0; i < boxes.length; i++) out.push(wrapBodyAt(boxes, snap, i))
  return out
}

function wrapBodyAt(boxes: readonly LiveBox[], snap: Float32Array, i: number): WrapBody {
  const box = boxes[i]!
  const o = i * 7
  const pos: Vec3 = [snap[o] as number, snap[o + 1] as number, snap[o + 2] as number]
  const quat: Quat = [snap[o + 3] as number, snap[o + 4] as number, snap[o + 5] as number, snap[o + 6] as number]
  return { pos, quat, half: [box.hx, box.hy, box.hz] }
}

/** {@link wrapBodies} again into `bodies`, which was read for the rows `was`: an entry for the same body keeps its
 *  arrays and takes the new pose, and `was` becomes `boxes` */
export function refreshWrapBodies(bodies: WrapBody[], was: LiveBox[], boxes: readonly LiveBox[], snap: Float32Array, changed?: CargoChanges): void {
  const n = boxes.length
  const count = changed?.length ?? n
  for (let j = 0; j < count; j++) {
    const i = changed ? changed.rows[j]! : j
    const box = boxes[i]!
    const o = i * 7
    const b = bodies[i]
    if (b === undefined || was[i] !== box) {
      bodies[i] = {
        pos: [snap[o] as number, snap[o + 1] as number, snap[o + 2] as number],
        quat: [snap[o + 3] as number, snap[o + 4] as number, snap[o + 5] as number, snap[o + 6] as number],
        half: [box.hx, box.hy, box.hz],
      }
      was[i] = box
      continue
    }
    const p = b.pos
    const q = b.quat
    if (p[0] === snap[o] && p[1] === snap[o + 1] && p[2] === snap[o + 2]
      && q[0] === snap[o + 3] && q[1] === snap[o + 4] && q[2] === snap[o + 5] && q[3] === snap[o + 6]) continue
    p[0] = snap[o] as number
    p[1] = snap[o + 1] as number
    p[2] = snap[o + 2] as number
    q[0] = snap[o + 3] as number
    q[1] = snap[o + 4] as number
    q[2] = snap[o + 5] as number
    q[3] = snap[o + 6] as number
  }
  bodies.length = n
  was.length = n
}

/** Reactive sensors compare readings by identity. A changed mark needs a new
 * object even when the load is clamped at exactly the same distance. */
export function writeMarks(target: UnitLoad | LiveBox, marks: Readonly<Record<string, CargoMarkValue>>): void {
  for (const k of Object.keys(marks)) {
    if (target.marks?.[k] === marks[k]) continue
    target.marks = { ...target.marks, ...marks }
    return
  }
}

/** A new product starts with its attributes as its marks, and the code printed on it. */
export function startAttributes(box: LiveBox, view: CargoView): void {
  if (Object.keys(view.attributeTypes).length) box.attrTypes = view.attributeTypes
  if (Object.keys(view.attributes).length) box.marks = { ...view.attributes }
  if (view.code) box.code = view.code
}

/** leave marks on a piece: on its unit when it is joined (so they apply to the whole load), else on the piece. A
 *  mark of a declared product attribute must be of its kind; one that is not is refused and reported against the
 *  machine that made it (`by`), rather than turning an authored boolean into a string mid-run. */
export function markPiece(box: LiveBox, marks: Readonly<Record<string, CargoMarkValue>>, by: BehaviorRecord | undefined, simTime: number): void {
  const types = box.unit ? unitAttrTypes(box.unit) : box.attrTypes
  let ok: Record<string, CargoMarkValue> = marks as Record<string, CargoMarkValue>
  if (types) {
    ok = {}
    for (const [k, v] of Object.entries(marks)) {
      const t = types[k]
      if (t && typeof v !== t) {
        if (by?.partId) reportPartDiagnostic({ source: 'step', partId: by.partId, message: `mark '${k}' refused: the product declares it a ${t}, not a ${typeof v}`, simTime })
        continue
      }
      ok[k] = v
    }
  }
  writeMarks(box.unit ?? box, ok)
}

/** the attribute kinds that bind a unit's marks: every piece's declared ones (a unit load's own come with Step 2) */
export function unitAttrTypes(unit: UnitLoad): Record<string, 'boolean' | 'number' | 'string'> | null {
  let out: Record<string, 'boolean' | 'number' | 'string'> | null = unit.attrTypes ?? null
  for (const m of unit.members) if (m.attrTypes) out = { ...m.attrTypes, ...(out ?? {}) }
  return out
}

interface ZoneLoad {
  anchor: WrapBody
  rows: number[]
  box: FilmBox | null
}

/** A wrapper fits the same stationary stack on successive turns. The grid reuses its row
 *  arrays, so keep a copy and compare the current poses even when the cells stay the same. */
export class LoadFitCache {
  private rev = -1
  private row = -1
  private readonly rows: number[] = []
  private poses = new Float32Array(0)
  private fit: ZoneLoad | null = null

  read(rev: number, row: number, rows: readonly number[], snap: Float32Array) {
    if (rev !== this.rev || row !== this.row || rows.length !== this.rows.length) return null
    for (let j = 0; j < rows.length; j++) {
      const i = rows[j]!
      if (i !== this.rows[j]) return null
      for (let k = 0; k < 7; k++) if (snap[i * 7 + k] !== this.poses[j * 7 + k]) return null
    }
    return this.fit
  }

  save(rev: number, row: number, rows: readonly number[], snap: Float32Array, fit: ZoneLoad): void {
    this.rev = rev
    this.row = row
    this.rows.length = 0
    if (this.poses.length < rows.length * 7) this.poses = new Float32Array(rows.length * 7)
    for (let j = 0; j < rows.length; j++) {
      const i = rows[j]!
      this.rows.push(i)
      for (let k = 0; k < 7; k++) this.poses[j * 7 + k] = snap[i * 7 + k]!
    }
    this.fit = fit
  }
}

/** The load in a zone, found the same way by every product-state op: its anchor (the lowest pallet the zone
 *  holds, else the lowest body) and everything resting on it (core/cargoWrap wrapLoad), anchor first, with the box
 *  a dressing is fitted to. A body with nothing on it is a load of one and is dressed over its own box (a load that
 *  arrives as one body); a bare pallet is not a load, and its box is null. Null when the zone holds no cargo. */
export function loadInZone(
  rows: readonly number[],
  snap: Float32Array,
  boxes: readonly LiveBox[],
  grid?: Pick<CargoRegistry, 'rowsNear' | 'listRev'>,
  cache?: LoadFitCache,
): ZoneLoad | null {
  const cands = rows.map((i) => ({ index: i, y: snap[i * 7 + 1]!, pallet: (boxes[i]!.caps & CARGO_CAP_LOAD_BASE) !== 0 }))
  const a = wrapAnchor(cands)
  if (a < 0) return null
  const pallet = (boxes[a]!.caps & CARGO_CAP_LOAD_BASE) !== 0
  const anchor = wrapBodyAt(boxes, snap, a)
  // The zone picks the anchor. Its stack can extend beyond the zone, especially on a tilted pallet.
  let candidates = null
  if (grid) {
    const [x, y, z] = anchor.pos
    let dy = 0
    for (let i = 0; i < boxes.length; i++) dy = Math.max(dy, Math.abs(snap[i * 7 + 1]! - y))
    const r = wrapReach(anchor, dy)
    if (r !== null) candidates = grid.rowsNear(x - r, z - r, x + r, z + r)
  }
  if (grid && candidates && cache) {
    const saved = cache.read(grid.listRev, a, candidates, snap)
    if (saved) return saved
  }
  const w = wrapLoad(a, { length: boxes.length, poses: snap, candidates, boxes }, pallet)
  const fit = { anchor, rows: [a, ...(w?.members ?? [])], box: w ? w.box : pallet ? null : fitLoad(0, [], [anchor], false) }
  if (grid && candidates && cache) cache.save(grid.listRev, a, candidates, snap, fit)
  return fit
}

/** one of a package's materials as a LINEAR rgb (what a dressing is drawn in); a light grey when it has no such material */
export function packageMaterialColor(pkgId: string | null, material: string): [number, number, number] {
  const m = pkgId ? getPackage(pkgId)?.materials?.find((x) => x.id === material) : undefined
  return m?.color ? [m.color[0], m.color[1], m.color[2]] : [0.8, 0.8, 0.8]
}

// The web of a dressing this tick: from the roll (the named link's pose as the rig was last posed, so the web
// leaves the roll where it is drawn) to the corner of the dressing it trails back to. The roll's travel is taken in
// the load's frame, so the web trails the same way whether the roll goes round a standing load (a rotary arm) or
// the load turns in front of a standing roll (a turntable). Null on the first tick a roll is seen, and while
// neither moves, when there is no direction of travel to trail.
export function filmWeb(
  rigs: readonly RigInstance[],
  webRollPrev: WeakMap<BehaviorRecord, [number, number]>,
  b: BehaviorRecord,
  web: { link: string; offset: [number, number, number]; height: number },
  anchor: WrapBody,
  film: FrameDressing,
): FrameDressing['web'] | null {
  const rig = rigs.find((r) => r.rec === b)
  const li = rig?.applied ? rigLinkIndex(rig.geo).get(web.link) : undefined
  if (!rig || li === undefined) return null
  const o = li * POSE_STRIDE
  const p = rig.poseBuf ?? resolveRigPoses(rig)
  const d = qApply([p[o + 3]!, p[o + 4]!, p[o + 5]!, p[o + 6]!], web.offset)
  const roll: [number, number] = [p[o]! + d[0], p[o + 2]! + d[2]]
  const y0 = p[o + 1]! + d[1]
  // into the anchor's frame to find the corner, and back out to draw it
  const inv = qConjugate(anchor.quat)
  const v = qApply(inv, [roll[0] - anchor.pos[0], 0, roll[1] - anchor.pos[2]])
  const r: [number, number] = [v[0], v[2]]
  const q = webRollPrev.get(b)
  webRollPrev.set(b, r)
  if (!q || (q[0] === r[0] && q[1] === r[1])) return null
  const corner = webCorner(film, r, [r[0] - q[0], r[1] - q[1]])
  const w = qApply(anchor.quat, [corner[0], 0, corner[1]])
  return { from: roll, to: [anchor.pos[0] + w[0], anchor.pos[2] + w[2]], y0, y1: y0 + web.height }
}
