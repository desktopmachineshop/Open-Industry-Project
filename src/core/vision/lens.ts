// Where a camera's pixels are in the world. A picture's columns run along the lens's right and its rows down.

import type { Vec3 } from '../rig/rigPose'

export interface Lens {
  width: number
  height: number
  /** pinhole focal length in pixels (core/parts/partCamera.ts focalPx) */
  focal: number
  eye: Vec3
  /** unit vectors in the world */
  right: Vec3
  up: Vec3
  forward: Vec3
}

/** The lens of a mirrored picture: its columns or rows run the other way through the world. */
export function mirroredLens(lens: Lens, { reverseX, reverseY }: { reverseX: boolean; reverseY: boolean }): Lens {
  const back = ([x, y, z]: Vec3): Vec3 => [-x, -y, -z]
  return { ...lens, right: reverseX ? back(lens.right) : lens.right, up: reverseY ? back(lens.up) : lens.up }
}

/** The ray of the pixel at column `u`, row `v` (0, 0 is the middle of the top left one), one metre long along the view axis. */
export function pixelRay(lens: Lens, u: number, v: number): Vec3 {
  const { width, height, focal, right, up, forward } = lens
  const dx = (u + 0.5 - width / 2) / focal, dy = (height / 2 - v - 0.5) / focal
  return [0, 1, 2].map((k) => forward[k]! + right[k]! * dx + up[k]! * dy) as Vec3
}

/** Where the ray of a pixel is `y` up in the world, or null when it never is. */
export function atHeight(lens: Lens, u: number, v: number, y: number): Vec3 | null {
  const ray = pixelRay(lens, u, v)
  const t = (y - lens.eye[1]) / ray[1]
  return t > 0 && t < Infinity ? [lens.eye[0] + t * ray[0], y, lens.eye[2] + t * ray[2]] : null
}

/** The picture's right and top as horizontal unit vectors [x, z], or null for a lens that looks at the horizon. */
export function beltAxes({ right, up, forward }: Lens): { x: [number, number]; y: [number, number] } | null {
  const flat = (v: Vec3): [number, number] | null => {
    const n = Math.hypot(v[0], v[2])
    return n > 1e-3 ? [v[0] / n, v[2] / n] : null
  }
  if (forward[1] > -0.05) return null
  const x = flat(right), y = flat(up)
  return x && y ? { x, y } : null
}

/** A world point as belt coordinates: metres from the point straight below the lens. */
export function onBelt(lens: Lens, axes: { x: [number, number]; y: [number, number] }, p: Vec3): [number, number] {
  const dx = p[0] - lens.eye[0], dz = p[2] - lens.eye[2]
  return [dx * axes.x[0] + dz * axes.x[1], dx * axes.y[0] + dz * axes.y[1]]
}

/** The pixel a world point falls on, or null behind the lens. */
export function pixelOf({ width, height, focal, eye, right, up, forward }: Lens, p: Vec3): [number, number] | null {
  const d: Vec3 = [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]
  const along = (a: Vec3) => d[0] * a[0] + d[1] * a[1] + d[2] * a[2]
  const z = along(forward)
  if (z <= 1e-6) return null
  return [width / 2 - 0.5 + focal * along(right) / z, height / 2 - 0.5 - focal * along(up) / z]
}
