// A rig link's camera (RigLink.camera) at a part's params: the picture a client of the live link is sent.
// Shared by the validator (the limits), the render (what it draws) and the editor (what it lists).

import { canonicalAddress } from '../io/iecAddress'
import { clamp } from '../math'
import type { CameraPixelFormat, RigCamera } from './partPackage'

/** What a camera takes at one part's params. */
export interface CameraSpec {
  fovDeg: number
  width: number
  height: number
  fps: number
  near: number
  far: number
  /** Each pixel holds view-axis distance in whole millimetres rather than colour. */
  depth: boolean
  /** Depth only: relative standard deviation of each distance sample (0 to 0.1). */
  noise: number
  sensor: CameraSensor
}

/** What a sensor makes of the light. engine/gige/src/image.rs applies the same rules for a client that changes them. */
export interface CameraSensor {
  exposureUs: number
  gainDb: number
  blackLevel: number
  gamma: number
  reverseX: boolean
  reverseY: boolean
  pixelFormat: CameraPixelFormat
  trigger: boolean
  /** The tag whose rising edge is the trigger, or '' when the trigger is a command of the vision software. */
  line: string
}

/** The range each value may take. A param outside it is clamped, a declared value outside it is a validation error. */
export const CAMERA_LIMITS = {
  fovDeg: [1, 170],
  width: [16, 4096],
  height: [16, 4096],
  fps: [0.1, 60],
} as const satisfies Record<string, readonly [number, number]>

/** The exposure time at which a picture is as bright as the 3D view, at 0 dB. */
export const CAMERA_NEUTRAL_EXPOSURE_US = 10_000

/** The range of each optional sensor value, its default and the param that may drive it. */
export const CAMERA_SENSOR = {
  exposureUs: { range: [10, 1_000_000], default: CAMERA_NEUTRAL_EXPOSURE_US, param: 'exposureParam' },
  gainDb: { range: [0, 48], default: 0, param: 'gainParam' },
  blackLevel: { range: [0, 25], default: 0, param: 'blackLevelParam' },
  gamma: { range: [0.1, 4], default: 1, param: 'gammaParam' },
} as const satisfies Partial<Record<keyof CameraSensor, { range: readonly [number, number]; default: number; param: keyof RigCamera }>>

export const CAMERA_PIXEL_FORMATS: readonly CameraPixelFormat[] = ['Mono8', 'Mono10', 'Mono12', 'Mono16', 'BayerRG8', 'RGB8', 'BGR8']

/** The param that may drive each value. */
export const CAMERA_PARAMS = {
  fovDeg: 'fovParam',
  width: 'widthParam',
  height: 'heightParam',
  fps: 'fpsParam',
} as const satisfies Record<keyof typeof CAMERA_LIMITS, keyof RigCamera>

export const CAMERA_NEAR = 0.05
export const CAMERA_FAR = 50
/** the furthest a camera may see, in metres */
export const CAMERA_FAR_MAX = CAMERA_FAR * 100
/** Maximum relative depth noise spread (10% of distance). */
export const CAMERA_NOISE_MAX = 0.1

/** Every `*Param` field on RigCamera mapped to the param type it must reference. */
export const CAMERA_PARAM_TYPES = {
  fovParam: 'number',
  widthParam: 'number',
  heightParam: 'number',
  fpsParam: 'number',
  depthParam: 'boolean',
  noiseParam: 'number',
  exposureParam: 'number',
  gainParam: 'number',
  blackLevelParam: 'number',
  gammaParam: 'number',
  reverseXParam: 'boolean',
  reverseYParam: 'boolean',
  triggerParam: 'boolean',
  pixelFormatParam: 'enum',
  triggerTagParam: 'tag',
} as const satisfies Partial<Record<keyof RigCamera, 'boolean' | 'number' | 'enum' | 'tag'>>

function paramNumber(params: Readonly<Record<string, unknown>>, param: string | undefined, declared: number, lo: number, hi: number): number {
  const v = param !== undefined ? params[param] : undefined
  return clamp(typeof v === 'number' && Number.isFinite(v) ? v : declared, lo, hi)
}

