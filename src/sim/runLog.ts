import type { CheckpointDecline } from './checkpointIssue'
import type { SceneJSON } from '../core/types'
import type { RunInput } from './runInputs'
import type { RunWorld } from './fixedRun'
import type { ProjectPhysics } from './projectPhysics'
import { recordingInstance } from '../core/replayModule'
import { inputBytes as sizeOf } from '../core/replayState'

type RecordedWorld = Pick<RunWorld, 'stepCount' | 'stateHash'>
type ProgramInput = Extract<RunInput, { type: 'runProgram' }>

/** An editor link without wiring selects no array elements. Standalone Rust
 * controllers expose every declared element when the lists are absent.
 * Record the selection explicitly so replay can discard host port caches. */
export function recordedProgram({ runs }: ProgramInput): ProgramInput {
  return { type: 'runProgram', runs: runs.every(r => r.wired) ? runs
    : runs.map(r => r.wired ? r : { ...r, wired: { inputs: [], outputs: [] } }) }
}

export interface RunLog {
  physics: ProjectPhysics
  scene: SceneJSON
  hz: number
  inputs: { step: number; input: RunInput }[]
  checks: { step: number; world: number; plc: number | null }[]
  end: number
  finalWorld: number
  cutoff?: 'budget' | 'controller' | 'fault' | 'disabled'
  /** The error behind a 'fault' cutoff. Older recordings have none. */
  cutoffMessage?: string
}

/** Why a recording stopped, for an error message. */
export function cutoffText({ cutoff, cutoffMessage }: Pick<RunLog, 'cutoff' | 'cutoffMessage'>): string {
  return cutoffMessage ? `${cutoff}: ${cutoffMessage}` : cutoff ?? 'disabled'
}

interface InputIndex {
  input_fits(bytes: number, limit: number): number
  input_commit(step: number, bytes: number, command: number): void
  input_blocker(fixedLayout: boolean): number
  input_program(field: number): number
  input_check(step: number, plc: number, world: number, limit: number): number
  memory: WebAssembly.Memory
  input_steps(): number
  input_check_count(): number
  input_checks(): number
}

// Inputs represented fully by a copied image use 0. Commands that can
// change the contact layout or leave private state use 6.
const checkpointCommand = {
  setTags: 0, setDrivenTags: 0, forceTag: 0, setForces: 0, writePlcVars: 0, freezeBody: 0, moveBody: 0,
  runProgram: 1, stopProgram: 2, applyProgram: 3, setScanPeriod: 4, rebindProgram: 5,
  holdBody: 0, setHoldTarget: 0, grabBody: 0, setGrabbedPose: 0, releaseBody: 0, controlMachinePlc: 0,
  update: 6, updatePatch: 6, adopt: 6, setPilotBody: 6, dispense: 0, usePart: 0, cameraResult: 0, reloadPackage: 0,
} satisfies Record<RunInput['type'], number>

/** Keep structured commands in their original representation. The Rust log
 * owns step order, hashes and the budget for the entire reproducible prefix. */
export class RunRecorder {
  private readonly payloads: RunInput[] = []
  private readonly log = recordingInstance() as InputIndex
  private stopped?: RunLog
  constructor(private readonly scene: SceneJSON, private readonly hz: number, private readonly limit = 64 * 1024 * 1024,
    private readonly physics: ProjectPhysics = 'rust') {}

  /** Preserve the prefix so a later portable capture can still be verified. */
  static fromPrefix(log: RunLog): RunRecorder {
    if (log.cutoff) throw new Error('Invalid fixed line checkpoint')
    const recorder = new RunRecorder(log.scene, log.hz, undefined, log.physics)
    for (const { step, plc, world } of log.checks) {
      if (!recorder.log.input_check(step, plc ?? NaN, world, recorder.limit)) throw Error('Checkpoint exceeds recording budget')
    }
    for (const { step, input } of log.inputs) {
      const bytes = sizeOf(input)
      if (!recorder.log.input_fits(bytes, recorder.limit)) throw Error('Checkpoint exceeds recording budget')
      recorder.log.input_commit(step, bytes, checkpointCommand[input.type])
      recorder.payloads.push(input)
    }
    return recorder
  }

  // Take the cutoff before the command can change the world. A rejected
  // command must leave neither a logged input nor a charge against the limit.
  input(w: RecordedWorld, input: RunInput, apply?: () => void): void {
    if (!this.stopped && input.type === 'runProgram') {
      if (input.runs.some(r => r.module)) this.cut(w, 'controller')
      else input = recordedProgram(input)
    }
    const bytes = this.stopped ? 0 : sizeOf(input)
    if (!this.stopped && !this.log.input_fits(bytes, this.limit)) this.cut(w, 'budget')
    apply?.()
    if (this.stopped) return
    this.log.input_commit(w.stepCount, bytes, checkpointCommand[input.type])
    this.payloads.push(input)
  }

