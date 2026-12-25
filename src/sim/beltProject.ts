import { cargoView, CARGO_KIND_BOX } from '../core/frame'
import { motionTrig } from '../core/motionTrig'
import { hexToRgb } from '../core/math'
import { rigInclineRad } from '../core/conveyor/conveyorBeds'
import { packageSurfaceFriction } from '../core/conveyor/conveyorFriction'
import { linkHalfExtents, rigWorldPoses, type Quat, type RigParams, type Vec3 } from '../core/rig/rigPose'
import { canonicalAddress } from '../core/io/iecAddress'
import { signature } from './physicsSignature'
import { compileComponents, type ComponentOp, type DriveOp } from '../core/parts/componentProgram'
import type { PartPackage, RigGeometry } from '../core/parts/partPackage'
import { withProbePackage } from '../core/parts/partRegistry'
import { instantiatePartScript, resolvePartParams } from '../core/parts/partScript'
import type { ProjectJSON } from '../core/project/project'
import { rotateXZ } from '../core/transforms'
import { BOX_FRICTION, GROUND_SIZE, type SdkPart } from '../core/types'
import { zoneBoxes, type ZoneBox } from '../core/zoneBox'
import type { PanelControl } from './beltControls'
import { obstacles, resolveFixtures, type Fixture } from './beltObstacles'
import { beltProfile, pitchedDeck, type Panel } from './beltProfile'
import { BUILDING_FRICTION, GROUND_FRICTION } from './bodyFactory'
import { buildingBoxes, groundHalfExtent } from './buildingColliders'
import { rigBeams } from './cargoSensing'
import { fixedFeed } from './fixedFeed'
import type { SinkOp } from './sinkReadout'

export interface Body {
  id: string
  x: number
  y: number
  z: number
  hx: number
  hy: number
  hz: number
  yaw: number
  friction: number
}

export interface CaseSource extends Body {
  product: string
  mass: number
  color: [number, number, number]
}

export interface BladeStop extends Body {
  op: Extract<ComponentOp, { kind: 'jointActuator' }>
  pos: [number, number, number]
  geo: RigGeometry
  params: RigParams
  baseTop: number
  baseHx: number
}

export interface ProjectSpec {
  controls?: PanelControl[]
  stops?: BladeStop[]
  authored?: (CaseSource & { params: SdkPart['params'] })[]
  belts: (Body & { drive: DriveOp; panels?: Panel[] })[]
  solids: (Body & { pitch?: number; shape?: { q: Quat; half: Vec3 } })[]
  groundHalf?: number
  sinks: {
    id: string; op: SinkOp; zone: ZoneBox; precedingFeeds: number
  }[]
  eyes: {
    id: string; x: number; y: number; z: number; dx: number; dy: number; dz: number
    range: number; beam: string; lamp?: string; tag: string; normallyClosed: boolean; precedingFeeds: number; precedingSinks: number
    curtain?: Extract<ComponentOp, { kind: 'curtain' }>
    measurement?: 'distance' | Extract<ComponentOp, { kind: 'color' }>
  }[]
  spawners: (CaseSource & {
    runTag: string; periodSec: number; keepSpacing: boolean; rearm: boolean
    countTag: string; conveyor: string; disabled: boolean
  })[]
}

