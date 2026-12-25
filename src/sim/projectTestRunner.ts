// Project tests inject inputs and observe the same scan and step boundaries as Play.

import { phase, testTiming, TestSchedule } from '../core/observationModule'
import { prepareScene, projectControllers } from './projectRuntime'
import type { SceneJSON, SimRate } from '../core/types'
import type { ProjectJSON } from '../core/project/project'
import type { SignalImage } from '../core/signalImage'
import { isCargoPart } from '../core/frame'
import { validatePlcActions, validateUse } from './projectTestActions'
import { applyDeviceInput } from './runInputs'
import { ProjectTestBus } from './projectTestBus'
import type { BoxFrame } from '../core/frame'
import type { FlowFact } from '../core/flow/flowFacts'
import { cargoInZone, ProbeSampler } from '../core/project/projectProbe'
import type { CargoSnapshots, FrameExtras } from '../core/project/projectProbe'
import type { TrialPrefix } from './projectTrials'
import { describeFault, faultActive, probePartErrors, TestEvaluator } from '../core/project/projectTest'
import type { ResolvedFault, SampleValue, TestFault, TestResult, TestSpec, TestValue, TraceRecorder } from '../core/project/projectTest'
import { packageParamSpecs } from '../core/packageParams'
import { portTags } from '../core/parts/tagPort'
import { getPackage } from '../core/parts/partRegistry'
import type { PartInstance } from '../core/types'
import { deviceTags } from '../plc/bindings'
import { canonicalAddress, looksLikeAddress } from '../core/io/iecAddress'
import type { MotionRequests, MotionSample } from './motionReader'
import type { SimulationEngine } from './engine'
import type { ProjectWorld } from './projectPhysics'
import { PlcGroup } from './plcGroup'
import type { LocalPlcLink } from '../plc/link/plcLink'
import type { PlcModule } from '../plc/moduleProgram'
import { CONTROLLER_SEP, controllerTag } from '../core/io/controllerTag'
import type { Controller } from '../core/controller'
import { DEFAULT_SCAN_MS } from '../plc/scanEngine'

const EPS = 1e-9

/** One device's tag fields with their keys, read the way the sim reads them: the package defaults under the
 *  scene's params, an address in its one spelling. `key` is the tag, `''` for a field left blank; `param` is the tag
 *  param's own key. Null for a part that is not a device or has comms off. */
function wiredFields(part: PartInstance): { key: string; param: string; length?: number; section: 'VAR_INPUT' | 'VAR_OUTPUT' | null; type: string | null }[] | null {
  const packageId = part.type === 'part' ? part.packageId : undefined
  const pkg = packageId ? getPackage(packageId) : undefined
  if (!pkg) return null
  const defaults: Record<string, unknown> = {}
  for (const spec of packageParamSpecs(pkg)) defaults[spec.key] = spec.default
  const params = { ...defaults, ...((part.params as Record<string, unknown> | undefined) ?? {}) }
  const [device] = deviceTags([{ id: part.id, type: part.type, packageId, params }])
  if (device && !device.enabled) return null
  const keyOf = (v: string): string => (looksLikeAddress(v) ? (canonicalAddress(v) ?? v) : v)
  return (device?.fields ?? []).map((f) => ({ key: f.value === '' ? '' : keyOf(f.value), param: f.key, length: f.length, section: f.section, type: f.type }))
}

const offValue = (type: string | null): TestValue => (type === 'BOOL' ? false : 0)

/**
 * Resolve each fault against the scene: which tag keys it forces, and to what. A fault names a device, so
 * its tags come from what the device's package declares - its `'tag'` params with a direction - read the way the
 * sim reads them (the param's default when the scene leaves it unset).
 * Anything that would make the fault touch nothing is an error, not a quiet no-op: a fault that silently does
 * nothing makes every check after it pass for the wrong reason. `programInputs` (the attached program's inputs)
 * lets a comms loss's status bit be checked the same way: a bit the program never reads is a typo.
 */
