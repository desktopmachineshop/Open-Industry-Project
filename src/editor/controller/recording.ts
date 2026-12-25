import type { BoxFrame } from '../../core/frame'
import { defineMessages } from '../../core/i18n'
import { PendingRows, PoseCursor } from '../../core/cargoChanges'
import { packPoses } from './recordingPoses'
import { Recording, type RecordedSample, type RecordingPacket } from '../../core/live/recording'
import { scansOf, type ScanDelta } from '../../core/live/scanHistory'
import type { TagChange } from '../../core/live/tagChanges'
import type { LiveWatchValue } from '../../core/live/liveFrameWire'
import { resolveWatchKey } from '../../core/watchKeys'
import { watchAliasesOf } from '../../plc/link/plcAliases'
import type { RecordAsk } from './recording.worker'
import { FRAME_RECORDS } from '../../sim/frameDecode'
import type { RunLog } from '../../sim/runLog'
import { recordingFile } from '../../sim/recordingFile'
import { RecordingTooLarge } from '../../core/replayState'
import type { EditorController } from '../controller'
import { readWatchList, tabWatchListKey } from '../program/plcWatchList'
import { ReplayReview } from './replayReview'
import { TagFollowers, type TagListener } from './tagFollowers'
import { isPhoneViewport } from '../demo/phoneDemo'

type Host = Pick<EditorController, 'store' | 'view' | 'sim' | 'setPaused' | 'lastFrame' | 'plcWatch' | 'plcAliases'>

const isTouch = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

const M = defineMessages('timeline', {
  replayNone: 'No input log was captured for this run, so it cannot be saved for replay.',
  tooLarge: 'The recording exceeds 128 MiB. Choose a shorter clip.',
})

/** A recording asked to be saved with its replay data, for a run whose input log was not captured. */
export class ReplayRefused extends Error {
  constructor() {
    super('no input log was captured for this run')
  }
}

/** The timeline and export_recording surface the same actionable failures. */
export function recordingSaveError(error: unknown) {
  if (error instanceof RecordingTooLarge) return M.tooLarge
  if (error instanceof ReplayRefused) return M.replayNone
  throw error
}

export const PLAYBACK_SPEEDS = [0.1, 0.25, 0.5, 1, 2]

export class RunRecording {
  readonly history = new Recording((isTouch() ? 16 : 64) * 1024 * 1024)
  /** every tag change between the parts and the controllers, exact to the step, beside the sampled frames */
  get tags() { return this.history.tags }
  /** Off on a touch phone, whose layout has no recording controls (styles/mobile.css). A narrow desktop window has that
   *  layout too and still records, so resizing one never ends a recording. */
  enabled = !(isTouch() && isPhoneViewport())
  private readonly followers = new TagFollowers()
  expanded = false
  playing = false
  private rate = 1

  get timelineVisible(): boolean {
    return this.expanded && this.history.count > 0
  }

  get speed(): number {
    return this.rate
  }

  setSpeed(rate: number): void {
    if (rate === this.rate || !PLAYBACK_SPEEDS.includes(rate)) return
    this.rate = rate
    this.notify()
  }

  nextSpeed(direction: -1 | 1): number | undefined {
    return PLAYBACK_SPEEDS[PLAYBACK_SPEEDS.indexOf(this.rate) + direction]
  }

  stepSpeed(direction: -1 | 1): void {
    const next = this.nextSpeed(direction)
    if (next !== undefined) this.setSpeed(next)
  }

  get cursor(): number {
    return this.preview ? this.time : this.history.end
  }

  stepSample(direction: -1 | 1): void {
    if (this.review.branch && direction === 1) {
      this.playing = false
      this.review.step()
      this.notify()
      return
    }
    const time = this.cursor
    if (direction < 0 ? time <= this.history.start : time >= this.history.end) return
    this.seek(this.history.adjacent(time, direction))
  }

  togglePlayback(): void {
    if (this.review.branch) {
      this.playing = !this.playing
      this.notify()
      return
    }
    const time = this.cursor
    this.seek(!this.playing && time >= this.history.end ? this.history.start : time, !this.playing)
  }

  timeline(open: boolean): void {
    this.expanded = open
    if (!open) {
      this.rate = 1
      this.leave()
    }
    this.notify()
  }
  failed = false
  time = 0
  preview: RecordedSample | null = null
  private still?: { restore: RecordedSample | null; time: number }
  private idle = false
  private nextWall = 0
  private lastWall = 0
  private nextNotice = 0
  private interval = 50
  private worker?: Worker
  private busy = false
  private final?: { frame: BoxFrame; watch: Record<string, LiveWatchValue> | null }
  private previous?: BoxFrame
  private readonly poses = new PoseCursor()
  private readonly pending = new PendingRows()
  private stopped = false
  private names: string[] = []
  private listeners = new Set<() => void>()
  private revision = 0
  private gap = false
  private cost = 0
  private samples = 0
  private lastTime = 0
  readonly subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
  readonly snapshot = () => this.revision
  private notify(): void {
    this.revision++
    for (const fn of this.listeners) fn()
  }
  readonly review: ReplayReview
  constructor(private readonly host: Host, private readonly restoreIdle: () => void) {
    this.review = new ReplayReview(host, {
      changed: () => this.notify(),
      pause: () => { this.playing = false },
      show: (frame, time) => {
        // A screenshot temporarily owns the viewport. Keep the newest verified
        // frame for restoration without changing the frame being captured.
        const prior = this.still ? this.still.restore : this.preview
        if (!prior) return
        const sample = { ...prior, frame, gap: false }
        if (this.still) {
          this.still.restore = sample
          this.still.time = time
        } else {
          this.preview = sample
          this.time = time
          this.host.view.applyBoxFrame(frame)
        }
      },
    })
  }

