import { describe, expect, it } from 'vitest'
import { applySensor, cameraId, focalPx, resolveCamera, sensorCurve } from './partCamera'
import { validatePartPackage } from './partValidate'

// A rig link's camera (partPackage.ts RigLink.camera): what loads, and the picture it takes at a part's params.

const cam = { fovDeg: 60, width: 640, height: 480, fps: 15 }
const sensor = { exposureUs: 10_000, gainDb: 0, blackLevel: 0, gamma: 1, reverseX: false, reverseY: false, pixelFormat: 'Mono8', trigger: false, line: '' } as const
const rig = (camera: unknown, params: object = {}): object => ({
  id: 'acme.camera',
  name: 'Camera',
  format: 7,
  params,
  behavior: 'definePart({ step() {} })',
  geometry: { kind: 'rig', links: [{ name: 'lens', shape: { kind: 'frame' }, offset: [0, 0, 0], camera }], joints: [] },
})
const fields = (camera: unknown, params: object = {}): string[] => validatePartPackage(rig(camera, params) as never).map((p) => p.field)

describe('a camera link', () => {
  it('loads with its four values, and with near, far and a param for each', () => {
    expect(fields(cam)).toEqual([])
    expect(fields({ ...cam, near: 0.1, far: 20, fovParam: 'fov', widthParam: 'w', heightParam: 'h', fpsParam: 'rate' })).toEqual([])
  })

  it('refuses a value outside its limits, a far nearer than near, and an empty param name', () => {
    expect(fields('wide')).toEqual(['geometry.links[0].camera'])
    expect(fields({ ...cam, fovDeg: 180, width: 8, height: 1e6, fps: 0 })).toEqual(['geometry.links[0].camera.fovDeg', 'geometry.links[0].camera.width', 'geometry.links[0].camera.height', 'geometry.links[0].camera.fps'])
    expect(fields({ ...cam, near: 2, far: 1 })).toEqual(['geometry.links[0].camera.far'])
    expect(fields({ ...cam, fpsParam: '' })).toEqual(['geometry.links[0].camera.fpsParam'])
  })

  it('takes a param over the declared value, clamped to the limits, and whole pixels', () => {
    const c = { ...cam, fovParam: 'fov', widthParam: 'w', fpsParam: 'rate' }
    expect(resolveCamera(c, {})).toEqual({ fovDeg: 60, width: 640, height: 480, fps: 15, near: 0.05, far: 50, depth: false, noise: 0, sensor })
    expect(resolveCamera(c, { fov: 30, w: 336.4, rate: 500 })).toEqual({ fovDeg: 30, width: 336, height: 480, fps: 60, near: 0.05, far: 50, depth: false, noise: 0, sensor })
    expect(resolveCamera(c, { fov: 'wide', w: Number.NaN })).toMatchObject({ fovDeg: 60, width: 640 })
  })

  it('resolves and validates depth mode and noise from fields or params', () => {
    expect(fields({ ...cam, depth: true, noise: 0.002, depthParam: 'tof', noiseParam: 'grain' }, { tof: { type: 'boolean', default: true }, grain: { type: 'number', default: 0 } })).toEqual([])
    expect(fields({ ...cam, depth: 'yes', noise: 0.5, depthParam: '', noiseParam: '' })).toEqual([
      'geometry.links[0].camera.depth',
      'geometry.links[0].camera.noise',
      'geometry.links[0].camera.depthParam',
      'geometry.links[0].camera.noiseParam',
    ])
    expect(resolveCamera({ ...cam, depth: true, noise: 0.002 }, {})).toMatchObject({ depth: true, noise: 0.002 })
    const c = { ...cam, depthParam: 'tof', noiseParam: 'grain' }
    expect(resolveCamera(c, { tof: true, grain: 1 })).toMatchObject({ depth: true, noise: 0.1 })
    expect(resolveCamera({ ...c, depth: true, noise: 0.005 }, { tof: false, grain: 'x' })).toMatchObject({ depth: false, noise: 0.005 })
  })

  it('resolves and validates the sensor settings', () => {
    expect(fields({ ...cam, exposureUs: 500, gainDb: 6, blackLevel: 1, gamma: 0.5, reverseX: true, pixelFormat: 'RGB8', trigger: true })).toEqual([])
    expect(fields({ ...cam, exposureUs: 0, gamma: 9, reverseY: 1, pixelFormat: 'YUV', gainParam: '' })).toEqual(
      ['exposureUs', 'gamma', 'reverseY', 'pixelFormat', 'gainParam'].map((k) => `geometry.links[0].camera.${k}`),
    )
    const c = { ...cam, exposureParam: 'exp', pixelFormatParam: 'fmt', triggerParam: 'trig', pixelFormat: 'BGR8' as const }
    expect(resolveCamera(c, { exp: 5e6, fmt: 'Mono12', trig: true }).sensor).toEqual({ ...sensor, exposureUs: 1_000_000, pixelFormat: 'Mono12', trigger: true })
    expect(resolveCamera(c, { fmt: 'other' }).sensor.pixelFormat).toBe('BGR8')
    expect([{ in: ' Snap ' }, { in: '' }, {}].map((p) => resolveCamera({ ...cam, triggerTagParam: 'in' }, p).sensor.line)).toEqual(['Snap', '', ''])
  })

  it('scales light by exposure and gain, and leaves the picture alone at the neutral settings', () => {
    expect(sensorCurve(sensor)).toBeNull()
    const linear = (v: number): number => ((v / 255 + 0.055) / 1.055) ** 2.4
    const twice = sensorCurve({ ...sensor, exposureUs: 20_000 })!
    expect(linear(twice[100]!) / linear(100)).toBeCloseTo(2, 1)
    expect(sensorCurve({ ...sensor, gainDb: 6.0206 })).toEqual(twice)
    expect(twice[255]).toBe(255)
  })

  it('mirrors whole pixels', () => {
    const picture = (): Uint8Array => Uint8Array.from([1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255, 4, 0, 0, 255, 5, 0, 0, 255, 6, 0, 0, 255])
    const red = (p: Uint8Array): number[] => [...p].filter((_, i) => i % 4 === 0)
    const x = picture()
    applySensor(x, 2, 3, { ...sensor, reverseX: true })
    expect(red(x)).toEqual([2, 1, 4, 3, 6, 5])
    const y = picture()
    applySensor(y, 2, 3, { ...sensor, reverseY: true })
    expect(red(y)).toEqual([5, 6, 3, 4, 1, 2])
  })

  it('computes pinhole focal length in pixels from vertical fov and height', () => {
    expect(focalPx({ fovDeg: 60, height: 480 })).toBeCloseTo(240 / Math.tan(Math.PI / 6), 6)
    expect(focalPx({ fovDeg: 90, height: 480 })).toBeCloseTo(240, 6)
  })

  it('is named by its part and its link', () => {
    expect(cameraId('part-7', 'lens')).toBe('part-7/lens')
  })
})
