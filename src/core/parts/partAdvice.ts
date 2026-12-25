// What is worth telling the author of a part that bakes: where its model and colliders sit against the footprint
// placement and snapping read, and the mistakes that load without an error and then do nothing or do the wrong
// thing. The check-part CLI and the agent's check_part and save_part_definition all read this, so a new
// check is written once. Advice never refuses a part.

import { drawnElsewhere, emptyBox, growBox, isEmpty, meshLinkBox, meshLinkNodeNames, nodeRefExtras, parseGlb, wholeSceneDoubles, type Box3Like } from '../glbBox'
import { scriptedArmJoints } from '../flow/robotCarries'
import { editDistance } from '../editDistance'
import { evalPartGeometry } from '../geometry/geometryEval'
import { rigSurface } from '../geometry/rigSurface'
import { laneObstructions, portsOffDeck, restDecks, straightBedMisfit, type LaneLoad, type LanePort } from '../rig/rigDecks'
import { rigIdleJoints, robotDeclOfScript } from '../robot/robotIk'
import { arrayInstanceDeltas, linkHalfExtents, qApply, resolvedMeshScale, rigWorldPoses, type LinkPose, type RigParams } from '../rig/rigPose'
import { rigRestExtent } from '../rig/rigExtent'
import { rigLinkEmitsBody } from '../rig/rigLinkBody'
import { rigSolids } from '../rig/rigSolids'
import { createSdkPart } from '../scene/scene'
import { hostFactWarnings } from './hostFacts'
import { partFootprint } from './partGeometry'
import { unusedLocaleKeys } from './partLocales'
import type { PartAsset, PartPackage, RigLink } from './partPackage'
import { partLocalPorts } from './partPorts'
import { withProbePackage } from './partRegistry'
import { compilePartScript, resolvePartParams } from './partScript'

/** a box in the part's own frame, in metres */
export interface AdviceBox {
  x: [number, number]
  y: [number, number]
  z: [number, number]
}

export interface PartAdvice {
  /** something that is probably a mistake, each with the fix */
  warnings: string[]
  /** a choice the author may have made on purpose, and what the other choice gives */
  notes: { kind: 'noBed' | 'scriptedArm' | 'nodeDrawsChildren' | 'oneTurnJoint' | 'oneJobRobot'; text: string }[]
  /** the part at default params as placement, snapping and the Inspector see it, and what that is read from */
  footprint?: AdviceBox
  footprintFrom?: string
  /** why the footprint could not be measured */
  footprintProblem?: string
  /** a rig measured apart from its declared bounds: what is drawn, and what is solid, at rest */
  measured?: { model?: AdviceBox; colliders?: AdviceBox }
  /** posable array links, which stand where the behavior puts them and are left out of `measured` */
  posableRows?: string[]
  /** the joints a script that declares no robot moves its gripper through */
  scriptedArm?: string[]
}

const round = (n: number): number => Math.round(n * 1000) / 1000
const AX = ['x', 'y', 'z'] as const
const TOL = 0.02

/**
 * The advice for a baked package. `glb` hands over a model asset's bytes, or null when they are not at hand; a mesh
 * link whose model cannot be read is left out of the measure. The package need not be registered. `loads` are the
 * cargo the part is made for, [length, width, height] (m): its lanes are judged for the widest and the tallest, and
 * without any for the smallest case the app makes.
 */
export function partAdvice(pkg: PartPackage, glb: (asset: PartAsset) => Uint8Array | null = () => null, loads: readonly (readonly [number, number, number])[] = []): PartAdvice {
  return withProbePackage(pkg, (probe) => adviceFor(probe, glb, loads))
}

