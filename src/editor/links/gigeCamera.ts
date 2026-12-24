// The editor's half of the network cameras (docs/native-services.md, "Network cameras"): cameras of the scene that
// vision software finds as GigE Vision devices. The shell speaks the protocol
// (apps/native/src/services/clients/gige.rs) and asks for a picture when a client is due one. A no-op in the
// browser, which cannot open a UDP port.

import { CAMERA_NEUTRAL_EXPOSURE_US } from '../../core/parts/partCamera'
import { sha256Hex } from '../../core/sha256'
import type { CameraFeedInfo, CameraFrame } from '../../render/api'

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
}

export interface GigePicture {
  width: number
  height: number
  depth: boolean
  /** RGBA, or 16-bit little-endian millimetres from a depth camera */
  bytes: Uint8Array
}

export interface GigeAdapter {
  name: string
  ip: string
  mtu: number
}

interface SentCamera {
  /** its place in the list the cameras started with, which the shell asks for pictures by */
  key: number
  name: string
  serial: string
  camera: GigeSettings
}

interface CameraStatus {
  key: number
  address: string
  client: string | null
  streaming: boolean
  frames: number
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

/** bridge.js `window.oipGige` */
export interface GigeApi {
  adapters(): Promise<{ adapters?: GigeAdapter[]; error?: string }>
  open(o: GigeOptions & { cameras: SentCamera[] }): Promise<{ error: string }>
  settings(o: { cameras: SentCamera[] }): Promise<{ error: string }>
  status(): Promise<{ error: string; cameras?: CameraStatus[] }>
  close(): Promise<unknown>
  onPicture(draw: (key: number) => Promise<GigePicture>): () => void
}

/** One camera while the cameras are on. */
export interface GigeCameraState extends Omit<CameraStatus, 'key'> {
  id: string
  name: string
  /** its frame rate has stayed below the target */
  slow: boolean
}

export interface GigeState {
  phase: 'off' | 'opening' | 'on'
  options: GigeOptions
  /** in the order of their streams */
  cameras: GigeCameraState[]
  /** why they are off, or why their last settings were refused */
  error: string
}

export interface GigeFeeds {
  list(): CameraFeedInfo[]
  capture(id: string): Promise<CameraFrame | null>
}

export function gigeApi(): GigeApi | null {
  return (globalThis as { oipGige?: GigeApi }).oipGige ?? null
}

export function gigeSettings({ width, height, fps, depth, sensor }: CameraFeedInfo): GigeSettings {
  // A depth camera measures distance, so exposure means nothing to it.
  const light = depth ? { exposureUs: CAMERA_NEUTRAL_EXPOSURE_US, gainDb: 0, blackLevel: 0, gamma: 1 } : {}
  return { width, height, fps, depth, ...sensor, ...light }
}

/** A name vision software lists the camera by. The protocol has room for 15 ASCII characters. */
export function gigeName(name: string): string {
  return name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 15)
}

