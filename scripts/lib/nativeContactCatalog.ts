import { readFileSync } from 'node:fs'
import { conveyorEndsOf } from '../../src/core/parts/partGeometry'
import { canonicalJson } from '../../src/core/canonicalJson'
import { sha256Hex } from '../../src/core/sha256'
import { manifestOfPackage, type PartPackage } from '../../src/core/parts/partPackage'
import { instantiatePartScript, resolvePartParams } from '../../src/core/parts/partScript'
import { isOipScript } from '../../src/core/parts/oipSource'
import { compileScript } from '../../src/core/parts/oipBackend'
import type { DrawProgram } from '../../src/core/geometry/procedural'
import { oipDeclaration } from '../../src/core/parts/oipCompiler'
import { SCENE_VERSION, type SceneJSON, type SdkPart } from '../../src/core/types'
import { mayCompile } from '../../src/sim/beltProject'
import initContacts from '../../src/sim/contactModule'
import { nativeScene, structureSnap } from '../../src/sim/nativeScene'
import { captureLayout, worldBindings } from '../../src/sim/nativeWorldPlan'
import { signature } from '../../src/sim/physicsSignature'
import { SimWorld } from '../../src/sim/world'

// The contact templates contain geometry. The Rust component binder can
// change a device's controls without replacing that geometry.
function drawingBinding(pkg: PartPackage) {
  if (pkg.geometry.kind !== 'drawn' || pkg.conveyor || !isOipScript(pkg.behavior)) return
  const { draw } = JSON.parse(compileScript(pkg.behavior)) as { draw?: DrawProgram }
  if (!draw) return
  // A visual-only mesh has no placement work in either solver.
  return draw.meshes.some(mesh => mesh.collision) ? draw : false
}

function deviceBinding(pkg: PartPackage) {
  if (!isOipScript(pkg.behavior)) return
  const { def } = instantiatePartScript(pkg.behavior)
  if (!def?.components) return
  const script = oipDeclaration(def)
  const params = Object.fromEntries(Object.entries(pkg.params).map(([key, spec]) =>
    [key, { type: spec.type, dir: spec.dir, stType: spec.stType, length: spec.length }]))
  const geometry = JSON.stringify(pkg.geometry)
  const fields = new Set<string>()
  function collect(value: unknown) {
    if (!value || typeof value !== 'object') return
    for (const [key, v] of Object.entries(value)) {
      if (typeof v === 'object') collect(v)
      else if ((key.endsWith('Param') || key === 'runFrom') && typeof v === 'string' && !geometry.includes(JSON.stringify(v))) fields.add(v)
    }
  }
  collect(def.components)
  return { fields: [...fields], params, components: def.components, joints: def.joints, lamps: def.lamps,
    grippers: def.grippers, program: script?.program, bindings: script?.bindings }
}

// These controllers have additional deck, magazine or reader bindings.
// Their moving links and contact shapes still use the authored rig.
function motionRig(pkg: PartPackage) {
  if (pkg.geometry.kind !== 'rig') return
  switch (pkg.id) {
    case 'oip.agv':
    case 'oip.barcode-scanner':
    case 'oip.chain-transfer':
    case 'oip.pallet-dispenser':
    case 'oip.turntable-conveyor':
    case 'oip.flex-conveyor':
      return pkg.geometry
  }
}

// Revisions of a built-in that run exactly as the current one does with its new
// settings at their defaults. A project's unchanged copy keeps the stock layout.
const EARLIER: Record<string, string[]> = {
  'oip.barcode-scanner': ['10622-wpoeqk5qxn'], // before the facing check
  'oip.box': ['2966-2d2dlujx1nx'], // before printed codes
  'oip.box-spawner': ['14536-1u61owdpckk', '20793-tbqcde4byx'], // before the placement settings, and before the IDs
}

function earlierPackages(id: string) {
  return EARLIER[id]?.map(file => JSON.parse(readFileSync('test-corpus/parts/' + id + '/' + file + '.json', 'utf8')) as PartPackage)
}