  reset(): void {
    this.host.sim.forgetRun()
    this.rate = 1
    this.expanded = false
    this.leave()
    this.stopEncoder()
    this.stopped = false
    this.history.clear()
    this.failed = this.gap = false
    this.cost = this.samples = this.nextWall = this.lastWall = this.nextNotice = this.lastTime = 0
    this.interval = 50
    this.names = []
    this.notify()
  }

  /** The run went back to `time`. Forget what was recorded after it and record on from there. */
  rewind(time: number, hz: number): void {
    this.leave()
    this.stopEncoder()
    // Every row has the time of a step, so half a step away is between two of them.
    this.history.forget(time - 0.5 / hz)
    this.failed = this.gap = false
    this.nextWall = 0
    this.lastTime = time
    this.watchScans()
    this.notify()
  }

  start(): void {
    this.reset()
    this.tags.record(this.enabled, 0)
    if (this.enabled) this.selectSignals()
  }

  private selectSignals(): void {
    const { projectName, collab } = this.host.store.getState()
    this.names = readWatchList(tabWatchListKey(projectName, collab), projectName).slice(0, 64)
  }

  watchScans() {
    this.host.sim.recordWatch(this.followers.names(this.enabled ? this.names : []), this.enabled || this.followers.any)
  }

  enable(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    if (!enabled) this.host.sim.endCapture()
    this.tags.record(enabled, this.host.lastFrame?.simTime ?? 0)
    if (enabled) {
      this.selectSignals()
      this.gap = !!this.history.count || this.busy
      this.nextWall = 0
    }
    this.watchScans()
    this.notify()
  }

  private signals() {
    if (!this.names.length) return null
    const table = this.host.plcWatch
    if (!table) return null
    const aliases = watchAliasesOf(this.host.plcAliases)
    const selected: Record<string, LiveWatchValue> = Object.create(null)
    for (const name of this.names) {
      const key = resolveWatchKey(table, name, aliases)
      if (key !== null) selected[name] = table[key]!
    }
    return selected
  }

  private stopEncoder(): void {
    this.worker?.terminate()
    this.worker = this.previous = this.final = undefined
    this.busy = false
  }

  finish(): void {
    this.flush()
    this.stopped = true
    if (!this.busy) this.stopEncoder()
  }

  private fail(): void {
    this.failed = true
    this.stopEncoder()
    this.notify()
  }

  private createWorker(): Worker {
    const worker = new Worker(new URL('./recording.worker.ts', import.meta.url), { type: 'module', name: 'recording' })
    worker.onerror = () => { if (worker === this.worker) this.fail() }
    worker.onmessage = ({ data }: MessageEvent<RecordingPacket>) => {
      if (worker !== this.worker) return
      this.busy = false
      if (!this.history.accept(data)) return this.fail()
      const now = performance.now()
      if (now >= this.nextNotice || this.stopped || this.host.store.getState().paused) {
        this.nextNotice = now + 200
        this.notify()
      }
      const final = this.final
      this.final = undefined
      if (final) this.observe(final.frame, true, final.watch)
      if (this.stopped && !this.busy) this.stopEncoder()
    }
    return worker
  }

  // At most one pending message. Keep the final paused frame even when the encoder is busy.
  observe(frame: BoxFrame, force = false, watch?: Record<string, LiveWatchValue> | null): void {
    if (!this.enabled || this.failed) return
    // Sampling and worker backpressure can skip several frames between recordings.
    this.pending.addPublished(this.poses.read(frame))
    const now = performance.now()
    const elapsed = frame.simTime - this.lastTime
    if (this.previous && elapsed <= 0) return
    if (this.previous && !force && (now < this.nextWall || elapsed < 0.05 - 1e-6)) return
    if (this.busy) {
      if (force) this.final = { frame, watch: this.signals() }
      return
    }
    try {
      const gap = this.gap || (!!this.previous && elapsed > 0.25 && (now - this.lastWall > 250 || elapsed > 0.6))
      const worker = this.worker ??= this.createWorker()
      const patch: Partial<BoxFrame> = { ...frame }
      const rows = this.pending.take(frame.count)
      const shared = typeof SharedArrayBuffer !== 'undefined' && frame.positions.buffer instanceof SharedArrayBuffer
      const poseRows = this.previous ? rows : undefined
      const poses = poseRows && !shared ? packPoses(frame, poseRows, patch) : undefined
      // FrameWireDecoder keeps immutable records by identity. Send removals explicitly.
      if (this.previous) {
        for (const key of [...FRAME_RECORDS, 'partIds', 'shapes', 'shapeRefs', 'loads', 'labels', 'dressings', 'deformations'] as const) {
          if (frame[key] === this.previous[key]) delete patch[key]
          else if (frame[key] === undefined) patch[key] = undefined
        }
      }
      worker.postMessage({ patch, poses, poseRows, gap, watch: watch === undefined ? this.signals() : watch, budget: this.history.budget } satisfies RecordAsk)
      this.busy = true
      this.previous = frame
      this.gap = false
      this.lastTime = frame.simTime
      this.lastWall = now
      const cost = performance.now() - now
      this.cost += cost
      this.samples++
      this.interval = Math.min(250, Math.max(50, this.interval * 0.85 + Math.min(cost, 5) * 15))
      this.nextWall = now + this.interval - 4
    } catch (err) {
      this.fail()
      console.warn('Recording stopped', err)
    }
  }

