import type { Intervention } from '../core/flow/interventions'
import { PROJECT_PLC } from '../core/machinePlc'
import type { SceneJSON } from '../core/types'
import type { PlcGroup, PlcRun } from './plcGroup'
import type { PlcThread } from './plcThread'
import type { MainToWorker } from './protocol'
import { applyScenePatch } from './scenePatch'
import type { SimWorld } from './world'

// Exhaustive so a new worker command cannot silently disappear from a reproduction.
const policy = {
  warmup: 'control', beacon: 'control', start: 'control', beginStepping: 'control', stop: 'control',
  flowBreakpoints: 'control', setPaused: 'control', step: 'control', inspectCargo: 'control', rewind: 'control', traceTags: 'control', recordWatch: 'control',
  setTimeScale: 'control', resetScanTimes: 'control', readRun: 'control', forgetRun: 'control', sendRun: 'control', endCapture: 'control',
  runProgram: 'program', applyProgram: 'program', stopProgram: 'program',
  update: 'input', updatePatch: 'input', reloadPackage: 'input', adopt: 'input', moveBody: 'input', freezeBody: 'input',
  holdBody: 'input', setHoldTarget: 'input', setPilotBody: 'input', grabBody: 'input',
  setGrabbedPose: 'input', releaseBody: 'input', setTags: 'input', forceTag: 'input',
  setForces: 'input', setDrivenTags: 'input', dispense: 'input', usePart: 'input', cameraResult: 'input',
  writePlcVars: 'input', controlMachinePlc: 'input', setScanPeriod: 'input', rebindProgram: 'input',
} as const satisfies Record<MainToWorker['type'], 'control' | 'program' | 'input'>

type Kind<P> = { [K in keyof typeof policy]: typeof policy[K] extends P ? K : never }[keyof typeof policy]
export type RunInput = Extract<MainToWorker, { type: Kind<'input' | 'program'> }>
export type Direct = Extract<RunInput, { type: Kind<'input'> }>
export function directInput(msg: MainToWorker): msg is Direct {
  return policy[msg.type] === 'input'
}

export function hasMachinePlc(runs: readonly PlcRun[], name: string): boolean {
  if (name === PROJECT_PLC) return runs.some(run => run.machinePlc) && runs.some(run => run.controller === null && !!(run.source || run.module))
  return runs.some(run => run.machinePlc === name)
}

// A paused drag should never advance the PLC. Settle pending scans only for commands that can
// change the controller or the parts whose tag writes those scans read.
export function needsScan(msg: Direct): boolean {
  switch (msg.type) {
    case 'update': case 'updatePatch': case 'reloadPackage': case 'forceTag': case 'setForces':
    case 'writePlcVars': case 'controlMachinePlc': case 'setScanPeriod': case 'rebindProgram': return true
    default: return false
  }
}

/** The input as an intervention the timeline marks (core/flow/interventions.ts), or null for one nobody does by hand:
 *  scene edits, tag ownership, a link's writes, the person walking, a hand-held body's every pose. */
export function interventionNote(msg: Direct, t: number): Intervention | null {
  switch (msg.type) {
    case 'freezeBody': return { t, type: msg.type, part: msg.partId, on: msg.frozen }
    case 'holdBody': return { t, type: msg.type, part: msg.partId, on: msg.held }
    case 'moveBody': case 'setHoldTarget': return { t, type: 'moveBody', part: msg.partId }
    case 'usePart': case 'dispense': return { t, type: msg.type, part: msg.partId }
    case 'grabBody': case 'releaseBody': return { t, type: msg.type, body: msg.bodyId }
    case 'forceTag': return { t, type: msg.type, detail: `${msg.name}=${String(msg.value)}` }
    case 'setForces': return { t, type: msg.type, detail: Object.keys(msg.forces).join(', ') }
    case 'writePlcVars': return { t, type: msg.type, detail: Object.keys(msg.values).join(', ') }
    case 'controlMachinePlc': return { t, type: msg.type, detail: msg.name, machineAction: msg.action }
    default: return null
  }
}

type DeviceInput = Extract<Direct, { type: 'forceTag' | 'setForces' | 'setDrivenTags' | 'usePart' | 'cameraResult' |
  'writePlcVars' | 'controlMachinePlc' | 'setScanPeriod' | 'rebindProgram' }>

type DeviceController = Pick<PlcGroup, 'force' | 'setForces' | 'write' | 'setPeriod' | 'rebind'>
  & Partial<Pick<PlcGroup, 'controlMachinePlc'>>

export function applyDeviceInput(world: Pick<SimWorld, 'usePart' | 'setBehaviorDrivenTags'>,
  plc: DeviceController | null, msg: Direct): msg is DeviceInput {
  switch (msg.type) {
    case 'forceTag': plc?.force(msg.name, msg.value); break
    case 'setForces': plc?.setForces(msg.forces); break
    case 'setDrivenTags': world.setBehaviorDrivenTags(msg.tags); break
    case 'usePart': world.usePart(msg.partId, msg.link); break
    // Only the Rust world has a camera that reads. A project with a JavaScript part runs without one.
    case 'cameraResult': break
    case 'writePlcVars': plc?.write(msg.values); break
    case 'controlMachinePlc': plc?.controlMachinePlc?.(msg.name, msg.action); break
    case 'setScanPeriod': plc?.setPeriod(msg.periodSec); break
    case 'rebindProgram': plc?.rebind(msg.wired, msg.controller ?? null); break
    default: return false
  }
  return true
}

export function applyInput(world: SimWorld, scene: SceneJSON, plc: PlcGroup | PlcThread | null, msg: Direct): SceneJSON {
  if (applyDeviceInput(world, plc, msg)) return scene
  switch (msg.type) {
    case 'reloadPackage': return world.reloadPackage(msg.pkg)
    case 'update':
      world.updateScene(msg.scene, msg.syncPackages)
      return msg.scene
    case 'updatePatch':
      scene = applyScenePatch(scene, msg)
      world.updateScene(scene)
      return scene
    case 'adopt': world.adopt(msg.bodyId, msg.partId); break
    case 'moveBody': world.moveBody(msg.partId, msg.position, msg.rotation); break
    case 'freezeBody': world.freezeBody(msg.partId, msg.frozen); break
    case 'holdBody': world.holdBody(msg.partId, msg.held); break
    case 'setHoldTarget': world.setHoldTarget(msg.partId, msg.position, msg.rotationY); break
    case 'setPilotBody': world.setPilotBody(msg.position); break
    case 'grabBody': world.grabBody(msg.bodyId); break
    case 'setGrabbedPose': world.setGrabbedPose(msg.bodyId, msg.position, msg.quat); break
    case 'releaseBody': world.releaseBody(msg.bodyId); break
    case 'setTags': world.setBehaviorLinkTags(msg.tags); break
    case 'dispense': world.dispense(msg.partId, msg.link); break
    default: msg satisfies never
  }
  return scene
}
