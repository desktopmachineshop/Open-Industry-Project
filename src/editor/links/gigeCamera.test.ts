import { describe, expect, it } from 'vitest'
import type { CameraFeedInfo } from '../../render/api'
import { GigeCameraSession, gigeName, gigeSettings, type GigeApi, type GigePicture } from './gigeCamera'

const sensor = { exposureUs: 20_000, gainDb: 3, blackLevel: 0, gamma: 1, reverseX: false, reverseY: false, pixelFormat: 'Mono8' as const, trigger: false }
const info = (over: Partial<CameraFeedInfo> = {}): CameraFeedInfo => ({
  id: 'p1/eye', partId: 'p1', link: 'eye', fovDeg: 60, width: 32, height: 16, fps: 15, near: 0.05, far: 50, depth: false, noise: 0, sensor, ...over,
})
const second = info({ id: 'p2/eye', partId: 'p2', width: 64 })
const options = { adapter: '10.0.0.1', separate: false, first: '' }
const both = ['p1/eye', 'p2/eye']

type Shell = Awaited<ReturnType<GigeApi['status']>>
const status = (key: number, over = {}) => ({ key, address: '10.0.0.1', client: null, streaming: false, frames: 0, problem: '', fps: null, target: null, ...over })

function rig() {
  const cams = [info(), second]
  const sent: { cameras: unknown[] }[] = []
  let draw: (key: number) => Promise<GigePicture> = () => Promise.reject(new Error('not asked'))
  let misses = 0
  const clock = { ms: 0 }
  const slow: string[][] = []
  const shell = { openError: '', status: { error: '', cameras: [status(0), status(1)] } as Shell, closed: 0 }
  const api: GigeApi = {
    adapters: async () => ({ adapters: [] }),
    open: async (o) => (sent.push(o), { error: shell.openError }),
    settings: async (o) => (sent.push(o), { error: '' }),
    status: async () => shell.status,
    close: async () => void shell.closed++,
    onPicture: (d) => ((draw = d), () => undefined),
  }
  const capture = async (id: string) => {
    const camera = cams.find((c) => c.id === id)
    return misses-- > 0 || !camera ? null : { camera, rgba: new Uint8Array(camera.width * 16 * 4).fill(9) }
  }
  const s = new GigeCameraSession(api, { list: () => cams, capture }, (id) => (id === 'p1' ? 'Kamera Tür 1 left side' : 'Two'), (c) => slow.push(c.map((x) => x.id)), () => clock.ms)
  return { s, cams, sent, shell, clock, slow, draw: (key: number) => draw(key), miss: (n: number) => (misses = n) }
}

describe('network camera session', () => {
  it('opens with cameras of the scene and sends a later change of their settings once', async () => {
    const { s, cams, sent, shell } = rig()
    await s.start(both, options)
    expect(s.state()).toMatchObject({ phase: 'on', options, cameras: [{ id: 'p1/eye' }, { id: 'p2/eye', name: 'Two' }] })
    expect(sent[0]).toMatchObject({ ...options, cameras: [{ key: 0, name: 'Kamera Tur 1 le', camera: { width: 32, exposureUs: 20_000 } }, { key: 1, camera: { width: 64 } }] })
    await s.update()
    expect(sent).toHaveLength(1)
    cams[1] = { ...second, sensor: { ...sensor, exposureUs: 500 } }
    shell.status.cameras![1] = status(1, { client: '10.0.0.2', streaming: true, frames: 7 })
    await s.update()
    await s.update()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.cameras[1]).toMatchObject({ key: 1, camera: gigeSettings(cams[1]!) })
    expect(s.state().cameras[1]).toMatchObject({ client: '10.0.0.2', streaming: true, frames: 7 })
  })

  it('hands over the picture of the camera asked for, without the exposure, which the shell applies', async () => {
    const { s, draw, miss } = rig()
    await s.start(both, options)
    miss(1)
    const p = await draw(1)
    expect([p.width, p.height, p.depth, p.bytes.length, p.bytes[0]]).toEqual([64, 16, false, 4096, 9])
    expect((await draw(0)).width).toBe(32)
    miss(2)
    await expect(draw(0)).rejects.toThrow(/no longer in the scene/)
  })

  it('goes off when it is refused, when the shell closes it and when all its cameras are deleted', async () => {
    const refused = rig()
    refused.shell.openError = 'Refused'
    await refused.s.start(both, options)
    expect(refused.s.state()).toMatchObject({ phase: 'off', error: 'Refused' })

    const closed = rig()
    await closed.s.start(both, options)
    closed.shell.status.error = 'not connected'
    await closed.s.update()
    expect(closed.s.state()).toMatchObject({ phase: 'off', error: 'not connected' })

    const deleted = rig()
    await deleted.s.start(both, options)
    deleted.cams.shift()
    await deleted.s.update()
    // The other one goes on, under the number that it had, and still takes changes.
    expect(deleted.s.state().phase).toBe('on')
    deleted.cams[0] = { ...second, fps: 5 }
    await deleted.s.update()
    expect(deleted.sent.at(-1)!.cameras).toMatchObject([{ key: 0, camera: { fps: 15 } }, { key: 1, camera: { fps: 5 } }])
    expect((await deleted.draw(1)).width).toBe(64)
    deleted.cams.length = 0
    await deleted.s.update()
    expect([deleted.s.state().phase, deleted.shell.closed]).toEqual(['off', 1])
  })

  it('warns once when a camera stays below its target, and again only after it had recovered', async () => {
    const { s, shell, clock, slow } = rig()
    await s.start(both, options)
    const at = async (ms: number, fps: number | null) => {
      clock.ms = ms
      shell.status = { error: '', cameras: [status(0, { streaming: true, fps, target: 30 }), status(1, { streaming: true, fps: 28, target: 30 })] }
      await s.update()
      return s.state().cameras.map((c) => c.slow)
    }
    expect(await at(0, null)).toEqual([false, false])
    expect(await at(1000, 20)).toEqual([false, false])
    expect(await at(5000, 20)).toEqual([false, false])
    expect(await at(6000, 20)).toEqual([true, false])
    expect(await at(9000, 20)).toEqual([true, false])
    expect(slow).toEqual([['p1/eye']])
    expect(await at(10_000, 30)).toEqual([false, false])
    expect(await at(11_000, 20)).toEqual([false, false])
    expect(await at(16_000, 20)).toEqual([true, false])
    expect(slow).toHaveLength(2)
  })

  it('leaves exposure out of a depth camera and keeps names to 15 plain characters', () => {
    expect(gigeSettings(info({ depth: true }))).toMatchObject({ exposureUs: 10_000, gainDb: 0, depth: true })
    expect(gigeName('  カメラ  ')).toBe('')
  })
})
