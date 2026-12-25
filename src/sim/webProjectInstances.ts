import type { RuntimeInput, RuntimeInstance } from './apiRuntime'
import { decodeFullFrame, type readWorldPacket } from './nativeWorldFrame'
import type { RunInput } from './runInputs'
import type { RunLog } from './runLog'
import type { PackageSourceEdit } from './scenePatch'

type ProjectCommand<Source> =
  | { type: 'fieldInput'; name: string; value: number | string | boolean }
  | Exclude<RuntimeInput, { type: 'usePart' }>
  | { type: 'usePart'; partId: string }
  | Extract<RunInput, { type: 'cameraResult' }>
  | { type: 'reloadPackage'; pkg: Source }

// The lower-level bridge also accepts editor provenance. Core edits carry only source.
export type ProjectInput = ProjectCommand<Pick<PackageSourceEdit, 'id' | 'behavior'>>
type LinkedInput = ProjectCommand<PackageSourceEdit>

export interface ProjectHistory<Input extends ProjectInput = LinkedInput> {
  hz: number
  end: number
  inputs: { step: number; input: Input }[]
  checks: RunLog['checks']
  finalWorld: number
  finalPlc: number | null
}

export interface WebProjectInstance extends Pick<RuntimeInstance, 'step' | 'inspect' | 'motion' | 'dispose' | 'frame'> {
  /** Frames and history require recordInputs when starting the instance. */
  recording(): ProjectHistory
  input(input: LinkedInput): void
  /** Cumulative clock totals and the most recent contact solve. */
  metrics(): { step: number; scans: number; products: number; physicsMs: number; plcMs: number
    solver?: number[]; transported?: number }
  /** A new run at an earlier step of this recorded one, before the inputs given at that step. A failed run has them too. */
  restore(step: number): WebProjectInstance
  checkpoint(): { step: number; method: 'copy' | 'replay'; restore(): WebProjectInstance; dispose(): void }
}

/** Independent fixed-step runs borrow one project's geometry and controller images. */
export function projectInstances(
  send: (request: object) => ReturnType<typeof readWorldPacket>,
  advance: (id: number, steps: number) => void,
  motion: (id: number) => ReturnType<RuntimeInstance['motion']>,
) {
  let handles = 0
  function handle(id: number) {
    let disposed = false
    handles++
    function check() {
      if (disposed) throw Error('Project handle disposed')
    }
    function request(op: string, args?: object) {
      check()
      return send({ op, id, ...args })
    }
    return {
      check, request,
      dispose() {
        if (disposed) return
        request('dispose')
        disposed = true
        handles--
      },
    }
  }

  function instance(id: number): WebProjectInstance {
    const { check, request, dispose } = handle(id)
    return {
      step(steps) {
        if (!Number.isSafeInteger(steps) || steps < 1) throw Error('Expected a positive step count')
        check()
        advance(id, steps)
      },
      input(input) { request('input', { input }) },
      recording() { return request('recording').message.log },
      frame() {
        const { message, payload } = request('frame')
        return decodeFullFrame(message.frame, payload)
      },
      metrics() { return request('metrics').message.metrics },
      inspect(tags = []) { return request('inspect', { tags }).message.state },
      motion() {
        check()
        return motion(id)
      },
      restore(step) { return instance(request('restoreStep', { step }).message.id) },
      checkpoint() {
        const { id, step, method } = request('checkpoint').message
        const saved = handle(id)
        return {
          step, method, dispose: saved.dispose,
          restore: () => instance(saved.request('restore').message.id),
        }
      },
      dispose,
    }
  }
  return {
    start: ({ recordInputs = false } = {}) => instance(send({ op: 'start', recordInputs }).message.id),
    replay: (log: ProjectHistory) => instance(send({ op: 'replay', log }).message.id),
    active: () => handles > 0,
  }
}