  canCopy(fixedLayout: boolean, decline?: CheckpointDecline) {
    if (this.stopped) { decline?.({ reason: 'recording' }); return false }
    const blocked = this.log.input_blocker(fixedLayout)
    if (blocked >= 0) {
      const input = this.payloads[blocked]!
      decline?.({ reason: 'input', input: input.type, ...('partId' in input ? { partId: input.partId } : {}) })
      return false
    }
    return true
  }

  /** Resolve the Rust log's command indices without scanning the input prefix. */
  checkpointPrograms(fixedLayout: boolean, decline?: CheckpointDecline) {
    if (!this.canCopy(fixedLayout, decline)) return
    const attached = this.payloads[this.log.input_program(0)]
    if (attached?.type !== 'runProgram') return []
    const edit = this.payloads[this.log.input_program(1)]
    const period = this.payloads[this.log.input_program(2)]
    const runs = structuredClone(attached.runs)
    for (const run of runs) {
      if (run.module) { decline?.({ reason: 'controller' }); return }
      if (run.controller !== null) continue
      if (edit?.type === 'applyProgram') run.source = edit.source
      if (period?.type === 'setScanPeriod') run.periodSec = period.periodSec
    }
    return runs
  }

  /** why capture stopped and at which step, once it has */
  get cutoff(): { reason: NonNullable<RunLog['cutoff']>; step: number; message?: string } | undefined {
    if (!this.stopped?.cutoff) return
    const { cutoff: reason, end: step, cutoffMessage: message } = this.stopped
    return { reason, step, ...(message && { message }) }
  }

  due(step: number): boolean {
    return !this.stopped && step % this.hz === 0
  }

  checkpoint(w: RecordedWorld, plc: number | null): void {
    if (this.stopped) return
    if (!this.log.input_check(w.stepCount, plc ?? NaN, w.stateHash(), this.limit)) this.cut(w, 'budget')
  }

  cut(w: RecordedWorld, cutoff: NonNullable<RunLog['cutoff']>, cutoffMessage?: string): void {
    this.stopped ??= { ...this.read(w), cutoff, ...(cutoffMessage && { cutoffMessage }) }
  }

  read(w: RecordedWorld): RunLog {
    if (this.stopped) return this.stopped
    const log = this.log
    const steps = new Float64Array(log.memory.buffer, log.input_steps(), this.payloads.length)
    const rows = new Float64Array(log.memory.buffer, log.input_checks(), 3 * log.input_check_count())
    const checks: RunLog['checks'] = []
    for (let i = 0; i < rows.length; i += 3) {
      const plc = rows[i + 1]!
      checks.push({ step: rows[i]!, world: rows[i + 2]!, plc: Number.isNaN(plc) ? null : plc })
    }
    return {
      physics: this.physics,
      scene: this.scene, hz: this.hz, inputs: this.payloads.map((input, i) => ({ step: steps[i]!, input })), checks,
      end: w.stepCount, finalWorld: w.stateHash(),
    }
  }
}

/**
 * The log far enough to replay a saved clip that ends at `step`: up to the first checkpoint at or after it, whose world
 * hash becomes the final one, so the replay covers the whole clip and is still checked at its end. That is at most a
 * simulated second past the clip. The whole log when no checkpoint comes after `step`.
 */
export function clipRunLog(log: RunLog, step: number): RunLog {
  const last = log.checks.find((c) => c.step >= step)
  if (step >= log.end || !last) return log
  const checks = log.checks.filter((c) => c.step <= last.step)
  // A checkpoint's hash is taken right after its step, before the inputs that arrive then, so those are left out.
  // The clip ends where it was cut, not where capture stopped, so the log's cutoff does not apply.
  return { physics: log.physics, scene: log.scene, hz: log.hz, inputs: log.inputs.filter((i) => i.step < last.step), checks, end: last.step, finalWorld: last.world }
}

/** Do not send program source, scene packages or an unbounded image of an external PLC to an agent. */
export function inputPage(log: RunLog, offset: number) {
  const rows = []
  let size = 0
  for (let i = offset; i < log.inputs.length && rows.length < 100; i++) {
    const { step, input } = log.inputs[i]!
    const details = input.type === 'runProgram' ? { controllers: input.runs.map(r => r.machinePlc ?? r.controller) }
      : input.type === 'update' ? { parts: input.scene.parts.length }
      : input.type === 'reloadPackage' ? { packageId: input.pkg.id }
      : input.type === 'updatePatch' ? { changed: input.changes.map(([, part]) => part.id) }
      : input
    const length = JSON.stringify(details).length
    if (rows.length && size + Math.min(length, 4096) > 32000) break
    rows.push({ index: i, step, time: step / log.hz, type: input.type,
      ...(length <= 4096 ? { details } : { detailsOmitted: true }) })
    size += Math.min(length, 4096)
  }
  const next = offset + rows.length
  return { hz: log.hz, endStep: log.end, endTime: log.end / log.hz, cutoff: log.cutoff, cutoffMessage: log.cutoffMessage,
    total: log.inputs.length, inputs: rows, ...(next < log.inputs.length ? { nextOffset: next } : {}) }
}