function adviceFor(pkg: PartPackage, glb: (asset: PartAsset) => Uint8Array | null, loads: readonly (readonly [number, number, number])[]): PartAdvice {
  const advice: PartAdvice = { warnings: [], notes: [] }
  const warn = (text: string): void => void advice.warnings.push(text)
  const failed = (what: string, e: unknown): void => warn(`could not ${what}: ${e instanceof Error ? e.message : String(e)}`)
  const geo = pkg.geometry
  const rig = geo.kind === 'rig' ? geo : null
  const unused = unusedLocaleKeys(pkg)
  if (unused.length > 0) warn(`translations of settings or options this part does not have, which are never shown: ${unused.slice(0, 8).join(', ')}${unused.length > 8 ? ` and ${unused.length - 8} more` : ''}`)
  const defaults = resolvePartParams(pkg.params, {}) as unknown as RigParams
  const probe = createSdkPart(pkg, 'advice-probe', [0, 0, 0])

  // A declared conveyor bed's plan is the bed itself (its length and width params). A machine's bounds (a negative
  // `bottom`) add the body's height and give the sides a neighbour merges onto (core bedBodyBounds).
  if (pkg.conveyor?.bed) advice.footprintFrom = `the ${pkg.conveyor.bed} conveyor bed (its length/width params)${rig && (rig.bounds?.bottom ?? 0) < 0 ? ". The bounds add the body's height, and their width is where a side merge stands" : ''}`
  else if (rig) advice.footprintFrom = rig.bounds ? 'the declared bounds, each side moving with the links as params resize them' : rigRestExtent(rig, defaults) ? 'its links at rest (no bounds declared)' : 'a default 1 m box (no bounds declared, and a model link core cannot measure: declare bounds)'
  try {
    const fp = partFootprint(probe)
    const cx = fp.cx ?? 0
    const cz = fp.cz ?? 0
    advice.footprint = { x: [round(cx - fp.hx), round(cx + fp.hx)], y: [round(fp.y0), round(fp.y1)], z: [round(cz - fp.hz), round(cz + fp.hz)] }
  } catch (e) {
    advice.footprintProblem = `could not measure the default instance: ${e instanceof Error ? e.message : String(e)}`
  }
  const arm = scriptedArmJoints(pkg)
  if (arm.length > 0) {
    advice.scriptedArm = arm
    advice.notes.push({
      kind: 'scriptedArm',
      text: `the script moves a gripper through ${arm.length} joints: ${arm.join(', ')}. Declared as a \`robot\`, the host's controller runs the arm from waypoints and jobs kept as params, and the line graph reads where it picks and places: docs/part-authoring-guide.md "Robots: let the host run the controller"`,
    })
  }

  // A robot taught one job needs no job number: with the command tag left unnamed, Execute runs job 1. A line that
  // names a tag for it has to write 1 there from the program, a tag the machine's own interface may not have.
  if (pkg.params.commandTag && robotDeclOfScript(pkg.behavior)) {
    const rows = defaults.jobs
    const jobs = new Set(Array.isArray(rows) ? rows.map((r) => (Array.isArray(r) ? r[0] : undefined)) : [])
    if (jobs.size === 1) {
      advice.notes.push({
        kind: 'oneJobRobot',
        text: 'the robot has one job: with `commandTag` left unnamed on the placed part, Execute runs it, and the program writes no job number',
      })
    }
  }

  if (rig) {
    // A revolute joint limited to 0..one turn is usually a shaft that turns without end (a drum, a roller, a
    // rotor): a model's exporter writes such a joint with limits of one turn. Posed from the script, its angle has to
    // be wrapped by hand. A joint limited to half a turn each way (a door, a wrist) is positioned, and left alone.
    const TURN = Math.PI * 2
    const turning = rig.joints.filter((j) => j.type === 'revolute' && !j.servo && !j.mimic && Math.abs(j.min) < 0.05 && Math.abs(j.max - TURN) < 0.05).map((j) => j.name)
    if (turning.length > 0) {
      const one = turning.length === 1
      advice.notes.push({
        kind: 'oneTurnJoint',
        text: `${turning.join(', ')}: limited to 0..one turn. If ${one ? 'it turns' : 'they turn'} without end, give ${one ? 'it' : 'each'} a \`servo\` with \`modulo\` 6.283185307179586 and run it with \`ctx.servos.<name>.moveVelocity\`: the host wraps the angle and ramps the speed, so the script keeps no angle of its own (docs/part-authoring-guide.md "Servos: let the host run the motion")`,
      })
    }
  }

  if (rig) {
    // what geometry() draws at default params: measured below, and checked for solids a rig cannot have
    const drawn = evalPartGeometry(pkg.behavior, resolvePartParams(pkg.params, {})) ?? []
    const fp = advice.footprint

    // Measure the rig apart from `bounds`: for a rig the footprint is the declared bounds, so it cannot say the model
    // sits somewhere else. FK at default params, in the pose the part stands in until it is commanded (a joint's
    // `rest`, a posable rig's idle pose, else 0), places each collider box and everything drawn: each mesh
    // link's GLB box, each visible box and cylinder link, and what geometry() draws on the link it rides (the root
    // when it names none, as the host does). An arrayed link counts every copy of its fixed row.
    if (fp) {
      try {
        const idle = rigIdleJoints(rig, rig.posable === true ? robotDeclOfScript(pkg.behavior) : null, defaults)
        const poses = rigWorldPoses(rig, idle, undefined, 1, defaults)
        const assets = new Map((pkg.assets ?? []).map((a) => [a.id, a]))
        const glbs = new Map<string, ReturnType<typeof parseGlb>['json'] | null>()
        const glbOf = (id: string): ReturnType<typeof parseGlb>['json'] | null => {
          if (!glbs.has(id)) {
            const asset = assets.get(id)
            const bytes = asset ? glb(asset) : null
            glbs.set(id, bytes ? parseGlb(bytes).json : null)
          }
          return glbs.get(id) ?? null
        }
        const place = (box: Box3Like, pose: Pick<LinkPose, 'pos' | 'quat'>, into: Box3Like): void => {
          for (let i = 0; i < 8; i++) {
            const r = qApply(pose.quat, [i & 1 ? box.max[0]! : box.min[0]!, i & 2 ? box.max[1]! : box.min[1]!, i & 4 ? box.max[2]! : box.min[2]!])
            growBox(into, [r[0] + pose.pos[0], r[1] + pose.pos[1], r[2] + pose.pos[2]])
          }
        }
        /** a link's box at each copy of its row (one, when it is not arrayed), as rigSolids places them */
        const placeLink = (box: Box3Like, l: RigLink, pose: Pick<LinkPose, 'pos' | 'quat'>, into: Box3Like): void => {
          if (!l.array) return place(box, pose, into)
          for (const delta of arrayInstanceDeltas(l.array, defaults, { worldPos: [0, 0, 0], worldRotY: 0 }, l.showParam)) {
            const d = qApply(pose.quat, delta)
            place(box, { pos: [pose.pos[0] + d[0], pose.pos[1] + d[1], pose.pos[2] + d[2]], quat: pose.quat }, into)
          }
        }
        // A node or a material a mesh link names that its model file does not have. None is an error to the host:
        // the link draws nothing, hides nothing, or keeps its own material.
        for (const l of rig.links) {
          if (l.shape.kind !== 'mesh') continue
          const json = glbOf(l.shape.asset)
          if (!json) continue
          const names = (list: unknown): string[] => (Array.isArray(list) ? list.flatMap((x: { name?: unknown }) => (typeof x?.name === 'string' && x.name !== '' ? [x.name] : [])) : [])
          const nodes = names(json.nodes)
          const missing = (field: string, name: string, known: readonly string[], what: string, effect: string): void => {
            if (known.includes(name)) return
            const near = known.find((k) => k.toLowerCase() === name.toLowerCase()) ?? known.find((k) => editDistance(k.toLowerCase(), name.toLowerCase()) <= 2)
            warn(`link "${l.name}": ${field} names "${name}", which is not a ${what} of the model${near ? ` (did you mean "${near}"?)` : ''}: ${effect}`)
          }
          if (l.shape.node !== undefined) missing('node', l.shape.node, nodes, 'node', 'the link draws nothing')
          if (l.shape.keepNode !== undefined) missing('keepNode', l.shape.keepNode, nodes, 'node', 'the link draws the whole model')
          for (const n of l.shape.hideNodes ?? []) missing('hideNodes', n, nodes, 'node', 'it hides nothing')
          const mats = names(json.materials)
          for (const m of Object.keys(l.shape.materials ?? {})) missing('materials', m, mats, 'material', 'nothing is remapped')
          for (const lamp of l.lamps ?? []) {
            if (lamp.material !== undefined && lamp.material !== '' && l.shape.materials?.[lamp.material] === undefined) missing('lamp material', lamp.material, mats, 'material', `lamp "${lamp.name ?? l.name}" lights nothing`)
          }
        }
        const model = emptyBox()
        const colliders = emptyBox()
        const childNodes: string[] = [] // per `node` link: the nodes under its own that it draws too
        // a posable array's copies stand wherever the behavior puts them (round a sorter's chain), so their rest row
        // says nothing about the part's size: they and what geometry() hangs on them are left out of the measure
        const shown = (l: RigLink): boolean => (!l.showParam || defaults[l.showParam] !== false) && !l.array?.posable
        const posable = rig.links.filter((l) => l.array?.posable).map((l) => l.name)
        // `hidden` hides a link's render group, so the link and every link under it draw nothing. They still collide.
        const byName = new Map(rig.links.map((l) => [l.name, l]))
        const drawnLink = (l: RigLink): boolean => {
          for (let at: RigLink | undefined = l, hops = 0; at && hops <= rig.links.length; at = at.parent !== undefined ? byName.get(at.parent) : undefined, hops++) {
            if (at.hidden) return false
          }
          return true
        }
        if (posable.length > 0) advice.posableRows = posable
        for (const l of rig.links) {
          const pose = poses.get(l.name)
          if (!pose || !shown(l)) continue
          if (l.shape.kind === 'mesh' && drawnLink(l)) {
            const json = glbOf(l.shape.asset)
            const carved = { ...l.shape, drawnElsewhere: drawnElsewhere(rig.links, l) }
            const b = json ? meshLinkBox(json, carved) : null
            const extras = json ? nodeRefExtras(json, carved) : []
            // a spinNodes or slideNodes name the link does not draw moves nothing, with no error at run time
            for (const key of ['spinNodes', 'slideNodes'] as const) {
              const list = l.shape[key]
              if (!json || !list) continue
              const drawn = meshLinkNodeNames(json, carved)
              const lost = [...new Set(list.flatMap((sp) => sp.nodes))].filter((n) => !drawn.has(n))
              if (lost.length > 0) warn(`link "${l.name}": ${key} names ${lost.slice(0, 6).map((n) => `"${n}"`).join(', ')}${lost.length > 6 ? ` and ${lost.length - 6} more` : ''}, which this link does not draw (not a node of the model, or taken out by \`hideNodes\`, \`keepNode\` or another link), so nothing ${key === 'spinNodes' ? 'turns' : 'slides'}`)
            }
            // a whole-scene link still draws a node that a `node` link of the same model names
            if (json && l.shape.node === undefined) {
              const asset = l.shape.asset
              const named = rig.links.flatMap((o) => (o !== l && o.shape.kind === 'mesh' && o.shape.asset === asset && o.shape.node !== undefined ? [o.shape.node] : []))
              const twice = wholeSceneDoubles(json, carved, named)
              if (twice.length > 0) warn(`link "${l.name}" draws the whole model, and with it ${twice.slice(0, 6).map((n) => `"${n}"`).join(', ')}${twice.length > 6 ? ` and ${twice.length - 6} more` : ''}, which a \`node\` link also draws: the piece shows twice, once where the model has it and once on its link. Add ${twice.length === 1 ? 'it' : 'them'} to this link's \`hideNodes\``)
            }
            if (extras.length > 0) childNodes.push(`${l.name} (node ${l.shape.node}) also draws ${extras.slice(0, 6).join(', ')}${extras.length > 6 ? ` and ${extras.length - 6} more` : ''}`)
            // node scaling stretches the mesh about the link origin, per axis (a leg grown to the stand height)
            const f = l.shape.sizeParams ? resolvedMeshScale(l.shape.sizeParams, defaults) : [1, 1, 1]
            if (b) placeLink({ min: b.min.map((v, k) => v * f[k]!) as Box3Like['min'], max: b.max.map((v, k) => v * f[k]!) as Box3Like['max'] }, l, pose, model)
          }
          if (l.shape.kind === 'surface' && drawnLink(l)) placeLink(rigSurface(l.shape, defaults), l, pose, model)
          // a box or cylinder is drawn as well as solid, so it is model too, unless `hidden` (a collision-only barrier)
          const primitive = l.shape.kind === 'box' || l.shape.kind === 'cylinder'
          const h = linkHalfExtents(l, defaults)
          const own: Box3Like = { min: [-h[0], -h[1], -h[2]], max: [h[0], h[1], h[2]] }
          if (primitive && drawnLink(l)) placeLink(own, l, pose, model)
          // a conveying deck is a conveyor body of its own, as large as its link
          if (l.conveys && primitive && l.collision !== 'none') placeLink(own, l, pose, colliders)
        }
        // the link bodies a run builds (rigSolids), in the idle pose
        for (const s of rigSolids(rig, defaults, defaults, idle)) {
          if (!s.posable) place({ min: [-s.he[0], -s.he[1], -s.he[2]], max: [s.he[0], s.he[1], s.he[2]] }, s, colliders)
        }
        // geometry(): each submesh's box in its link's frame (an instanced bank: the template's box at every instance,
        // scaled, turned and moved), placed by that link's rest pose. A link a showParam hides hides what rides it.
        const ROOT = { pos: [0, 0, 0], quat: [0, 0, 0, 1] } as unknown as Pick<LinkPose, 'pos' | 'quat'>
        const linkByName = new Map(rig.links.map((l) => [l.name, l]))
        for (const part of drawn) {
          const at = part.link !== undefined ? linkByName.get(part.link) : undefined
          if (at && (!shown(at) || !drawnLink(at))) continue
          const pose = at ? poses.get(at.name) : ROOT
          if (!pose) continue
          const own = emptyBox()
          const pos = part.desc.positions
          for (let i = 0; i < pos.length; i += 3) growBox(own, [pos[i]!, pos[i + 1]!, pos[i + 2]!])
          if (isEmpty(own)) continue
          if (part.instances === undefined) {
            place(own, pose, model)
            continue
          }
          const inLink = emptyBox()
          for (const inst of part.instances) {
            const sc = inst.scale ?? [1, 1, 1]
            const q = inst.quaternion ?? [0, 0, 0, 1]
            for (let i = 0; i < 8; i++) {
              const c = [i & 1 ? own.max[0]! : own.min[0]!, i & 2 ? own.max[1]! : own.min[1]!, i & 4 ? own.max[2]! : own.min[2]!] as const
              const r = qApply(q as Parameters<typeof qApply>[0], [c[0] * sc[0]!, c[1] * sc[1]!, c[2] * sc[2]!])
              growBox(inLink, [r[0] + inst.position[0]!, r[1] + inst.position[1]!, r[2] + inst.position[2]!])
            }
          }
          if (!isEmpty(inLink)) place(inLink, pose, model)
        }
        const fpBox = { min: [fp.x[0], fp.y[0], fp.z[0]], max: [fp.x[1], fp.y[1], fp.z[1]] }
        const fmt = (b: Box3Like): AdviceBox => ({ x: [round(b.min[0]!), round(b.max[0]!)], y: [round(b.min[1]!), round(b.max[1]!)], z: [round(b.min[2]!), round(b.max[2]!)] })
        if (!isEmpty(model)) advice.measured = { model: fmt(model) }
        if (childNodes.length > 0) {
          advice.notes.push({
            kind: 'nodeDrawsChildren',
            text: `a mesh link that names a \`node\` draws the nodes under it too: ${childNodes.join('; ')}. List under the link's \`hideNodes\` any that are not part of the piece (a model's collider meshes), or give a moving one a link of its own`,
          })
        }
        // A declared conveyor bed's footprint is the bed (its length and width params), and bounds do not change it,
        // so advice to edit bounds could never clear. Hardware past the bed (a guard lip, an indicator head) is in the
        // measured box and left to the author.
        if (!isEmpty(model) && !pkg.conveyor?.bed) {
          // X/Z: bounds are centred on the origin unless they declare centerX / centerZ, so an overflow is either an
          // off-centre model or bounds too small. Say which, and both fixes: a mounted device's origin is a mount
          // point by design.
          for (const k of [0, 2] as const) {
            const lo = model.min[k]!
            const hi = model.max[k]!
            if (lo >= fpBox.min[k]! - TOL && hi <= fpBox.max[k]! + TOL) continue
            const size = hi - lo
            const span = fpBox.max[k]! - fpBox.min[k]!
            const c = (lo + hi) / 2
            const field = k === 0 ? 'length' : 'width'
            const centre = k === 0 ? 'centerX' : 'centerZ'
            warn(
              `the model spans ${AX[k]} ${round(lo)}..${round(hi)} but the bounds ${AX[k]} ${round(fpBox.min[k]!)}..${round(fpBox.max[k]!)}: ` +
                (size <= span + TOL && Math.abs(c) > TOL
                  ? `centre the model (offset the top-level links by ${round(-c)} on ${AX[k]}, or use fitHeight), or - if the origin is a mount point on purpose - set bounds.${centre} to ${round(c)}`
                  : `set bounds.${field} to ${round(size)} and bounds.${centre} to ${round(c)} (npm run edit-rig -- <folder> --fit-bounds fits every side to the model)`),
            )
          }
          if (model.min[1]! < fpBox.min[1]! - TOL) warn(`the model reaches down to y = ${round(model.min[1]!)}, below the bounds (from ${round(fpBox.min[1]!)}): set bounds.bottom to ${round(model.min[1]!)} (npm run edit-rig -- <folder> --fit-bounds fits every side to the model)`)
          if (model.max[1]! > fpBox.max[1]! + TOL) warn(`the model reaches up to y = ${round(model.max[1]!)}, above the bounds (to ${round(fpBox.max[1]!)}): set bounds.top to ${round(model.max[1]!)} (npm run edit-rig -- <folder> --fit-bounds fits every side to the model)`)
        }
        if (!isEmpty(colliders)) {
          advice.measured = { ...advice.measured, colliders: fmt(colliders) }
          // a collider a little proud of the mesh is common and deliberate (a blade's contact face); 5 cm is a mistake.
          // With posable rows left out the model is not the whole part, so a collider past it says nothing.
          if (!isEmpty(model) && posable.length === 0) {
            for (let k = 0; k < 3; k++) {
              if (colliders.min[k]! < model.min[k]! - 0.05) warn(`a collider reaches ${AX[k]} = ${round(colliders.min[k]!)}, past the model (${AX[k]} from ${round(model.min[k]!)})`)
              if (colliders.max[k]! > model.max[k]! + 0.05) warn(`a collider reaches ${AX[k]} = ${round(colliders.max[k]!)}, past the model (${AX[k]} to ${round(model.max[k]!)})`)
            }
          }
        }
      } catch (e) {
        failed('measure the rig', e)
      }
    }

    // On a rig, geometry() only draws: its solids are its links, so a drawn submesh asking to be solid (or to be a
    // side guard) loads and then does nothing.
    const meshes = compilePartScript(pkg.behavior).meshes
    const solid = (meshes ?? drawn).filter((p) => p.collision !== undefined || p.sideGuard !== undefined).length
    if (solid > 0) warn(`${meshes ? `the draw block has ${solid} mesh(es)` : `geometry() draws ${solid} submesh(es)`} with \`collision\` or \`sideGuard\`, but on a rig part drawn meshes are render-only: cargo passes through them. Make each solid a link (a box link collides as itself; a guard wall is a box link with \`sideGuard: 'left' | 'right'\`)`)

    // Link rotations and revolute joint limits are radians. A value past a full turn is almost always degrees, which
    // loads and leaves the link at a random-looking angle (a label edge-on, so it reads as missing).
    const TURN = 2 * Math.PI + 1e-6
    const asRad = (v: number): number => round((v * Math.PI) / 180)
    for (const l of rig.links) {
      const r = l.rotation
      if (Array.isArray(r) && r.some((v) => Math.abs(v) > TURN)) warn(`link "${l.name}": rotation [${r.join(', ')}] turns more than a full turn; rotation is in radians. If you meant degrees, that is [${r.map(asRad).join(', ')}]`)
    }
    for (const j of rig.joints) {
      if (j.type !== 'revolute') continue
      // a joint may turn more than once (a drum, a spool), so only a whole number past a turn reads as degrees
      const over = (['min', 'max'] as const).filter((k) => typeof j[k] === 'number' && Math.abs(j[k]) > TURN && Number.isInteger(j[k]) && !j.servo?.modulo)
      if (over.length > 0) warn(`joint "${j.name}": ${over.map((k) => `${k} ${j[k]}`).join(', ')} is more than a full turn; a revolute joint's limits are in radians. If you meant degrees, that is ${over.map((k) => `${k} ${asRad(j[k])}`).join(', ')}. A joint that turns without end is a servo with \`modulo\` 2π, run with \`ctx.servos[name].moveVelocity(...)\`, and a joint that follows it by \`mimic\` turns on with it`)
    }

    try {
      // A fixed solid standing up through a conveying deck stops the cargo riding it, and the run only shows a jam.
      // Which way cargo runs on each deck: along each port, and along X through a straight bed, whose two ends are
      // where neighbours join and which is centred on the origin with its surface at y = 0.
      const lanePorts: LanePort[] = partLocalPorts(probe).map((p) => ({ at: [p.x, p.y, p.z], out: [p.outX, p.outZ], width: p.width }))
      if (pkg.conveyor?.bed === 'straight' && fp) lanePorts.push({ at: [0, 0, (fp.z[0] + fp.z[1]) / 2], out: [1, 0], width: fp.z[1] - fp.z[0] })
      const load: LaneLoad | undefined = loads.length > 0 ? { width: Math.max(...loads.map((l) => l[1])), height: Math.max(...loads.map((l) => l[2])) } : undefined
      const sized = load ? `the ${round(load.width)} m wide, ${round(load.height)} m high load` : 'a case'
      for (const o of laneObstructions(rig, defaults, lanePorts, load)) {
        if (o.past !== undefined) {
          warn(`link "${o.link}" is solid up to y = ${round(o.topY)}, just under the top of the conveying link "${o.deck}" (y = ${round(o.surfaceY)}), and ${o.past > 1e-4 ? `reaches ${round(o.past)} m past an end of the deck` : 'ends at an end of the deck'}: cargo rides a few mm into a deck, so cargo coming on from a neighbour catches on its end. Lower it 10 mm or more under the deck top, or set \`collision: 'none'\` if it is only drawn`)
          continue
        }
        if (o.free !== undefined) {
          const left = o.free < 0.001 ? 'with the wall across from it closes it: no cargo gets by' : `leaves ${round(o.free)} m of it: ${load ? `${sized} does not fit` : 'less than half the lane'}`
          warn(`link "${o.link}" comes ${round(o.inset)} m into the lane of the conveying link "${o.deck}" from its side${o.hang !== undefined ? `, ${round(o.hang)} m over its top,` : ''} and ${left}. Move it out of the lane, or set \`collision: 'none'\` if it is only drawn${load ? '' : '. Check with the load the part is made for: --load <length>x<width>x<height>'}`)
          continue
        }
        if (o.hang !== undefined) {
          warn(`link "${o.link}" hangs ${round(o.hang)} m over the conveying link "${o.deck}" (top at y = ${round(o.surfaceY)}), inside its lane: ${sized} runs into it. Raise it, move it out of the lane, or set \`collision: 'none'\` if it is only drawn`)
          continue
        }
        warn(`link "${o.link}" is solid up to y = ${round(o.topY)} inside the lane of the conveying link "${o.deck}" (top at y = ${round(o.surfaceY)}): cargo on the deck runs into it. Lower it to the deck top, move it out of the lane, or set \`collision: 'none'\` if it is only drawn`)
      }
      // Other conveyors snap to a declared bed, never to a deck. A straight bed is centred on the origin with its
      // surface at y = 0, so a model that keeps its own origin has its decks somewhere else.
      if (pkg.conveyor?.bed === 'straight' && fp) {
        const length = fp.x[1] - fp.x[0]
        const m = straightBedMisfit(rig, defaults, length)
        if (m?.offCentre) warn(`the conveying decks are not where the straight bed is (the bed is centred on the origin, with its surface at y = 0): another conveyor would snap to the bed and miss them. Add [${m.shift.map(round).join(', ')}] to the offset of every top-level link`)
        if (m?.wrongLength) warn(`the conveying decks are ${round(m.length)} m long but the straight bed is ${round(length)} m: another conveyor would butt an end the decks do not have. Set the length param's default (and min and max, when the model fixes it) to ${round(m.length)}`)
      } else if (!pkg.conveyor?.bed && restDecks(rig, defaults).length > 0) {
        advice.notes.push({ kind: 'noBed', text: 'no `conveyor.bed`, so other conveyors do not snap to this part: docs/part-authoring-guide.md "A machine that conveys"' })
      }
      // A port is where a neighbour's end is seated, so a deck has to carry cargo to it.
      for (const o of portsOffDeck(rig, defaults, partLocalPorts(probe).map((p) => ({ name: p.name, at: [p.x, p.y, p.z] })))) {
        const where = o.gap > 0.02 ? `${round(o.gap)} m from the edge of` : `${round(Math.abs(o.rise))} m ${o.rise > 0 ? 'above' : 'below'} the top of`
        warn(`port "${o.port}" is ${where} the nearest conveying link "${o.deck}": a conveyor seated on the port stands where cargo does not arrive. Move the port's "at" to the deck's edge, on its top.`)
      }
    } catch (e) {
      failed('check the conveying lanes', e)
    }

    // A part with no collision body at all cannot stop, carry or push anything: usually a mesh-only import.
    if (!rig.links.some((l) => rigLinkEmitsBody(l, defaults) || l.conveys || l.zone)) {
      warn('no link builds a collision body (mesh links are visual-only unless they declare `collision`): cargo will pass through this part')
    }
  }

  // The facts the host hands a drawn part through fixed-name params (a guard opening, a beam hole, a merge's wall):
  // one the part leaves out never reaches it, with no error (hostFacts.ts)
  try {
    for (const w of hostFactWarnings(pkg, probe)) warn(w)
  } catch (e) {
    failed('check the host-fed params', e)
  }
  return advice
}