// A project can rename a package or keep its name after editing the script.
// Only lower implementations whose behavior and geometry have been verified.
type Device = 'fixture' | 'button' | 'tower' | 'curtain' | 'surfaceDrive' | 'boxFeed' | 'despawner' | 'presence' | 'color' | 'distance' | 'box' | 'marking' | 'jointActuator'
const supported = new Map<string, Device>([
  ['59482e2658184f458653dd4b26f96360f7a8c1303a09659ea4deaf99e9adc4d5', 'jointActuator'],
  ['9de5ea50e3bc9988211cb915b4af5f97b7f9603141d3ab48aebf09dc45696853', 'fixture'],
  ['4bc0a105f68652f842dc0b8e609ecfa50d61b3f746a2f489a750bc146c4996bb', 'color'],
  ['7e14b6674f076f618dff1831d963ea7b35f2c21c353bd13e701dfb025291ebbd', 'presence'],
  ['9bcb915fdf76a1098413ea82d89729b003e0c15a03f3575e625ecd3973ab2be6', 'fixture'],
  ['6b0fe849183860f645c3e9ec37c5eb3d19d0fdfbc7832cc51b16036da8926f61', 'marking'],
  ['a39b3019b2410e5c215f139c5986fdd66362bfd9700b66ef065f45f890cc5e05', 'distance'],
  ['e4c65ccd098e1bdec060af3bc01170d6698181669230737523af96e9d6bd3671', 'curtain'],
  ['c4c9d100db95fb508a4392a1be1fb33933c552a00ea157dd1ca3a61e8b47b145', 'fixture'],
  ['497974e0009587b033e79e7a1a035fef9b3c73ddc045e961575fb2eff4932b20', 'button'],
  ['ae0873a153532ba9b56b5a3527a194b62b80e61ed598f90337274cb5d23a5bd1', 'fixture'],
  ['6f8f07a9a7a568d5c30e6b784cb23954e427a764177be465a48239847b69ee39', 'fixture'],
  ['5520c8a80cf734afc78bd9d2ca80ac82317cc0c5b2b3e57d4ed39a721831120b', 'fixture'],
  ['0e8ee1eeb818547182174fa6bbda9af99910138cf91e852c144446538187777b', 'surfaceDrive'],
  ['7800d693f4eaa7f0500dc4696ce0c313121a78f4cc0abc936147c2ba37974fe3', 'jointActuator'],
  ['3d850fa17b23e86826881dcaab0118a0218151c903bd8ec807327913a87a625c', 'fixture'],
  ['edd378751ef231090dc6aefa2f4bf616a666590ac9d9d5b208367cfd10b2705c', 'color'],
  ['fcb8e95b57c562726cec01e8d17c24038daa8f215c4229b29be9bc1ea0d0c6b7', 'presence'],
  ['c90b754dce2b916760a3e71df245a6c9eda199aee4921f5c3566e283f4393114', 'fixture'],
  ['af9286e527ee22b333f6193e76b0e6cf2488a0e57112b2d65f9c0061788fc908', 'marking'],
  ['e6adfc99d7b7dbabdd0b7f3071cdb2b2cb476e611087f28f07d3088cf068cd66', 'distance'],
  ['3685393c713db5517e117cba675af0e95df4b9dd812b9fcc437ae07716c4d70b', 'curtain'],
  ['67dc7c228a206eeb2bd6d769362db6485bd4fda590033aca511272c9677c4641', 'fixture'],
  ['edb87448ecf8e51262ac372667033f9214db29a520123de76f3b75be25cb0c58', 'button'],
  ['3ba6df77dfbf679885d03eef3a81bb60208b54c9ac2681e4dc7bcb7973da711e', 'fixture'],
  ['6fb008a3b6cce7c0583d75e67553ad23c9c39245c60e19ae63ece7bef1d33e22', 'surfaceDrive'],
  ['67c95a5e4ac4251537292e9158d09decb045bfad5c24771a6ab7c98025e7c370', 'surfaceDrive'],
  ['b06ab3b072140c40162d0b67a15c7cf1d830ed4352fe1c43f0ece7d3c1717bfc', 'fixture'],
  ['67364bc222dc09433578bef306144a9a11a3807a955217c5a5451cf30f90a2b1', 'fixture'],
  ['4f138a9379a8a4c0bdfa834a17a6d6c6dd8f7603fa4407c8880c25478ec68fc4', 'fixture'],
  ['730b1a54cbe7109f4df2718308d223dc35cb51501225b2be56f9788dc26ba1aa', 'fixture'],
  ['7bf3a613a74d511309a54352c8de1b2a54d0b15ba60ba30e1e1bc6766a49d488', 'fixture'],
  ['5714a9a3fa12f6d329e3725bff4a856bccdb45b3b59869f46899784a0d7b739f', 'fixture'],
  ['d2e47b64631236fdcc24d74175d3f7a8aae020fc70088156b62dc7c087f88155', 'fixture'],
  ['51385d0eb9c23455f0c4e15a51bc3327f3c1a826b04c64fb907b068dd85e49d6', 'fixture'],
  ['1e6d834deee8fff19915df2596028f9ebf1df5a742b5d7e1cf44bf8108e1f249', 'fixture'],
  ['4cc0066c4efd89e1ebe95563e2d00009afbe74d1fbf0ff3622799ed4bdb31bd7', 'fixture'],
  ['e8643830c3e3356e77be5889fcb28af59401dba32296be8a41cb401abc4ff7c5', 'fixture'],
  ['8f4305a59399bcb224b2b48254cc20b8e3877ad75618dd97116bab00f292f28d', 'fixture'],
  ['92c787b78719411a70b1ff88f4a27bb6c207666225d1d6fcc18c3673891239f6', 'fixture'],
  ['382d43df88145d79c337f4e1ddf9348127690cf7d7c6f0bb7944184e2791c3b2', 'fixture'],
  ['d47ba4b775b4766d35972c102603ccd6d353d8055bab9c5449e6d5b9a6489008', 'button'],
  ['588201cc49bcc906c6d45316064cc04d0fd7a629116ca84d44e381025ada82db', 'tower'],
  ['12a307ab7cc97cd06126ba5a090eb215a2629dd4b5be1e4bec1f1959fd906489', 'tower'],
  ['7e0fdd62df4a5c52ea0ffa3252af99173adc7907d5b0b48ec9379d3304d5f359', 'curtain'],
  ['cfddbcae5baa7566068c5a785bd62404172b59518a89c1e7ed40ff199365a899', 'jointActuator'],
  ['5572534a3ed98c94c916ccea9261956d1fd48b634c1c44e42642dbdc087531c7', 'surfaceDrive'],
  ['6b3dfe1a69a3bb7e87a639cfd31bb22b1d7765ed826c903885a6e1ffa386b08b', 'surfaceDrive'],
  ['1d606fbd1613b0270d712af8639739c55d9ba2c57a0522990150f45e6ff3ea25', 'color'],
  ['e7c4a7dd556a49b3f2e119961cd316537207dd9948c2fefeb0da333d9259e498', 'color'],
  ['c61a76cdd3e06c6459a05496511c813a64919856104237e9763ab181ab2f5878', 'distance'],
  ['e397402bf73bbc5bb236b5003cb3b8a257b044a5b8048f7ae7363c28e47e8836', 'marking'],
  ['330da01ac62ebf7cbe1b58b556338e06ea1c7dd8fb617708c0f8f24caf62d694', 'despawner'],
  ['8019acba4a4fc014c4ebb689aa5809e7ddc54541dbae59f7d9925df47b2c2822', 'despawner'],
  ['e78fc81d60dc6e620dc374376b61a89ea29d7f4d4b3dc802385ae11b86bdb645', 'surfaceDrive'],
  ['d673a5f51a928366cb750695625e5a886eb5216435f69a5e83d8d0ae2a11d6b6', 'surfaceDrive'],
  ['fa6c6daaa6b7efbf8915c6cc4d7163706a0e53697a9c70a331526c15c9d9f0d5', 'surfaceDrive'],
  ['32275f8d019babd354685ef2f870dd63e877664cac13e3e98327fff4fe1385ec', 'boxFeed'],
  ['f3cc471a42939bc6644a816b8a9cddf735dd316b1307942da95d45bd938089c6', 'boxFeed'],
  ['0c33481bf75a083d1356bee6a1afa56d700efd8211e1d3f405be847a068b14d0', 'boxFeed'],
  ['0b6e91264db4beae133b0b4e2915ef378923f5e5d7803cfecad765dc51f9d0d8', 'boxFeed'],
  ['1ed990d0386a07a2cb47559f57d7c7a7ecf880461e3ae0a46ef06c6d95924aeb', 'presence'],
  ['2d5e81689ed3f6a60f1267775c8cd493b612dfd9c056d2000fe2f483914b7513', 'presence'],
  ['93fc3ca387e6cff0638ffd90f48d12fe46fec0999e27a4aa09d252292241b44d', 'box'],
  ['c4f7a9261a2311ffa4299d4627fe516d621ccc113e52e8be970404850e963a10', 'box'],
  ['1100e300670a944fb3b1ef44c7806c130c96a131ea7fb1679e9f41a712507568', 'box'],
  ['c0e0224ab527ee269a50b1a07e05c82c2bc798f32837e6cf53a8733e578e0e80', 'box'],
  ['7be0e0385b7578a416f9fd8d696616f59d8131fe7f091a74a26276d870d2c3a5', 'boxFeed'],
])

