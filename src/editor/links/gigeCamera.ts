// The editor's half of the network cameras (docs/native-services.md, "Network cameras"): cameras of the scene that
// vision software finds as GigE Vision devices. The shell speaks the protocol (apps/native/src/services/cameras.rs)
// and asks for a picture when a client is due one. A no-op in the browser, which cannot open a UDP port.
//
// The switch is what the person wants, and only the person turns it off. It is remembered with the choices beside it.
// Every second this compares it, and the cameras of the scene, with what the shell has. So a reload, another project,
// an edit or a network that is away changes what is on the network and not the switch.

import type { TagChange } from '../../core/live/tagChanges'
import { CAMERA_NEUTRAL_EXPOSURE_US } from '../../core/parts/partCamera'
import { sha256Hex } from '../../core/sha256'
import type { CameraFeedInfo, PictureTicket } from '../../render/api'

/** What a camera is to the shell. */
export interface GigeSettings {
  width: number
  height: number
  fps: number
  depth: boolean
  pixelFormat: string
  exposureUs: number
  gainDb: number
  blackLevel: number
  gamma: number
  reverseX: boolean
  reverseY: boolean
  trigger: boolean
  /** the trigger is the input line, which a PLC tag drives, and not a command of the vision software */
  line: boolean
}

export interface GigeAdapter {
  name: string
  ip: string
  mtu: number
}

interface SentCamera {
  /** what the shell asks for its picture by, the same after a reload */
  key: number
  name: string
  serial: string
  camera: GigeSettings
}

interface CameraStatus {
  key: number
  /** where vision software finds it */
  address: string
  /** its stream, when the device has more than one */
  stream: number | null
  client: string | null
  /** The client uses the cameras as they were before a change, until it disconnects. */
  changed: boolean
  streaming: boolean
  frames: number
  /** packets that the network lost and the client had again */
  resent: number
  problem: string
  /** pictures a second, sent and asked for, once they are measured */
  fps: number | null
  target: number | null
}

/** Where the cameras go. */
export interface GigeOptions {
  /** the address of the adapter */
  adapter: string
  /** an address for each camera, or one for all of them with a stream each */
  separate: boolean
  /** where the addresses begin that the adapter has to be lent, or '' for any that are unused */
  first: string
}

export interface GigeStatus {
  error: string
  /** the shell does not have the cameras on */
  off?: boolean
  /** the person has not allowed this, or not for this network */
  denied?: boolean
  /** the address of the adapter, which the network can change */
  adapter?: string
  /** why the cameras are not on the network now, though they are on */
  problem?: string
  cameras?: CameraStatus[]
  /** the cameras that need an address, which the person has to allow */
  without?: number[]
  /** The system is asking the person about those. */
  asking?: boolean
  /** why the last addresses were not added */
  refused?: string
  /** the last search for cameras that the shell heard */
  searched?: { ip: string; seconds: number } | null
}

interface SentList {
  cameras: SentCamera[]
  /** The scene is still loading. The shell keeps the cameras that are not in this list yet. */
  loading: boolean
}

/** bridge.js `window.oipGige` */
export interface GigeApi {
  adapters(): Promise<{ adapters?: GigeAdapter[]; error?: string }>
  /** Turn the cameras on, or go on with them. It asks the person first, unless `resume` or they said yes before. */
  open(o: GigeOptions & SentList & { resume: boolean }): Promise<GigeStatus>
  cameras(o: SentList): Promise<GigeStatus>
  status(): Promise<GigeStatus>
  /** Have the system ask the person for the addresses that are missing, which begin at `first`. */
  lend(o: { first: string }): Promise<GigeStatus>
  /** A pulse on the input line of a camera. */
  pulse(key: number): void
  close(): Promise<unknown>
  onPicture(draw: (key: number, to: PictureTicket) => Promise<void>): () => void
}

/** A camera of the scene. */
export interface GigeCameraState extends Omit<CameraStatus, 'key'> {
  id: string
  name: string
  /** The person wants it on the network with the others. */
  included: boolean
  /** It needs an address of its own first. */
  without: boolean
  /** its frame rate has stayed below the target */
  slow: boolean
}