  /** The worker can publish several batches between frame samples. */
  acceptTags(changes: readonly TagChange[]): void {
    this.tags.accept(changes)
    this.followers.steps(changes)
  }

  acceptScans(delta: ScanDelta): void {
    if (this.enabled && this.names.length > 0) this.history.scans.accept(this.followers.any ? scansOf(delta, this.names) : delta)
    this.followers.scans(delta)
  }

  /** Tell `listener` every change of these tags in a run, also while nothing is recorded. The answer ends it. */
  followTags(tags: readonly string[], listener: TagListener): () => void {
    this.followers.add(tags, listener)
    this.watchScans()
    return () => {
      this.followers.remove(listener)
      this.watchScans()
    }
  }

  /** Input capture stopped (SimClient.replayCut): the strip shows where exact replay ends, even with no new samples. */
  replayCut(): void {
    this.notify()
  }

  flush(): void {
    const frame = this.host.lastFrame
    if (frame && frame.simTime > this.lastTime) this.observe(frame, true)
    this.notify()
  }

  info() {
    const h = this.history
    return { enabled: this.enabled, failed: this.failed, start: h.start, end: h.end, frames: h.count, bytes: h.bytes,
      budget: h.budget, watch: this.names, meanPostMs: this.cost / Math.max(1, this.samples),
      tagChanges: { count: this.tags.count, exactFrom: this.tags.exactFrom }, scans: h.scans.info() }
  }

  // A still uses the current camera, with the sim and all live I/O continuing behind it.
  async capture<T>(time: number, take: () => Promise<T>): Promise<T> {
    const recorded = this.history.sample(time)
    if (this.still || !recorded || this.host.store.getState().liveFollowing) throw new Error('recorded frame unavailable')
    const sample = { ...recorded }
    const still = this.still = { restore: this.preview, time: this.time }
    this.show(sample, time)
    try {
      const result = await take()
      if (this.preview !== sample) throw new Error('the displayed run changed during capture')
      return result
    } finally {
      if (this.still === still) {
        this.still = undefined
        if (still.restore) this.show(still.restore, still.time)
        else this.leave()
      }
    }
  }

  seek(time: number, playing = false): void {
    const s = this.host.store.getState()
    if (s.liveFollowing) return
    const sample = this.history.sample(time)
    if (!sample) return
    if (s.running && !s.paused) this.host.setPaused(true)
    this.still = undefined
    this.expanded = true
    this.playing = playing
    this.review.seek(time, this.names, playing)
    this.show(sample, time)
  }

  private show(sample: RecordedSample, time: number): void {
    if (!this.preview && !this.host.store.getState().running) {
      this.idle = true
      this.host.view.setRunning(true)
    }
    this.time = time
    this.preview = sample
    this.host.view.applyBoxFrame(sample.frame)
    this.notify()
  }

  leave(): void {
    this.still = undefined
    this.review.close()
    this.playing = false
    if (!this.preview) return
    this.preview = null
    if (this.idle) {
      this.idle = false
      this.host.view.setRunning(false)
      this.restoreIdle()
    } else if (this.host.lastFrame) this.host.view.applyBoxFrame(this.host.lastFrame)
    this.notify()
  }

  /**
   * Download the clip from `from` to `to` as run.oiprec; its size, or 0 when no sample is in it. `replay` adds the
   * run's input log to the header, which holds the starting scene with its part code and the program source, so a
   * replay of the file (scripts/replay-recording.mjs) can rebuild the run. Throws a {@link ReplayRefused} without one.
   */
  async save(from = this.history.start, to = this.history.end, replay = false): Promise<number> {
    const clip = this.history.clip(from, to)
    if (!clip.packets.length) return 0
    let inputs: { build: string; log: RunLog } | undefined
    if (replay) {
      const log = await this.host.sim.readRun()
      if (!log) throw new ReplayRefused()
      inputs = { build: __BUILD_ID__, log }
    }
    const chunks = recordingFile(clip, this.tags, this.host.sim.flowFacts.all(), from, to, inputs, this.history.scans)
    const blob = new Blob(chunks as Uint8Array<ArrayBuffer>[], { type: 'application/octet-stream' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'run.oiprec'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    return blob.size
  }
}
