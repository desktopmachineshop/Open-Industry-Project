import { physicsHints, webCompatibilityReason } from './physicsSignature'
import type { CameraResult } from '../core/vision/cameraResult'
import type { RunLog } from './runLog'
import { isCargoPackage, type PartPackage } from '../core/parts/partPackage'
import { scriptOnlyChange } from '../core/parts/partReload'
import type { BoxFrame } from '../core/frame'
import { PoseStream, type NativeLinks, type NativeBeams } from '../core/cargoChanges'
import { FlowFactLog } from '../core/flow/flowFactLog'
import type { TagChange } from '../core/live/tagChanges'
import type { ScanDelta } from '../core/live/scanHistory'
import { InterventionLog } from '../core/flow/interventions'
import type { MachinePlcAction } from '../core/machinePlc'
import { clearPartDiagnostics, notePartDiagnosticsDropped, reportPartDiagnostic } from '../core/parts/partDiagnostics'
import { partSandboxActive } from '../core/parts/partSandbox'
import { PART_CALL_BEACON_BYTES, readPartCallBeacon } from '../core/parts/partScript'
import { DEFAULT_SIM_HZ } from '../core/types'
import { markKeySet } from '../core/watchKeys'
import { memoryTable, type WatchLayout } from '../core/watchTable'
import type { SceneJSON, SimRate } from '../core/types'
import type { LocalPlcLink, WiredBindings } from '../plc/link/plcLink'
import { nativePorts } from './nativePlcPlan'
import type { PlcRun } from './plcGroup'
import type { TagValue } from '../plc/types'
import type { PlcFrameState } from './plcHost'
import { applyPackageEdit, scenePatch } from './scenePatch'
import type { MainToWorker, Rewound, SimulationRuntime, StepStats, TraceReply, WorkerToMain } from './protocol'
import { SimClockRate } from './simClockRate'
import { CargoWireDecoder } from './cargoDecode'
import { changesRigLayout, FrameWireDecoder, RecordDecoder, withProcessImage } from './frameDecode'

/** how a {@link SimClient.stepBy} request ended (protocol.ts 'stepped') */
export type StepDone = Omit<Extract<WorkerToMain, { type: 'stepped' }>, 'type' | 'seq'>
/** each cargo body's velocity and contacts (protocol.ts 'cargoDetail') */
export type CargoDetail = Omit<Extract<WorkerToMain, { type: 'cargoDetail' }>, 'type' | 'seq'>
type Reply = StepDone | Rewound | CargoDetail | RunLog | TraceReply | boolean | null

/** an attached ST program faulting in the worker (runtime scan fault / backstop compile failure) */
export interface PlcFault {
  message: string
  line?: number
  col?: number
  offset?: number
}

/** How long a running world may show no sign of life before the worker is taken to be stuck: the first frame waits
 *  on the world build (and, cold, the physics compile). After it, a running loop sends frames many times a second, and a
 *  paused one, which sends none, ticks its loop counter (or, without shared memory, sends 'alive'). */
export const SIM_HANG_FIRST_FRAME_MS = 30_000
export const SIM_HANG_MS = 10_000

/** how long a magazine request made while stopped waits for a run to start, ms */
const DISPENSE_ON_START_MS = 3000

export class SimClient {
  onFrame: (frame: BoxFrame) => void = () => {}
  /** The first live frame of a run and any later change of host. */
  onRuntimeChange: (runtime: SimulationRuntime) => void = () => {}
  onError: (message: string) => void = (m) => console.error('[sim]', m)
  /** The worker sent no frame for too long and was ended; `part` names the part it was running, when it was in one.
   *  The client is stopped already, and the next start makes a fresh worker. */
  onHang: (part: string | null) => void = (p) => console.error('[sim] the simulation stopped responding', p ?? '')
  /** the worker dropped the attached program to STOP - the controller mirrors the detach + shows why */
  onPlcFault: (fault: PlcFault) => void = (f) => console.error('[sim] PLC fault', f.message)
  /** The run log's taps (editor/runLog.ts), null unless it is on: each message on its way to the worker, and each
   *  frame of a run before {@link onFrame} has it. */
  postTap: ((msg: MainToWorker) => void) | null = null
  frameTap: ((frame: BoxFrame) => void) | null = null

  /** the in-worker PLC's latest state (watch / %I / %Q / scan telemetry), refreshed with every
   *  frame while a program is attached; null when none is (or before the first frame lands) */
  plcState: (PlcFrameState & { watchScans: number }) | null = null
  // the last whole copy of the program's inputs and outputs, which a frame carries only the changes to
  private readonly plcInputs = new RecordDecoder<TagValue>()
  private readonly plcOutputs = new RecordDecoder<TagValue>()
  /** the running program's held forces, last set by {@link setForces} */
  forces: Readonly<Record<string, number | boolean | string>> = {}

