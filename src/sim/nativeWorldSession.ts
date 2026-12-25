import { MACHINE_PLC_ACTIONS } from '../core/machinePlc'
import { arrayIndex } from '../core/watchTable'
import { isOipScript } from '../core/parts/oipSource'
import { changesRigLayout } from './frameDecode'
import { NativeCargoEdits } from './nativeCargoEdits'
import { wireRuns } from '../plc/moduleWire'
import { hasModule, localPrograms, nativeTransportPorts, nativeWatchPlan } from './nativePlcPlan'
import { canCompileScene, hasCallbacks, nativeScene } from './nativeScene'
import { NativeWorldFrames, readWorldPacket } from './nativeWorldFrame'
import type { CompatibilityReason, MainToWorker, NativePorts, NativeResume, Rewound, WorkerToMain } from './protocol'
import type { PlcRun } from './plcGroup'
import { inputPage, recordedProgram } from './runLog'
import { runStimuli } from './runStimuli'

type Start = Extract<MainToWorker, { type: 'start' }>
type LogReply = Extract<WorkerToMain, { type: 'runLog' }> & Pick<NativeResume, 'frozen'> & {
  finalPlc?: number | null
  breakpointChanges?: NativeResume['breakpointChanges']
  pending?: (MainToWorker & { done?: number })[]
  paused?: boolean
  revision?: number
}

type AppliedReply = Extract<WorkerToMain, { type: 'programApplied' }> & OperatorFields
type RewoundReply = Rewound & OperatorFields & { plc?: boolean; guided?: boolean; editable?: boolean }

interface Transport {
  web?: boolean
  open(world: boolean): Promise<void>
  close(): Promise<void>
  prepare(start: Start, commands: MainToWorker[], ports?: NativePorts): Promise<Uint8Array<ArrayBuffer> | null>
  initialize(data: Uint8Array<ArrayBuffer>): Promise<void>
  legacy(message: MainToWorker): Promise<void>
  world(message: object): Promise<void>
  post(message: WorkerToMain): void
  transfer?(): void
  /** Have a worker ready for a controller module. The browser starts none while Rust runs. */
  prepareModules?(): Promise<void>
}

function nativeBreakpoints(config: NonNullable<Start['breakpoints']>) {
  const supported = (kind: string) =>
    kind === 'inside' || kind === 'through' || kind === 'dropped' || kind === 'lost' ||
    kind === 'tipped' || kind === 'flicker' || kind === 'stalled' || kind === 'failed'
  return config.kinds.every(supported) &&
    !config.repeats?.some(rule => !rule.disabled && !supported(rule.kind))
}

function compatibilityReason(start: Start, commands: MainToWorker[]): CompatibilityReason | undefined {
  if (hasCallbacks(start.scene)) return 'javascript'
  if (commands.some(c => c.type === 'runProgram' && !localPrograms(c.runs))) return 'controller'
  if (start.breakpoints && !nativeBreakpoints(start.breakpoints)) return 'scene'
  return commands.every(c => {
    switch (c.type) {
      case 'recordWatch': case 'traceTags': return true
      case 'flowBreakpoints': return nativeBreakpoints(c.config)
      case 'setDrivenTags': case 'cameraResult': return true
      case 'usePart': case 'dispense': {
        // A deferred input arrives before Rust publishes the live device table.
        const part = start.scene.parts.find(p => p.id === c.partId)
        if (part?.type !== 'part') return false
        const pkg = start.scene.packages?.find(pkg => pkg.id === part.packageId)
        if (c.type === 'usePart') return c.link === undefined && pkg?.interactive === true
        const rig = pkg?.geometry
        return rig?.kind === 'rig' && rig.links.some(l => l.name === c.link && l.magazine)
      }
      case 'setTags': return Object.values(c.tags).every(v => typeof v === 'string' || numeric(v))
      // Rust applies each command to the controller attached at that point in the queue.
      case 'setForces': return Object.values(c.forces).every(v => numeric(v) || decimal(v))
      case 'controlMachinePlc': return MACHINE_PLC_ACTIONS.includes(c.action)
      case 'runProgram': case 'rebindProgram': case 'resetScanTimes': return true
      case 'setScanPeriod': return Number.isFinite(c.periodSec) && c.periodSec > 0
      case 'forceTag': return scalarOrText(c.value)
      case 'writePlcVars': return Object.values(c.values).every(scalarOrText)
      case 'setPaused': case 'setTimeScale': case 'step': return true
      default: return false
    }
  }) ? undefined : 'scene'
}

