import { describe, expect, it } from 'vitest'
import type { Vec3 } from '../rig/rigPose'
import { Rng } from '../rng'
import { isCameraResult } from './cameraResult'
import { findBoxes } from './findBoxes'
import { mirrorPicture } from '../parts/partCamera'
import { atHeight, beltAxes, mirroredLens, onBelt, pixelOf, pixelRay, type Lens } from './lens'
import { ReadTracker } from './readTracker'

const BELT = 0.8

/** The Vision Camera's eye: 2 m up, its picture's top toward world +Z and its right toward world -X. */
function lensAt(tiltDeg = 0, width = 640, height = 480, fovDeg = 60): Lens {
  const a = tiltDeg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a)
  return { width, height, focal: height / 2 / Math.tan(fovDeg * Math.PI / 360), eye: [1, 2, 3],
    right: [-1, 0, 0], up: [0, -s, c], forward: [0, -c, -s] }
}

/** A box standing on the belt: its middle in belt coordinates, its turn, length, width and height. */
interface Placed { x: number; y: number; angle: number; l: number; w: number; h: number }

/** The depth picture of the boxes, by casting one ray a pixel, with the camera's 1 mm per metre of noise. */
function depthOf(lens: Lens, boxes: readonly Placed[], random?: () => number): Uint16Array {
  const axes = beltAxes(lens)!
  const mm = new Uint16Array(lens.width * lens.height)
  const eyeY = lens.eye[1] - BELT
  for (let v = 0, i = 0; v < lens.height; v++) for (let u = 0; u < lens.width; u++, i++) {
    const ray = pixelRay(lens, u, v)
    const [rx, ry] = onBelt({ ...lens, eye: [0, 0, 0] }, axes, ray)
    let t = ray[1] < 0 ? -eyeY / ray[1] : Infinity
    for (const b of boxes) {
      const c = Math.cos(b.angle * Math.PI / 180), s = Math.sin(b.angle * Math.PI / 180)
      const o = [-b.x * c - b.y * s, b.x * s - b.y * c, eyeY - b.h / 2], d = [rx * c + ry * s, ry * c - rx * s, ray[1]]
      const half = [b.l / 2, b.w / 2, b.h / 2]
      let near = 0, far = Infinity
      for (let k = 0; k < 3; k++) {
        const p = (-half[k]! - o[k]!) / d[k]!, q = (half[k]! - o[k]!) / d[k]!
        near = Math.max(near, Math.min(p, q))
        far = Math.min(far, Math.max(p, q))
      }
      if (near < far && near < t) t = near
    }
    const noise = random ? 1 + 0.001 * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()) : 1
    mm[i] = t < 50 ? Math.round(t * 1000 * noise) : 0
  }
  return mm
}

const turn = (a: number, b: number) => Math.abs(((a - b + 90) % 180 + 180) % 180 - 90)

