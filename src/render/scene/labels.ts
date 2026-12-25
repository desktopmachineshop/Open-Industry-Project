import { fromTRS, mul } from '../../core/geometry/affine'
import type { RigLabelShape } from '../../core/parts/partPackage'
import type { Vec3 } from '../../core/rig/rigPose'
import { mesh } from './mesh'
import type { Piece, Target } from './piece'
import { BLEND, finish, FRONT, rgb, tiled, UNLIT, type Layer, type Surface } from './surface'
import type { Instance, SceneTable } from './table'

export const quad = mesh({
  positions: [-0.5,-0.5,0, 0.5,-0.5,0, 0.5,0.5,0, -0.5,0.5,0],
  uvs: [0,1, 1,1, 1,0, 0,0], indices: [0,1,2, 0,2,3],
})

export interface Glyph {
  advance: number
  size: number
  layer: Layer
  uv: [number, number, number, number]
}

export interface Font {
  glyph(character: string): Glyph
  plate(): Layer
}

export function labelPiece(link: string, shape: RigLabelShape, font?: Font): Piece {
  const [w, h] = shape.size ?? [0.05, 0.05]
  return {
    link, mesh: quad, local: fromTRS(undefined, undefined, [w, h, 1]),
    surface: finish(font ? 0xffffff : 0xe9e9e6, FRONT | UNLIT, 1, font?.plate()),
    label: { shape, font },
  }
}

interface Letter {
  slot: Instance<Target>
  local: number[]
  glyph: Glyph
}

/** The plate follows its link. A changing counter reuses the same digits across all displays. */
export class Caption {
  private text?: string
  private shown = true
  private letters: Letter[] = []
  private color: Vec3

  constructor(private table: SceneTable<Target>, private plate: Instance<Target>,
    private label: NonNullable<Piece['label']>, private params: Readonly<Record<string, unknown>>) {
    const c = label.shape.color
    this.color = c ? rgb(Math.round(c[0] * 255) << 16 | Math.round(c[1] * 255) << 8 | Math.round(c[2] * 255)) : [0, 0, 0]
  }

  private paint(g: Glyph): Surface {
    return tiled(finish(this.color, BLEND | FRONT | UNLIT, 1, g.layer), ...g.uv)
  }

  update(values: Readonly<Record<string, string | boolean | number>>) {
    const { shape, font } = this.label
    const value = shape.textFrom !== undefined ? values[shape.textFrom] : undefined
    const text = String(value ?? (shape.textParam === undefined ? shape.text : this.params[shape.textParam]) ?? '')
    if (text === this.text) return
    this.text = text
    this.table.show(this.plate, this.shown && !!text)
    if (!font) return
    const [w, h] = shape.size ?? [0.05, 0.05]
    const glyphs = Array.from(text, ch => font.glyph(ch))
    const width = glyphs.reduce((a, g) => a + g.advance, 0)
    const em = Math.min(0.72 * h, 0.9 * w / (width || 1))
    let x = -width * em / 2
    for (const [i, g] of glyphs.entries()) {
      const mid = (x + g.advance * em / 2) / w
      const size = em * g.size
      const local = fromTRS([mid, 0, 0.0002], undefined, [size / w, size / h, 1])
      const model = mul(this.plate.model, local)
      const existing = this.letters[i]
      if (existing) {
        if (g.layer !== existing.glyph.layer) {
          this.table.remove(existing.slot)
          existing.slot = this.table.add({ ignorePick: true }, quad, this.paint(g), model, this.shown)
        } else {
          if (g !== existing.glyph) {
            const { map, page } = existing.slot.surface
            this.table.paint(existing.slot, { ...this.paint(g), map, page })
          }
          if (!local.every((v, j) => existing.local[j] === v)) this.table.move(existing.slot, model)
        }
        existing.glyph = g
        existing.local = local
      } else {
        const slot = this.table.add({ ignorePick: true }, quad, this.paint(g), model, this.shown)
        this.letters.push({ slot, local, glyph: g })
      }
      x += g.advance * em
    }
    while (this.letters.length > glyphs.length) this.table.remove(this.letters.pop()!.slot)
  }

  move() {
    for (const letter of this.letters) this.table.move(letter.slot, mul(this.plate.model, letter.local))
  }

  show(on: boolean) {
    this.shown = on
    this.table.show(this.plate, on && !!this.text)
    for (const letter of this.letters) this.table.show(letter.slot, on)
  }

  dispose() {
    for (const letter of this.letters) this.table.remove(letter.slot)
  }
}