function numeric(value: unknown) {
  return typeof value === 'boolean' || Number.isFinite(value)
}

function decimal(value: unknown) {
  return typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())
}

type ScalarAccess = number | 'text' | 'longTime' | 'widePin'
type ArrayAccess = ScalarAccess | { access: ScalarAccess; bounds: readonly (readonly [number, number])[] }
type ArrayRange = readonly [lo: number, hi: number, access: ArrayAccess]

interface OperatorFields {
  writableScalars?: readonly (readonly [string, ScalarAccess])[]
  writableArrays?: readonly (readonly [string, number, number, ArrayAccess])[]
  watchInstance?: string | null
}

interface Capabilities {
  editable: boolean
  plc: boolean
  guided: boolean
  writableScalars: Map<string, ScalarAccess>
  writableArrays: Map<string, ArrayRange>
  instance?: string
  operable: Set<string>
  magazines: Map<string, Set<string>>
}

function magazineLinks(rows: readonly [string, string][] = []): Capabilities['magazines'] {
  const links = new Map<string, Set<string>>()
  for (const [id, name] of rows) {
    let names = links.get(id)
    if (!names) links.set(id, names = new Set())
    names.add(name)
  }
  return links
}

function plcKey(name: string) {
  return name.replace(/[a-z]/g, c => c.toUpperCase())
}

function scalarOrText(value: unknown) {
  return typeof value === 'string' || numeric(value)
}

/** Rust supplies case-folded operator keys, including scalar aliases and
 * individually expanded elements. Watch publication can be disabled. */
function operatorFields(message: OperatorFields): Pick<Capabilities, 'writableScalars' | 'writableArrays' | 'instance'> {
  return {
    instance: message.watchInstance ? plcKey(message.watchInstance) : undefined,
    writableScalars: new Map(message.writableScalars),
    writableArrays: new Map<string, ArrayRange>(message.writableArrays?.map(([name, lo, hi, access]) => [name, [lo, hi, access]])),
  }
}

/** Match the host's column key, including the declared subscript groups.
 * Only this command check needs the bounds. Rust owns the arena offsets. */
function arrayPath(key: string) {
  const indices: number[] = []
  let column = key.replace(/\[([^\]]*)\]/g, (_, raw: string) => {
    const parts = raw.split(',')
    for (const part of parts) indices.push(arrayIndex(part))
    return '[' + ','.repeat(parts.length - 1) + ']'
  })
  if (!indices.length || !indices.every(Number.isInteger)) return
  if (indices.length === 1 && column.endsWith('[]')) column = column.slice(0, -2)
  const index = indices[0]!
  const within = ([lo, hi, access]: ArrayRange) => index >= lo && index <= hi && (typeof access === 'object'
    ? access.bounds.length + 1 === indices.length && access.bounds.every(([l, h], i) => indices[i + 1]! >= l && indices[i + 1]! <= h)
    : indices.length === 1)
  return { column, within }
}

function usesPlcCapabilities(message: MainToWorker) {
  switch (message.type) {
    case 'forceTag': case 'setForces': case 'writePlcVars': case 'setScanPeriod':
    case 'resetScanTimes': case 'applyProgram': case 'rebindProgram': case 'controlMachinePlc':
      return true
    default: return false
  }
}

