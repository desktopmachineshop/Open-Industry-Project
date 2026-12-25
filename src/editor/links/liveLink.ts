// The editor's half of the live link (docs/live-link.md): what is running, and the values another program on this
// computer asked for. The shell is the transport (apps/native/src/services/live.rs). A no-op in the browser, which has none.
//
// Nothing is worked out while the link is off, and no value is read while nobody watches.

import { base64ToBytes } from '../../core/parts/partAssets'
import { sha256Hex } from '../../core/sha256'
import { keySetOf, resolveWatchBit, watchNameOf } from '../../core/watchKeys'
import { forEachWatchValue, watchKeyCount, type WatchValue } from '../../core/watchTable'
import type { StepAsk } from '../controller/stepRun'
import { watchInputText, WIDE_INPUT_HINT } from '../program/watchInput'
import type { CameraFormat, LiveCameras } from './liveCameras'

export { liveCameras } from './liveCameras'

type Table = Readonly<Record<string, WatchValue>>

export interface LiveState {
  running: boolean
  paused: boolean
  speed: number
  /** simulated seconds */
  time: number
  fault: string | null
}

/** A program as a client hears of it (docs/live-link.md). */
export interface LiveProgram {
  kind: 'text' | 'module'
  id: string
  source: string | null
  variables: number
}

/** What the editor is running now (controller/liveSource.ts). */
export interface LiveSource {
  /** the program attached here, the same object for as long as one attach runs, or null for none */
  program: { text: string; module: { id: string; source: string | null } | null; typeOf(name: string): string | undefined } | null
  /** its values, or null until the first ones of this program have arrived */
  watch: Table | null
  /** how many scans the program had run when `watch` was read */
  scan: number
  /** the variables held at a value, by watch key: a new object whenever one is forced or released */
  forced: Readonly<Record<string, unknown>>
  state: LiveState
}

/** What the streams watch between them. */
export interface LiveWant {
  all: boolean
  names: string[]
}

/** preload.cjs `window.oipLiveLink` */
export interface LiveLinkApi {
  attach(): void
  detach(): void
  program(p: LiveProgram | null): void
  state(s: LiveState): void
  /** The first `listed` values go to all-variable streams too. The rest are requested by name only. */
  values(m: { time: number; scan: number; values: [string, WatchValue][]; missing: string[]; listed?: number }): void | Promise<unknown>
  /** absent from a shell from before forces were told */
  forced?(names: string[]): void
  onWant(cb: (want: LiveWant | null) => void): () => void
  onAsk(cb: (ask: { n: number; what: string; data?: unknown }) => void): () => void
  answer(m: { n: number; answer: unknown }): void
  linkState(): Promise<LiveLinkState>
  setLink(on: boolean): Promise<LiveLinkState & { error?: string }>
  newToken(): Promise<LiveLinkState>
  removeClient(id: string): Promise<LiveLinkState>
  /** absent from a shell from before refused pages were kept */
  forgetRefused?(origin: string): Promise<LiveLinkState>
  setAllowed(what: LiveChange, on: boolean): Promise<LiveLinkState>
  onLinkChange(cb: (s: LiveLinkState) => void): () => void
}

/** What a client may be allowed to change. */
export type LiveChange = 'write' | 'force' | 'control' | 'load'

/** What a client that is allowed to change things does it through (the controller). Each answers why it did not, or null. */
export interface LiveChanges {
  write(name: string, text: string): string | null
  force(name: string, text: string): string | null
  release(name?: string): void
  /** whether a force on it is held through the scans */
  holds(name: string): boolean
  /** `speed`: for the action `speed`, how many times real time */
  control(action: string, speed?: number): string | null
  /** advance the run and leave it paused (controller/stepRun.ts): where it stopped, or why not */
  step(ask: StepAsk): Promise<{ time: number; steps: number; interrupted?: true } | string>
  /** put a compiled program in the project, as PLC > Load Compiled Program does */
  load(name: string, wasm: Uint8Array<ArrayBuffer>, manifest: unknown): Promise<string | null>
}