describe('finding boxes in a depth picture', () => {
  it('puts each box where it stands, at any place, turn and size', () => {
    const rng = new Rng(7), random = () => rng.next()
    const between = (a: number, b: number) => a + random() * (b - a)
    const errors = { place: [] as number[], angle: [] as number[], size: [] as number[], height: [] as number[] }
    for (const tilt of [0, 0, 0, 20]) for (let k = 0; k < 6; k++) {
      const lens = lensAt(tilt)
      const b: Placed = { x: between(-0.25, 0.25), y: between(-0.12, 0.12) - (tilt ? 0.4 : 0), angle: between(-89, 89), h: between(0.1, 0.35), l: between(0.28, 0.4), w: between(0.12, 0.24) }
      const { boxes } = findBoxes(depthOf(lens, [b], random), lens, BELT)
      expect(boxes, JSON.stringify(b)).toHaveLength(1)
      const f = boxes[0]!
      errors.place.push(Math.hypot(f.x - b.x, f.y - b.y))
      errors.angle.push(turn(f.angle, b.angle))
      errors.size.push(f.length - b.l, f.width - b.w)
      errors.height.push(Math.abs(f.height - b.h))
    }
    const worst = (v: number[]) => Math.max(...v.map(Math.abs))
    // One pixel is 2 to 3 mm on these boxes.
    expect(worst(errors.place)).toBeLessThan(0.002)
    expect(worst(errors.angle)).toBeLessThan(0.3)
    expect(worst(errors.size)).toBeLessThan(0.003)
    expect(worst(errors.height)).toBeLessThan(0.001)
  })

  it('orders them from the middle of the picture and knows which one a pixel is on', () => {
    const lens = lensAt()
    const placed: Placed[] = [
      { x: -0.45, y: 0.1, angle: 90, l: 0.3, w: 0.2, h: 0.2 },
      { x: 0.05, y: 0, angle: 0, l: 0.3, w: 0.2, h: 0.3 },
      { x: 0.42, y: -0.1, angle: 0, l: 0.3, w: 0.2, h: 0.1 },
    ]
    const found = findBoxes(depthOf(lens, placed), lens, BELT)
    expect(found.boxes.map((b) => Math.round(b.x * 100))).toEqual([5, 42, -45])
    const axes = beltAxes(lens)!
    const top: Vec3 = [lens.eye[0] - 0.45 * axes.x[0], BELT + 0.2, lens.eye[2] + 0.1 * axes.y[1]]
    expect(found.at(...pixelOf(lens, top)!)).toBe(found.boxes[2])
    expect(found.at(5, 5)).toBeUndefined()
    for (const [u, v] of found.boxes[0]!.corners) {
      expect(u > 200 && u < 460 && v > 150 && v < 330, `${u}, ${v}`).toBe(true)
    }
  })

  it('leaves out what is not a whole box: one cut by the edge, a thin rail, a flat sheet and an empty belt', () => {
    const lens = lensAt()
    const shapes: Placed[] = [
      { x: 0.85, y: 0, angle: 0, l: 0.4, w: 0.3, h: 0.3 },
      { x: 0, y: 0.3, angle: 0, l: 0.5, w: 0.04, h: 0.1 },
      { x: 0, y: 0, angle: 0, l: 0.3, w: 0.3, h: 0.02 },
    ]
    expect(findBoxes(depthOf(lens, shapes), lens, BELT).boxes).toEqual([])
    expect(findBoxes(depthOf(lens, []), lens, BELT).boxes).toEqual([])
  })

  it('counts boxes that touch at one height as one, and keeps a tall one apart from a low one', () => {
    const lens = lensAt()
    const pair = (h: number): Placed[] => [{ x: -0.15, y: 0, angle: 0, l: 0.3, w: 0.2, h: 0.2 }, { x: 0.15, y: 0, angle: 0, l: 0.3, w: 0.2, h }]
    expect(findBoxes(depthOf(lens, pair(0.2)), lens, BELT).boxes).toHaveLength(1)
    expect(findBoxes(depthOf(lens, pair(0.35)), lens, BELT).boxes).toHaveLength(2)
  })

  it('measures along the edges of a mirrored picture, and still knows where in the world a box is', () => {
    const lens = lensAt(20)
    const picture = depthOf(lens, [{ x: 0.2, y: -0.4, angle: 30, l: 0.35, w: 0.2, h: 0.25 }])
    const plain = findBoxes(picture, lens, BELT).boxes[0]!
    const inWorld = (l: Lens, corners: readonly [number, number][]) =>
      corners.map(([u, v]) => atHeight(l, u, v, BELT + 0.25)!).sort((a, b) => a[0] - b[0])
    for (const [reverseX, reverseY] of [[true, false], [false, true], [true, true]] as const) {
      const mm = picture.slice()
      mirrorPicture(mm, lens.width, lens.height, { reverseX, reverseY })
      const seen = mirroredLens(lens, { reverseX, reverseY })
      const box = findBoxes(mm, seen, BELT).boxes[0]!
      const [sx, sy] = [reverseX ? -1 : 1, reverseY ? -1 : 1]
      expect(Math.hypot(box.x - sx * plain.x, box.y - sy * plain.y)).toBeLessThan(0.001)
      expect(turn(box.angle, sx * sy * plain.angle)).toBeLessThan(0.2)
      const expected = inWorld(lens, plain.corners)
      inWorld(seen, box.corners).forEach((p, i) => expect(Math.hypot(p[0] - expected[i]![0], p[2] - expected[i]![2])).toBeLessThan(0.002))
    }
  })

  it('gives nothing for a camera that does not look down', () => {
    const lens: Lens = { ...lensAt(), forward: [0, 0, 1], up: [0, 1, 0] }
    expect(findBoxes(new Uint16Array(640 * 480).fill(900), lens, BELT).boxes).toEqual([])
  })
})