function supported(message: MainToWorker, { plc, writableScalars, writableArrays, operable, magazines, guided, editable, instance }: Capabilities) {
  // Rust ignores late writes to a detached controller and declines an Apply.
  if (!plc && usesPlcCapabilities(message)) return true
  const columnAccess = (key: string) => {
    if (!writableArrays.size || !key.includes('[')) return
    const path = arrayPath(key)
    if (!path) return
    const { column, within } = path
    // As in Watch, an out-of-bounds global leaves this element to the sole instance.
    const own = writableArrays.get(column)
    const range = instance && (!own || !within(own)) ? writableArrays.get(instance + column) : own
    if (!range || !within(range)) return
    return typeof range[2] === 'object' ? range[2].access : range[2]
  }
  const has = (name: string, value: unknown, held: boolean) => {
    const key = plcKey(name)
    // A located BOOL such as %IX0.3 is itself an entire scalar.
    const direct = writableScalars.get(key)
    const bit = direct === undefined && /\.(\d+)$/.exec(key)
    const parent = bit ? key.slice(0, bit.index) : key
    const access = direct ?? writableScalars.get(parent) ?? columnAccess(parent)
    if (access === undefined) return false
    if (bit) return typeof access === 'number' && Number(bit[1]) < access && numeric(value)
    if (access === 'text') return !held && typeof value === 'string'
    if (access === 'longTime') return Number.isSafeInteger(value) || decimal(value)
    if (access === 64 || access === 'widePin') {
      // The Rust cell checks the signed range for both writes and holds.
      return decimal(value) || typeof value === 'boolean' || Number.isSafeInteger(value)
    }
    return numeric(value)
  }
  const canHold = (name: string, value: unknown) => plc && has(name, value, true)
  const canWrite = (name: string, value: unknown) => plc && scalarOrText(value) && has(name, value, false)
  switch (message.type) {
    case 'recordWatch': case 'traceTags': return true
    case 'flowBreakpoints': return nativeBreakpoints(message.config)
    case 'usePart': return message.link === undefined && operable.has(message.partId)
    case 'dispense': return magazines.get(message.partId)?.has(message.link) === true
    case 'setTags': return Object.values(message.tags).every(v => typeof v === 'string' || numeric(v))
    case 'freezeBody': return true
    case 'adopt': case 'moveBody': case 'holdBody': case 'setHoldTarget':
    case 'setPilotBody': case 'grabBody': case 'setGrabbedPose': case 'releaseBody': return !guided || editable
    case 'setDrivenTags': case 'cameraResult': return true
    case 'forceTag': return canWrite(message.name, message.value)
    case 'setForces': return plc && Object.entries(message.forces).every(([name, value]) => canHold(name, value))
    case 'writePlcVars': return plc && Object.entries(message.values).every(([name, value]) => canWrite(name, value))
    case 'setScanPeriod': return plc && Number.isFinite(message.periodSec) && message.periodSec > 0
    case 'resetScanTimes': return plc
    case 'applyProgram': case 'rebindProgram': return plc
    case 'stopProgram': return true
    case 'runProgram': return localPrograms(message.runs)
    case 'controlMachinePlc': return plc && MACHINE_PLC_ACTIONS.includes(message.action)
    case 'setPaused': case 'setTimeScale': case 'step': case 'inspectCargo': case 'rewind':
    case 'endCapture': case 'forgetRun': case 'stop': return true
    default: return false
  }
}

/** One ordered command queue per editor worker. Keep the full scene locally
 * for recordings and send the authored parts once at startup. */
export class NativeWorldSession {
  private route: 'idle' | 'pending' | 'world' | 'legacy' = 'idle'
  private start?: Start
  private commands: MainToWorker[] = []
  private ports?: NativePorts
  private watch?: ReturnType<typeof nativeWatchPlan>
  /** The Watch layout after each program change. Rust counts the same changes. */
  private plans: ReturnType<typeof nativeWatchPlan>[] = []
  private readonly attaching: ReturnType<typeof nativeWatchPlan>[] = []
  /** The layout sent with each program edit that has no reply yet. */
  private readonly applying = new Map<number, ReturnType<typeof nativeWatchPlan>>()
  private plcReady?: () => void
  private hostRequested = false
  private layout = 0
  private frames?: NativeWorldFrames
  private edits?: NativeCargoEdits
  private paused = false
  private revision = 0
  private scale = 1
  private capabilities?: Capabilities
  private readonly boundPackages = new Set<string>()
  private startPackages: readonly string[] = []
  private startedGuided = false
  private forgotten = false
  private serial = 0
  private readonly completed = new Map<number, number>()
  private opening?: (ok: boolean | 'bind') => void
  private reading?: (reply: LogReply) => void
  private reject?: (error: unknown) => void

