import { PARCEL_TRIANGLES, parcelRestPositions } from '../core/parcelMesh'
import { parcelRadius } from './softParcel'
import { LAYER_MOVING } from './layers'
import { cargoKindPieces, writePieces } from '../core/beamCast'
import { cargoPiecesBounds, type CargoPiece } from '../core/cargoBody'
import { capsOfKind, cargoFriction, viewFriction, cargoKindProduct, cargoRefKey, cargoView, CARGO_KIND_PALLET, kindSpawnRef, partChildren, unitMembers, unitStart } from '../core/frame'
import { hexToRgb } from '../core/math'
import { unitPiecesOf } from '../core/parts/partPackage'
import { listPackages } from '../core/parts/partRegistry'
import { palletFootprint, palletStandardSize } from '../core/pallet'
import { linkCollisionBox, resolvedGrabReach, resolvedGrabZone, resolvedGripTakes, shapeHalfExtents } from '../core/rig/rigPose'
import { BOX_RESTITUTION, type PartInstance } from '../core/types'
import { buildPartCargoShape } from './bodyFactory'
import { spawnRequest } from './cargoPort'
import { solidOwners } from './cargoContacts'
import { packageMaterialColor } from './cargoLoads'
import { builtinKind, deviceSpec, variableFeed, type BehaviorOutput } from './embeddedBehavior'
import type { Shape } from './rigidWorld'
import type { SimWorld } from './world'

function parcelSpec(half: [number, number, number], bagFill?: number) {
  if (bagFill !== undefined) {
    return { soft: true, shell: { layer: LAYER_MOVING, radius: parcelRadius(half), vertices: [], triangles: [], fill: bagFill } }
  }
  return { soft: true, shell: { layer: LAYER_MOVING, radius: parcelRadius(half),
    vertices: Array.from(parcelRestPositions(half)), triangles: Array.from(PARCEL_TRIANGLES) } }
}

function sensor(pieces: readonly CargoPiece[] | null) {
  if (!pieces) return []
  const result = new Float64Array(pieces.length * 10)
  writePieces(result, 0, pieces)
  return Array.from(result)
}

// Preserve local poses as doubles. A wrapper composes the pieces into one
// collider before the solver rounds its shape to single precision.
function pieces(shape: Shape) {
  const code = { box: 0, cylinder: 1, capsule: 2, hull: 3, ball: 4 }
  return shape.map(piece => ({
    pose: [...(piece.pos ?? [0, 0, 0]), ...(piece.quat ?? [0, 0, 0, 1])],
    geometry: [piece.facet ?? 0, code[piece.kind], ...piece.half, piece.points?.length ?? 0,
      ...(piece.points?.flatMap(p => [p.x, p.y, p.z]) ?? [])],
  }))
}

/** Export the authored stock, product definitions and grip geometry once.
 * The live feed clocks, body ids and ownership belong to the Rust world. */