export function mayCompile(signatures: readonly string[]) {
  return signatures.every(hash => supported.has(hash))
}

const key = (name: string) => canonicalAddress(name) ?? name

function deckOf(part: SdkPart, pkg: PartPackage, p: ReturnType<typeof resolvePartParams>, op: DriveOp) {
  if (pkg.geometry.kind === 'rig') {
    if (op.surface !== 'roller' || op.sin !== 0 || (part.params.scale && part.params.scale !== 1))
      throw Error('Expected an unskewed roller on ' + part.id)
    const link = pkg.geometry.links.find(link => link.conveys)
    if (!link) throw Error('Missing roller deck on ' + part.id)
    const params = p as RigParams
    const angle = rigInclineRad(pkg.geometry, params)
    const pose = rigWorldPoses(pkg.geometry, {}, undefined, 1, params, angle).get(link.name)!
    const [hx, hy, hz] = linkHalfExtents(link, params)
    if (angle !== 0) return pitchedDeck(part, [{ x: pose.pos[0], y: pose.pos[1] + part.position[1],
      hx, hy, c: motionTrig.cos(angle), s: motionTrig.sin(angle) }], hz)
    return { hx, hy, hz, lx: pose.pos[0], ly: pose.pos[1], lz: pose.pos[2] }
  }
  if (!Array.isArray(p.segments) || !p.segments.length || typeof p.height !== 'number' || typeof p.width !== 'number')
    throw Error('Missing belt path on ' + part.id)
  const segments = p.segments.map(row => {
    if (!Array.isArray(row) || typeof row[0] !== 'number' || !(row[0] > 0) || typeof row[1] !== 'number' || !Number.isFinite(row[1]))
      throw Error('Expected a valid belt path on ' + part.id)
    return { length: row[0], tiltDeg: row[1] }
  })
  return beltProfile(part, segments, p.height, p.width)
}

