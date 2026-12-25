import type { PartPattern } from '../../core/parts/partPackage'
import { shippedFetchUrl } from '../../core/shippedAssets'
import { renderQuality } from '../quality'
import { beginAssetLoad, isSpeculativeWarm, noteSpeculativeFetch } from '../assetActivity'
import { assetUrl, fetchAsset, SHEET_TILE_SIZE, type SheetTile, type Source, type Textures } from '../scene/assets'
import { CARGO_BOX_TEXTURES, PALLET_TEXTURES, PRESENT_PAPERS, PRESENT_RELIEF } from '../scene/cargoTextures'
import type { MapSize, TextureRef } from '../scene/surface'
import { TexturePages } from '../scene/texturePages'
import { GlyphPages } from './font'
import { patternKey, patternPixels } from '../scene/pattern'
import type { NativeImage } from './native'

const SIZE = 256
const bytes = (size: MapSize) => (size * size * 4 - 1) / 3 * 4
const blanks = new Map<MapSize, Uint8Array>()
const nativeWhite = new Uint8Array(0)
type Levels = Uint8Array | Uint16Array | NativeImage
function white(size: MapSize) {
  let data = blanks.get(size)
  if (!data) blanks.set(size, data = new Uint8Array(bytes(size)).fill(255))
  return data
}

// UV islands on equipment sheets and cargo faces share a small fraction
// of the image. Repeating finishes and generated labels use the base tier.
const detail = new Set([
  ...Object.values(CARGO_BOX_TEXTURES), ...Object.values(PALLET_TEXTURES),
  ...PRESENT_PAPERS, ...Object.values(PRESENT_RELIEF),
  ...['/models/AGV.glb', '/models/sixaxis/BaseColor.webp', '/models/sixaxis/ORM.webp',
    '/models/gantry/Standard_BaseColor.webp', '/models/gantry/Standard_ORM.webp',
    '/models/gantry/Trim_BaseColor.webp', '/models/gantry/Trim_ORM.webp'].map(shippedFetchUrl),
])

export interface TexturePort {
  texture_layer(size: number, layer: number, levels: Uint8Array): void
  texture_white?(size: number, layer: number): void
  texture_roughness?(size: number, layer: number, samples: Uint16Array): void
  texture_image?(id: number, targets: Uint32Array): void
}

function texels(source: CanvasImageSource, size: MapSize = SIZE, crop?: SheetTile, releaseCanvas = false, roughness = false) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const levels = roughness ? new Uint16Array(bytes(size) / 4) : new Uint8Array(bytes(size))
  let offset = 0
  ctx.imageSmoothingQuality = 'high'
  for (let dim = size; dim >= 1; dim /= 2) {
    ctx.clearRect(0, 0, dim, dim)
    if (crop) ctx.drawImage(source, crop.column * size, crop.row * size, size, size, 0, 0, dim, dim)
    else ctx.drawImage(source, 0, 0, dim, dim)
    const data = ctx.getImageData(0, 0, dim, dim).data
    if (levels instanceof Uint16Array) {
      // Preserve the sampled green and alpha channels. Rust supplies the constant ORM channels.
      for (let i = 1; i < data.length; i += 4) levels[offset++] = data[i]! | data[i + 2]! << 8
    } else {
      levels.set(data, offset)
      offset += data.length
    }
  }
  if (releaseCanvas) canvas.width = 0
  return levels
}

const toSrgb = Uint8Array.from({ length: 256 }, (_, i) => {
  const c = i / 255
  return Math.round(255 * (c < 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055))
})

class Tile implements TextureRef {
  reload?: () => void
  constructor(readonly key: string, readonly id: number, readonly size: MapSize, public pixels: Levels | undefined) {}
}
function tile(ref: TextureRef) {
  if (!(ref instanceof Tile)) throw Error('Expected an atlas texture')
  return ref
}

export class Atlas implements Textures {
  readonly font = new GlyphPages((key, canvas) => this.paint(key, canvas))
  private canvases = new Map<Tile, HTMLCanvasElement>()
  private sources = new Map<string, WeakRef<Tile>>()
  private sheets = new Map<string, { image: Promise<ImageBitmap>; readers: number }>()
  private nativeSheets = new Map<string, { tiles: SheetTile[]; ready: Promise<NativeImage[] | undefined> }>()
  private next = 0
  readonly pages = new TexturePages(
    (index, ref) => this.queue(index, ref),
    first => {
      for (const layer of this.resident.keys()) if (layer >= first) this.resident.delete(layer)
      for (const layer of this.dirty.keys()) if (layer >= first) this.dirty.delete(layer)
    },
  )
  private resident = new Map<number, Uint8Array>()
  private dirty = new Map<number, Levels>()
  private uploaded = new Set<Tile>()
  private signal: AbortSignal
  private pending = new Set<Promise<void>>()
  private invalidate: () => void

