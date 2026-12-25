// Boxes on a belt, from a depth picture. Pixels above the belt are grouped into regions, and the top of each region is
// fitted with the smallest rectangle. Boxes that touch at the same height make one region, so they count as one box.

import type { Vec3 } from '../rig/rigPose'
import type { SeenBox } from './cameraResult'
import { beltAxes, onBelt, pixelOf, pixelRay, type Lens } from './lens'

/** A thing this far above the belt or less is not a box (m). */
const MIN_HEIGHT = 0.03
/** The shortest side a box may have (m). The camera's own mast and sensor heads are smaller. */
const MIN_SIDE = 0.08
/** Neighbouring pixels of one box differ less than this in height (m), so a tall box beside a low one stays apart. */
const STEP = 0.04
/** Pixels this close to a region's height belong to its top face (m): a few times the camera's noise. */
const TOP = 0.006
/** How far the area of the top face may be from its rectangle's, as a share of the width: more is no box. */
const MAX_MISFIT = 0.1

export interface FoundBox extends SeenBox {
  /** its top face in the picture, corner by corner, in pixels */
  corners: [number, number][]
}

export interface FoundBoxes {
  /** nearest the middle of the picture first */
  boxes: FoundBox[]
  /** the box at a pixel, or undefined */
  at(u: number, v: number): FoundBox | undefined
}

const NONE: FoundBoxes = { boxes: [], at: () => undefined }

/** `mm`: view-axis distance of each pixel in millimetres, 0 for none. `surface`: the belt's height in the world (m). */
export function findBoxes(mm: Uint16Array, lens: Lens, surface: number): FoundBoxes {
  const { width: w, height: h, focal, eye, right, up, forward } = lens
  const axes = beltAxes(lens)
  if (!axes || mm.length !== w * h) return NONE
  const n = w * h
  const heights = new Float32Array(n)
  for (let v = 0, i = 0; v < h; v++) {
    const row = forward[1] + up[1] * (h / 2 - v - 0.5) / focal
    for (let u = 0; u < w; u++, i++) {
      const z = mm[i]! / 1000
      heights[i] = z ? eye[1] + z * (row + right[1] * (u + 0.5 - w / 2) / focal) - surface : 0
    }
  }
  const region = new Int32Array(n)
  const stack = new Int32Array(n)
  const found: { box: FoundBox; id: number; off: number }[] = []
  let id = 0
  for (let s = 0; s < n; s++) {
    if (region[s] || heights[s]! <= MIN_HEIGHT) continue
    id++
    region[s] = id
    let size = 0, top = 1, whole = true
    stack[0] = s
    const visit = (from: number, to: number) => {
      if (region[to] || heights[to]! <= MIN_HEIGHT || Math.abs(heights[to]! - heights[from]!) > STEP) return
      region[to] = id
      stack[top++] = to
    }
    // The stack keeps every pixel it has held: those before `size` are done, so it ends as the region's pixel list.
    while (size < top) {
      const i = stack[size++]!, u = i % w
      if (u > 0) visit(i, i - 1)
      else whole = false
      if (u < w - 1) visit(i, i + 1)
      else whole = false
      if (i >= w) visit(i, i - w)
      else whole = false
      if (i < n - w) visit(i, i + w)
      else whole = false
    }
    if (!whole) continue
    const box = fit(stack.subarray(0, size))
    if (box) found.push({ box, id, off: Math.hypot(...middle(box.corners)) })
  }

  function middle(c: [number, number][]): [number, number] {
    return [(c[0]![0] + c[2]![0]) / 2 - w / 2 + 0.5, (c[0]![1] + c[2]![1]) / 2 - h / 2 + 0.5]
  }

  function fit(pixels: Int32Array): FoundBox | null {
    // A quick bound: a region smaller than the least box seen from the lens cannot hold one.
    const least = MIN_SIDE * focal / Math.max(0.05, eye[1] - surface)
    if (pixels.length < least * least * 0.5) return null
    const sorted = Float32Array.from(pixels, (i) => heights[i]!).sort()
    // The sides of a box seen at an angle are lower than its top, so take the height from the upper part.
    const level = sorted[Math.floor(sorted.length * 0.85)]!
    let sum = 0, count = 0
    // Each picture row's outermost pixels: every corner of the outline is among them.
    const rows = new Map<number, [number, number]>()
    for (const i of pixels) {
      if (Math.abs(heights[i]! - level) > TOP) continue
      sum += heights[i]!
      count++
      const v = Math.floor(i / w), u = i - v * w, row = rows.get(v)
      if (!row) rows.set(v, [u, u])
      else if (u < row[0]) row[0] = u
      else if (u > row[1]) row[1] = u
    }
    const height = sum / count
    const y = surface + height, drop = eye[1] - y
    let area = 0
    for (const i of pixels) {
      if (Math.abs(heights[i]! - level) > TOP) continue
      const u = i % w
      area += drop * drop / (focal * focal * Math.abs(fall(u, (i - u) / w)) ** 3)
    }
    const points: [number, number][] = []
    for (const [v, ends] of rows) for (const u of ends) {
      const ray = pixelRay(lens, u, v), t = -drop / ray[1]
      points.push(onBelt(lens, axes!, [eye[0] + t * ray[0], y, eye[2] + t * ray[2]]))
    }
    const r = smallestRectangle(points)
    if (!r) return null
    // The rectangle runs through the middles of the outer pixels, so it is up to a pixel off. The area that the pixels
    // cover is not, so widen both sides evenly until the rectangle has that area.
    const sides = r.length + r.width
    const wider = (Math.sqrt(sides * sides + 4 * (area - r.length * r.width)) - sides) / 2
    const length = r.length + wider, width = r.width + wider
    if (width < MIN_SIDE || Math.abs(wider) > MAX_MISFIT * width) return null
    const c = Math.cos(r.angle), s = Math.sin(r.angle)
    const corners: [number, number][] = []
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      const p = pixelOf(lens, world(r.x + (a * length * c - b * width * s) / 2, r.y + (a * length * s + b * width * c) / 2, y))
      if (!p) return null
      corners.push(p)
    }
    return { x: r.x, y: r.y, angle: r.angle * 180 / Math.PI, length, width, height, label: '', corners }
  }

  /** how far a pixel's ray falls in a metre along the view axis (negative) */
  function fall(u: number, v: number): number {
    return forward[1] + (right[1] * (u + 0.5 - w / 2) + up[1] * (h / 2 - v - 0.5)) / focal
  }

  function world(x: number, y: number, at: number): Vec3 {
    // the axes are perpendicular: both are horizontal, and a lens turns about its own right to look down
    return [eye[0] + x * axes!.x[0] + y * axes!.y[0], at, eye[2] + x * axes!.x[1] + y * axes!.y[1]]
  }

  found.sort((a, b) => a.off - b.off)
  const byId = new Map(found.map((f) => [f.id, f.box]))
  return {
    boxes: found.map((f) => f.box),
    at: (u, v) => byId.get(region[Math.round(v) * w + Math.round(u)] ?? 0),
  }
}