describe('a lens', () => {
  it('finds where a pixel meets a height, and nowhere above the horizon', () => {
    // straight down from 2 m: the middle of the picture is under the lens, and its right edge is toward world -X
    const down = lensAt()
    const middle = atHeight(down, 319.5, 239.5, 0.8)!
    ;[1, 0.8, 3].forEach((v, k) => expect(middle[k]).toBeCloseTo(v, 9))
    const edge = 1.2 * Math.tan(Math.PI / 6) * 640 / 480
    expect(atHeight(down, 639.5, 239.5, 0.8)![0]).toBeCloseTo(1 - edge, 9)
    expect(atHeight(lensAt(80), 319.5, 479.5, 0.8)).toBeNull()
  })
})

describe('one read a label', () => {
  /** Labels at `pitch` metres on a belt at `speed`, seen while inside 0.7 m of the middle, by a camera at `fps`. */
  function run(texts: string[], speed: (t: number) => number, fps: number, pitch = 0.5, seconds = 12, blind: (t: number) => boolean = () => false) {
    const tracker = new ReadTracker()
    const reads: string[] = []
    let at = 0
    for (let k = 0; k < seconds * fps; k++) {
      const t = k / fps
      at += speed(t) / fps
      if (blind(t)) continue
      const codes = texts.map((text, i) => ({ text, x: at - 0.8 - i * pitch, y: 0 })).filter((c) => Math.abs(c.x) < 0.7)
      reads.push(...tracker.see(codes, t))
    }
    return reads
  }

  it('reads every box once, in order, even when neighbours carry the same code', () => {
    const texts = ['A', 'A', 'B', 'A', 'A', 'A']
    for (const fps of [5, 15, 30]) for (const speed of [0.2, 0.5, 1]) {
      expect(run(texts, () => speed, fps, 0.5, 5 / speed), `${speed} m/s at ${fps} pictures a second`).toEqual(texts)
    }
  })

  it('reads the leading box first of those that come into view together', () => {
    const at = (text: string, x: number) => ({ text, x, y: 0 })
    const tracker = new ReadTracker()
    // nothing has moved yet, so the left of the picture leads
    expect(tracker.see([at('B', 0.4), at('A', -0.4)], 0)).toEqual(['A', 'B'])
    // the belt turns out to run to the right
    expect(tracker.see([at('A', -0.2), at('B', 0.6), at('D', -0.9), at('C', -0.6)], 0.5)).toEqual(['C', 'D'])
  })

  it('reads a box once when the belt stops under the camera and starts again', () => {
    expect(run(['A', 'A', 'B'], (t) => (t > 2 && t < 6 ? 0 : 0.5), 15)).toEqual(['A', 'A', 'B'])
  })

  it('reads a box once when the computer takes a picture only every few seconds', () => {
    // a box is in view for 14 s and its neighbour is 0.5 m behind
    expect(run(['A', 'A', 'B', 'B'], () => 0.1, 1 / 2.6, 0.5, 40)).toEqual(['A', 'A', 'B', 'B'])
  })

  it('reads a box once when some pictures of it cannot be read', () => {
    expect(run(['A', 'A', 'B'], () => 0.5, 15, 0.5, 12, (t) => Math.floor(t * 15) % 4 !== 0)).toEqual(['A', 'A', 'B'])
  })

  it('reads the next box with the same code after the first has gone', () => {
    const tracker = new ReadTracker()
    expect(tracker.see([{ text: 'A', x: 0, y: 0 }], 1)).toEqual(['A'])
    expect(tracker.see([], 2)).toEqual([])
    expect(tracker.see([{ text: 'A', x: 0, y: 0 }], 4)).toEqual(['A'])
  })
})

describe('a camera result', () => {
  const box = { x: 0, y: 0, angle: 0, length: 0.3, width: 0.2, height: 0.2, label: '' }
  it('is checked before it reaches a run', () => {
    expect(isCameraResult({ taken: 1 })).toBe(true)
    expect(isCameraResult({ taken: 1, reads: ['A'], boxes: 1, box })).toBe(true)
    for (const bad of [{}, { taken: -1 }, { taken: NaN }, { taken: 1, reads: [1] }, { taken: 1, boxes: 1.5 }, { taken: 1, box: { ...box, x: NaN } },
      { taken: 1, box: { ...box, extra: 1 } }, { taken: 1, other: 1 }, { taken: 1, reads: Array(65).fill('A') }]) {
      expect(isCameraResult(bad), JSON.stringify(bad)).toBe(false)
    }
  })
})