  constructor(private readonly io: Transport) {}

  fail(error: unknown) {
    this.reject?.(error)
  }

  bindPorts(runs: Extract<MainToWorker, { type: 'runProgram' }>['runs'], ports: NativePorts) {
    this.ports = nativeTransportPorts(ports)
    this.watch = nativeWatchPlan(runs, ports)
    if (this.watch) this.frames?.attach(this.watch)
  }

  /** False ends the stream. A rejected plan can exit immediately after the reply. */
  receive(bytes: Uint8Array): boolean {
    const { message, payload } = readWorldPacket(bytes)
    switch (message.type) {
      case 'needsPlan':
        if (!this.opening) throw Error('Unexpected native scene binding request')
        if (message.reason) console.debug('[sim] Rebinding in the sandbox', message.reason)
        this.opening('bind')
        break
      case 'unsupported':
        if (!this.opening) throw Error(message.reason)
        this.opening(false)
        return false
      case 'ready':
        this.startedGuided = message.guided === true
        // Editable worlds already track live products, including adoptions.
        // Only a fixed contact plan needs the compatibility edit table.
        if (!message.editable && !this.startedGuided && this.start) this.edits = new NativeCargoEdits(this.start.scene)
        this.capabilities = {
          editable: message.editable === true,
          guided: this.startedGuided,
          plc: message.plc === true, operable: new Set(message.operable),
          magazines: magazineLinks(message.magazines),
          ...operatorFields(message),
        }
        this.io.post({ type: 'ready', physicsVariant: this.io.web ? 'rust-wasm' : 'rust-native',
          ...(!this.io.web && { nativeWorld: true as const }), conveyorListener: 'native',
          hardwareConcurrency: navigator.hardwareConcurrency ?? 0, crossOriginIsolated: globalThis.crossOriginIsolated === true })
        this.plans = [this.watch]
        this.startPackages = [...this.boundPackages]
        this.opening?.(true)
        break
      case 'worldCapabilities':
        if (this.capabilities) {
          if (typeof message.guided === 'boolean') this.capabilities.guided = message.guided
          if (typeof message.editable === 'boolean') this.capabilities.editable = message.editable
          if (this.capabilities.editable) this.edits = undefined
        }
        break
      case 'plcFault':
        // A scan trap can precede a queued reattach. Its diagnostic closes
        // the active image without consuming the next attachment's reply.
        if (this.capabilities) {
          this.watch = undefined
          this.plans.push(undefined)
          this.frames!.attach(undefined)
          this.capabilities.plc = false
          Object.assign(this.capabilities, operatorFields({}))
        }
        this.io.post(message)
        break
      case 'plcCapabilities':
        if (this.capabilities) {
          // The preceding frames still belonged to the previous program.
          const watch = this.attaching.shift()
          this.watch = message.plc ? watch : undefined
          this.plans.push(this.watch)
          this.frames!.attach(this.watch)
          this.capabilities.plc = message.plc === true
          Object.assign(this.capabilities, operatorFields(message))
          if (!this.attaching.length) this.plcReady?.()
        }
        break
      case 'programApplied':
        this.applied(message)
        break
      case 'rewound':
        this.rewound(message)
        break
      case 'requiresHost':
        this.hostRequested = true
        this.plcReady?.()
        this.io.transfer?.()
        break
      case 'frame':
        if (message.partIds) this.edits?.layout(message.partIds)
        if (Array.isArray(message.operable) && this.capabilities) {
          this.capabilities.operable = new Set(message.operable)
          this.capabilities.magazines = magazineLinks(message.magazines)
        }
        this.io.post(this.frames!.frame(message, payload))
        break
      case 'tagChanges':
        this.io.post({ type: 'tagChanges', changes: message.changes, rigLayout: this.layout })
        break
      case 'cargoDetail':
        this.io.post({ ...message, ids: new Uint32Array(message.ids), velocities: new Float32Array(message.velocities) })
        break
      case 'runLog':
        if (!this.reading || message.seq !== this.serial) throw Error('Unexpected run log')
        this.reading(message)
        break
      case 'error':
        if (this.reject || this.attaching.length) throw Error(message.message)
        this.io.post(message)
        break
      default: this.io.post(message)
    }
    return true
  }