export function resolveFaults(parts: readonly PartInstance[], faults: readonly TestFault[], programInputs?: readonly string[]): ResolvedFault[] {
  if (faults.length === 0) return []
  return faults.flatMap((fault, i): ResolvedFault[] => {
    // a jam is physical: it touches no tag, and the runner applies it to the world itself
    if (fault.kind === 'jam') return []
    const at = `faults[${i}] (${describeFault(fault)})`
    // the devices it acts on: the named one (which must exist and speak tags), or for a network loss every one that does
    let fields: NonNullable<ReturnType<typeof wiredFields>>
    if (fault.part !== undefined) {
      const part = parts.find((p) => p.id === fault.part)
      if (!part) throw new Error(`${at}: no part "${fault.part}" in the scene`)
      const own = wiredFields(part)
      if (own === null) {
        const device = part.type === 'part' && part.packageId && getPackage(part.packageId)
        throw new Error(device ? `${at}: the part's comms are off, so none of its tags reach the program` : `${at}: the part is not a device with a PLC interface`)
      }
      fields = own
    } else fields = parts.flatMap((p) => wiredFields(p) ?? [])

    // narrowed to one tag param: it must be one the part declares, wired, and of the kind the fault acts on
    if (fault.kind !== 'commsLoss' && fault.param !== undefined) {
      const fits = (f: (typeof fields)[number]): boolean => (fault.kind === 'sensorStuck' ? f.section === 'VAR_INPUT' && f.type === 'BOOL' : f.section === 'VAR_OUTPUT')
      const what = fault.kind === 'sensorStuck' ? "a BOOL tag param with dir 'out'" : "a tag param with dir 'in'"
      const candidates = fields.filter(fits).map((f) => f.param)
      const listed = candidates.length > 0 ? `; the part's are ${candidates.join(', ')}` : '; the part has none'
      const field = fields.find((f) => f.param === fault.param)
      if (!field) throw new Error(`${at}: the part has no tag param "${fault.param}" (${fault.kind} needs ${what}${listed})`)
      if (!fits(field)) throw new Error(`${at}: tag param "${fault.param}" is not ${what}, which ${fault.kind} acts on${listed}`)
      if (field.key === '') throw new Error(`${at}: tag param "${fault.param}" is blank, so no tag of it reaches the program`)
      fields = [field]
    }

    const toPlc: Record<string, TestValue> = {}
    const toPart: Record<string, TestValue> = {}
    for (const f of fields) {
      // A fault selects a parameter. Expand its address range only after
      // filtering, so diagnostics still name a single editable field.
      if (f.section === 'VAR_INPUT' && (fault.kind === 'commsLoss' || (fault.kind === 'sensorStuck' && f.type === 'BOOL'))) {
        for (const key of portTags(f.key, f.length)) toPlc[key] = fault.kind === 'sensorStuck' ? fault.value : offValue(f.type)
      }
      if (f.section === 'VAR_OUTPUT' && fault.kind !== 'sensorStuck') {
        for (const key of portTags(f.key, f.length)) toPart[key] = offValue(f.type)
      }
    }
    if (Object.keys(toPlc).length + Object.keys(toPart).length === 0) {
      const what =
        fault.kind === 'sensorStuck' ? "a BOOL tag param with dir 'out'" : fault.kind === 'actuatorDead' ? "a tag param with dir 'in'" : 'a tag param with a dir'
      const who = fault.part !== undefined ? 'the part wires no tag' : 'no device in the scene wires a tag'
      throw new Error(`${at}: ${who} the ${fault.kind} fault can act on (it needs ${what}, set to a tag name)`)
    }

    if (fault.kind === 'sensorStuck') return [{ fault, side: 'toPlc', forced: toPlc }]
    if (fault.kind === 'actuatorDead') return [{ fault, side: 'toPart', forced: toPart }]
    // a comms loss fails both directions, each to its own fault state, and raises the status bit if one is named
    const out: ResolvedFault[] = []
    if (Object.keys(toPlc).length > 0) out.push({ fault, side: 'toPlc', forced: toPlc, ...(fault.inputs === 'hold' ? { hold: true } : {}) })
    if (Object.keys(toPart).length > 0) out.push({ fault, side: 'toPart', forced: toPart, ...(fault.outputs === 'hold' ? { hold: true } : {}) })
    if (fault.statusTag !== undefined) {
      const want = fault.statusTag.toUpperCase()
      const name = programInputs?.find((n) => n.toUpperCase() === want)
      if (programInputs && name === undefined) throw new Error(`${at}: statusTag "${fault.statusTag}" is not an input of the program, so it could never see it`)
      const key = name ?? fault.statusTag
      out.push({ fault, side: 'toPlc', forced: { [key]: true }, idle: { [key]: false } })
    }
    return out
  })
}