export interface GigeState {
  /** The person has turned the cameras on. */
  on: boolean
  options: GigeOptions
  cameras: GigeCameraState[]
  /** why something that the person did was refused */
  error: string
  /** why the cameras are not on the network now, though they are on */
  problem: string
  asking: boolean
  /** why the last addresses were not added */
  refused: string
  searched: GigeStatus['searched']
}

export interface GigeFeeds {
  list(): CameraFeedInfo[]
  send(id: string, to: PictureTicket): Promise<boolean>
}

/** What keeps the person's choices. */
export interface GigeMemory {
  read(): string | null
  write(text: string): void
}

export interface GigeNotice {
  why: 'slow' | 'address'
  cameras: GigeCameraState[]
}

/** What the session needs to know of the editor. */
export interface GigeHost {
  feeds: GigeFeeds
  /** what a part is called in the scene */
  nameOf(partId: string): string
  /** Parts of the scene are still on their way. */
  loading(): boolean
  /** names the open project */
  project(): string
  memory: GigeMemory
  /** Tell every change of these tags while the simulation runs, and first the values that they have. The answer ends it. */
  onTags(tags: readonly string[], listener: (changes: readonly TagChange[], levels: boolean) => void): () => void
  /** Cameras are slow or need an address, which is told once. Null when the last one told is over. */
  onNotice(notice: GigeNotice | null): void
  now(): number
}

export function gigeApi(): GigeApi | null {
  return (globalThis as { oipGige?: GigeApi }).oipGige ?? null
}

export function gigeSettings({ width, height, fps, depth, sensor }: CameraFeedInfo): GigeSettings {
  // A depth camera measures distance, so exposure means nothing to it.
  const light = depth ? { exposureUs: CAMERA_NEUTRAL_EXPOSURE_US, gainDb: 0, blackLevel: 0, gamma: 1 } : {}
  return { width, height, fps, depth, ...sensor, ...light, line: sensor.line !== '' }
}

/** A name vision software lists the camera by. The protocol has room for 15 ASCII characters. */
export function gigeName(name: string): string {
  return name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 15)
}

/** A camera is known by its id in the scene, after a reload and when others come and go. */
export function gigeKey(id: string): number {
  return parseInt(sha256Hex(id).slice(0, 8), 16)
}

const EVERY_MS = 1000
/** A camera is slow below this share of its target, for this long. A start or a short stall is not worth a warning. */
const SLOW_SHARE = 0.9
const SLOW_MS = 5000
/** A scene counts as loaded once nothing has been on its way for this long. */
const QUIET_MS = 3000
/** The projects whose left out cameras are remembered. */
const PROJECTS = 50

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const failed = (e: unknown): GigeStatus => ({ error: message(e) })

interface Saved extends GigeOptions {
  on: boolean
  /** the ids of the cameras that stay off the network, by project */
  leftOut: [project: string, ids: string[]][]
}

function readSaved(text: string | null): Saved {
  const none: Saved = { on: false, adapter: '', separate: false, first: '', leftOut: [] }
  try {
    const v = JSON.parse(text ?? 'null') as Partial<Saved> | null
    if (!v || typeof v !== 'object') return none
    const leftOut = (Array.isArray(v.leftOut) ? v.leftOut : []).filter(
      (e) => Array.isArray(e) && typeof e[0] === 'string' && Array.isArray(e[1]) && e[1].every((id) => typeof id === 'string'),
    )
    const word = (s: unknown): string => (typeof s === 'string' ? s : '')
    return { on: v.on === true, adapter: word(v.adapter), separate: v.separate === true, first: word(v.first), leftOut }
  } catch {
    return none
  }
}

