import type { PrintedCodeType } from '../../core/codes/printedCode'
import type { codeSymbol, CodeSymbol } from '../../core/codes/symbol'
import { beginAssetLoad } from '../assetActivity'
import type { CodeCell, Codes } from '../scene/codeLabel'
import type { Layer } from '../scene/surface'

const side = 256
/** Height of a linear code's strip. The label shows its middle rows, clear of the strips beside it. */
const strip = 8
const paper = 242, ink = 10

/** A texture layer split into equal cells, one code in each. */
interface Page {
  ctx: CanvasRenderingContext2D
  key: string
  layer: Layer
  free: number[]
}

interface Used extends CodeCell {
  page: Page
  index: number
  uses: number
}

/**
 * The printed codes on screen, one texel to the module: the shader keeps their edges sharp (surface MODULES). Boxes
 * with the same code share its cell, and a cell is used again once no box shows it.
 */
export class CodePages implements Codes {
  private encode?: typeof codeSymbol
  private loading?: Promise<void>
  private pages = new Map<string, Page[]>()
  private cells = new Map<string, Used | null>()
  private count = 0
  /** Keep every cell. A capture uploads its textures once, after the last frame. */
  pinned = false

  constructor(private paint: (key: string, canvas: HTMLCanvasElement) => Layer) {}

  ready() {
    if (this.encode) return
    if (!this.loading) {
      const done = beginAssetLoad()
      this.loading = import('../../core/codes/symbol').then(m => { this.encode = m.codeSymbol }).finally(() => {
        this.loading = undefined
        done()
      })
    }
    return this.loading
  }

  take(type: PrintedCodeType, text: string) {
    const key = type + '|' + text
    let cell = this.cells.get(key)
    if (cell === undefined) {
      const symbol = this.encode!(type, text)
      if (typeof symbol === 'string') return null
      cell = this.draw(symbol, key)
      this.cells.set(key, cell)
    }
    if (cell) cell.uses++
    return cell
  }

  release(cell: CodeCell) {
    const used = cell as Used
    if (--used.uses || this.pinned) return
    this.cells.delete(used.key)
    used.page.free.push(used.index)
  }

  private draw(symbol: CodeSymbol, key: string): Used {
    const { width, height, dark } = symbol
    const linear = height === 1
    let w = side, h = strip
    if (!linear) for (w = 32; w < width;) w *= 2
    if (!linear) h = w
    const page = this.page(w, h)
    const index = page.free.pop()!
    const columns = side / w
    const x = index % columns * w, y = Math.floor(index / columns) * h
    const image = page.ctx.createImageData(w, h)
    const { data } = image
    data.fill(255)
    for (let row = 0; row < h; row++) for (let column = 0; column < w; column++) {
      const on = column < width && (linear || row < height) && dark[(linear ? 0 : row * width) + column]
      const i = 4 * (row * w + column)
      data[i] = data[i + 1] = data[i + 2] = on ? ink : paper
    }
    page.ctx.putImageData(image, x, y)
    this.paint(page.key, page.ctx.canvas)
    return {
      key, page, index, uses: 0, layer: page.layer,
      uv: linear ? [width / side, (strip - 2) / side, x / side, (y + 1) / side] : [width / side, height / side, x / side, y / side],
    }
  }

  private page(w: number, h: number) {
    const size = w + 'x' + h
    let pages = this.pages.get(size)
    if (!pages) this.pages.set(size, pages = [])
    let page = pages.find(p => p.free.length)
    if (!page) {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = side
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!
      ctx.fillStyle = 'rgb(' + paper + ' ' + paper + ' ' + paper + ')'
      ctx.fillRect(0, 0, side, side)
      const key = 'codes:' + this.count++
      const cells = side / w * (side / h)
      page = { ctx, key, layer: this.paint(key, canvas), free: Array.from({ length: cells }, (_, i) => cells - 1 - i) }
      pages.push(page)
    }
    return page
  }
}