/**
 * A second program held against the scene's own through a run: attached the same way (the same wiring), given the
 * same inputs on the same clock, and never driving the scene. What proves a rewrite (the demo's ladder version of its
 * Structured Text, say) is the same machine on the run that matters, scan for scan.
 */
export interface Lockstep {
  stProgram: string
  controller?: Controller | null
  /** after every physics step that ran a scan: the watch tables of the scene's program and of this one */
  compare: (time: number, main: Readonly<Record<string, SampleValue>>, other: Readonly<Record<string, SampleValue>>) => void
}

/** A test's verdict, plus the flow facts of its run (core/flow/flowFacts.ts): what physically happened to the cargo
 *  (dropped, lost, tipped, a sensor flicker, a stall). Facts are never failures. On a failing run they show why;
 *  on a passing run they show what went wrong without failing a check. */
export interface ProjectTestOutcome extends TestResult {
  facts: FlowFact[]
  /** facts past the tracker's cap, counted and not kept */
  factsOverflow: number
}

/** Where a run's wall time went, in milliseconds. The runner fills in the one handed to it as `timing`. */
export interface RunTiming {
  /** building the world and the program, before the first step */
  setupMs: number
  /** the physics steps and the program's scans: the simulation itself */
  simMs: number
  /** the rest of the loop: reading each step's values, the checks, a trace */
  checkMs: number
  /** Per tick, using the same intervals as simMs. Excludes test evaluation. */
  sample?: (totalMs: number, scanMs: number) => void
}

/** The part of a fixed run needed by the test harness. */
export interface ProjectTestEngine extends Pick<SimulationEngine, 'attach' | 'scan' | 'controller' | 'physics'> {
  readonly world: ProjectWorld
  input(action: NonNullable<TestSpec['actions']>[number]): void
  step(): void
  dispose(): void
}

// The checks read a few named values even on a line with thousands of devices.
function tagSampler(world: ProjectTestEngine['world'], names: string[]) {
  let bound: SignalImage | undefined
  let slots: Int32Array
  return () => {
    const source = world.behaviorSignals()
    if (!source || source.names.length <= names.length) return world.behaviorTagWrites()
    if (source !== bound) {
      bound = source
      slots = source.bind(names)
    }
    const tags: Record<string, SampleValue> = Object.create(null)
    for (let i = 0; i < slots.length; i++) {
      const value = source.read(slots[i]!)
      if (value !== undefined) tags[names[i]!] = value
    }
    return tags
  }
}

export type ProjectTestFactory = (scene: SceneJSON, settings: {
  hz: SimRate
  flowFacts?: boolean
  wakeAllParts?: boolean
}) => ProjectTestEngine

export type CargoSample = Pick<BoxFrame, 'count' | 'ids' | 'kinds' | 'positions' | 'quats' | 'simTime'>

