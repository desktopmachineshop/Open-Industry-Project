// The editor's half of the network camera (docs/native-services.md, "Network camera"): one camera of the scene,
// which vision software finds as a GigE Vision device. The shell speaks the protocol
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

/** bridge.js `window.oipGige` */
export interface GigeApi {
  adapters(): Promise<{ adapters?: GigeAdapter[]; error?: string }>
  open(o: { adapter: string; camera: GigeSettings; serial: string; name: string }): Promise<{ error: string }>
  settings(o: { camera: GigeSettings }): Promise<{ error: string }>
  status(): Promise<{ error: string; client?: string | null; streaming?: boolean; frames?: number; problem?: string }>
  close(): Promise<unknown>
  onPicture(draw: () => Promise<GigePicture>): () => void
}

export interface GigeState {
  phase: 'off' | 'opening' | 'on'
  /** the camera on the network, and the address it answers at */
  camera: string
  adapter: string
  /** the address of the program that controls the camera */
  client: string | null
  streaming: boolean
  frames: number
  /** why it is off, or why the last picture failed */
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
const OFF: GigeState = { phase: 'off', camera: '', adapter: '', client: null, streaming: false, frames: 0, error: '' }

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export class GigeCameraSession {
  #state = OFF
  readonly #listeners = new Set<() => void>()
  /** what the shell was last sent */
  #sent = ''
  /** a new one for each open and close, so an answer to an earlier one is dropped */
  #turn = 0
  readonly #off: () => void

  constructor(
    private readonly api: GigeApi,
    private readonly feeds: GigeFeeds,
    /** what a part is called in the scene */
    private readonly nameOf: (partId: string) => string,
  ) {
    this.#off = api.onPicture(() => this.#draw())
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

  async start(camera: string, adapter: string): Promise<void> {
    const info = this.#find(camera)
    if (!info) return
    const turn = ++this.#turn
    this.#set({ ...OFF, phase: 'opening', camera, adapter })
    const settings = gigeSettings(info)
    this.#sent = JSON.stringify(settings)
    const { error } = await this.api
      // The serial number is how a client knows the camera again, so it follows the camera's id.
      .open({ adapter, camera: settings, serial: sha256Hex(camera).slice(0, 12), name: gigeName(this.nameOf(info.partId)) })
      .catch((e: unknown) => ({ error: message(e) }))
    if (turn !== this.#turn) return
    this.#set(error ? { ...OFF, error } : { ...this.#state, phase: 'on' })
  }

  stop(error = ''): void {
    if (this.#state.phase === 'off') return
    this.#turn++
    this.#set({ ...OFF, error })
    this.api.close().catch((e: unknown) => console.warn('[oip] closing the network camera failed', e))
  }

  /** Send the camera's settings if they changed, and read what its client does. */
  async update(): Promise<void> {
    if (this.#state.phase !== 'on') return
    const turn = this.#turn
    const info = this.#find(this.#state.camera)
    if (!info) return this.stop('the camera is no longer in the scene')
    const camera = gigeSettings(info)
    const text = JSON.stringify(camera)
    let refused = ''
    if (text !== this.#sent) {
      refused = (await this.api.settings({ camera })).error
      if (turn !== this.#turn) return
      if (!refused) this.#sent = text
    }
    const s = await this.api.status()
    if (turn !== this.#turn) return
    if (s.error) return this.stop(s.error)
    this.#set({ ...this.#state, client: s.client ?? null, streaming: s.streaming === true, frames: s.frames ?? 0, error: refused || (s.problem ?? '') })
  }

  dispose(): void {
    this.stop()
    this.#off()
    this.#listeners.clear()
  }

  #find(id: string): CameraFeedInfo | undefined {
    return this.feeds.list().find((c) => c.id === id)
  }

  /** The picture as the scene shows it. The shell applies the exposure and the rest, since a client may change them. */
  async #draw(): Promise<GigePicture> {
    const id = this.#state.camera
    // An edit of the camera's part during a capture drops that picture.
    const frame = (await this.feeds.capture(id)) ?? (await this.feeds.capture(id))
    if (!frame) throw new Error('the camera is no longer in the scene')
    const { width, height, depth } = frame.camera
    const pixels = 'mm' in frame ? frame.mm : frame.rgba
    return { width, height, depth, bytes: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength) }
  }

  #set(next: GigeState): void {
    const now = this.#state
    if ((Object.keys(next) as (keyof GigeState)[]).every((k) => next[k] === now[k])) return
    this.#state = next
    for (const l of this.#listeners) l()
  }
}

let session: GigeCameraSession | null = null

/** The open editor's network camera, or null where there is none. */
export function gigeCamera(): GigeCameraSession | null {
  return session
}

export function connectGigeCamera(feeds: GigeFeeds, nameOf: (partId: string) => string): () => void {
  const api = gigeApi()
  if (!api) return () => undefined
  const mine = new GigeCameraSession(api, feeds, nameOf)
  session = mine
  let busy = false
  const timer = setInterval(() => {
    if (busy) return
    busy = true
    mine
      .update()
      .catch((e: unknown) => console.warn('[oip] reading the network camera failed', e))
      .finally(() => (busy = false))
  }, EVERY_MS)
  return () => {
    clearInterval(timer)
    mine.dispose()
    if (session === mine) session = null
  }
}