  /** Set once the worker needs full contact simulation. */
  physicsInfo: {
    nativeWorld?: true
    variant: 'rust-wasm' | 'rust-native'
    crossOriginIsolated: boolean
    hardwareConcurrency: number
    conveyorListener: 'native' | 'none'
  } | null = null
  /** cumulative physics step-cost counters for the current run, updated every frame; consumers
   *  window-diff two reads (StatsOverlay's `phys` line). null until
   *  the first frame. */
  stepStats: StepStats | null = null
  /** The current run's flow facts (core/flow/flowFacts.ts), by fact id, as the worker reported them: a fact that unfolds (a
   *  stall) arrives again under its id when it ends, and replaces its first record. Kept after Stop, cleared on each
   *  start; the Problems dock subscribes to it (core/flow/flowFactLog.ts). */
  readonly flowFacts = new FlowFactLog()
  onBreakpoint: () => void = () => {}
  /** What was done to the current run by hand (core/flow/interventions.ts), kept and cleared as the flow facts are. */
  readonly interventions = new InterventionLog()
  /** when input capture stopped in this run, so its replay is exact only to `t`; null while capture goes on */
  replayCut: { reason: NonNullable<RunLog['cutoff']>; t: number; message?: string } | null = null
  onReplayCut: () => void = () => {}
  /** Step-timed changes between parts and controllers. Dense batches can precede the frame. */
  onTagChanges: (changes: readonly TagChange[]) => void = () => {}
  onScanChanges: (batch: ScanDelta) => void = () => {}
  /** The world is back at an earlier step. Put the editor's run state back too, before the first frame of it. `sync`
   *  sends the scene as it is after that, for the parts edited since the step. */
  onRewound: (to: Extract<Rewound, { accepted: true }>, sync: () => void) => void = (_to, sync) => sync()
  /** Program changes since the run started, counted as the worker counts them (protocol.ts Rewound). */
  programChanges = 0

  setIgnoredEvents(rules: FlowFactLog['ignored']): void {
    if (rules === this.flowFacts.ignored) return
    this.flowFacts.setIgnored(rules)
    if (this._running) this.post({ type: 'flowBreakpoints', config: this.flowFacts.activeBreakpoints })
  }

  setFlowBreakpoints(config: FlowFactLog['breakpoints']): void {
    this.flowFacts.configure(config)
    if (this._running) this.post({ type: 'flowBreakpoints', config: this.flowFacts.activeBreakpoints })
  }
  /** the last `partIds` / `dressings` the worker sent: it omits them while unchanged (frameWire.ts), and every
   *  frame handed on re-attaches these, so consumers still see a complete BoxFrame */
  private readonly frameWire = new FrameWireDecoder()
  private readonly cargoWire = new CargoWireDecoder()
  private rigLayout = 0
  private firstRunLayout = 0
  private nativeLayout?: { id: number; links: NativeLinks; beams?: NativeBeams }
  private pauseRevision = 0
  private framePoses = new PoseStream()
  /** The step rate the running world was built at; null while stopped. A world keeps the rate it started
   *  with, and the document's rate can move under a live run (a peer's edit in a room), so a surface that
   *  shows the rate compares against this to say the change applies on the next run. */
  runHz: SimRate | null = null

  /** the sim clock's achieved rate vs the requested speed multiplier: the check on fast-forward, since the
   *  worker sheds backlog silently when it can't hold the speed */
  readonly clock = new SimClockRate()
  /** last commanded speed multiplier. Recorded even while stopped (where the post is dropped and
   *  the controller re-pushes on the next start) so the clock always measures against the target. */
  private requestedScale = 1

  // The editor warms the worker on idle, after the viewport starts painting.
  private worker: Worker | null = null
  private linkedWorld = false
  private _running = false
  /** a magazine request made while stopped, for the run that starts next (dispense) */
  private dispenseOnStart: { partId: string; link: string; at: number } | null = null
  /** shared with the worker: which part's code it is running (core/parts/partScript.ts); null where memory cannot be shared */
  private beacon: SharedArrayBuffer | null = null
  /** shared with the worker: its step loop's tick count, a sign of life while paused; null where memory cannot be shared */
  private progress: Int32Array | null = null
  private observedTicks = 0
  /** when the worker last showed it was alive (a frame, a loop tick, an 'alive', or the run starting), and whether a
   *  frame has arrived this run */
  private lastAliveAt = 0
  private framed = false
  private watchdog: ReturnType<typeof setInterval> | null = null
  private readonly waiters = new Map<number, { done: (reply: Reply) => void; trace: boolean }>()
  private nextSeq = 1
  /** the key set of the program whose table arrived last (core/watchKeys.ts), by the worker's number for it */
  private watchKeySet: { of: number; set: object; layout: WatchLayout | null } | null = null