  private applied({ type, seq, accepted, moved, ...operator }: AppliedReply) {
    if (accepted) {
      if (moved && this.capabilities) {
        // Frames after this reply use the new layout. Added variables can be written and forced.
        this.watch = this.applying.get(seq)
        this.frames!.attach(this.watch)
        Object.assign(this.capabilities, operatorFields(operator))
      }
      this.plans.push(this.watch)
    }
    this.applying.delete(seq)
    this.io.post({ type, seq, accepted, ...(moved && { moved }) })
  }

  private rewound(message: RewoundReply) {
    if (message.accepted && this.capabilities) {
      this.plans.length = message.programs + 1
      this.watch = message.plc ? this.plans[message.programs] : undefined
      this.frames!.attach(this.watch)
      Object.assign(this.capabilities, { plc: message.plc === true, guided: message.guided === true,
        editable: message.editable === true, ...operatorFields(message) })
      if (message.editable) this.edits = undefined
      // Rust forgot the definitions that arrived after the start. The next edit brings them again.
      this.boundPackages.clear()
      for (const id of this.startPackages) this.boundPackages.add(id)
    }
    const { watchInstance: _i, writableScalars: _s, writableArrays: _a, plc: _p, guided: _g, editable: _e, ...reply } = message
    this.io.post(reply)
  }