  constructor(signal: AbortSignal, invalidate: () => void, private readonly releaseMips = false) {
    this.signal = signal
    this.invalidate = invalidate
    if (releaseMips) signal.addEventListener('abort', () => {
      for (const t of this.uploaded) if (t.pixels && 'cancel' in t.pixels) t.pixels.cancel()
    }, { once: true })
  }

  private placeholder(size: MapSize) {
    return this.releaseMips ? nativeWhite : white(size)
  }

  private queue(index: number, ref?: TextureRef) {
    const size = this.pages.dimension(index)
    const t = ref && tile(ref)
    // A template can outlive its layer or need the same tile on another page.
    if (t?.reload && !t.pixels) {
      t.pixels = this.placeholder(t.size)
      t.reload()
    }
    const data = t?.pixels ?? this.placeholder(size)
    const count = data instanceof Uint16Array ? bytes(size) / 4 : bytes(size)
    this.dirty.set(index, 'targets' in data || data.length <= count ? data : data.subarray(-count))
    if (t?.reload && data !== nativeWhite) this.uploaded.add(t)
  }

  private allocate(key: string, size: MapSize = SIZE) {
    const t = new Tile(key, ++this.next, size, this.placeholder(size))
    if (!(this.next % 128)) {
      for (const [name, ref] of this.sources) if (!ref.deref()) this.sources.delete(name)
    }
    this.sources.set(key, new WeakRef(t))
    return t
  }

  // Share a single fetch and decode across the tiles requested during layout.
  // Only the mip chains of bound tiles need to survive for device recovery.
  private async decode(url: string, loadBlob: () => Promise<Blob>, size: MapSize, crop?: SheetTile, roughness = false) {
    let sheet = this.sheets.get(url)
    if (!sheet) {
      sheet = { image: loadBlob().then(blob => createImageBitmap(blob)), readers: 0 }
      this.sheets.set(url, sheet)
    }
    sheet.readers++
    let image: ImageBitmap | undefined
    try {
      image = await sheet.image
      return texels(image, size, crop, this.releaseMips, roughness)
    } finally {
      if (!--sheet.readers) {
        image?.close()
        this.sheets.delete(url)
      }
    }
  }

  private load(url: string, loadBlob: () => Promise<Blob>, external = false, selection?: 'roughness' | SheetTile): TextureRef {
    const crop = typeof selection === 'object' ? selection : undefined
    const key = crop ? url + '#' + crop.column + ',' + crop.row : selection === 'roughness' ? url + '#roughness' : url
    const known = this.sources.get(key)?.deref()
    if (known) return known
    if (external) noteSpeculativeFetch(url)
    const sheet = url.startsWith('/part-assets/') ? url.split('#', 1)[0]! : url
    const size = crop ? SHEET_TILE_SIZE : renderQuality.tier === 'desktop' && detail.has(sheet) ? 512 : SIZE
    const t = this.allocate(key, size)
    if (this.releaseMips) t.reload = () => this.request(t, url, loadBlob, external, selection)
    this.request(t, url, loadBlob, external, selection)
    return t
  }

  private async packaged(url: string, size: MapSize, selection?: 'roughness' | SheetTile) {
    if (typeof selection !== 'object') {
      const { prepareImages } = await import('./native')
      return (await prepareImages(url, size, selection === 'roughness'))?.[0]
    }
    // Group all cells requested in one layout before starting the sheet decode.
    let sheet = this.nativeSheets.get(url)
    if (!sheet) {
      const tiles: SheetTile[] = []
      const ready = import('./native').then(({ prepareImages }) => {
        this.nativeSheets.delete(url)
        return prepareImages(url, size, false, tiles)
      })
      this.nativeSheets.set(url, sheet = { tiles, ready })
    }
    const index = sheet.tiles.push(selection) - 1
    return (await sheet.ready)?.[index]
  }

  private request(t: Tile, url: string, loadBlob: () => Promise<Blob>, external: boolean, selection?: 'roughness' | SheetTile) {
    const crop = typeof selection === 'object' ? selection : undefined
    const done = isSpeculativeWarm() ? undefined : beginAssetLoad()
    // A dropped request would otherwise leave every instance of this material
    // on the placeholder for the rest of the session.
    const decode = async () => {
      if (external && this.releaseMips && typeof window !== 'undefined' && window.__oipNative) {
        const image = await this.packaged(url, t.size, selection)
        if (image) return image
      }
      return this.decode(url, loadBlob, t.size, crop, this.releaseMips && selection === 'roughness')
    }
    const job = decode().catch(async error => {
      if (!external || this.signal.aborted) throw error
      await new Promise(resolve => setTimeout(resolve, 500))
      this.signal.throwIfAborted()
      return decode()
    }).then(data => {
      if (this.signal.aborted) {
        if ('cancel' in data) data.cancel()
        return
      }
      if ('targets' in data) {
        // Release a ticket even if the last layer was removed during decode.
        this.uploaded.add(t)
      } else if (selection === 'roughness' && !this.releaseMips) for (let i = 0; i < data.length; i += 4) {
        data[i] = 255
        data[i + 2] = 0
      }
      t.pixels = data
      this.pages.update(t)
      this.invalidate()
    }).catch(error => {
      if (!this.signal.aborted) console.warn('Texture load failed', t.key.slice(0, 100), error)
    }).finally(() => {
      this.pending.delete(job)
      done?.()
    })
    this.pending.add(job)
  }