  /** create + wire the worker on first use; idempotent */
  private ensureWorker(scene?: SceneJSON, controllerModule = false) {
    // The worker script URL does not include the page's query parameters.
    const params = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null
    // ?perfparts additionally enables the O(parts) profiling timers (per-part script/rig cost, the beams
    // and zones sub-phases) - off by default because a worker performance.now() is ~350 ns and they run
    // per part per step, inflating the very numbers they report.
    // ?plcthread puts the controller on a worker of its own whatever the program's size, ?plcthread=0 keeps it on
    // the sim worker (sim/plcThread.ts). Both options explicitly select that worker.
    const plcThread = !params?.has('plcthread') ? '' : params.get('plcthread') === '0' ? '-noplcthread' : '-plcthread'
    const name = `oip${params?.has('physicsraw') ? '-raw' : ''}${params?.has('perfparts') ? '-perfparts' : ''}${plcThread}`
    const native = (globalThis as { __oipNative?: { token: string } }).__oipNative
    const compatibilityReason = native ? undefined : webCompatibilityReason(params, scene, controllerModule)
    const linked = compatibilityReason === undefined
    if (this.worker && this.linkedWorld === linked) return { worker: this.worker, compatibilityReason }
    // Play can follow a different project or a change to the program since idle warmup.
    if (this.worker) this.releaseWorker()
    this.linkedWorld = linked
    this.rigLayout = 0
    this.watchKeySet = null
    const worker = linked
      ? new Worker(new URL('./native.worker.ts', import.meta.url), { type: 'module', name })
      : new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name })
    let id: string
    if (!native && linked) worker.postMessage({ type: 'connectWeb' })
    if (native) {
      id = crypto.randomUUID()
      const root = '/__native/' + native.token + '/sim/'
      worker.postMessage({ type: 'connect', root, id })
      const terminate = worker.terminate.bind(worker)
      Object.defineProperty(worker, 'terminate', { value: () => {
        terminate()
        void fetch(root + 'close/' + id, { method: 'POST', keepalive: true, mode: 'same-origin' }).catch(() => {})
      } })
    } else if (typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated === true) {
      this.beacon = new SharedArrayBuffer(PART_CALL_BEACON_BYTES)
      this.progress = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
      worker.postMessage({ type: 'beacon', buffer: this.beacon, progress: this.progress.buffer as SharedArrayBuffer } satisfies MainToWorker)
    }
    worker.onmessage = (e: MessageEvent<WorkerToMain | { type: 'nativeSession'; id: string }>) => {
      if (worker !== this.worker) return
      const msg = e.data
      if (native && msg.type === 'nativeSession') {
        id = msg.id
        this.watchKeySet = null
      } else if (msg.type === 'ready') {
        this.physicsInfo = {
          ...(msg.nativeWorld ? { nativeWorld: true } : {}),
          variant: msg.physicsVariant,
          crossOriginIsolated: msg.crossOriginIsolated,
          hardwareConcurrency: msg.hardwareConcurrency,
          conveyorListener: msg.conveyorListener,
        }
      } else if (msg.type === 'scanChanges') {
        if (msg.epoch === this.replayEpoch) this.onScanChanges(msg.delta)
      } else if (msg.type === 'tagChanges') {
        if (msg.rigLayout >= this.firstRunLayout) this.onTagChanges(msg.changes)
      } else if (msg.type === 'frame') {
        // A reused worker can finish the previous run after Play. Keep delayed
        // frames from before edits within this run, including their tag history.
        if (msg.rigLayout !== undefined && msg.rigLayout < this.firstRunLayout) return
        // the worker sends these two only when they changed (protocol.ts 'frame'); keep the last copy before
        // the not-running early-out below, so a frame dropped here can't leave the cache a frame behind
        const patches = this.frameWire.accept(msg)
        const columns = this.cargoWire.accept(msg)
        if (msg.nativeLinks && msg.nativeLayout && msg.rigLayout === this.rigLayout && this._running) {
          this.nativeLayout = { id: msg.nativeLayout, links: Object.assign(Object.create(null), msg.nativeLinks), beams: msg.nativeBeams }
        }
        this.lastAliveAt = performance.now()
        this.framed = true
        const previous = this.stepStats?.runtime
        const runtime = msg.stepStats.runtime
        // A live handoff can reuse the same Watch number for different variables.
        if (previous?.kind !== runtime?.kind) this.watchKeySet = null
        this.stepStats = msg.stepStats
        const armed = this.flowFacts.breakpoints
        if (msg.flowFacts || msg.breakpoint || msg.flowOverflow || msg.loggedHits) {
          this.flowFacts.accept(msg.flowFacts ?? [], msg.flowOverflow, msg.breakpoint, this._running ? msg.simTime : undefined, msg.loggedHits)
        }
        if (this._running && armed !== this.flowFacts.breakpoints) {
          this.post({ type: 'flowBreakpoints', config: this.flowFacts.activeBreakpoints })
        }
        if (this.flowFacts.pause && msg.simTime > this.flowFacts.pause.time) this.flowFacts.clearPause()
        if (msg.tagChanges) this.onTagChanges(msg.tagChanges)
        if (msg.replayCut) {
          this.replayCut = msg.replayCut
          this.onReplayCut()
        }
        if (msg.interventions) this.interventions.accept(msg.interventions)
        // (the variable table rides only some frames - plcHost.ts WATCH_HZ: between them the last one stands)
        if (msg.plc) {
          // the table itself, or a copy of the program's memory to read it from (core/watchTable.ts); neither on a
          // frame between two sends, where the last one stands
          const { watchBytes, watchLayout, watchKeys, inputs: inputsSent, outputs: outputsSent, ioKept, ioPatches, ...plc } = msg.plc
          const inputs = this.plcInputs.capture(inputsSent, ioPatches?.inputs, ioKept?.includes('inputs') === true)
          const outputs = this.plcOutputs.capture(outputsSent, ioPatches?.outputs, ioKept?.includes('outputs') === true)
          if (watchKeys !== undefined && this.watchKeySet?.of !== watchKeys) this.watchKeySet = { of: watchKeys, set: {}, layout: null }
          if (watchLayout && this.watchKeySet) this.watchKeySet.layout = watchLayout
          const layout = this.watchKeySet?.layout
          const watch = plc.watch ?? (watchBytes && layout ? memoryTable(layout, watchBytes) : undefined)
          if (watch && watchKeys !== undefined && this.watchKeySet) markKeySet(watch, this.watchKeySet.set)
          // `watchScans`: the scans run when the table was taken, which a frame without a table leaves as it was (the
          // worker copies the table between two scans and counts them in the same frame: sim/worker.ts plcFrameWhole)
          this.plcState = withProcessImage({
            ...plc, watch: watch ?? this.plcState?.watch ?? {},
            watchScans: watch ? plc.scansRun : (this.plcState?.watchScans ?? plc.scansRun),
          }, inputs, outputs)
        } else this.plcState = null
        if (!this._running) {
          this.framePoses.releasePublication()
          this.framePoses = new PoseStream()
          return
        }
        if (runtime && previous?.kind !== runtime.kind) this.onRuntimeChange(runtime)
        // a paused frame advanced no sim time: sampling it would measure real time passing with the sim still
        if (!msg.paused) this.clock.sample(performance.now(), msg.simTime, this.requestedScale)
        const frame: BoxFrame = {
          count: msg.count,
          ids: columns.ids,
          positions: columns.positions,
          quats: columns.quats,
          halfExtents: columns.halfExtents,
          colors: columns.colors,
          kinds: columns.kinds,
          caps: columns.caps,
          partIds: this.frameWire.partIds,
          simTime: msg.simTime,
          ...(msg.deformations ? { deformations: msg.deformations } : {}),
          // (the records by part, each the last copy where the frame did not change it: frameWire.ts)
          ...this.frameWire.records,
          ...(this.frameWire.dressings ? { dressings: this.frameWire.dressings } : {}),
          ...(this.frameWire.shapes ? { shapes: this.frameWire.shapes, shapeRefs: this.frameWire.shapeRefs } : {}),
          ...(this.frameWire.loads ? { loads: this.frameWire.loads } : {}),
          ...(this.frameWire.labels ? { labels: this.frameWire.labels } : {}),
        }
        // A frame queued before an edit or pause may arrive after the command.
        const current = msg.rigLayout === this.rigLayout
        const live = current && msg.nativeLive === this.pauseRevision && !msg.paused && !msg.breakpoint &&
          this.nativeLayout?.id === msg.nativeLayout ? this.nativeLayout : undefined
        this.framePoses.publish(frame, msg.partIdsKept && !msg.shapes && !msg.shapeRefsNew ? msg.poseRows : undefined,
          patches ?? {}, current ? msg.rigs : undefined, msg.nativePublication, live?.links, live?.beams, msg.nativeStream)
        this.frameTap?.(frame)
        this.onFrame(frame)
        if (msg.breakpoint) this.onBreakpoint()
      } else if (msg.type === 'alive') {
        this.lastAliveAt = performance.now()
      } else if (msg.type === 'stepped' || msg.type === 'cargoDetail' || msg.type === 'runLog' || msg.type === 'programApplied' || msg.type === 'traced') {
        const waiter = this.waiters.get(msg.seq)
        this.waiters.delete(msg.seq)
        if (msg.type === 'programApplied' && msg.accepted) this.programChanges++
        waiter?.done(msg.type === 'runLog' ? msg.log : msg.type === 'programApplied' ? msg.accepted : msg.type === 'traced' ? msg.result : msg)
      } else if (msg.type === 'rewound') {
        if (msg.accepted && this._running) this.rewound(msg)
        this.waiters.get(msg.seq)?.done(msg)
        this.waiters.delete(msg.seq)
      } else if (msg.type === 'error') {
        this.framePoses.releasePublication()
        this.nativeLayout = undefined
        // A native pipe failure is terminal for this worker. Play must open a new one.
        if (this.linkedWorld) this.endHungWorker()
        this.onError(msg.message)
      } else if (msg.type === 'plcFault') {
        this.plcState = null
        this.onPlcFault({ message: msg.message, ...(msg.line !== undefined ? { line: msg.line } : {}), ...(msg.col !== undefined ? { col: msg.col } : {}), ...(msg.offset !== undefined ? { offset: msg.offset } : {}) })
        this.programChanges++
      } else if (msg.type === 'partDiagnostics') {
        // mirror the worker's part-diagnostics events into this thread's channel (the instance the
        // editor reads). A re-report re-dedupes here; repeat counts stay worker-side (shown as 1).
        const ev = msg.event
        if (ev.kind === 'report') {
          const en = ev.entry
          reportPartDiagnostic({
            source: en.source,
            message: en.message,
            partId: en.partId,
            packageId: en.packageId,
            ...(en.firstSimTime !== undefined ? { simTime: en.firstSimTime } : {}),
          })
        } else if (ev.kind === 'dropped') {
          notePartDiagnosticsDropped()
        } else if (ev.partId !== undefined) {
          clearPartDiagnostics(ev.partId)
        }
      }
    }
    this.worker = worker
    return { worker, compatibilityReason }
  }

  /** Idle warmup passes one signature per part definition.
   * An explicit warmup without a scene also prepares general contact. */
  prewarm(scene?: SceneJSON, controllerModule = false): void {
    if (this.worker && (this._running || this.physicsInfo)) return
    const { worker } = this.ensureWorker(scene, controllerModule)
    worker.postMessage({ type: 'warmup', signatures: !this.linkedWorld && scene ? physicsHints(scene) : undefined })
  }

  get linkedReplay(): boolean { return this.linkedWorld }

  get running(): boolean {
    return this._running
  }

  /**
   * Start a world stepping at `hz` (the scene's rate; fixed until the next start).
   *
   * `deferStepping` holds its first step until {@link beginStepping}, so a caller with more to send
   * (output ownership, an ST program) can finish furnishing the world before any behavior ticks in it.
   * Those arrive as their own messages after this one, so without the hold a comms-gated part spends
   * frame 1 reading its authored state instead of the program's (protocol.ts, 'beginStepping'). A caller
   * that passes it MUST call beginStepping, or the world never steps; put it in a `finally`.
   */
  start(scene: SceneJSON, hz: SimRate = DEFAULT_SIM_HZ, opts?: { deferStepping?: boolean; recordInputs?: boolean; controllerModule?: boolean }): void {
    if (this._running) return
    this.replayEpoch++
    this._running = true
    this.pauseRevision = 0
    this.runHz = hz
    this.stepStats = null
    this.plcState = null // fresh world: no program until the controller's attach lands
    // A reused worker can assign the new program the same watch number as
    // the last reload. Release that name index and any retained I/O banks.
    this.watchKeySet = null
    this.plcInputs.accept(undefined, undefined, false)
    this.plcOutputs.accept(undefined, undefined, false)
    this.flowFacts.clear()
    this.interventions.clear()
    this.replayCut = null
    this.clock.reset()
    const { compatibilityReason } = this.ensureWorker(scene, opts?.controllerModule)
    this.lastSent = scene
    this.rememberPackages(scene.packages)
    this.firstRunLayout = this.rigLayout + 1
    this.post({ type: 'start', nativeLayoutId: this.firstRunLayout, recordInputs: opts?.recordInputs, breakpoints: this.flowFacts.activeBreakpoints, scene, hz,
      deferStepping: opts?.deferStepping, sandboxed: partSandboxActive(), compatibilityReason })
    const ask = this.dispenseOnStart
    this.dispenseOnStart = null
    if (ask && performance.now() - ask.at < DISPENSE_ON_START_MS) this.post({ type: 'dispense', partId: ask.partId, link: ask.link })
    this.programChanges = 0
    if (!opts?.deferStepping) this.armWatchdog()
  }

  /**
   * Watch a run for a worker that stopped answering: part code stuck where the loop budget cannot reach it (deep
   * recursion, a pathological regex) or a call that never returns. Part code runs on the loop's thread, so a stuck call
   * stops the loop counter too: a counter that moved means a live worker, paused or not, however late this check runs.
   * A hidden page's timers are throttled and its frames may lag, so a hidden page restarts the clock instead of judging.
   */
  private armWatchdog(): void {
    if (this.watchdog !== null) return
    this.lastAliveAt = performance.now()
    this.observedTicks = this.progress ? Atomics.load(this.progress, 0) : 0
    this.framed = false
    this.watchdog = setInterval(() => {
      if (!this._running) return
      const now = performance.now()
      const ticks = this.progress ? Atomics.load(this.progress, 0) : this.observedTicks
      if (ticks !== this.observedTicks) {
        this.observedTicks = ticks
        this.lastAliveAt = now
      }
      // (the sim layer has no DOM types; the page's document is read through globalThis)
      if ((globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === 'hidden') {
        this.lastAliveAt = now
        return
      }
      if (now - this.lastAliveAt < (this.framed ? SIM_HANG_MS : SIM_HANG_FIRST_FRAME_MS)) return
      const inPart = this.beacon ? readPartCallBeacon(this.beacon) : null
      this.endHungWorker()
      this.onHang(inPart?.label || null)
    }, 1000)
  }

  private disarmWatchdog(): void {
    if (this.watchdog !== null) clearInterval(this.watchdog)
    this.watchdog = null
  }

  /** End a worker that stopped answering. A stuck worker never reads 'stop', so it is terminated; the next start
   *  spawns a fresh one (and compiles physics again). */
  private endHungWorker(): void {
    this.framePoses.releasePublication()
    this.nativeLayout = undefined
    this.disarmWatchdog()
    this._running = false
    this.flowFacts.clearPause()
    this.runHz = null
    this.plcState = null
    this.clock.reset()
    this.lastSent = null
    this.releaseWorker()
  }

  private releaseWorker(): void {
    this.sentPackages.clear()
    this.worker?.terminate()
    this.worker = null
    this.physicsInfo = null
    this.beacon = null
    this.progress = null
    this.dropWaiters()
  }

  /** Release a world started with `deferStepping`. Idempotent, and ignored when not running. */
  beginStepping(): void {
    if (!this._running) return
    this.programChanges = 0
    this.post({ type: 'beginStepping' })
    // A deferred world cannot send a first frame while the page loads the PLC compiler.
    this.armWatchdog()
  }

  /** push a live scene edit into the running world (boxes keep flowing). `syncPackages` marks the embedded
   *  packages as fresh registry copies (a hot-reload push) so the worker re-registers them - changed ones
   *  rebuild their parts via the package rev in partSignature. */
  update(scene: SceneJSON, syncPackages?: boolean): void {
    if (!this._running) return
    const prev = this.lastSent
    this.lastSent = scene
    if (this.restoring) return
    const patch = !syncPackages && prev ? scenePatch(prev, scene) : null
    if (patch && !patch.changes.length && !patch.packages) return
    this.rememberPackages(patch ? patch.packages : scene.packages)
    if (patch) this.post({ type: 'updatePatch', ...patch })
    else this.post({ type: 'update', scene, syncPackages })
  }

  reloadPackage(pkg: PartPackage): void {
    if (!this._running || !this.lastSent) return
    // New library variants arrive with their first placement. A full package
    // reload would move even an unrelated running line to the script worker.
    // A product can be generated without ever appearing in the authored scene.
    if (!this.sentPackages.has(pkg.id) && !isCargoPackage(pkg) && !pkg.unit &&
        !this.lastSent.parts.some(p => p.type === 'part' && p.packageId === pkg.id)) return
    this.sentPackages.add(pkg.id)
    const { scene, previous } = applyPackageEdit(this.lastSent, pkg)
    this.lastSent = scene
    const { id, behavior, sdk, origin } = pkg
    const edit = previous && scriptOnlyChange(previous, pkg) ? { id, behavior, sdk, origin } : pkg
    this.post({ type: 'reloadPackage', pkg: edit })
  }

  /** the scene the worker last received whole or reassembled, which an 'updatePatch' applies over */
  private lastSent: SceneJSON | null = null

  // The worker keeps a registration after its last placement is removed.
  // It still needs edits before the next placement of that definition.
  private readonly sentPackages = new Set<string>()
  private rememberPackages(packages: SceneJSON['packages']): void {
    if (packages) for (const pkg of packages) this.sentPackages.add(pkg.id)
  }

  /** bind an existing live body to a newly-authored part id (spawner-box promotion) */
  adopt(bodyId: number, partId: string): void {
    if (!this._running) return
    this.post({ type: 'adopt', bodyId, partId })
  }

  /** teleport a cargo part's live body to follow a gizmo drag (rotation quat, null = keep orientation) */
  moveBody(partId: string, position: [number, number, number], rotation: [number, number, number, number] | null): void {
    if (!this._running) return
    this.post({ type: 'moveBody', partId, position, rotation })
  }

  /** freeze a cargo body to kinematic during a gizmo grab (and restore it on release) */
  freezeBody(partId: string, frozen: boolean): void {
    if (!this._running) return
    this.post({ type: 'freezeBody', partId, frozen })
  }

  /** pilot pick up/drop: hold a cargo body dynamic-with-gravity-off so it follows the hold point and collides */
  holdBody(partId: string, held: boolean): void {
    if (!this._running) return
    this.post({ type: 'holdBody', partId, held })
  }

  /** update the world-space pose a pilot-held body should chase to each step */
  setHoldTarget(partId: string, position: [number, number, number], rotationY: number): void {
    if (!this._running) return
    this.post({ type: 'setHoldTarget', partId, position, rotationY })
  }

  /** track the walking pilot with a kinematic capsule so its body shoves cargo (null clears it on exit) */
  setPilotBody(position: [number, number, number] | null): void {
    if (!this._running) return
    this.post({ type: 'setPilotBody', position })
  }

  /** take a live body (by frame id) kinematic so a manipulator gripper can carry it */
  grabBody(bodyId: number): void {
    if (!this._running) return
    this.post({ type: 'grabBody', bodyId })
  }

  /** drive a grabbed body's full pose to follow the gripper each frame */
  setGrabbedPose(bodyId: number, position: [number, number, number], quat: [number, number, number, number]): void {
    if (!this._running) return
    this.post({ type: 'setGrabbedPose', bodyId, position, quat })
  }

  /** release a grabbed body back to dynamic */
  releaseBody(bodyId: number): void {
    if (!this._running) return
    this.post({ type: 'releaseBody', bodyId })
  }

  /** freeze/resume stepping without tearing down the world (boxes hold their poses) */
  setPaused(paused: boolean): void {
    this.clock.reset() // real time passes while paused and the sim doesn't: not a stall
    if (!this._running) return
    this.pauseRevision++
    this.framePoses.releasePublication()
    if (!paused) this.flowFacts.clearPause()
    this.post({ type: 'setPaused', paused })
  }

  /** while paused: advance one fixed step (the worker ignores it while running) */
  step(): void {
    if (!this._running) return
    this.post({ type: 'step' })
  }

  /** While paused: advance `steps` fixed steps, or until the sim time reaches `until`. Resolves once the frame that
   *  shows the last step has been handed on; null when the run ends first. */
  stepBy(opts: { steps?: number; until?: number }): Promise<StepDone | null> {
    return this.ask((seq) => ({ type: 'step', ...opts, seq })) as Promise<StepDone | null>
  }

  /** While paused: go back to `step` of this run and continue from there, dropping what was recorded after it. `check`
   *  holds the digests a replay found there. Null when the run ends first. */
  rewind(step: number, check: { world?: number; plc?: number | null } = {}, run?: string[]): Promise<Rewound | null> {
    return this.ask((seq) => ({ type: 'rewind', seq, step, ...check, run })) as Promise<Rewound | null>
  }

  /** the editor is putting its scene back, which the world must not take for an edit */
  private restoring = false

  private rewound(to: Extract<Rewound, { accepted: true }>): void {
    // A change made between two steps belongs to the later one.
    const t = (to.step - 0.5) / this.runHz!
    this.replayEpoch++
    this.replayCut = null
    this.programChanges = to.programs
    this.forces = to.forces
    this.flowFacts.rewind(to.facts, to.step / this.runHz!)
    this.interventions.forget(t)
    this.plcState = null
    this.watchKeySet = null
    this.plcInputs.accept(undefined, undefined, false)
    this.plcOutputs.accept(undefined, undefined, false)
    this.framePoses.releasePublication()
    this.framePoses = new PoseStream()
    this.nativeLayout = undefined
    this.clock.reset()
    const packages = this.lastSent?.packages
    this.restoring = true
    try {
      this.onRewound(to, () => {
        this.restoring = false
        const scene = this.lastSent
        if (!scene) return
        if (to.edited || to.cargo.some(c => !c.part)) this.post({ type: 'update', scene })
        for (const id of to.packages) {
          const pkg = packages?.find(p => p.id === id)
          if (!pkg) continue
          const { behavior, sdk, origin } = pkg
          this.post({ type: 'reloadPackage', pkg: { id, behavior, sdk, origin } })
        }
      })
    } finally {
      this.restoring = false
    }
  }

  /** Each cargo body's velocity and what it touches, from the world as it stands; null when the run ends first. */
  inspectCargo(): Promise<CargoDetail | null> {
    return this.ask((seq) => ({ type: 'inspectCargo', seq })) as Promise<CargoDetail | null>
  }

  endCapture(): void {
    if (this._running) this.post({ type: 'endCapture' })
  }

  recordWatch(names: string[], recordTags?: boolean) {
    if (this._running) this.post({ type: 'recordWatch', names, epoch: this.replayEpoch, recordTags })
  }

  private replayEpoch = 0
  get runEpoch(): number { return this.replayEpoch }

  forgetRun(): void {
    this.replayEpoch++
    if (this.worker) this.post({ type: 'forgetRun' })
  }

  /** Send directly to the replay worker, or send a bounded input page to the caller. */
  sendRun(port: MessagePort, offset?: number, stimuli?: { duration?: number }): void {
    if (!this.worker) {
      port.postMessage(null)
      port.close()
      return
    }
    this.worker.postMessage({ type: 'sendRun', port, offset, stimuli } satisfies MainToWorker, [port])
  }

  /** `link`: the changed program, wired as the running one. A program with added variables needs it. */
  applyProgram(source: string, warm = false, link?: LocalPlcLink): Promise<boolean | null> {
    const ports = this.linkedWorld && link ? nativePorts([link]) : undefined
    return this.ask(seq => ({ type: 'applyProgram', source, seq, ...(warm && { warm }), ...(ports && { nativePorts: ports }) })) as Promise<boolean | null>
  }

  readRun(): Promise<RunLog | null> {
    return this.ask(seq => ({ type: 'readRun', seq })) as Promise<RunLog | null>
  }

  traceTags(names: string[], seconds: number): Promise<TraceReply | null> {
    return this.ask(seq => ({ type: 'traceTags', names, seconds, seq })) as Promise<TraceReply | null>
  }

  private ask(msg: (seq: number) => MainToWorker): Promise<Reply> {
    const seq = this.nextSeq++
    const request = msg(seq)
    if (request.type === 'readRun' ? !this.worker : !this._running) return Promise.resolve(null)
    return new Promise((resolve) => {
      if (request.type === 'traceTags') {
        // Stop returns the partial trace. Bound the wait if the worker dies during shutdown.
        const timeout = setTimeout(() => {
          this.waiters.delete(seq)
          resolve({ error: 'The PLC trace timed out' })
        }, request.seconds * 1000 + 15000)
        this.waiters.set(seq, { trace: true, done: result => { clearTimeout(timeout); resolve(result) } })
      } else this.waiters.set(seq, { trace: false, done: resolve })
      this.post(request)
    })
  }

  private dropWaiters(stopping = false): void {
    for (const [seq, waiter] of this.waiters) {
      if (stopping && waiter.trace) continue
      this.waiters.delete(seq)
      waiter.done(null)
    }
  }

  /** scale the sim clock (slow-motion <1, fast-forward >1); applied live while running.
   *  A speed chosen while stopped is re-pushed by the controller on the next start. */
  setTimeScale(scale: number): void {
    this.requestedScale = scale
    this.clock.reset() // the target moved: don't judge the new scale on a straddling window
    if (!this._running) return
    this.post({ type: 'setTimeScale', scale })
  }

  /** Push PLC tag values to the worker directly, for custom-part behaviors to read (device-IO bus,
   *  PLC→part half). The local program does not route through here; it scans in-worker (PlcHost).
   *  So this is the direct-injection seam: test hooks driving tags with no program attached, and
   *  the per-frame process-image exchange a remote-PLC backend would need. While a
   *  local program is attached its scans overwrite these values, so don't mix the two. */
  setTags(tags: Record<string, number | boolean | string>): void {
    if (!this._running) return
    this.post({ type: 'setTags', tags })
  }

  /** write one variable of the running program between scans (the ladder's toggle bit) */
  forceTag(name: string, value: number | boolean | string): void {
    if (!this._running) return
    this.post({ type: 'forceTag', name, value })
  }

  /**
   * Hold the running program's variables at these values until released: the whole table each time, {} to release
   * them all. Kept here and sent again with every attach, so a program reloaded mid-run or run again after Stop keeps
   * them from its first scan, as a controller keeps a force until it is removed. Session state: never saved.
   */
  setForces(forces: Readonly<Record<string, number | boolean | string>>): void {
    this.forces = { ...forces }
    if (!this._running) return
    this.post({ type: 'setForces', forces: this.forces })
  }

  /** start the running program's scan-time averages and maxima over */
  resetScanTimes(): void {
    if (!this._running) return
    this.post({ type: 'resetScanTimes' })
  }

  /** push the global tag keys the attached controller drives (its program outputs, alias-lifted): the
   *  output-ownership set behaviors read as ctx.tagDriven. Pushed on program attach, cleared ([]) on detach. */
  setDrivenTags(tags: string[]): void {
    if (!this._running) return
    this.post({ type: 'setDrivenTags', tags })
  }

  /** Attach the programs of the controllers the simulator runs (one each, sim/plcGroup.ts) to the running world: the
   *  worker compiles them and interleaves their scans between physics steps. Validate each source main-side first
   *  (LocalPlcLink throws StError); a worker-side failure comes back as onPlcFault. Dropped while not running: the
   *  controller re-attaches on every Play, so there is nothing to catch up. */
  runProgram(runs: PlcRun[], links?: LocalPlcLink | LocalPlcLink[]): void {
    this.plcState = null // stale state from a previous program must not show under the new one
    if (!this._running || runs.length === 0) return
    // The editor has already checked and wired this source. Reuse just the
    // port names for native startup, leaving all controller state in Rust.
    const ports = this.linkedWorld && links ? nativePorts(Array.isArray(links) ? links : [links]) : undefined
    this.programChanges++
    this.post(ports ? { type: 'runProgram', runs, nativePorts: ports } : { type: 'runProgram', runs })
    if (Object.keys(this.forces).length > 0) this.post({ type: 'setForces', forces: this.forces })
  }

  /** detach the ST program; custom-part behaviors idle on their next step */
  stopProgram(): void {
    this.plcState = null
    if (!this._running) return
    this.programChanges++
    this.post({ type: 'stopProgram' })
  }

  /** write the attached program's variables by name before its next scan (an HMI's write); no-op when nothing is attached */
  writePlcVars(values: Record<string, TagValue>): void {
    if (!this._running) return
    this.post({ type: 'writePlcVars', values })
  }

  /** Operate one simulated controller without changing the project or the other PLCs. */
  controlMachinePlc(name: string, action: MachinePlcAction): void {
    if (!this._running) return
    this.post({ type: 'controlMachinePlc', name, action })
  }

  /** re-bind one controller's program (none: the default one's) to the scene's wiring after an edit, keeping its state */
  rebindProgram(wired: WiredBindings, controller?: string): void {
    if (!this._running) return
    this.post({ type: 'rebindProgram', wired, ...(controller !== undefined ? { controller } : {}) })
  }

  /** retune the attached program's scan (cycle) time live; no-op when nothing is attached */
  setScanPeriod(periodSec: number): void {
    if (!this._running) return
    this.post({ type: 'setScanPeriod', periodSec })
  }

  /** C-interaction: a pilot-mode "use" on a custom interactive part - the behavior reads ctx.used() next tick, and
   *  ctx.used(link) too when the press was on one of its hand-device links. */
  usePart(partId: string, link?: string): void {
    if (!this._running) return
    this.post({ type: 'usePart', partId, ...(link !== undefined ? { link } : {}) })
  }

  /** What a Vision Camera's reader found in a picture of this run (editor/vision/visionSession.ts). */
  cameraResult(partId: string, result: CameraResult): void {
    if (!this._running) return
    this.post({ type: 'cameraResult', partId, ...result })
  }

  /**
   * Ask a part's magazine node for one item (the node Inspector's Test): the request its behavior would make. Asked
   * while stopped, it is kept for the run that starts next, if one starts within a few seconds: Test starts the run
   * itself, and the request follows the run's own start message, so the world is there when it arrives.
   */
  dispense(partId: string, link: string): void {
    if (this._running) this.post({ type: 'dispense', partId, link })
    else this.dispenseOnStart = { partId, link, at: performance.now() }
  }

  stop(): void {
    if (!this._running) return
    this.framePoses.releasePublication()
    this.nativeLayout = undefined
    this._running = false
    this.flowFacts.clearPause()
    this.runHz = null
    this.plcState = null // the worker drops its program with the world ('stop' handler); `forces` stay for the next run
    this.clock.reset()
    this.lastSent = null
    this.sentPackages.clear()
    this.post({ type: 'stop' })
    this.disarmWatchdog()
    this.dropWaiters(true)
  }

  dispose(): void {
    this.framePoses.releasePublication()
    this.nativeLayout = undefined
    this.disarmWatchdog()
    this.lastSent = null
    this.releaseWorker()
  }

  private post(msg: MainToWorker): void {
    this.postTap?.(msg)
    // every caller but start()/prewarm() guards on _running, and those ensure the
    // worker first, so a null worker here means "not running" → nothing to send
    if (changesRigLayout(msg.type)) {
      this.rigLayout++
      this.nativeLayout = undefined
      this.framePoses.releasePublication()
    }
    this.worker?.postMessage(msg)
  }
}