  async command(message: MainToWorker): Promise<void> {
    if (message.type === 'warmup' || message.type === 'beacon') return
    if (message.type === 'start') {
      this.completed.clear()
      this.boundPackages.clear()
      if (this.route === 'world' || this.route === 'legacy') await this.io.close()
      // Stop may have discarded edits queued during the previous deferred start.
      this.layout = message.nativeLayoutId ?? this.layout + 1
      this.start = message
      this.commands = []
      this.ports = undefined
      this.watch = undefined
      this.attaching.length = 0
      this.applying.clear()
      this.hostRequested = false
      this.frames = undefined
      this.edits = undefined
      this.capabilities = undefined
      this.startedGuided = false
      this.paused = this.forgotten = false
      this.revision = 0
      this.scale = 1
      this.route = 'pending'
      if (!message.deferStepping) await this.begin()
      return
    }
    if (message.type === 'runProgram') {
      const { runs, nativePorts } = message
      const local = this.route !== 'legacy' && localPrograms(runs)
      message = local ? recordedProgram({ type: 'runProgram', runs: wireRuns(runs) }) : { type: 'runProgram', runs }
      if (this.route === 'pending' && nativePorts) this.bindPorts(runs, nativePorts)
      if (this.route === 'world' && local) {
        if (hasModule([message])) await this.io.prepareModules?.()
        this.attaching.push(nativeWatchPlan(runs, nativePorts))
        return this.io.world({ ...message, nativePorts: nativeTransportPorts(nativePorts) })
      }
    }
    if (message.type === 'applyProgram' && message.nativePorts) {
      const { nativePorts, ...edit } = message
      message = this.route === 'legacy' ? edit : { ...edit, nativePorts: nativeTransportPorts(nativePorts) }
      if (this.route === 'world' && edit.seq !== undefined) {
        this.applying.set(edit.seq, nativeWatchPlan([{ controller: null, source: edit.source } as PlcRun], nativePorts))
      }
    }
    if (this.route === 'legacy') {
      if (changesRigLayout(message.type)) this.layout++
      return this.io.legacy(message)
    }
    if (message.type === 'sendRun') {
      const { port, stimuli, offset } = message
      try {
        const { log } = await this.read('readRun')
        if (stimuli) port.postMessage(log && runStimuli(log, stimuli.duration))
        else port.postMessage(offset === undefined ? { log, ...(this.ports && { nativePorts: this.ports }) } : log && inputPage(log, offset))
      } catch (error) {
        port.postMessage(null)
        throw error
      } finally {
        port.close()
      }
      return
    }
    if (message.type === 'readRun') {
      const { log } = await this.read('readRun')
      this.io.post({ type: 'runLog', seq: message.seq, log })
      return
    }
    if (this.route === 'idle') return
    if (message.type === 'setPaused') {
      this.paused = message.paused
      this.revision++
    }
    if (message.type === 'setTimeScale') this.scale = message.scale
    if (message.type === 'forgetRun') this.forgotten = true
    if (this.route === 'pending') {
      if (message.type === 'stop') {
        this.route = 'idle'
        this.commands = []
        this.ports = undefined
        this.start = undefined
      } else if (message.type === 'beginStepping') await this.begin()
      else this.commands.push(message)
      return
    }
    if (message.type === 'beginStepping') return
    // The desktop transport acknowledges queueing. The reply stream supplies
    // the new layout after Rust has compiled and attached the controller.
    if (message.type === 'stopProgram') this.attaching.push(undefined)
    if (this.attaching.length && usesPlcCapabilities(message)) {
      if (!this.hostRequested) {
        try {
          await new Promise<void>((resolve, reject) => {
            this.plcReady = resolve
            this.reject = reject
          })
        } finally {
          this.plcReady = this.reject = undefined
        }
      }
      if (this.hostRequested) return this.transfer(message)
    }
    if (message.type === 'adopt') this.edits?.adopt(message.partId)
    if (message.type === 'reloadPackage' && !('format' in message.pkg) && isOipScript(message.pkg.behavior)) {
      // Rust checks the compiled layout and queues incompatible edits for handoff.
      this.layout++
      return this.io.world(message)
    }
    if ((message.type === 'update' || message.type === 'updatePatch') && this.capabilities?.editable) {
      if (message.type === 'update' && message.syncPackages) return this.transfer(message)
      this.layout++
      const packages = message.type === 'update' ? message.scene.packages : message.packages
      // Ordinary edits can carry stale library snapshots. Like updateScene,
      // register only previously unseen IDs.
      const added = packages?.filter(pkg => !this.boundPackages.has(pkg.id))
      if (!added?.length) return this.io.world(message)
      const nativeSignatures = nativeScene({ ...this.start!.scene, packages: added }).packages
      for (const pkg of nativeSignatures) this.boundPackages.add(pkg.id)
      return this.io.world({ ...message, nativeSignatures })
    }
    if ((message.type === 'update' || message.type === 'updatePatch') && this.edits?.accept(message)) {
      this.layout++
      return this.io.world(message)
    }
    if (supported(message, this.capabilities!)) return this.io.world(message)
    await this.transfer(message)
  }

  countTransferredSteps(seq: number, steps: number) {
    const previous = this.completed.get(seq) ?? 0
    this.completed.delete(seq)
    return previous + steps
  }