/** The rectangle of least area round the points, its angle (radians) that of the longer side, above -90° and up to 90°. */
function smallestRectangle(points: readonly [number, number][]) {
  const hull = convexHull(points)
  if (hull.length < 3) return null
  const at = (angle: number) => {
    const c = Math.cos(angle), s = Math.sin(angle)
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    for (const [px, py] of hull) {
      const x = px * c + py * s, y = py * c - px * s
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
    return { angle, area: (x1 - x0) * (y1 - y0), length: x1 - x0, width: y1 - y0, mx: (x0 + x1) / 2, my: (y0 + y1) / 2 }
  }
  // A hull edge as short as a pixel says little about the angle, so search the angles instead of trying each edge.
  let best = at(0)
  for (const [span, step] of [[45, 1], [1, 0.1], [0.1, 0.02]] as const) {
    const mid = best.angle
    for (let d = -span; d <= span; d += step) {
      const r = at(mid + d * Math.PI / 180)
      if (r.area < best.area) best = r
    }
  }
  let { angle, length, width } = best
  const c = Math.cos(angle), s = Math.sin(angle)
  const x = best.mx * c - best.my * s, y = best.mx * s + best.my * c
  if (width > length) {
    [length, width] = [width, length]
    angle += Math.PI / 2
  }
  while (angle > Math.PI / 2) angle -= Math.PI
  while (angle <= -Math.PI / 2) angle += Math.PI
  return { x, y, angle, length, width }
}

function convexHull(points: readonly [number, number][]): [number, number][] {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const half = (list: readonly [number, number][]) => {
    const out: [number, number][] = []
    for (const q of list) {
      while (out.length > 1) {
        const a = out[out.length - 2]!, b = out[out.length - 1]!
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 0) break
        out.pop()
      }
      out.push(q)
    }
    out.pop()
    return out
  }
  return [...half(p), ...half(p.reverse())]
}