export function cargoConfig(world: ReturnType<SimWorld['initialBindings']>, project: { scene: { parts: PartInstance[] } }) {
  const registry = world.cargo
  const refs = new Map(registry.shapeRefs)
  const solids = [...solidOwners(world.sources)].map(([id, owner]) => [id, owner.name])
  const loadTypes = new Map<string, string>()
  for (const pkg of listPackages()) {
    const pallet = unitPiecesOf(pkg)?.pallet
    if (pallet && (!loadTypes.has(pallet) || pkg.id < loadTypes.get(pallet)!)) loadTypes.set(pallet, pkg.id)
  }
  const rows = new Map<string, number>()
  const stacked = new Map<string, number[]>()
  world.boxes.forEach((b, i) => {
    if (b.partId) rows.set(b.partId, i)
    if (b.ownerId) {
      if (!stacked.has(b.ownerId)) stacked.set(b.ownerId, [])
      stacked.get(b.ownerId)!.push(i)
    }
  })
  const children = partChildren(project.scene.parts)
  const units = []
  for (const part of project.scene.parts) {
    const start = unitStart(part)
    if (!start) continue
    const filed = unitMembers(project.scene.parts, part.id, children).map(m => rows.get(m.id)).filter(i => i !== undefined)
    units.push({ id: part.id, join: start.join, filed, stacked: stacked.get(part.id) ?? [], marks: start.marks,
      product: part.type === 'part' ? part.packageId : null, dress: start.dress })
  }
  const stock = world.boxes.map(b => {
    return {
      id: b.id, body: b.key, anchor: b.unit?.members[0]?.id ?? 0, marks: b.marks,
      local: b.local && [...b.local.p, ...b.local.q],
      spec: {
        ...(b.soft && parcelSpec([b.hx, b.hy, b.hz], b.bagFill)),
        ...(b.code && { code: { ...b.code, params: registry.shapeRefs.get(b.shapeKey!)!.params } }),
        product: b.product, half: [b.hx, b.hy, b.hz], kind: b.kind, caps: b.caps,
        color: b.color, partId: b.partId ?? b.ownerId, owned: !!b.ownerId, shape: b.shapeKey,
        mass: b.mass, friction: b.friction, sensor: sensor(b.pieces),
        pieces: pieces(registry.cargoShape(b.kind, b.hx, b.hy, b.hz, b.shapeKey)),
      },
    }
  })
  const grips = [], feeds = [], dispensers = [], wrappers = []
  const parts = new Map(project.scene.parts.flatMap(p => p.type === 'part' ? [[p.id, p] as const] : []))
  for (const r of world.contactRigs) {
    const id = r.rec.partId
    if (!id) continue
    for (const link of r.geo.links) {
      if (!link.grip) continue
      const zone = resolvedGrabZone(link, r.params)
      grips.push({
        id, name: link.name, scale: r.scale, zone: !!zone,
        half: zone?.half ?? shapeHalfExtents(link.shape, linkCollisionBox(link)),
        offset: zone?.offset ?? [0, 0, 0], reach: zone ? 0 : resolvedGrabReach(link, r.params),
        seat: resolvedGripTakes(link),
      })
    }
    const behavior = builtinKind(r.rec.handle)
    if (behavior === 'wrapper') {
      wrappers.push({ id, color: packageMaterialColor(parts.get(id)?.packageId ?? null, 'film'), height: r.rec.pos[1] })
    }
    if (behavior === 'dispenser') {
      const [x, y, z] = palletFootprint(palletStandardSize(r.params.palletSize))
      const kind = CARGO_KIND_PALLET
      const ref = kindSpawnRef(kind, [x, y, z])
      const shape = cargoRefKey(ref.packageId, ref.params)
      refs.set(shape, ref)
      dispensers.push({
        id, pos: r.rec.pos, fwd: r.rec.fwd,
        spec: {
          product: cargoKindProduct(kind), half: [x / 2, y / 2, z / 2], kind, caps: capsOfKind(kind),
          color: hexToRgb(String(r.params.palletColor ?? '#ffffff')), shape,
          mass: r.params.mass, friction: cargoFriction(kind), sensor: sensor(cargoKindPieces(kind, x / 2, y / 2, z / 2)),
          pieces: pieces(registry.cargoShape(kind, x / 2, y / 2, z / 2)),
        },
      })
    }
  }
  for (const b of world.behaviors) {
    const device = deviceSpec(b.handle)
    const varied = variableFeed(b.handle)
    const feed = device?.feed ?? varied
    const source = device?.ops.find(op => op.kind === 'spawner')
    const s: BehaviorOutput['spawns'][number] | undefined = feed?.request ??
      (source?.product ? spawnRequest(source) : undefined)
    if (!s || !b.partId) continue
    if (!s.part) throw Error('Missing native feed product for ' + b.partId)
    const view = cargoView({ id: '', type: 'part', packageId: s.part, position: [0, 0, 0], rotationY: 0, params: s.params ?? {} })
    if (!view) throw Error('Unsupported native feed product ' + s.part)
    const [hx, hy, hz] = view.halfExtents
    const floor = view.body && cargoPiecesBounds(view.body.pieces)?.min[1]
    const shape = view.body ? buildPartCargoShape(view.body.pieces) : registry.cargoShape(view.kind, hx, hy, hz)
    const params = view.body?.params ?? s.params ?? {}
    const key = view.body?.key ?? cargoRefKey(s.part, params)
    refs.set(key, { packageId: s.part, params })
    const binding = {
      id: b.partId, pos: b.pos, fwd: b.fwd,
      spec: {
        ...(view.softParcel && parcelSpec([hx, hy, hz], view.bagFill)),
        ...(Object.keys(view.attributes).length && { attributes: view.attributes }),
        ...(view.code && { code: { ...view.code, params } }),
        product: s.part, half: view.halfExtents, kind: view.kind, caps: view.caps,
        shape: key, color: s.color ?? hexToRgb(view.color),
        mass: s.mass ?? view.mass, friction: viewFriction(view), pieces: pieces(shape),
        sensor: sensor(view.body?.pieces ?? cargoKindPieces(view.kind, hx, hy, hz)),
      },
    }
    // Component spawners keep their clock in the device and only need a product binding.
    if (feed) feeds.push({
      ...binding, ...(varied && { pallet: varied.pallet, variation: varied.variation }), run: feed.run, count: feed.count, conveyor: feed.conveyor, ...feed.timing,
      disabled: !!parts.get(b.partId)?.params?.disable, offset: s.offset, yaw: s.yaw ?? 0, floor: s.base ? floor ?? -hy : 0,
    })
    else dispensers.push(binding)
  }
  return { restitution: BOX_RESTITUTION, stock, units, grips, feeds, dispensers, wrappers, solids,
    shapeRefs: Object.fromEntries(refs), loadTypes: Object.fromEntries(loadTypes) }
}