  async transfer(message?: MainToWorker) {
    if (this.route !== 'world') return
    // An edit requiring custom code must run in the sandboxed host. Freeze
    // Rust at a step boundary and verify the replay before applying the edit.
    const { log, frozen, pending = [], paused, revision, finalPlc, breakpointChanges } = await this.read('handoff')
    if (!log) throw Error('Native simulation could not transfer the running world')
    if (finalPlc === undefined || !breakpointChanges) throw Error('Incomplete native transfer checkpoint')
    for (const m of pending) {
      if (changesRigLayout(m.type)) this.layout--
      if (m.type === 'step' && m.seq !== undefined && m.done) this.completed.set(m.seq, m.done)
    }
    const { inputs, end, finalWorld } = log
    await this.io.close()
    await this.legacy({
      ...this.start!, deferStepping: true,
      nativeResume: { inputs, end, finalWorld, finalPlc, breakpointChanges,
        paused: paused ?? this.paused, pauseRevision: revision ?? this.revision,
        ...(this.startedGuided ? { guided: true } : {}),
        ...(frozen ? { frozen } : {}) },
    }, [
      { type: 'setTimeScale', scale: this.scale },
      ...(this.forgotten ? [{ type: 'forgetRun' } as const] : []),
      ...pending,
      ...(message ? [message] : []),
    ])
  }

  private async initialize(send: () => Promise<void>) {
    const ready = new Promise<boolean | 'bind'>((resolve, reject) => {
      this.opening = resolve
      this.reject = reject
    })
    try {
      const [ok] = await Promise.all([ready, send()])
      return ok
    } finally {
      this.opening = this.reject = undefined
    }
  }

  private async begin() {
    const start = this.start!
    const pending = this.commands
    const ports = this.ports
    this.commands = []
    const reason = compatibilityReason(start, pending)
    if (!reason) {
      const b = start.breakpoints
      const commands: MainToWorker[] = b && (b.conditions?.length || b.zones?.length || b.kinds.length || b.repeats?.length)
        ? [{ type: 'flowBreakpoints', config: b }, ...pending] : pending
      this.frames = new NativeWorldFrames(this.layout, this.io.web)
      if (this.watch) this.frames.attach(this.watch)
      try {
        await this.io.open(true)
        if (hasModule(commands)) await this.io.prepareModules?.()
        let ok: boolean | 'bind' = 'bind'
        if (canCompileScene(start.scene)) {
          const scene = nativeScene(start.scene, true)
          for (const pkg of scene.packages) this.boundPackages.add(pkg.id)
          ok = await this.initialize(() => this.io.world({
            type: 'compile', scene, hz: start.hz, commands, ports, recordInputs: !!start.recordInputs, compactIo: true,
          }))
        }
        // Keep the process and its motion ring when the layout needs the sandbox.
        if (ok === 'bind') {
          const plan = await this.io.prepare(start, commands, ports)
          ok = !!plan && await this.initialize(() => this.io.initialize(plan))
        }
        if (ok === true) {
          this.route = 'world'
          return
        }
      } catch (error) {
        console.warn('[sim] Rust world unavailable', error)
      }
      await this.io.close()
    }
    await this.legacy(reason ? { ...start, compatibilityReason: reason } : start, pending)
  }

  private async legacy(start: Start, commands: MainToWorker[]) {
    this.route = 'legacy'
    this.edits = this.frames = this.start = this.capabilities = undefined
    this.watch = undefined
    this.attaching.length = 0
    this.startedGuided = false
    await this.io.open(false)
    await this.io.legacy({ ...start, nativeLayoutId: this.layout })
    for (const message of commands) await this.command(message)
    if (start.deferStepping) await this.io.legacy({ type: 'beginStepping' })
  }

  private async read(type: 'readRun' | 'handoff'): Promise<Omit<LogReply, 'type' | 'seq'>> {
    if (this.route !== 'world' || !this.start) return { log: null }
    const reply = new Promise<LogReply>((resolve, reject) => {
      this.reading = resolve
      this.reject = reject
    })
    const [{ log, frozen, pending, paused, revision, finalPlc, breakpointChanges }] =
      await Promise.all([reply, this.io.world({ type, seq: --this.serial })])
    this.reading = this.reject = undefined
    const { scene, hz } = this.start
    const physics = this.startedGuided ? 'industrial' : 'rust'
    return { log: log && { ...log, scene, hz, physics }, frozen, pending, paused, revision, finalPlc, breakpointChanges }
  }
}
