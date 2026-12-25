import { versionedAssetUrl } from '../../core/assetVersions'
import { shippedFetchUrl } from '../../core/shippedAssets'
import type { PartAsset, PartPattern } from '../../core/parts/partPackage'
import { gateBuildingLoad, isSpeculativeWarm, noteSpeculativeFetch, trackModel } from '../assetActivity'
import type { Layer } from './surface'
import type { Font } from './labels'
import type { Model } from './model'
import type { ModelResult } from './model.worker'

type Pending = { resolve: (value: Model) => void; reject: (reason: Error) => void }
export type Source = PartAsset | string

/** Part URLs are resolved by the same content-addressed library as the editor. */
export function assetUrl(source: Source): string {
  if (typeof source === 'string') return source
  return source.url !== undefined ? shippedFetchUrl(source.url) : 'data:' + source.mime + ';base64,' + source.data
}

export async function fetchAsset(url: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (url.startsWith('data:')) return Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), c => c.charCodeAt(0))
  const response = await fetch(versionedAssetUrl(url), { signal })
  if (!response.ok) throw Error('Could not load ' + url + ' (' + response.status + ')')
  return new Uint8Array(await response.arrayBuffer())
}

/** Decoders and decoded meshes are scoped to a project. Client callbacks never receive the worker. */
export class Assets {
  private abort = new AbortController()
  private cache = new Map<string, Promise<Model>>()
  private jobs = new Map<number, Pending>()
  private next = 0
  private decoder?: Worker
  private idle?: ReturnType<typeof setTimeout>

  constructor(private readonly retireDecoder = false) {}

  get signal() { return this.abort.signal }

  model(source: Source): Promise<Model> {
    const url = assetUrl(source)
    let load = this.cache.get(url)
    if (!load) {
      if (!url.startsWith('data:')) noteSpeculativeFetch(url)
      const job = fetchAsset(url, this.signal).then(bytes => this.decode(bytes))
      load = isSpeculativeWarm() ? job : url.startsWith('/models/building/') ? gateBuildingLoad(job) : trackModel(job)
      this.cache.set(url, load)
      void load.catch(() => this.cache.delete(url))
    }
    return load
  }

  startDecoder() {
    if (typeof Worker === 'undefined' || this.signal.aborted) return
    if (!this.decoder) {
      const decoder = this.decoder = new Worker(new URL('./model.worker.ts', import.meta.url), { type: 'module' })
      decoder.onmessage = ({ data: { id, model, error } }: MessageEvent<ModelResult>) => {
        if (decoder !== this.decoder) return
        const job = this.jobs.get(id)
        this.jobs.delete(id)
        if (model) job?.resolve(model)
        else job?.reject(Error(error))
        this.retireWhenIdle()
      }
      decoder.onerror = event => {
        if (decoder === this.decoder) this.stop(Error(event.message))
      }
      this.retireWhenIdle()
    }
  }

  // The worker transfers all decoded meshes to the cache. Release its Wasm
  // heaps between bursts of imports and restart it on the next cache miss.
  private retireWhenIdle() {
    if (!this.retireDecoder || this.jobs.size) return
    clearTimeout(this.idle)
    this.idle = setTimeout(() => {
      if (!this.jobs.size) {
        this.decoder?.terminate()
        this.decoder = undefined
      }
    }, 500)
  }

  private decode(data: Uint8Array<ArrayBuffer>): Promise<Model> {
    if (this.signal.aborted) return Promise.reject(this.signal.reason)
    if (typeof Worker === 'undefined') return import('./glb').then(m => m.decodeGlb(data))
    this.startDecoder()
    return new Promise((resolve, reject) => {
      const id = ++this.next
      this.jobs.set(id, { resolve, reject })
      this.decoder!.postMessage({ id, data }, [data.buffer])
    })
  }

  private stop(error: Error) {
    clearTimeout(this.idle)
    this.decoder?.terminate()
    this.decoder = undefined
    for (const job of this.jobs.values()) job.reject(error)
    this.jobs.clear()
  }

  dispose() {
    this.abort.abort()
    this.stop(new Error('Model load cancelled'))
    this.cache.clear()
  }
}

/** Sheet tiles are authored at the standard texture layer size. */
export const SHEET_TILE_SIZE = 256
export interface SheetTile { column: number; row: number }

export interface Textures {
  readonly font?: Font
  map(source: Source, selection?: 'roughness' | SheetTile): Layer
  pattern(spec: PartPattern): Layer
  /** the QR code of a text, white until the encoder has loaded */
  code?(text: string): Layer
  embedded(key: string, image: { mime: string; bytes: Uint8Array<ArrayBuffer> }): Layer
}