const EVERY_MS = 1000
/** A camera is slow below this share of its target, for this long. A start or a short stall is not worth a warning. */
const SLOW_SHARE = 0.9
const SLOW_MS = 5000
const OFF: GigeState = { phase: 'off', options: { adapter: '', separate: false, first: '' }, cameras: [], error: '' }

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export class GigeCameraSession {
  #state = OFF
  readonly #listeners = new Set<() => void>()
  /** what the shell was last sent */
  #sent: SentCamera[] = []
  /** a new one for each open and close, so an answer to an earlier one is dropped */
  #turn = 0
  /** since when each camera is below its target, by id */
  readonly #slowSince = new Map<string, number>()
  readonly #off: () => void

  constructor(
    private readonly api: GigeApi,
    private readonly feeds: GigeFeeds,
    /** what a part is called in the scene */
    private readonly nameOf: (partId: string) => string,
    /** told once for each stream that a camera is slow */
    private readonly onSlow: (cameras: GigeCameraState[]) => void = () => undefined,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.#off = api.onPicture((key) => this.#draw(key))
  }

  readonly state = (): GigeState => this.#state

  readonly subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l)
    return () => this.#listeners.delete(l)
  }

  cameras(): { id: string; name: string }[] {
    const all = this.feeds.list().map((c) => ({ id: c.id, name: this.nameOf(c.partId) }))
    // the id tells apart cameras that share a name
    return all.map((c) => (all.some((o) => o !== c && o.name === c.name) ? { ...c, name: `${c.name} (${c.id})` } : c))
  }

  adapters(): ReturnType<GigeApi['adapters']> {
    return this.api.adapters()
  }

  /** Put the cameras with these ids on the network. They stay the same ones until `stop`. */
  async start(ids: readonly string[], options: GigeOptions): Promise<void> {
    const cameras = this.cameras()
      .filter((c) => ids.includes(c.id))
      .map((c): GigeCameraState => ({ ...c, address: '', client: null, streaming: false, frames: 0, problem: '', fps: null, target: null, slow: false }))
    if (cameras.length === 0) return
    const turn = ++this.#turn
    this.#slowSince.clear()
    this.#set({ phase: 'opening', options, cameras, error: '' })
    this.#sent = this.#describe()
    const { error } = await this.api.open({ ...options, cameras: this.#sent }).catch((e: unknown) => ({ error: message(e) }))
    if (turn !== this.#turn) return
    this.#set(error ? { ...OFF, options, error } : { ...this.#state, phase: 'on' })
  }

  stop(error = ''): void {
    if (this.#state.phase === 'off') return
    this.#turn++
    this.#set({ ...OFF, options: this.#state.options, error })
    this.api.close().catch((e: unknown) => console.warn('[oip] closing the network cameras failed', e))
  }

  /** Send the cameras' settings if they changed, and read what their clients do. */
  async update(): Promise<void> {
    if (this.#state.phase !== 'on') return
    const turn = this.#turn
    const found = this.#describe()
    if (found.length === 0) return this.stop('the cameras are no longer in the scene')
    let refused = ''
    // The shell has the cameras it started with. One that was deleted keeps its place and its last settings, and
    // fails when it is asked for a picture.
    const cameras = this.#sent.map((c) => found.find((o) => o.key === c.key) ?? c)
    if (JSON.stringify(cameras) !== JSON.stringify(this.#sent)) {
      refused = (await this.api.settings({ cameras })).error
      if (turn !== this.#turn) return
      if (!refused) this.#sent = cameras
    }
    const s = await this.api.status()
    if (turn !== this.#turn) return
    if (s.error) return this.stop(s.error)
    const slow: GigeCameraState[] = []
    const next = this.#state.cameras.map((c, key) => {
      const now = s.cameras?.find((o) => o.key === key)
      if (!now) return c
      const { key: _, ...status } = now
      const state = { ...c, ...status, slow: this.#isSlow(c.id, now) }
      if (state.slow && !c.slow) slow.push(state)
      return state
    })
    this.#set({ ...this.#state, cameras: next, error: refused })
    if (slow.length > 0) this.onSlow(slow)
  }

  dispose(): void {
    this.stop()
    this.#off()
    this.#listeners.clear()
  }

  #isSlow(id: string, { fps, target }: CameraStatus): boolean {
    if (fps === null || target === null || fps >= SLOW_SHARE * target) {
      this.#slowSince.delete(id)
      return false
    }
    const since = this.#slowSince.get(id) ?? this.now()
    this.#slowSince.set(id, since)
    return this.now() - since >= SLOW_MS
  }

  #describe(): SentCamera[] {
    const list = this.feeds.list()
    return this.#state.cameras.flatMap(({ id }, key) => {
      const info = list.find((c) => c.id === id)
      // The serial number is how a client knows the camera again, so it follows the camera's id.
      return info ? [{ key, name: gigeName(this.nameOf(info.partId)), serial: sha256Hex(id).slice(0, 12), camera: gigeSettings(info) }] : []
    })
  }

  /** The picture as the scene shows it. The shell applies the exposure and the rest, since a client may change them. */
  async #draw(key: number): Promise<GigePicture> {
    const id = this.#state.cameras[key]?.id ?? ''
    // An edit of the camera's part during a capture drops that picture.
    const frame = (await this.feeds.capture(id)) ?? (await this.feeds.capture(id))
    if (!frame) throw new Error('the camera is no longer in the scene')
    const { width, height, depth } = frame.camera
    const pixels = 'mm' in frame ? frame.mm : frame.rgba
    return { width, height, depth, bytes: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength) }
  }

  #set(next: GigeState): void {
    if (JSON.stringify(next) === JSON.stringify(this.#state)) return
    this.#state = next
    for (const l of this.#listeners) l()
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

export function connectGigeCameras(feeds: GigeFeeds, nameOf: (partId: string) => string, onSlow: (cameras: GigeCameraState[]) => void): () => void {
  const api = gigeApi()
  if (!api) return () => undefined
  const mine = new GigeCameraSession(api, feeds, nameOf, onSlow)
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