/** The source of a package as a project folder stores it, without derived script links or metadata. */
function authoredDigest(pkg: PartPackage) {
  const { id, geometry, materials, conveyor, commsParam, holds, cargo, assembly, ports } = manifestOfPackage(pkg)
  return sha256Hex(canonicalJson({ id, geometry, materials, conveyor, ports, commsParam, snap: structureSnap(pkg.snap),
    holds, cargo, assembly, behavior: pkg.behavior.replace(/\r\n/g, '\n') }))
}

// Use the same authored source as the editor. The catalog stores local geometry
// and port references, never simulated state or recorded motion.
export async function contactCatalog(packages: PartPackage[]) {
  const module = await initContacts()
  const scene: SceneJSON = { version: SCENE_VERSION, parts: [], packages }
  const identities = nativeScene(scene).packages
  function compile(part: SdkPart) {
    const scene: SceneJSON = { version: SCENE_VERSION, parts: [part] }
    const capture = captureLayout(module)
    const poses: number[][] = []
    capture.module.capturePlacement = (p, q) => poses.push([...p, ...q])
    const world = new SimWorld(capture.module, scene, { hz: 60 })
    try {
      const layout = capture.finish(world.contactWorldId)
      if (poses.length !== layout.bodies.length) throw Error('Incomplete native body placement')
      const n = Math.max(0, ...layout.decks.map(([, base, count]) => base! + count!))
      layout.facets.length = n
      const { parts, cargo } = worldBindings(world, { scene }, layout, null)
      return { parts, cargo, poses, layout }
    } finally {
      world.dispose()
    }
  }

  return packages.map((pkg, index) => {
    const part: SdkPart = { type: 'part', id: 'unit', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} }
    const row = compile(part)
    const defaults = resolvePartParams(pkg.params, {})
    const ends = conveyorEndsOf(part).map(e => [e.x, e.y, e.z, e.outX, e.outZ])
    const stand = Object.entries(pkg.params).find(([, spec]) => spec.rest === 'surfaceBelow')
    const tagFields = Object.entries(pkg.params).flatMap(([param, spec]) => spec.type === 'tag' ? [{ ...spec, param }] : [])
    const device = deviceBinding(pkg)
    const ports: Record<string, string[]> = Object.create(null)
    // Accept a tag substitution only if the complete plan differs exclusively
    // at the marked string fields. Some bindings add a new component instead.
    const clean = JSON.stringify(row)
    for (const { param: name } of tagFields) {
      if (device?.fields.includes(name)) continue
      const marker = 'OipNativePort'
      try {
        const variant = compile({ ...part, params: { [name]: marker } })
        const paths: string[] = []
        function collect(value: unknown, path: string) {
          if (value === marker) paths.push(path)
          if (value && typeof value === 'object') {
            for (const [k, v] of Object.entries(value)) collect(v, path + '/' + k.replaceAll('~', '~0').replaceAll('/', '~1'))
          }
        }
        collect(variant, '')
        if (paths.length && JSON.stringify(variant, (_, v) => v === marker ? defaults[name] : v) === clean) ports[name] = paths
      } catch { /* A tag which changes the device layout needs the full compiler. */ }
    }
    const { commsParam } = manifestOfPackage(pkg)
    const snap = structureSnap(pkg.snap)
    const authored = authoredDigest(pkg)
    const earlier = earlierPackages(pkg.id)?.map(authoredDigest)
    // Shape overrides change both the contact bodies and the links carrying
    // them. Send the authored rig to the same binder as project-local parts.
    const rig = pkg.geometry.kind === 'rig' && !pkg.conveyor && !row.cargo.stock.length &&
      (row.parts[0]?.kind === 'passive' || device) &&
      !pkg.geometry.links.some(link => link.conveys || link.zone?.counts === 'overlap')
    return { ...identities[index], name: pkg.name, authored, earlier, defaults,
      stand: stand && { param: stand[0], min: stand[1].min }, ports, tagFields, commsParam, device, ends, snap,
      motionRig: motionRig(pkg),
      draw: row.parts[0]?.kind === 'passive' ? drawingBinding(pkg) : undefined,
      geometry: rig ? pkg.geometry : undefined, mayGuide: mayCompile([signature(pkg)]), ...row }
  })
}
