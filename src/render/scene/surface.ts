import type { Vec3 } from '../../core/rig/rigPose'
import { rustPair } from './sceneMeshKernel'

/** Materials share the OIR2 surface layout with native Rust. Colour is linear. */
export type Color = [number, number, number, number]
// Templates outlive GPU slots. A scene table binds each texture when it places the instance.
export type MapSize = 256 | 512
export interface TextureRef { readonly id: number; readonly size?: MapSize }
export type Layer = TextureRef | number
export interface Surface {
  page?: number
  color: Color
  flags: number
  tintParam?: string
  map: Layer
  normalMap?: Layer
  ormMap?: Layer
  emissionMap?: Layer
  lightMap: Layer
  light: number
  /** Signed Q8.16 tiles per simulated second, only for single-map fabric. */
  uvRate?: number
  /** Shared rotation of a roller bank. */
  roller?: number
}
export const TINT = 1
export const FLOOR = 2
export const UNLIT = 4
export const CAST = 8
export const RECEIVE = 16
export const FRONT = 32
export const BACK = 64
export const BLEND = 128
export const TILED = 256
export const INDICATOR = 512
export const PHYSICAL = 1 << 26
export const TRIPLANAR = 1 << 27
export const WORLD = 1 << 28
// Without a physical finish this bit identifies a warehouse elevation.
// The three low finish bits name its face in building coordinates.
export const SHELL = 1 << 28
// Without a physical finish or SHELL, the texture holds one texel per
// module of a printed code and keeps hard edges when it is enlarged.
export const MODULES = 1 << 13
export const QUERY_ONLY = 1 << 29
export const GLOW = 1 << 30
export const FILM = 1 << 31
export const volumeSurface = finish(0, QUERY_ONLY | FRONT)

export function linear(c: number): number { return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }

export function rgb(hex: string | number): Vec3 {
  const n = typeof hex === 'number' ? hex : Number.parseInt(hex.replace('#', ''), 16)
  const channel = (byte: number) => linear((byte & 255) / 255)
  return [channel(n >> 16), channel(n >> 8), channel(n)]
}

export function finish(tint: number | string | readonly [number, number, number], flags = FRONT | CAST | RECEIVE, opacity = 1, map: Layer = 0): Surface {
  const c = typeof tint === 'number' || typeof tint === 'string' ? rgb(tint) : tint
  return { color: [c[0], c[1], c[2], opacity], flags: flags | (opacity < 1 ? BLEND : 0), map, lightMap: 0, light: 0 }
}

const bits = new ArrayBuffer(4)
const f32 = new Float32Array(bits)
const u32 = new Uint32Array(bits)

export function floatWord(value: number): number {
  f32[0] = value
  return u32[0]!
}

/** Finite half floats for map coordinates. Keep offsets as bits, including NaN payloads. */
export const pair = (x: number, y: number) => rustPair(x, y)

export function tiled(surface: Surface, repeatX: number, repeatY: number, x = 0, y = 0): Surface {
  if (!surface.map) throw Error('A tiled surface needs a texture layer')
  return { ...surface, flags: surface.flags | TILED, lightMap: pair(repeatX, repeatY), light: pair(x, y) }
}

const quantize = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255)

/** Metalness and roughness share the flags word. Each map index fits in one byte. */
export function physical(surface: Surface, metalness: number, roughness: number, normalMap: Layer = 0, ormMap: Layer = 0, emissionMap: Layer = 0): Surface {
  return { ...surface, flags: surface.flags | PHYSICAL | (quantize(metalness) << 10) | (quantize(roughness) << 18),
    normalMap, ormMap, emissionMap }
}