export class GigeCameraSession {
  readonly #saved: Saved
  #state: GigeState
  readonly #listeners = new Set<() => void>()
  /** the list that the shell has, as text, or null while the shell has none from this page */
  #sent: string | null = null
  #status: GigeStatus = { error: '' }
  /** a new one for each thing that the person does, so an answer from before it is dropped */
  #turn = 0
  /** a call that asks the person something is on its way */
  #opening = false
  #busyAt: number
  /** since when each camera is below its target, by id */
  readonly #slowSince = new Map<string, number>()
  /** the tags that trigger cameras, with the ids of those and the last value */
  readonly #lines = new Map<string, { cameras: string[]; high: boolean }>()
  #following: { tags: string; stop: () => void } | null = null
  /** the cameras that the person was told about, by id */
  #toldSlow = new Set<string>()
  #toldAddress = new Set<string>()
  /** the notice that stands */
  #standing: GigeNotice['why'] | null = null
  readonly #off: () => void

  constructor(
    private readonly api: GigeApi,
    private readonly host: GigeHost,
  ) {
    this.#saved = readSaved(host.memory.read())
    this.#busyAt = host.now()
    this.#state = { on: this.#saved.on, options: this.#options(), cameras: [], error: '', problem: '', asking: false, refused: '', searched: null }
    this.#off = api.onPicture((key, to) => this.#draw(key, to))
    this.#show()
  }

  readonly state = (): GigeState => this.#state

