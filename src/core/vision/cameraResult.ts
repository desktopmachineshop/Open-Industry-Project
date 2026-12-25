// What a Vision Camera's reader found in one picture, as the run takes it (sim/protocol.ts `cameraResult`). The engine
// holds the camera's tags from it (engine/world/src/devices/panel.rs Camera).

/** The box a camera reports, on the belt under it. X runs to the picture's right and Y to its top, in metres from the
 *  point straight below the lens. */
export interface SeenBox {
  /** the middle of the top face */
  x: number
  y: number
  /** degrees from X to the long side, counterclockwise in the picture, above -90 and up to 90 */
  angle: number
  length: number
  width: number
  /** above the belt */
  height: number
  /** the code on it, empty when none was read */
  label: string
}

export interface CameraResult {
  /** simulated seconds when the picture was taken */
  taken: number
  /** the labels that came into view, one entry a box */
  reads?: string[]
  /** how many boxes the picture shows whole */
  boxes?: number
  /** the one nearest the middle of the picture */
  box?: SeenBox
}

/** the most reads one picture may bring: more than a picture can hold at a readable size */
export const MAX_READS = 64
/** the longest label, in characters: a QR code holds 4,296 */
export const MAX_LABEL = 4296

const BOX_NUMBERS = ['x', 'y', 'angle', 'length', 'width', 'height'] as const
const label = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_LABEL

/** Is `v` a result, with no field this build does not know? */
export function isCameraResult(v: Record<string, unknown>): v is Record<string, unknown> & CameraResult {
  const { taken, reads, boxes, box, ...rest } = v
  if (Object.keys(rest).length || typeof taken !== 'number' || !(taken >= 0 && taken < Infinity)) return false
  if (reads !== undefined && !(Array.isArray(reads) && reads.length <= MAX_READS && reads.every(label))) return false
  if (boxes !== undefined && !(Number.isInteger(boxes) && (boxes as number) >= 0 && (boxes as number) <= 0xffff)) return false
  if (box === undefined) return true
  if (typeof box !== 'object' || box === null) return false
  const b = box as Record<string, unknown>
  return Object.keys(b).length === BOX_NUMBERS.length + 1 && label(b.label) && BOX_NUMBERS.every((k) => Number.isFinite(b[k]))
}