/** A program the person let connect (docs/live-link.md, Pairing): what it calls itself, and the page it is. */
export interface LiveClient {
  id: string
  name: string
  /** the page's address as the browser gave it; null for a program that is not a page */
  origin: string | null
  /** when it was let in, ms since 1970 */
  added: number
  /** what it may change: what it asked for, and was allowed */
  allowed?: Record<LiveChange, boolean>
}

/** The link as Settings shows it. The token is '' while it is off. */
export interface LiveLinkState {
  enabled: boolean
  url: string
  /** where the cameras' pictures can be had over RTSP. Null while another program uses the port, absent from an older
   *  shell. */
  rtsp?: string | null
  token: string
  allowed: Record<LiveChange, boolean>
  /** absent from a shell from before pairing */
  clients?: LiveClient[]
  /** the programs with a stream open now: a paired one by its name; name null for one with the token in Settings */
  connected?: { name: string | null; origin: string | null }[]
  /** the pages the person refused to let connect, which are not asked about again */
  refused?: string[]
  /** a startup error reported by the shell, such as another copy of the app using the port */
  failed?: string
}

let revealSection = false
const revealListeners = new Set<() => void>()

/** The toolbar's live link indicator opens Settings: this asks its Live link section to scroll into view. A Settings
 *  dialog already open hears it through `onLiveLinkReveal`, since it does not mount again. */
export function requestLiveLinkReveal(): void {
  revealSection = true
  for (const l of revealListeners) l()
}

/** call `l` on each later request; returns the unsubscribe */
export function onLiveLinkReveal(l: () => void): () => void {
  revealListeners.add(l)
  return () => revealListeners.delete(l)
}

/** Settings' section reads this as it mounts, and on each request while mounted: true when asked to show it. */
export function takeLiveLinkReveal(): boolean {
  const r = revealSection
  revealSection = false
  return r
}

export function liveLinkApi(): LiveLinkApi | null {
  return (globalThis as { oipLiveLink?: LiveLinkApi }).oipLiveLink ?? null
}

/** how often the running program is looked at: the watch table it is read from is sent 10 times a second */
const EVERY_MS = 100
// Match MAX_NAMES in the desktop service. A program can grow while an all-variable stream is open.
const MAX_LISTED = 20_000

/** What the program is to a client: what identifies it, and the hash of what it was made from. */
export function liveProgramOf(p: NonNullable<LiveSource['program']>, watch: Table): LiveProgram {
  const variables = watchKeyCount(watch)
  if (p.module) return { kind: 'module', id: p.module.id, source: p.module.source, variables }
  const sha = sha256Hex(p.text)
  return { kind: 'text', id: sha, source: sha, variables }
}

export class LiveLinkSession {
  #want: { all: boolean; names: ReadonlySet<string> } | null = null
  #state = ''
  /** the program and the key set the shell was last told of */
  #program: LiveSource['program'] = null
  #keys: object | null = null
  /** the table last sent from */
  #watch: Table | null = null
  /** what the shell was last sent, by name */
  #sent = new Map<string, WatchValue>()
  /** every wanted value is sent on the next look, changed or not */
  #whole = false
  #canList = false
  #sending = false
  /** the force table, and the names the shell was last told of: null after a program, whose forces the shell is
   *  told of whatever they are */
  #forced: Readonly<Record<string, unknown>> | null = null
  #forcedSaid: string | null = ''
  readonly #offs: (() => void)[]