type BeltProject = Pick<ProjectJSON, 'scene' | 'packages'>

export function beltLibrary(project: BeltProject) {
  return new Map([...(project.scene.packages ?? []), ...(project.packages ?? [])].map(pkg => [pkg.id, pkg]))
}

/** Compile the loaded project's own library once. The runtime only needs plain world-space rows. */
export function projectSpec(project: BeltProject, library = beltLibrary(project)): ProjectSpec {
  const verified = new Map<string, { pkg: PartPackage; kind: Device; hash: string }>()
  function stock(id: string) {
    const cached = verified.get(id)
    if (cached) return cached
    const pkg = library.get(id)
    const hash = pkg ? signature(pkg) : ''
    const kind = supported.get(hash)
    if (!pkg || !kind || pkg.cargo || pkg.holds || pkg.assembly || pkg.unit) {
      throw Error('Unsupported or modified project package ' + id)
    }
    const device = { pkg, kind, hash }
    verified.set(id, device)
    return device
  }

  // The verified component declarations contain no per-part callbacks.
  // Only their parameters and tag bindings vary between placements.
  const declarations = new Map<string, Parameters<typeof compileComponents>[0]>()
  function definition(pkg: PartPackage) {
    const cached = declarations.get(pkg.id)
    if (cached) return cached
    const { def, error } = instantiatePartScript(pkg.behavior)
    if (!def) throw Error(error)
    declarations.set(pkg.id, def)
    return def
  }

  const groundHalf = groundHalfExtent(project.scene.parts, GROUND_SIZE / 2)
  const spec: ProjectSpec = { belts: [], solids: [], eyes: [], spawners: [], sinks: [], groundHalf }
  const fixtures: Fixture[] = []
  for (const part of project.scene.parts) {
    if (part.type === 'group' || part.type === 'annotation') continue
    const { id, position: [x, y, z], rotationY: yaw } = part
    if (part.rotationX || part.rotationZ) throw Error('Unsupported tilt on ' + id)
    if (part.type === 'building') {
      for (const b of buildingBoxes(part)) spec.solids.push({ ...b, id, yaw, friction: BUILDING_FRICTION })
      continue
    }
    if (part.type !== 'part') throw Error('Unsupported part ' + id)
    const { pkg, kind, hash } = stock(part.packageId)
    if (kind === 'marking') continue
    if (kind === 'fixture') {
      fixtures.push({ part, pkg, hash, bed: false })
      continue
    }
    if (kind === 'box') {
      const box = withProbePackage(pkg, probe => cargoView({ ...part, packageId: probe.id }))
      if (!box || box.kind !== CARGO_KIND_BOX || box.softParcel || Object.keys(box.attributeTypes).length || box.code)
        throw Error('Expected an unmarked rigid case on ' + id)
      const [hx, hy, hz] = box.halfExtents
      ;(spec.authored ??= []).push({ id, x, y, z, hx, hy, hz, yaw, product: pkg.id, mass: box.mass,
        friction: BOX_FRICTION, color: hexToRgb(box.color), params: part.params })
      continue
    }
    const p = resolvePartParams(pkg.params, part.params)
    if (pkg.commsParam && !p[pkg.commsParam]) throw Error('Unsupported disabled communications on ' + id)
    if (kind === 'tower' || kind === 'presence' || kind === 'distance' || kind === 'color')
      obstacles(spec.solids, part, pkg, p as RigParams)
    if ((kind === 'button' || kind === 'tower') && pkg.geometry.kind === 'rig') {
      if (typeof p.tag !== 'string') throw Error('Expected a control tag on ' + id)
      ;(spec.controls ??= []).push({ part, geo: pkg.geometry, source: pkg.behavior, params: p as RigParams,
        output: kind === 'button' ? key(p.tag) : '' })
      continue
    }
    if (kind === 'boxFeed') {
      // Only the default product uses the feed's box dimensions and mass. Other settings can select soft cargo.
      const feed = typeof p.product === 'string' && p.product === pkg.params.product?.default
        ? fixedFeed('boxFeedWithModel', p, key, p.product) : undefined
      if (!feed || typeof p.product !== 'string' || stock(p.product).kind !== 'box' || p.productSettings ||
          (p.release !== 'interval' && p.release !== 'enable') || typeof p.height !== 'number' ||
          typeof p.length !== 'number' || typeof p.width !== 'number' || !feed.request.mass ||
          !feed.request.offset || !feed.request.color || feed.run in Object.prototype || feed.count in Object.prototype) {
        throw Error('Expected a fixed interval box feed on ' + id)
      }
      const hy = p.height / 2
      spec.spawners.push({ id, x, y: y + feed.request.offset[1] + hy, z, hx: p.length / 2, hy, hz: p.width / 2,
        yaw: yaw + (feed.request.yaw ?? 0), friction: BOX_FRICTION, product: p.product,
        runTag: feed.run, countTag: feed.count, conveyor: feed.conveyor, disabled: p.disable === true,
        mass: feed.request.mass, color: feed.request.color, ...feed.timing })
      continue
    }
    const ops = compileComponents(definition(pkg), p, key)
    const op = ops?.length === 1 ? ops[0] : undefined
    if (kind === 'surfaceDrive' && op?.kind === kind) {
      const { lx, ly, lz, ...box } = deckOf(part, pkg, p, op)
      const offset = rotateXZ(lx, lz, yaw)
      fixtures.push({ part, pkg, hash, bed: true })
      spec.belts.push({ id, x: x + offset.x, y: y + ly, z: z + offset.z, ...box, yaw,
        friction: packageSurfaceFriction(pkg, p), drive: op })
    } else if (kind === 'jointActuator' && op?.kind === kind && pkg.geometry.kind === 'rig') {
      const geo = pkg.geometry, params = p as RigParams
      const blade = geo.links.find(l => l.name === 'collider')!, base = geo.links.find(l => l.name === 'baseCollider')!
      const poses = rigWorldPoses(geo, {}, undefined, 1, params)
      const [hx, hy, hz] = linkHalfExtents(blade, params)
      const [baseHx, baseHy] = linkHalfExtents(base, params)
      const [lx, ly, lz] = poses.get(blade.name)!.pos
      const offset = rotateXZ(lx, lz, yaw)
      const baseTop = y + poses.get(base.name)!.pos[1] + baseHy
      ;(spec.stops ??= []).push({ id, pos: part.position, x: x + offset.x, y: y + ly, z: z + offset.z,
        yaw, hx, hy, hz, baseHx, baseTop, geo, params, op, friction: blade.friction ?? GROUND_FRICTION })
    } else if (kind === 'despawner' && op?.kind === kind && pkg.geometry.kind === 'rig') {
      const zone = zoneBoxes(part, pkg.geometry, 1).find(z => z.name === op.zone)
      if (!zone || zone.overlap || zone.inv) throw Error('Expected a stationary centre zone on ' + id)
      spec.sinks.push({ id, op, zone, precedingFeeds: spec.spawners.length })
    } else if (kind === 'curtain' && op?.kind === kind && pkg.geometry.kind === 'rig') {
      const row = rigBeams(part, pkg.geometry, 1, p).filter(b => b.link === op.beam)
      if (!row.length) throw Error('Missing curtain rays on ' + id)
      for (const [i, ray] of row.entries()) {
        const [bx, by, bz] = ray.origin
        const [dx, dy, dz] = ray.dir
        spec.eyes.push({ id, x: bx, y: by, z: bz, dx, dy, dz, range: Math.min(ray.range, op.range),
          beam: ray.name, curtain: op, tag: i ? '' : op.tag, normallyClosed: true,
          precedingFeeds: spec.spawners.length, precedingSinks: spec.sinks.length })
      }
    } else if ((kind === 'presence' || kind === 'color' || kind === 'distance') && op?.kind === kind &&
      pkg.geometry.kind === 'rig' && (kind !== 'presence' || p.mode === 'diffuse') && (op.kind === 'color' || !op.mark)) {
      const beam = rigBeams(part, pkg.geometry, 1, p).find(b => b.name === op.beam)
      if (!beam) throw Error('Missing beam on ' + id)
      const [bx, by, bz] = beam.origin
      const [dx, dy, dz] = beam.dir
      spec.eyes.push({ id, x: bx, y: by, z: bz, dx, dy, dz, range: Math.min(beam.range, op.range),
        beam: op.beam, lamp: op.lamp, tag: op.tag, normallyClosed: op.kind !== 'color' && op.nc,
        measurement: op.kind === 'color' ? op : op.kind === 'distance' ? 'distance' : undefined,
        precedingFeeds: spec.spawners.length, precedingSinks: spec.sinks.length })
    } else throw Error('Unsupported device or settings on ' + id)
  }
  if (fixtures.length) resolveFixtures(spec.solids, fixtures)
  return spec
}
