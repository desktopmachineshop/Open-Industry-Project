import { attributeCode, placeLabel, type Label, type PrintedCodeType } from '../../core/codes/printedCode'
import { cargoView, type CargoShapeRef } from '../../core/frame'
import type { Vec3 } from '../../core/rig/rigPose'
import { finish, FRONT, MODULES, RECEIVE, tiled, type Layer, type Surface } from './surface'

/** One code in a texture layer. */
export interface CodeCell {
  readonly key: string
  readonly layer: Layer
  readonly uv: [number, number, number, number]
}

export interface Codes {
  /** Loads the encoder. Nothing to wait for once it is there. */
  ready(): Promise<void> | undefined
  /** The code for a text, or null when the text cannot be encoded. Give each one back with `release`. */
  take(type: PrintedCodeType, text: string): CodeCell | null
  release(cell: CodeCell): void
}

export interface BoxCode { type: PrintedCodeType; text: string; place: Label }

/** The code on a box, null for none: the one its settings ask for, else the attribute it shows by itself. */
export function boxCode(ref: CargoShapeRef | undefined, size: Vec3, label: string | null): BoxCode | null {
  const half: Vec3 = [size[0] / 2, size[1] / 2, size[2] / 2]
  const code = label !== null ? attributeCode(half, label)
    : ref && cargoView({ id: '', type: 'part', packageId: ref.packageId, position: [0, 0, 0], rotationY: 0, params: { ...ref.params } })?.code
  return code?.text ? { type: code.type, text: code.text, place: placeLabel(half, code) } : null
}

/** Height of a label off the carton, enough for the depth buffer to tell them apart. */
const LIFT = 0.0005

/** The unit quad laid on the box. */
export function labelMatrix({ center: c, right: r, up: u, out: o, width: w, height: h }: Label): number[] {
  return [
    r[0] * w, r[1] * w, r[2] * w, 0,
    u[0] * h, u[1] * h, u[2] * h, 0,
    o[0], o[1], o[2], 0,
    c[0] + o[0] * LIFT, c[1] + o[1] * LIFT, c[2] + o[2] * LIFT, 1,
  ]
}

/** Matte paper, so the lights, the shadows and a camera's exposure act on it. */
export const labelSurface = ({ layer, uv }: CodeCell): Surface =>
  tiled(finish(0xffffff, FRONT | RECEIVE | MODULES, 1, layer), ...uv)
