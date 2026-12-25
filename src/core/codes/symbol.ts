// The module grid of a printed code (docs/cargo-bodies.md, "Printed codes"). The encoders are about 77 kB compressed,
// so everything that needs a symbol imports this module lazily.

import { code128, datamatrix, gs1_128, qrcode } from '@bwip-js/generic'
import type { PrintedCodeType } from './printedCode'

/** A code as its modules, with the blank margin its standard asks for. A linear code has one row. */
export interface CodeSymbol {
  width: number
  height: number
  /** row by row from the top left, 1 where the code is dark */
  dark: Uint8Array
}

/** Why a text has no symbol: characters the code cannot hold, or more of them than fit. */
export type CodeProblem = 'text' | 'long'

/** The widest symbol that is drawn, in modules: one row of a texture layer. */
export const MAX_MODULES = 256

/** Blank modules on each side. */
const QUIET = { qr: 4, dataMatrix: 2, code128: 10, gs1128: 10 } as const satisfies Record<PrintedCodeType, number>

interface Options { text: string; scale: number; eclevel?: string }
/** The part of the encoder's drawing interface these four codes use. Coordinates are whole units from the top left. */
interface Drawing {
  scale(x: number, y: number): [number, number]
  init(width: number, height: number): void
  line(x0: number, y0: number, x1: number, y1: number, width: number): void
  polygon(points: [number, number][]): void
  fill(): void
  end(): void
}
type Encoder = (options: Options, drawing: Drawing) => unknown

/** The encoder draws a square module this many units wide, and a bar one unit to the module. */
const SQUARE = 2

function grid(encoder: unknown, options: Omit<Options, 'scale'>, square: boolean): CodeSymbol {
  const unit = square ? SQUARE : 1
  let width = 0, height = 1
  let dark = new Uint8Array(0)
  const drawing: Drawing = {
    scale: (x, y) => [x, y],
    init(w, h) {
      width = w / unit
      if (square) height = h / unit
      dark = new Uint8Array(width * height)
    },
    line(x, _y0, _x1, _y1, w) {
      const start = x - Math.ceil(w / 2)
      dark.fill(1, start, start + w)
    },
    // Outlines enclose the dark modules, and an outline inside another encloses a light part. Each upright edge
    // turns over every module to the right of it, which the pass in `fill` completes.
    polygon(points) {
      for (let i = 0; i < points.length; i++) {
        const [x0, y0] = points[i]!, [x1, y1] = points[(i + 1) % points.length]!
        if (x0 !== x1 || x0 / unit === width) continue
        for (let y = Math.min(y0, y1) / unit; y < Math.max(y0, y1) / unit; y++) dark[y * width + x0 / unit]! ^= 1
      }
    },
    fill() {
      for (let i = 0; i < dark.length; i++) if (i % width) dark[i]! ^= dark[i - 1]!
    },
    end() {},
  }
  ;(encoder as Encoder)({ ...options, scale: 1 }, drawing)
  return { width, height, dark }
}

/** `symbol` with `quiet` blank modules around it, or beside it for a linear code. */
function margin({ width, height, dark }: CodeSymbol, quiet: number): CodeSymbol {
  const above = height > 1 ? quiet : 0
  const w = width + 2 * quiet, h = height + 2 * above
  const out = new Uint8Array(w * h)
  for (let y = 0; y < height; y++) out.set(dark.subarray(y * width, (y + 1) * width), (y + above) * w + quiet)
  return { width: w, height: h, dark: out }
}

/** GS1-128 holds data under application identifiers. Text that names none goes under 91, which GS1 leaves to a
 *  company's own use and which is valid on its own. */
export const gs1Text = (text: string): string => text.startsWith('(') ? text : '(91)' + text

/** The symbol for a text, or why there is none. */
export function codeSymbol(type: PrintedCodeType, text: string): CodeSymbol | CodeProblem {
  // Only a QR code tells its reader that the text is Unicode.
  if (type !== 'qr' && !/^[\x20-\x7e]*$/.test(text)) return 'text'
  let made: CodeSymbol
  try {
    made = type === 'qr' ? grid(qrcode, { text, eclevel: 'M' }, true)
      : type === 'dataMatrix' ? grid(datamatrix, { text }, true)
      : type === 'code128' ? grid(code128, { text }, false)
      : grid(gs1_128, { text: gs1Text(text) }, false)
  } catch (e) {
    return /toolong|tooLong|MaxLength|novalidsymbol/i.test(String(e)) ? 'long' : 'text'
  }
  const symbol = margin(made, QUIET[type])
  return symbol.width > MAX_MODULES ? 'long' : symbol
}
