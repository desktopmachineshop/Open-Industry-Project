import type { TestAction } from '../core/project/testActions'
import type { TestUse } from '../core/project/projectTest'
import type { RunLog } from './runLog'

/** Project tests start with the current PLC, scene and wiring. Only retain replayable interventions. */
export function runStimuli(log: RunLog, duration = log.end / log.hz) {
  const uses: TestUse[] = []
  const actions: TestAction[] = []
  const unsupported: { index: number; step: number; type: string; reason: string }[] = []
  let unsupportedCount = 0
  const authored = new Set(log.scene.parts.map(p => p.id))
  const steps = Math.round(duration * log.hz)
  let attached = false
  let excluded = 0
  log.inputs.forEach(({ step, input }, index) => {
    const skip = (reason: string) => {
      unsupportedCount++
      if (unsupported.length < 50) unsupported.push({ index, step, type: input.type, reason })
    }
    if (step >= steps) {
      excluded++
      return
    }
    const at = step / log.hz
    if ('partId' in input && !authored.has(input.partId)) return skip('Target was not in the starting scene')
    switch (input.type) {
      case 'usePart':
        uses.push({ at, part: input.partId, ...(input.link !== undefined ? { link: input.link } : {}) })
        break
      case 'freezeBody': case 'holdBody': case 'moveBody': case 'setHoldTarget': case 'setPilotBody':
      case 'setForces': case 'forceTag': case 'writePlcVars': case 'controlMachinePlc': case 'cameraResult':
        actions.push({ at, ...input })
        break
      case 'runProgram':
        if (attached || step > 0) skip('Test uses the current program from the start')
        attached = true
        break
      case 'setDrivenTags':
        if (step > 0) skip('Test uses the current output ownership')
        break
      case 'update': case 'updatePatch': case 'reloadPackage': case 'rebindProgram': case 'applyProgram': case 'stopProgram': case 'setScanPeriod':
        skip('Test uses the current scene, wiring and program settings')
        break
      case 'adopt': case 'grabBody': case 'setGrabbedPose': case 'releaseBody':
        skip('Runtime cargo numbers can change between runs')
        break
      case 'setTags': case 'dispense':
        skip('No equivalent project test action')
        break
      default: input satisfies never
    }
  })
  return { uses, actions, unsupportedCount, unsupported, excluded, duration, hz: log.hz,
    recordedUntil: log.end / log.hz, cutoff: log.cutoff, cutoffMessage: log.cutoffMessage }
}