/** `cam` at `params`: each `*Param` that names a usable value wins over the declared value, clamped to its limits. */
export function resolveCamera(cam: RigCamera, params: Readonly<Record<string, unknown>>): CameraSpec {
  const pick = (key: keyof typeof CAMERA_LIMITS): number => {
    const [lo, hi] = CAMERA_LIMITS[key]
    return paramNumber(params, cam[CAMERA_PARAMS[key]], cam[key], lo, hi)
  }
  const sensed = (key: keyof typeof CAMERA_SENSOR): number => {
    const { range: [lo, hi], default: fallback, param } = CAMERA_SENSOR[key]
    return paramNumber(params, cam[param], cam[key] ?? fallback, lo, hi)
  }
  const flag = (param: string | undefined, declared: boolean | undefined): boolean => {
    const v = param !== undefined ? params[param] : undefined
    return typeof v === 'boolean' ? v : declared === true
  }
  const tag = cam.triggerTagParam !== undefined ? params[cam.triggerTagParam] : undefined
  const line = typeof tag === 'string' ? tag.trim() : ''
  const near = cam.near ?? CAMERA_NEAR
  const format = cam.pixelFormatParam !== undefined ? params[cam.pixelFormatParam] : undefined
  return {
    fovDeg: pick('fovDeg'),
    // whole pixels
    width: Math.round(pick('width')),
    height: Math.round(pick('height')),
    fps: pick('fps'),
    near,
    far: Math.max(cam.far ?? CAMERA_FAR, near * 2),
    depth: flag(cam.depthParam, cam.depth),
    noise: paramNumber(params, cam.noiseParam, cam.noise ?? 0, 0, CAMERA_NOISE_MAX),
    sensor: {
      exposureUs: sensed('exposureUs'),
      gainDb: sensed('gainDb'),
      blackLevel: sensed('blackLevel'),
      gamma: sensed('gamma'),
      reverseX: flag(cam.reverseXParam, cam.reverseX),
      reverseY: flag(cam.reverseYParam, cam.reverseY),
      pixelFormat: CAMERA_PIXEL_FORMATS.find((f) => f === format) ?? cam.pixelFormat ?? 'Mono8',
      trigger: flag(cam.triggerParam, cam.trigger),
      line: canonicalAddress(line) ?? line,
    },
  }
}

/** The 8-bit output for each 8-bit value of a rendered picture, or null when the settings change nothing. Exposure and
 *  gain scale light, so they act before the display curve. */
export function sensorCurve(s: CameraSensor): Uint8Array | null {
  if (s.exposureUs === CAMERA_NEUTRAL_EXPOSURE_US && s.gainDb === 0 && s.blackLevel === 0 && s.gamma === 1) return null
  const scale = (s.exposureUs / CAMERA_NEUTRAL_EXPOSURE_US) * 10 ** (s.gainDb / 20)
  return Uint8Array.from({ length: 256 }, (_, i) => {
    const v = i / 255
    const light = Math.min(1, scale * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    const signal = (light <= 0.0031308 ? light * 12.92 : 1.055 * light ** (1 / 2.4) - 0.055) + s.blackLevel / 100
    return Math.round(255 * clamp(signal, 0, 1) ** s.gamma)
  })
}

/** Apply a sensor's settings to an RGBA picture, in place. */
export function applySensor(rgba: Uint8Array, width: number, height: number, s: CameraSensor): void {
  const curve = sensorCurve(s)
  if (curve) for (let i = 0; i < rgba.length; i++) if (i % 4 !== 3) rgba[i] = curve[rgba[i]!]!
  if (s.reverseX || s.reverseY) mirrorPicture(new Uint32Array(rgba.buffer, rgba.byteOffset, width * height), width, height, s)
}

/** Mirror a picture with one number a pixel, in place. */
export function mirrorPicture(px: Uint32Array | Uint16Array, width: number, height: number, s: Pick<CameraSensor, 'reverseX' | 'reverseY'>): void {
  if (s.reverseX) for (let y = 0; y < height; y++) px.subarray(y * width, (y + 1) * width).reverse()
  if (s.reverseY) {
    for (let y = 0; y < height >> 1; y++) {
      const top = px.slice(y * width, (y + 1) * width)
      px.copyWithin(y * width, (height - 1 - y) * width, (height - y) * width)
      px.set(top, (height - 1 - y) * width)
    }
  }
}

/** Pinhole focal length in pixels for a vertical field of view spanning `height` pixels. */
export const focalPx = (c: Pick<CameraSpec, 'fovDeg' | 'height'>): number => c.height / 2 / Math.tan((c.fovDeg * Math.PI) / 360)

/** The id a client names a camera by: the part's id and the link's name, which a part keeps across saves. */
export const cameraId = (partId: string, link: string): string => `${partId}/${link}`
