// One picture of a Vision Camera as readings: where each code is on the belt, and which box it is on.

import { findBoxes, type FoundBox } from './findBoxes'
import { atHeight, beltAxes, onBelt, type Lens } from './lens'

/** A code as the decoder gives it: its text, its corners in the picture and how many modules one side has. */
export interface DecodedCode {
  text: string
  corners: [number, number][]
  modules: number
}

export interface PlacedCode extends DecodedCode {
  /** its middle in belt coordinates (cameraResult.ts SeenBox) */
  x: number
  y: number
}

export interface PictureReading {
  codes: PlacedCode[]
  /** absent when the camera was not asked for boxes */
  boxes?: FoundBox[]
}

/** `surface`: the belt's height in the world (m). `mm`: the depth picture taken at the same moment, to look for boxes. */
export function readPicture(codes: readonly DecodedCode[], lens: Lens, surface: number, mm?: Uint16Array): PictureReading {
  const found = mm && findBoxes(mm, lens, surface)
  const placed = codes.map((code) => {
    const [u, v] = middleOf(code.corners)
    const box = found?.at(u, v)
    if (box) box.label = code.text
    return { ...code, ...place(lens, u, v, surface + (box?.height ?? 0)) }
  })
  return { codes: placed, ...(found ? { boxes: found.boxes } : {}) }
}

/** The side of one module of a code, in pixels. Under about three, a code is often not read. */
export function modulePixels({ corners, modules }: DecodedCode): number {
  const side = corners.reduce((sum, [u, v], i) => {
    const [a, b] = corners[(i + 1) % corners.length]!
    return sum + Math.hypot(a - u, b - v)
  }, 0) / corners.length
  return side / modules
}

function middleOf(corners: readonly [number, number][]): [number, number] {
  const sum = corners.reduce(([a, b], [u, v]) => [a + u, b + v], [0, 0])
  return [sum[0] / corners.length, sum[1] / corners.length]
}

/** The belt coordinates of a pixel on something `height` up in the world. */
function place(lens: Lens, u: number, v: number, height: number): { x: number; y: number } {
  const at = atHeight(lens, u, v, height)
  const axes = beltAxes(lens)
  // A lens that does not look down has no belt under it. A label is then followed as though it were a metre away.
  if (!axes || !at) return { x: (u - lens.width / 2) / lens.focal, y: (lens.height / 2 - v) / lens.focal }
  const [x, y] = onBelt(lens, axes, at)
  return { x, y }
}