export interface ProjectTestOptions {
  lockstep?: Lockstep
  trace?: TraceRecorder
  cargo?: CargoSnapshots
  onFrame?: (frame: Readonly<BoxFrame>, extras: FrameExtras) => void
  /** Synchronous after the step. Copy any values needed after the callback. */
  onCargo?: (sample: Readonly<CargoSample>) => void
  /** Inspect the final state once before disposal, without building a frame every step. */
  onFinish?: (engine: ProjectTestEngine, controllers: readonly LocalPlcLink[]) => void
  flowFacts?: boolean
  wakeAllParts?: boolean
  kept?: Map<string, LocalPlcLink>
  /** Only projectTrials supplies a verified common prefix and its matching observers. */
  trial?: TrialPrefix
  timing?: RunTiming
  module?: PlcModule
  onStep?: () => void
  /** Read borrowed pose and lamp columns after each step without building a full frame. */
  motion?: { requests: MotionRequests; sample(frame: MotionSample): void }
}

/** `trace`: a recorder fed every sample the checks see (core/project/projectTest.ts `TraceRecorder`), for a caller that has to
 *  say why a check failed; the run is deterministic, so a failed test can be run again with one to see its lead-up.
 *  `onFrame`: handed every step's frame, read-only, after the checks have sampled it.
 *  `cargo`: only the frames needed to locate cargo and compute velocity at the requested times.
 *  `flowFacts: false` runs without collecting flow facts (the outcome's list is then empty).
 *  `kept`: the compiled programs of the runs before, by controller name and source. A run that finds its program
 *  there restarts it and does not compile it again (plc/types.ts `restart`): on a large program compiling is most
 *  of a short test. The caller hands the same map to each run of one project, and to nothing running beside it.
 *  `timing`: filled in with where the run's wall time went.
 *  `module`: a program compiled outside the app, run on the default controller in place of the project's. It may never
 *  return from a scan, so the caller is on a thread that can be ended. `onStep` is called as each step begins, by which
 *  whoever would end it can tell. */