  constructor(
    private readonly api: LiveLinkApi,
    private readonly source: () => LiveSource,
    private readonly changes: LiveChanges | null = null,
    private readonly cameras: LiveCameras | null = null,
  ) {
    this.#offs = [
      api.onWant((want) => {
        this.#want = want && { all: want.all, names: new Set(want.names) }
        this.#whole = true
        this.#sent.clear()
        this.update()
      }),
      api.onAsk(({ n, what, data }) => {
        const answer = what === 'variables' ? this.variables() : what === 'cameras' || what === 'frame' ? this.camera(what, data) : this.change(what, data)
        if (!(answer instanceof Promise)) return api.answer({ n, answer })
        answer.then(
          (a: unknown) => api.answer({ n, answer: a }),
          (e: unknown) => {
            // a camera that fails to draw answers null (no frame); a change that fails says why
            if (what === 'cameras' || what === 'frame') {
              console.warn('[oip] a camera frame for the live link failed', e)
              api.answer({ n, answer: null })
            } else api.answer({ n, answer: { error: e instanceof Error ? e.message : String(e) } })
          },
        )
      }),
    ]
    api.attach()
    this.update()
  }

  variables(): { name: string; type: string }[] {
    const { program, watch } = this.source()
    const out: { name: string; type: string }[] = []
    if (program && watch) forEachWatchValue(watch, (name, v) => out.push({ name, type: program.typeOf(name) ?? (typeof v === 'boolean' ? 'BOOL' : typeof v === 'number' ? 'LREAL' : 'STRING') }))
    return out
  }

  /** The cameras, or a picture from one (docs/live-link.md, "Cameras"). The shell has checked the shape of what it sent. */
  private camera(what: 'cameras' | 'frame', data: unknown): unknown {
    const cams = this.cameras
    if (what === 'cameras') return cams ? cams.list() : []
    const d = data as { camera: string; format: CameraFormat; quality: number }
    if (!cams) return Promise.resolve(null)
    return cams.frame(d.camera, d.format, d.quality).then((f) => f ?? { error: 'no such camera' })
  }

  /** Do what a client asked, or say why not. The shell has checked that it may, and the shape of what it sent. */
  private change(what: string, data: unknown): unknown {
    const c = this.changes
    if (!c) return null
    const d = data as { program?: string; values?: Record<string, WatchValue>; names?: string[]; all?: boolean; action?: string; speed?: number; steps?: number; seconds?: number; until?: number; name?: string; wasm?: string; manifest?: unknown }
    if (what === 'control' && d.action === 'step') {
      return c.step({ steps: d.steps, seconds: d.seconds, until: d.until }).then((done) => (typeof done === 'string' ? { error: done } : { done: true, ...done }))
    }
    if (what === 'control') {
      const error = c.control(d.action ?? '', d.speed)
      return error === null ? { done: true } : { error }
    }
    if (what === 'program') {
      const wasm = base64ToBytes(d.wasm ?? '')
      if (wasm === null || wasm.length === 0) return { error: 'wasm is not base64' }
      return c.load(d.name ?? 'program', wasm as Uint8Array<ArrayBuffer>, d.manifest).then((error) => (error === null ? { done: true } : { error }))
    }
    // the program a client saw, and not the one that has just replaced it: the same names may mean other things
    const { program, watch } = this.source()
    if (!program || !watch || liveProgramOf(program, watch).id !== d.program) return { error: 'another program is running, or none' }
    if (what === 'release') {
      if (d.all) c.release()
      else for (const n of d.names ?? []) c.release(watchNameOf(watch, n) ?? resolveWatchBit(watch, n)?.key ?? n)
      return { done: true }
    }
    if (what !== 'write' && what !== 'force') return null
    const refused: [string, string][] = []
    const around: string[] = []
    for (const [name, v] of Object.entries(d.values ?? {})) {
      const key = watchNameOf(watch, name) ?? resolveWatchBit(watch, name)?.key ?? name
      const text = watchInputText(watch, key, v, program.typeOf)
      const why = text === null ? WIDE_INPUT_HINT : c[what](key, text)
      if (why !== null) refused.push([name, why])
      else if (what === 'force' && !c.holds(key)) around.push(name)
    }
    return { done: true, refused: Object.fromEntries(refused), ...(around.length > 0 ? { around } : {}) }
  }

  /** Look at what is running, and tell the shell what of it changed. */
  update(): void {
    const { program, watch, scan, forced, state } = this.source()
    // A program is told of when its first values are here. Until then there is none, so the one before it is not
    // shown on.
    const shown = watch ? program : program === this.#program ? this.#program : null
    const keys = watch ? keySetOf(watch) : null
    if (shown !== this.#program || (shown !== null && keys !== null && keys !== this.#keys)) {
      this.#program = shown
      this.#keys = keys
      this.#watch = null
      this.#sent.clear()
      this.#whole = true
      this.#forced = null
      this.#forcedSaid = null
      const attached = shown && watch ? liveProgramOf(shown, watch) : null
      this.#canList = !!attached && attached.variables <= MAX_LISTED
      this.api.program(attached)
    }
    // the forced names of the program a client is told of, every one, whoever forced it
    if (forced !== this.#forced) {
      this.#forced = forced
      const names = shown && watch ? Object.keys(forced).sort() : []
      const said = names.join('\n')
      if (said !== this.#forcedSaid) {
        this.#forcedSaid = said
        this.api.forced?.(names)
      }
    }
    // by whole seconds too, so a hello's time is never further behind; the shell makes no event of that
    const said = JSON.stringify([state.running, state.paused, state.speed, state.fault, Math.floor(state.time)])
    if (said !== this.#state) {
      this.#state = said
      this.api.state(state)
    }
    if (!shown || !watch || this.#want === null || this.#sending) return
    // a table stands until the next one is sent, so one already looked at has nothing new
    if (watch === this.#watch && !this.#whole) return
    this.#watch = watch
    const whole = this.#whole
    this.#whole = false
    const values: [string, WatchValue][] = []
    const missing: string[] = []
    const take = (name: string, v: WatchValue): void => {
      if (this.#sent.has(name) && Object.is(this.#sent.get(name), v)) return
      this.#sent.set(name, v)
      // JSON would replace a non-finite REAL with null.
      values.push([name, typeof v === 'number' && !Number.isFinite(v) ? String(v) : v])
    }
    if (this.#want.all && this.#canList) forEachWatchValue(watch, take)
    const listed = values.length
    // (beside all: an element of an array too long to list is answered by name only)
    for (const name of this.#want.names) {
      const key = watchNameOf(watch, name)
      const v = key === null ? resolveWatchBit(watch, name)?.value : watch[key]
      if (v !== undefined) take(name, v)
      else if (whole) missing.push(name)
    }
    if (values.length === 0 && missing.length === 0) return
    const sent = this.api.values({ time: state.time, scan, values, missing, ...(listed ? { listed } : {}) })
    // Keep one sample in flight. After delivery the next look compares the newest table with this one.
    if (sent) {
      this.#sending = true
      void sent.then(
        () => { this.#sending = false },
        () => {
          this.#sending = false
          this.#whole = true
          this.#sent.clear()
        },
      )
    }
  }

  stop(): void {
    for (const off of this.#offs) off()
    this.api.detach()
  }
}

/** Serve the live link while it is on and the editor is mounted. Returns the disconnect. */
export function connectLiveLink(source: () => LiveSource, changes: LiveChanges, cameras: LiveCameras | null = null): () => void {
  const api = liveLinkApi()
  if (!api) return () => {}
  let session: LiveLinkSession | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  const set = (on: boolean): void => {
    if (on === (session !== null)) return
    if (timer) clearInterval(timer)
    session?.stop()
    session = on ? new LiveLinkSession(api, source, changes, cameras) : null
    timer = session && setInterval(() => session?.update(), EVERY_MS)
  }
  let gone = false
  let heard = false
  const off = api.onLinkChange((s) => {
    heard = true
    set(s.enabled)
  })
  api
    .linkState()
    .then((s) => {
      if (!gone && !heard) set(s.enabled)
    })
    .catch((e: unknown) => console.warn('[oip] reading the live link failed', e))
  return () => {
    gone = true
    off()
    set(false)
  }
}
