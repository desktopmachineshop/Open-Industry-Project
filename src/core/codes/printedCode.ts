// The code printed on a box, as its settings ask for it (docs/cargo-bodies.md, "Printed codes"). The Rust world reads
// the same settings in engine/world/src/cargo/printed.rs.

import { geometry, vecAt } from '../cargoGeometry'
import { motionTrig } from '../motionTrig'
import type { PartPackage } from '../parts/partPackage'
import type { Vec3 } from '../rig/rigPose'

export type PrintedCodeType = 'qr' | 'dataMatrix' | 'code128' | 'gs1128'
const TYPES: readonly unknown[] = ['qr', 'dataMatrix', 'code128', 'gs1128']
/** In the order the geometry kernel numbers them. */
const FACES: readonly unknown[] = ['top', 'bottom', 'front', 'back', 'right', 'left']

/** The Box settings a printed code reads. */
export const CODE_PARAMS = ['codeType', 'codeText', 'codeAttribute', 'codeFace', 'codeX', 'codeY', 'codeWidth', 'codeHeight', 'codeTurn'] as const

type Params = Readonly<Record<string, unknown>>

export interface PrintedCode {
  type: PrintedCodeType
  /** The product attribute whose value it shows. */
  attribute: string
  /** What it says. A code with nothing to say is not printed. */
  text: string
  face: number
  at: [number, number]
  /** The size the settings ask for, before it is held to the face. */
  size: [number, number]
  /** Degrees. */
  turn: number
}

export const isLinear = (type: PrintedCodeType): boolean => type === 'code128' || type === 'gs1128'

/** The code a rigid box has with these settings, null for none. Its text is the box's own, before a spawner's value. */
export function printedCode(pkg: Pick<PartPackage, 'geometry' | 'params'> | undefined, params: Params): PrintedCode | null {
  if (!pkg?.params.codeType || pkg.geometry.kind !== 'cargo' || (pkg.geometry.cargoKind ?? 'box') !== 'box') return null
  const get = (key: string) => params[key] ?? pkg.params[key]?.default
  const type = get('codeType') as PrintedCodeType
  if (!TYPES.includes(type) || get('cargoModel') === 'softParcel') return null
  const text = (key: string) => { const v = get(key); return typeof v === 'string' ? v : '' }
  const number = (key: string, fallback: number) => { const v = get(key); return typeof v === 'number' && Number.isFinite(v) ? v : fallback }
  const width = Math.max(0.001, number('codeWidth', 0.1))
  return {
    type, attribute: text('codeAttribute').trim() || 'code', text: text('codeText'),
    face: Math.max(0, FACES.indexOf(get('codeFace'))),
    at: [number('codeX', 0), number('codeY', 0)],
    size: [width, isLinear(type) ? Math.max(0.001, number('codeHeight', 0.04)) : width],
    turn: number('codeTurn', 0),
  }
}

/** The code of a box that is made with these attribute values. */
export function printing(code: PrintedCode | undefined, marks: Params | undefined): PrintedCode | undefined {
  const value = code && marks?.[code.attribute]
  return value === undefined ? code : { ...code!, text: String(value) }
}

/** The attribute a box shows by itself, as a QR Code on the middle of its top, when no code is chosen for it. The
 *  engine reads it by this name too (engine/world/src/cargo.rs). */
export const LABEL_MARK = 'code'

/** That label on a box with these half extents: most of the shorter side of the top, up to 200 mm. */
export function attributeCode(half: readonly [number, number, number], text: string): PrintedCode {
  const side = Math.min(0.2, 1.2 * Math.min(half[0], half[2]))
  return { type: 'qr', attribute: LABEL_MARK, text, face: 0, at: [0, 0], size: [side, side], turn: 0 }
}

/** What identifies a box to the view includes what is printed on it. */
export const codedParams = <P extends Params>(params: P, code: PrintedCode | undefined): P =>
  !code?.text || params.codeText === code.text ? params : { ...params, codeText: code.text }

export interface Label {
  center: Vec3
  right: Vec3
  up: Vec3
  out: Vec3
  width: number
  height: number
}

/** What the geometry kernel places a label from: the box's half extents and the code's place, size and turn. */
export function labelRow(half: readonly [number, number, number], code: PrintedCode): number[] {
  const turn = code.turn * Math.PI / 180
  return [...half, ...code.at, ...code.size, motionTrig.sin(turn), motionTrig.cos(turn)]
}

/** Where the label lies in the frame of a box with these half extents. */
export function placeLabel(half: readonly [number, number, number], code: PrintedCode): Label {
  const d = geometry.data(14)
  d.set(labelRow(half, code))
  geometry.wasm.label_place(code.face)
  return { center: vecAt(d), right: vecAt(d, 3), up: vecAt(d, 6), out: vecAt(d, 9), width: d[12]!, height: d[13]! }
}