export function runProjectTestWithEngine(
  createEngine: ProjectTestFactory,
  project: ProjectJSON,
  spec: TestSpec,
  opts?: ProjectTestOptions,
): ProjectTestOutcome {
  const tStart = performance.now()
  // what runs the project's own module says so (opts.module), since it has to be able to end a scan that never returns
  if (project.module && !opts?.module) throw new Error('this project runs a compiled program, which this command does not run')
  const { scene, hz } = prepareScene(project)
  const badProbes = probePartErrors(scene.parts, spec.checks)
  if (badProbes.length > 0) throw new Error(badProbes.join('; '))
  for (const [i, u] of (spec.uses ?? []).entries()) validateUse(scene.parts, u.part, u.link, `uses[${i}]`)
  // The scene's own step rate. It is the rate the editor's Play runs at, and a test
  // stepping at another one validates a different machine: sensors sampled coarser or finer, PLC
  // outputs landing a different number of milliseconds after the input that caused them.
  const actions = [...(spec.actions ?? [])]
  const steps = testTiming().steps(spec.duration, hz)
  const schedule = new TestSchedule()
  schedule.queue(phase.action, actions)
  schedule.queue(phase.use, spec.uses ?? [])
  if (actions.length) {
    const targets = new Map(scene.parts.map(p => [p.id, p]))
    for (const action of actions) {
      if (testTiming().first_step(action.at, hz) >= steps) throw new Error('Recorded action falls after the last simulated step')
      if (action.type === 'cameraResult') throw new Error('A cameraResult action needs a scene without JavaScript parts')
      if ('partId' in action) {
        const part = targets.get(action.partId)
        if (!part || !isCargoPart(part)) throw new Error('Missing cargo for recorded action on ' + action.partId)
      }
    }
  }
  const defaultMs = spec.scanMs ?? project.stScanMs ?? DEFAULT_SCAN_MS
  const { programs, links, plc, others, driven } = projectControllers(scene, project.stProgram ?? '', project.controller, defaultMs, opts)
  /** `tags` with `name` put on every key, as the parts spell another controller's tags */
  const named = (tags: Readonly<Record<string, unknown>>, name: string | null): Record<string, SampleValue> =>
    Object.fromEntries(Object.entries(tags).map(([k, v]) => [controllerTag(name, k), v as SampleValue]))
  const evaluator = new TestEvaluator(spec)
  const probes = new ProbeSampler(spec.checks)
  const needsMarks = probes.needsMarks
  // What a step's sample holds. Every tag of the line, merged into one table, costs more than the step it describes
  // on a large line, and the checks read a few of them. So once every checked tag has appeared (TestEvaluator.needsNames) a
  // sample holds the tags the checks and the trace read, each looked up where it is. `wanted` is null for a trace of
  // every tag. Narrow sampling requires a watch plan on each participating controller.
  const traced = opts?.trace ? opts.trace.tags : undefined
  const wanted = traced === null ? null : [...new Set([...evaluator.reads, ...(traced ?? [])])].filter((k) => k.charCodeAt(0) !== 0)
  const plcRead = wanted && plc ? plc.tagReader(wanted, 'trial') : null
  // another controller's tags are spelled with its name in front (controllerTag)
  const localNames = (keys: readonly string[], name: string | null) => name === null ? keys :
    keys.map(k => k.startsWith(name + CONTROLLER_SEP) ? k.slice(name.length + CONTROLLER_SEP.length) : '')
  const otherReads = others.map((o) => wanted ? o.link.tagReader(localNames(wanted, o.name), 'trial') : null)
  const narrow = wanted !== null && (!plc || plcRead !== null) && otherReads.every((r) => r !== null)
  const faults = resolveFaults(scene.parts, spec.faults ?? [], plc ? [...plc.inputs, ...others.flatMap(o => o.name === null ? o.link.inputs : [])] : undefined)
  // jams, each with the body it caught (null until it catches one, and again once released)
  const jams = (spec.faults ?? []).flatMap((fault, index) => (fault.kind === 'jam' ? [{ fault, index, body: null as number | null, caught: false }] : []))

  const dt = 1 / hz
  // the program held in lockstep, built exactly as the scene's own is
  const ls = opts?.lockstep
  const reference = ls && projectControllers(scene, ls.stProgram, ls.controller ?? undefined, defaultMs)
  const lsHost = reference?.programs.length ? new PlcGroup(reference.programs, { links: reference.links }) : null
  const NO_FAULT: Readonly<Record<string, TestValue>> = Object.freeze({})

  const everyFrame = !probes.empty || opts?.onFrame !== undefined || opts?.onCargo !== undefined
  const cargo = opts?.cargo
  // The last value each part tag was written with. A part may write a tag on some steps only (a reader writes its
  // code while a case is in front of it), and a check reads the tag as a tag table holds it: until it is written
  // again. Without this a check at a time found such a tag absent while the trace, which keeps the last value, showed it.
  const heldTags: Record<string, SampleValue> = {}
  // No program has scanned yet. Until one has, a program's copy of a part's tag is the variable's start value, not
  // what the part published, so the part's own tag is the one a check reads (a normally closed input reads TRUE).
  let unscanned = true
  let flow: { facts: readonly FlowFact[]; overflow: number }
  // The values a sample reads, as each scan of this step left them. A program scans every 10 ms by default and a step
  // is 1/60 s, so a value a program holds for one scan can come and go between two samples. Each scan that changed
  // one becomes a sample of its own, at the time it ran (before the step's sample, below). Not until every checked
  // tag has appeared: until then a sample is the whole table, so that a missing tag's message can list the others.
  // The keys read at a scan are those the samples read, or, when a trace takes every tag, those the checks read: a
  // run's verdict does not depend on how much of it is traced.
  const scanKeys = wanted ?? evaluator.reads.filter((k) => k.charCodeAt(0) !== 0)
  const scanPlcRead = wanted ? plcRead : plc ? plc.tagReader(scanKeys, 'trial') : null
  const scanOtherReads = wanted ? otherReads : others.map((o) => o.link.tagReader(localNames(scanKeys, o.name), 'trial'))
  const indexed = scanKeys.flatMap((key, i) => key.includes('[') ? [i] : [])
  const unlisted = new Set<string>()
  const scans: { behind: number; values: readonly unknown[] }[] = []
  let scanned: boolean
  function onScan(index: number, behind: number) {
    unscanned = false
    scanned = true
    if (behind <= EPS || evaluator.needsNames || !scanKeys.length) return
    const read = index === 0 ? scanPlcRead : scanOtherReads[index - 1]
    if (read) scans.push({ behind, values: [...read()] })
  }
  /** the last sample the checks were handed, which a scan's sample starts from */
  let prevSample: Record<string, SampleValue> | null = null
  const prefix = opts?.trial
  const engine = prefix?.resume() ?? createEngine(scene, { hz, ...(opts?.flowFacts === false ? { flowFacts: false } : {}), ...(opts?.wakeAllParts ? { wakeAllParts: true } : {}) })
  try {
    const { world } = engine
    // what onFrame may ask beyond the frame, each read only when asked (the cargo snapshots' contacts)
    const frameExtras: FrameExtras = { contacts: () => world.cargoContacts() }
    const group = programs.length ? new PlcGroup(programs, { links, onScan }) : undefined
    if (actions.length) {
      validatePlcActions(actions, group)
      if (lsHost) validatePlcActions(actions, lsHost)
    }
    if (driven && !world.stepCount) world.setBehaviorDrivenTags(driven)
    if (group) engine.attach({ type: 'runProgram', runs: programs }, group)
    const motion = opts?.motion
    const reader = motion && world.bindMotion(motion.requests)
    // A jam can inspect the previous pose after a live write. Retain that
    // frame across steps even when all other readers are synchronous.
    const borrow = !jams.length && !opts?.onFrame && world.probeFrame
    let lastFrame: BoxFrame | null = null
    const sampleTags = narrow ? tagSampler(world, wanted!) : null
    const bus = new ProjectTestBus(world, spec.inputs ?? [], faults, schedule)
    const shadow = lsHost ? bus.observer() : null
    const trial = prefix && { world, physics: engine.physics, group, bus, probes, evaluator, heldTags, jams, trace: opts?.trace, cargo }
    const resumed = trial && prefix.restore(trial)
    if (resumed) ({ unscanned, prevSample } = resumed)
    const tLoop = performance.now()
    let simMs = 0
    for (let i = world.stepCount; i < steps; i++) {
      if (prefix && trial && !resumed && i === prefix.step) {
        prefix.save(trial, { unscanned, prevSample })
      }
      opts?.onStep?.()
      let scanMs = 0
      const time = i / hz
      // A jam targets the last completed pose, before this step's actions.
      if (jams.length && !lastFrame && jams.some(j => !j.caught && faultActive(j.fault, time))) lastFrame = world.frame()
      bus.advance(time)
      const { overlay, faultToPlc } = bus
      for (let n = schedule.due(phase.use, time); n >= 0; n = schedule.due(phase.use, time)) {
        const u = spec.uses![n]!
        world.usePart(u.part, u.link)
      }

      if (plc) {
        scanned = false
        const t0 = performance.now()
        engine.scan(bus)
        if (ls && lsHost && shadow && group) {
          lsHost.interleave(shadow, dt)
          if (scanned) ls.compare(time, group.snapshot().watch, lsHost.snapshot().watch)
        }
        scanMs = performance.now() - t0
      }

      // A live write follows the scans due for completed steps, including at a paused boundary.
      for (let n = schedule.due(phase.action, time); n >= 0; n = schedule.due(phase.action, time)) {
        const action = actions[n]!
        engine.input(action)
        if (lsHost) applyDeviceInput(world, lsHost, action)
      }

      // a jam in effect catches the first loose body in its zone (as the last frame placed it) and holds it there;
      // once it clears, the body is let go and rides on
      for (const j of jams) {
        const on = faultActive(j.fault, time)
        if (on && !j.caught) {
          for (const id of cargoInZone(j.fault.zone, lastFrame!)) {
            if (!world.pinBody(id, true)) continue
            j.body = id
            j.caught = true
            break
          }
        } else if (!on && j.body !== null) {
          world.pinBody(j.body, false)
          j.body = null
        }
      }

      bus.drive()
      const t1 = performance.now()
      engine.step()
      if (reader) motion!.sample(reader.read())
      const elapsed = performance.now() - t1 + scanMs
      simMs += elapsed
      opts?.timing?.sample?.(elapsed, scanMs)

      // sample after the step: the table the checks see = part tags, then the PLC's own
      // variables (its view is authoritative on a name clash once it has scanned), then the test stimulus, then the
      // world probes read off the same frame. Probes are written last and under NUL-prefixed keys, so
      // nothing a scene or program can name is able to shadow them (core/project/projectTest probeKey).
      const sampleCargo = cargo?.needsFrame(world.stepCount, hz) ? cargo : undefined
      const frame = sampleCargo ? world.frame() : !everyFrame ? null
        : borrow ? world.probeFrame!(probes.parts) : world.frame()
      if (jams.length) lastFrame = frame
      // the frame's own time, worked out as the frame works it out
      const simTime = frame ? frame.simTime : world.stepCount / world.hz
      const probed = !probes.empty && frame ? probes.values(frame, needsMarks ? world.cargoMarks() : undefined) : NO_FAULT
      if (frame) opts?.onCargo?.(frame)
      const worldTags = sampleTags && !evaluator.needsNames ? sampleTags() : world.behaviorTagWrites()
      // A faulted input reads what the PLC reads (stuck, or lost to comms) - what the device really sensed is a probe's
      // to say. A dead actuator's command reads what the PLC commanded: the program's own view, from its watch.
      let sample: Record<string, SampleValue>
      if (!narrow || evaluator.needsNames) {
        Object.assign(heldTags, worldTags)
        sample = {
          ...(unscanned ? {} : heldTags),
          ...(plc ? (plc.tagView as Record<string, SampleValue>) : {}),
          ...Object.assign({}, ...others.map((o) => named(o.link.tagView, o.name))),
          ...(unscanned ? heldTags : {}),
          ...overlay,
          ...faultToPlc,
          ...probed,
        }
        // The first sample and a full trace read the public table. A check
        // can name an unlisted element, even before the first scan.
        if (indexed.length) {
          const fromPlc = scanPlcRead?.()
          const fromOthers = scanOtherReads.map(read => read?.())
          for (const k of indexed) {
            const key = scanKeys[k]!
            if (Object.hasOwn(faultToPlc, key) || Object.hasOwn(overlay, key) || (unscanned && Object.hasOwn(heldTags, key))) continue
            let v: unknown
            for (let o = fromOthers.length - 1; o >= 0 && v === undefined; o--) v = fromOthers[o]?.[k]
            if (v === undefined) v = fromPlc?.[k]
            if (v === undefined) continue
            if (traced === null && !Object.hasOwn(sample, key)) unlisted.add(key)
            sample[key] = v as SampleValue
          }
        }
      } else {
        // the same table, for the keys that are read: each from the last of those layers that holds it
        sample = {}
        const fromPlc = plcRead?.()
        const fromOthers = otherReads.map((read) => read!())
        for (let k = 0; k < wanted!.length; k++) {
          const key = wanted![k]!
          if (Object.hasOwn(worldTags, key)) heldTags[key] = worldTags[key]!
          let v: unknown
          if (Object.hasOwn(faultToPlc, key)) v = faultToPlc[key]
          else if (Object.hasOwn(overlay, key)) v = overlay[key]
          else {
            if (unscanned && Object.hasOwn(heldTags, key)) v = heldTags[key]
            for (let o = fromOthers.length - 1; o >= 0 && v === undefined; o--) v = fromOthers[o]![k]
            if (v === undefined && fromPlc) v = fromPlc[k]
            if (v === undefined && Object.hasOwn(heldTags, key)) v = heldTags[key]
          }
          if (v !== undefined) sample[key] = v as SampleValue
        }
        Object.assign(sample, probed)
      }
      // the trace also shows each fault coming and going (`actuatorDead(m1)  FALSE -> 1.000s TRUE`), so a failure's
      // lead-up names its cause beside its effects. Trace only: no check can name a fault row
      const traceRows = (values: Record<string, SampleValue>): Record<string, SampleValue> => {
        const rows = { ...values }
        for (const key of unlisted) {
          if (!Object.hasOwn(heldTags, key) && !Object.hasOwn(overlay, key) && !Object.hasOwn(faultToPlc, key)) delete rows[key]
        }
        for (const r of faults) rows[describeFault(r.fault)] ||= faultActive(r.fault, time)
        // a jam's row is whether it is holding a body: it turns true when a box actually sticks, not when it arms
        for (const j of jams) rows[describeFault(j.fault)] ||= j.body !== null
        return rows
      }
      // each scan of this step that changed a value a sample reads, as a sample at the time it ran: the sample before
      // with the program's values as that scan left them. A test input or a fault on the tag still outranks the program.
      if (scans.length > 0) {
        if (prevSample) {
          scans.sort((a, b) => b.behind - a.behind)
          for (const scan of scans) {
            const at = simTime - scan.behind
            if (at >= simTime - 1e-9) continue // the step's own sample holds it
            let next: Record<string, SampleValue> | null = null
            for (let k = 0; k < scanKeys.length; k++) {
              const key = scanKeys[k]!
              const v = scan.values[k]
              if (v === undefined || (next ?? prevSample)[key] === v || Object.hasOwn(faultToPlc, key) || Object.hasOwn(overlay, key)) continue
              next ??= { ...prevSample }
              next[key] = v as SampleValue
            }
            if (!next) continue
            evaluator.sample(at, next)
            if (opts?.trace) opts.trace.sample(at, traceRows(next))
            prevSample = next
          }
        }
        scans.length = 0
      }
      evaluator.sample(simTime, sample)
      prevSample = sample
      if (frame) {
        sampleCargo?.onFrame(frame, frameExtras)
        opts?.onFrame?.(frame, frameExtras)
      }
      if (opts?.trace) opts.trace.sample(simTime, traceRows(sample))
    }
    if (opts?.timing) {
      const loopMs = performance.now() - tLoop
      opts.timing.setupMs = tLoop - tStart
      opts.timing.simMs = simMs
      opts.timing.checkMs = loopMs - simMs
    }
    // A jam that caught nothing tested nothing: every check after it held on a line that never jammed. Refused like
    // a fault that resolves to no tag, only here, because only the run can say whether cargo ever reached the zone.
    const idle = jams.find((j) => !j.caught)
    if (idle) {
      throw new Error(`faults[${idle.index}] (${describeFault(idle.fault)}): no loose cargo was in the zone while the jam was in effect, so it jammed nothing - move the zone onto the cargo's path, or start it later`)
    }
    // the run is over: a stall still going is closed with how long it lasted
    flow = world.flowFactsOf({ finish: true })
    opts?.onFinish?.(engine, links)
  } finally {
    engine.dispose()
  }

  return { ...evaluator.finalize(), facts: [...flow.facts], factsOverflow: flow.overflow }
}