  map(source: Source, selection?: 'roughness' | SheetTile) {
    const url = assetUrl(source)
    return this.load(url, async () => new Blob([await fetchAsset(url, this.signal)]), !url.startsWith('data:'), selection)
  }

  embedded(key: string, image: { mime: string; bytes: Uint8Array<ArrayBuffer> }) {
    return this.load(key, async () => new Blob([image.bytes], { type: image.mime }))
  }

  pattern(spec: PartPattern) {
    const key = patternKey(spec)
    const known = this.sources.get(key)?.deref()
    if (known) return known
    const t = this.allocate(key)
    const pixels = patternPixels(spec, SIZE)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = SIZE
    const ctx = canvas.getContext('2d')!
    const image = ctx.createImageData(SIZE, SIZE)
    for (let i = 0; i < pixels.length; i++) image.data[i] = toSrgb[pixels[i]!]!
    ctx.putImageData(image, 0, 0)
    t.pixels = texels(canvas)
    return t
  }

  code(text: string) {
    const key = 'code|' + text
    const known = this.sources.get(key)?.deref()
    if (known) return known
    const t = this.allocate(key)
    const done = isSpeculativeWarm() ? undefined : beginAssetLoad()
    const job = import('../scene/codeLabel').then(({ codeCanvas }) => {
      if (this.signal.aborted) return
      this.canvases.set(t, codeCanvas(text, SIZE))
      this.invalidate()
    }).catch(error => {
      if (!this.signal.aborted) console.warn('No label for code', text.slice(0, 100), error)
    }).finally(() => {
      this.pending.delete(job)
      done?.()
    })
    this.pending.add(job)
    return t
  }

  /** Live labels reuse their layer while the displayed text changes. */
  paint(key: string, canvas: HTMLCanvasElement) {
    const t = this.sources.get(key)?.deref() ?? this.allocate(key)
    this.canvases.set(t, canvas)
    return t
  }

  restore() {
    if (this.releaseMips) {
      for (const [ref, layer] of this.pages.entries()) {
        this.queue(layer & ~255)
        this.queue(layer, ref)
      }
      return
    }
    for (const [layer, data] of this.resident) if (!this.dirty.has(layer)) this.dirty.set(layer, data)
  }
  flush(port: TexturePort) {
    for (const [t, canvas] of this.canvases) {
      t.pixels = texels(canvas)
      this.pages.update(t)
    }
    this.canvases.clear()
    if (this.dirty.size === 0 && !this.uploaded.size) return
    // Establish each white layer first, then grow straight to the highest
    // pending slot. This avoids copying smaller arrays during scene loads.
    const order = [...this.dirty.keys()].sort((a, b) =>
      (a >>> 8) - (b >>> 8) || ((b & 255) || 256) - ((a & 255) || 256))
    for (const layer of order) {
      const data = this.dirty.get(layer)!
      const size = this.pages.dimension(layer)
      if ('targets' in data) {
        data.targets.push(size, layer)
        continue
      }
      if (data instanceof Uint16Array) {
        if (!port.texture_roughness) throw Error('Missing native roughness upload')
        port.texture_roughness(size, layer, data)
        continue
      }
      if (data === nativeWhite && port.texture_white) port.texture_white(size, layer)
      else port.texture_layer(size, layer, data === nativeWhite ? white(size) : data)
      if (!this.releaseMips) this.resident.set(layer, data)
    }
    // The native port owns the upload now. Keep generated labels and
    // patterns, which have no immutable source to decode again.
    for (const t of this.uploaded) {
      const data = t.pixels
      if (data && 'targets' in data) {
        if (!port.texture_image) throw Error('Missing native image upload')
        port.texture_image(data.id, new Uint32Array(data.targets))
      }
      t.pixels = undefined
    }
    this.uploaded.clear()
    this.dirty.clear()
  }

  get slots() {
    const slots = new Map<string, number>()
    for (const [ref, i] of this.pages.entries()) slots.set(tile(ref).key, i)
    return slots
  }
  get size() { return this.pages.size }
  get busy() { return this.pending.size !== 0 }
  settled() { return Promise.allSettled(this.pending) }
}
