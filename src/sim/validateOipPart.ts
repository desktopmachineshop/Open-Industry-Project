import { flexStations } from '../core/conveyor/flexPath'
import { hostCopy } from '../core/hostCopy'
import { compileComponents, type ComponentOp } from '../core/parts/componentProgram'
import { oipController } from '../core/parts/oipCompiler'
import type { ParamSchema, ParamValue } from '../core/parts/partApi'
import type { PackageManifest } from '../core/parts/partPackage'
import { compilePartScript, instantiatePartScript, resolvePartParams } from '../core/parts/partScript'
import { createRobot, robotDeclOf } from '../core/robot/robotController'
import { bindComponentLimits } from './componentLimits'
import { tagKey } from './tagBindings'
import { finishPartValidation, type PartDeclarations, type PartDiagnostic, type ValidatePartResult } from './validatePartCore'

function names(v: unknown): string[] {
  const c = hostCopy(v)
  return Array.isArray(c) ? c.filter((x): x is string => typeof x === 'string') : []
}

function checkController(kind: string, params: Record<string, ParamValue>): void {
  if (kind === 'scanner') {
    if (typeof params.codeMark !== 'string' || typeof params.readTag !== 'string' || typeof params.countTag !== 'string' ||
        typeof params.codeTag !== 'string' || typeof params.labelTag !== 'string' ||
        !['boolean', 'undefined'].includes(typeof params.checkFacing) || !['string', 'undefined'].includes(typeof params.noReadTag)) {
      throw Error('Invalid controller parameters for scanner')
    }
  } else if (kind === 'flex') {
    flexStations(params.points as number[][], 16)
  }
}

/** Validate an OIP Script part purely via Rust compilation and component binding, without the legacy JS runtime. */
export function validateOipPart(manifest: PackageManifest, behaviorSource: string): ValidatePartResult {
  const diagnostics: PartDiagnostic[] = []
  if (!manifest?.geometry) return { ok: false, diagnostics: [{ kind: 'rig', message: 'Missing geometry in the part manifest.' }] }
  const oip = compilePartScript(behaviorSource)
  if (oip.error) return { ok: false, diagnostics: [{ kind: 'load', message: oip.error, code: oip.code, line: oip.line, column: oip.column }] }
  let firstGenerated = 0
  if (oip.geometry) {
    const rig = manifest.geometry
    if (rig.kind !== 'rig' || !Array.isArray(rig.links)) {
      return {
        ok: false,
        diagnostics: [{
          kind: 'rig',
          code: 'invalid_rig',
          message: 'An OIP Script geometry block requires a rig with a links array.',
          ...oip.geometry.locations[0],
        }],
      }
    }
    firstGenerated = rig.links.length
    // Validate authored and generated links as one rig without mutating the caller's manifest.
    manifest = { ...manifest, geometry: { ...rig, links: [...rig.links, ...hostCopy(oip.geometry.links)] } }
  } else if (manifest.geometry.kind === 'drawn' && !oip.drawing && !oip.meshes) {
    diagnostics.push({ kind: 'rig', message: 'OIP Script requires geometry in the manifest.' })
  }

  const { def, error: compileError } = instantiatePartScript(behaviorSource)
  if (!def) return { ok: false, diagnostics: [{ kind: 'load', message: compileError || 'part failed to load' }] }

  const params = hostCopy(def.params ?? {}) as ParamSchema
  const resolved = resolvePartParams(params, {})
  const rigJoints = manifest.geometry.kind === 'rig' ? manifest.geometry.joints : []
  const controller = oipController(def)?.kind
  let components: ComponentOp[] | undefined
  try {
    components = compileComponents(def, resolved, tagKey)
    if (components) bindComponentLimits(components, rigJoints, resolved)
    const robotDecl = robotDeclOf(def.robot)
    if (robotDecl) createRobot(robotDecl, rigJoints)
    if (controller) checkController(controller, resolved)
  } catch (e) {
    return { ok: false, diagnostics: [{ kind: 'load', message: e instanceof Error ? e.message : String(e) }] }
  }

  const reported = new Set<string>()
  const controllerReports = controller === 'turntable' ? ['speed', 'speedFpm', 'deckAngleDeg', 'rollerSpeed']
    : controller === 'flex' ? ['speed', 'speedFpm'] : undefined
  for (const name of controllerReports ?? []) reported.add(name)
  if (components) {
    for (const r of components) {
      if (r.kind === 'surfaceDrive' || r.kind === 'transfer') {
        reported.add(r.speedParam)
        if (r.fpmSpeedParam) reported.add(r.fpmSpeedParam)
      }
      if (r.kind === 'servoDrive') reported.add(r.speedParam)
      if ('hand' in r && r.hand) reported.add(r.hand)
      if (r.kind === 'lampBank' && r.maskParam) reported.add(r.maskParam)
    }
  }

  const useParam = hostCopy(def.useParam)
  const useLinks = hostCopy(def.useLinks)
  const snap = hostCopy((def as { snap?: PartDeclarations['snap'] }).snap)
  const unit = hostCopy(def.unit)
  const robot = robotDeclOf(def.robot)

  const decl: PartDeclarations = {
    ...(components ? {
      componentGrips: components.flatMap(r => r.kind === 'gripper' ? [r.gripper] : []),
      componentZones: components.flatMap(r => 'zone' in r ? [r.zone] : []),
      componentLinks: components.flatMap(r => r.kind === 'zoneDress' && r.roll ? [r.roll.link] : []),
      componentMaterials: components.flatMap(r => r.kind === 'zoneDress' ? [r.material] : []),
      componentBeams: components.flatMap(r => 'beam' in r && r.beam ? [r.beam] : []),
      componentLoadCells: components.flatMap(r => r.kind === 'loadCell' || r.kind === 'contact' ? [r.link] : []),
      componentReports: components.flatMap(r => r.kind === 'surfaceDrive' || r.kind === 'transfer'
        ? r.fpmSpeedParam ? [r.speedParam, r.fpmSpeedParam] : [r.speedParam] : r.kind === 'servoDrive' ? [r.speedParam] : []),
      componentDecks: components.flatMap(r => r.kind === 'surfaceDrive' && r.deck ? [r.deck] : []),
      componentRows: components.flatMap(r => r.kind === 'rowPose' ? [{ row: r.row, belts: !!r.speed, grips: !!r.grip }] : []),
      componentVehicle: components.some(r => r.kind === 'vehicle'),
      componentMagazines: components.flatMap(r => r.kind === 'magazine' ? [r.magazine] : []),
    } : controllerReports ? { componentReports: controllerReports } : {}),
    joints: names(def.joints),
    grippers: names(def.grippers),
    lamps: names(def.lamps),
    servos: names(def.servos),
    interactive: def.interactive === true,
    hasStep: !!controller || !!components || typeof def.step === 'function' || typeof def.react === 'function',
    hasBoth: typeof def.step === 'function' && typeof def.react === 'function',
    hasInit: typeof def.init === 'function',
    ...(useParam !== undefined ? { useParam } : {}),
    ...(useLinks !== undefined ? { useLinks } : {}),
    ...(snap ? { snap } : {}),
    ...(unit ? { unit } : {}),
    ...(robot ? { robot } : {}),
  }

  return finishPartValidation(
    manifest,
    behaviorSource,
    oip,
    params,
    decl,
    (param) => reported.has(param),
    firstGenerated,
    diagnostics,
  )
}