  readonly subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l)
    return () => this.#listeners.delete(l)
  }

  adapters(): ReturnType<GigeApi['adapters']> {
    return this.api.adapters()
  }

  /** The person turns the cameras on, or changes where they go. When it is refused, all stays as it was. */
  async start(options: GigeOptions): Promise<void> {
    const before = { on: this.#saved.on, ...this.#options() }
    const turn = ++this.#turn
    Object.assign(this.#saved, options, { on: true })
    this.#opening = true
    this.#show('')
    const list = this.#list()
    const status = await this.api.open({ ...options, ...list, resume: false }).catch(failed)
    if (turn !== this.#turn) return
    this.#opening = false
    if (status.error) Object.assign(this.#saved, before)
    else {
      this.#sent = JSON.stringify(list)
      this.#status = status
      // The person has just been asked for these.
      this.#toldAddress = new Set(this.host.feeds.list().map((c) => c.id).filter((id) => status.without?.includes(gigeKey(id))))
    }
    this.#save()
    this.#show(status.error)
  }

  stop(): void {
    this.#turn++
    this.#opening = false
    this.#saved.on = false
    this.#forget()
    this.#save()
    this.#show('')
    this.api.close().catch((e: unknown) => console.warn('[oip] closing the network cameras failed', e))
  }

  /** Remember a choice for the next time that it matters. */
  choose(options: GigeOptions): void {
    Object.assign(this.#saved, options)
    this.#save()
    this.#show('')
  }

  /** Put a camera of the scene on the network with the others, or leave it out. */
  include(id: string, on: boolean): Promise<void> {
    const project = this.host.project()
    const ids = this.#leftOut().filter((o) => o !== id)
    if (!on) ids.push(id)
    const others = this.#saved.leftOut.filter(([p]) => p !== project)
    this.#saved.leftOut = [...others, ...(ids.length > 0 ? [[project, ids] as [string, string[]]] : [])].slice(-PROJECTS)
    this.#save()
    this.#show()
    return this.update()
  }

  /** Ask the person for the addresses that are missing. */
  async lend(): Promise<void> {
    const turn = this.#turn
    this.#status = { ...this.#status, asking: true, refused: '' }
    this.#show('')
    const status = await this.api.lend({ first: this.#saved.first }).catch(failed)
    if (turn !== this.#turn) return
    if (!status.error) this.#status = status
    this.#show(status.error)
  }

  /** Pass on the triggers that the PLC gave, also those shorter than a frame. */
  readonly #tags = (changes: readonly TagChange[], levels: boolean): void => {
    for (const { tag, value } of changes) {
      const line = this.#lines.get(tag)
      if (!line) continue
      const rose = value === true && !line.high && !levels
      line.high = value === true
      if (rose && this.#sent !== null) for (const id of line.cameras) this.api.pulse(gigeKey(id))
    }
  }

  /** Listen to the tags of the run while a camera has one for its trigger. */
  #follow(): void {
    const old = new Map(this.#lines)
    this.#lines.clear()
    const leftOut = this.#leftOut()
    for (const { id, sensor } of this.#saved.on ? this.host.feeds.list() : []) {
      if (sensor.line === '' || leftOut.includes(id)) continue
      const line = this.#lines.get(sensor.line) ?? { cameras: [], high: old.get(sensor.line)?.high ?? false }
      line.cameras.push(id)
      this.#lines.set(sensor.line, line)
    }
    const names = [...this.#lines.keys()].sort()
    const tags = JSON.stringify(names)
    if (tags === (this.#following?.tags ?? '[]')) return
    this.#following?.stop()
    this.#following = names.length > 0 ? { tags, stop: this.host.onTags(names, this.#tags) } : null
  }

  /** Have the shell do what the person wants with the cameras that the scene has now, and read what their clients do. */
  async update(): Promise<void> {
    if (this.host.loading()) this.#busyAt = this.host.now()
    if (this.#saved.on && !this.#opening) {
      const turn = this.#turn
      const list = this.#list()
      const text = JSON.stringify(list)
      const resume = this.#sent === null
      const status = await (
        resume ? this.api.open({ ...this.#options(), ...list, resume }) : text === this.#sent ? this.api.status() : this.api.cameras(list)
      ).catch(failed)
      // A list that was refused is sent again only once it is another one.
      if (turn === this.#turn) this.#take(status, text, resume)
    }
    this.#follow()
    this.#show()
    this.#notice()
  }

  /** The page is closing. The cameras stay on for the next one. */
  dispose(): void {
    this.#turn++
    this.#off()
    this.#following?.stop()
    this.#listeners.clear()
  }

  #take(status: GigeStatus, text: string, resume: boolean): void {
    if (status.denied) {
      // The shell does not know this network, so the person has to turn them on again.
      this.#saved.on = false
      this.#save()
      this.#forget()
      this.#show(status.error)
    } else if (status.off) this.#forget()
    else if (status.error) {
      if (!resume) this.#sent = text
      this.#status = { ...this.#status, problem: status.error }
    } else {
      this.#sent = text
      this.#status = status
      if (status.adapter && status.adapter !== this.#saved.adapter) {
        this.#saved.adapter = status.adapter
        this.#save()
      }
    }
  }

  #forget(): void {
    this.#sent = null
    this.#status = { error: '' }
    this.#slowSince.clear()
    this.#toldSlow.clear()
    this.#toldAddress.clear()
  }

  #options(): GigeOptions {
    const { adapter, separate, first } = this.#saved
    return { adapter, separate, first }
  }

  #save(): void {
    this.host.memory.write(JSON.stringify(this.#saved))
  }

  #leftOut(): string[] {
    const project = this.host.project()
    return this.#saved.leftOut.find(([p]) => p === project)?.[1] ?? []
  }

  #list(): SentList {
    const leftOut = this.#leftOut()
    const cameras = this.host.feeds
      .list()
      .filter((c) => !leftOut.includes(c.id))
      // The serial number is how a client knows a camera again that has an address of its own.
      .map((c) => ({ key: gigeKey(c.id), name: gigeName(this.host.nameOf(c.partId)), serial: sha256Hex(c.id).slice(0, 12), camera: gigeSettings(c) }))
    return { cameras, loading: this.host.now() - this.#busyAt < QUIET_MS }
  }

  /** Bring the state up to date. `error` is about what the person did last, and stays until the next time. */
  #show(error = this.#state.error): void {
    const { problem = '', cameras: statuses = [], without = [], asking = false, refused = '', searched = null } = this.#status
    const all = this.host.feeds.list().map((c) => ({ id: c.id, name: this.host.nameOf(c.partId) }))
    const leftOut = this.#leftOut()
    const cameras = all.map(({ id, name }): GigeCameraState => {
      const key = gigeKey(id)
      const { key: _, ...now } = statuses.find((s) => s.key === key) ?? {
        key, address: '', stream: null, client: null, changed: false, streaming: false, frames: 0, resent: 0, problem: '', fps: null, target: null,
      }
      return {
        id,
        // The id tells apart cameras that share a name.
        name: all.some((o) => o.id !== id && o.name === name) ? `${name} (${id})` : name,
        included: !leftOut.includes(id),
        without: without.includes(key),
        ...now,
        slow: this.#isSlow(id, now),
      }
    })
    const next: GigeState = { on: this.#saved.on, options: this.#options(), cameras, error, problem, asking, refused, searched }
    if (JSON.stringify(next) === JSON.stringify(this.#state)) return
    this.#state = next
    for (const l of this.#listeners) l()
  }

  #isSlow(id: string, { fps, target }: Pick<CameraStatus, 'fps' | 'target'>): boolean {
    if (fps === null || target === null || fps >= SLOW_SHARE * target) {
      this.#slowSince.delete(id)
      return false
    }
    const since = this.#slowSince.get(id) ?? this.host.now()
    this.#slowSince.set(id, since)
    return this.host.now() - since >= SLOW_MS
  }

  /** Tell the person about cameras that have become slow, and about those that need an address. One is told once for as
   *  long as `during` holds, so a rate that goes up and down around the limit does not tell it each time. */
  #notice(): void {
    const { cameras, asking } = this.#state
    const tell = (why: GigeNotice['why'], is: (c: GigeCameraState) => boolean, during: (c: GigeCameraState) => boolean, told: Set<string>): Set<string> => {
      const fresh = cameras.filter((c) => is(c) && !told.has(c.id))
      const all = new Set(cameras.filter((c) => is(c) || (during(c) && told.has(c.id))).map((c) => c.id))
      if (fresh.length > 0) {
        this.#standing = why
        this.host.onNotice({ why, cameras: fresh })
      } else if (all.size === 0 && this.#standing === why) {
        this.#standing = null
        this.host.onNotice(null)
      }
      return all
    }
    this.#toldSlow = tell('slow', (c) => c.slow, (c) => c.streaming, this.#toldSlow)
    if (!asking) this.#toldAddress = tell('address', (c) => c.without, (c) => c.without, this.#toldAddress)
  }

  /** The picture as the scene shows it. The shell applies the exposure and the rest, since a client may change them. */
  async #draw(key: number, to: PictureTicket): Promise<void> {
    const camera = this.host.feeds.list().find((c) => gigeKey(c.id) === key)
    if (!camera || !(await this.host.feeds.send(camera.id, to))) throw new Error('the camera is not in the scene')
  }
}

let session: GigeCameraSession | null = null

/** The open editor's network cameras, or null where there are none. */
export function gigeCameras(): GigeCameraSession | null {
  return session
}

let reveal = false
const revealListeners = new Set<() => void>()

/** The warning about slow cameras opens Settings: this asks their section to scroll into view, also in a dialog that is
 *  open already. */
export function requestGigeReveal(): void {
  reveal = true
  for (const l of revealListeners) l()
}

export function onGigeReveal(l: () => void): () => void {
  revealListeners.add(l)
  return () => revealListeners.delete(l)
}

/** True once after a request. */
export function takeGigeReveal(): boolean {
  const r = reveal
  reveal = false
  return r
}

const MEMORY_KEY = 'oip-web/network-cameras'

/** The choices of this computer's person, or nothing when storage is disabled. */
export const localMemory: GigeMemory = {
  read: () => {
    try {
      return localStorage.getItem(MEMORY_KEY)
    } catch {
      return null
    }
  },
  write: (text) => {
    try {
      localStorage.setItem(MEMORY_KEY, text)
    } catch {
      // They last until the page closes.
    }
  },
}

export function connectGigeCameras(host: GigeHost): () => void {
  const api = gigeApi()
  if (!api) return () => undefined
  const mine = new GigeCameraSession(api, host)
  session = mine
  let busy = false
  const timer = setInterval(() => {
    if (busy) return
    busy = true
    mine
      .update()
      .catch((e: unknown) => console.warn('[oip] reading the network cameras failed', e))
      .finally(() => (busy = false))
  }, EVERY_MS)
  return () => {
    clearInterval(timer)
    mine.dispose()
    if (session === mine) session = null
  }
}
