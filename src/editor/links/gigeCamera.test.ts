import { describe, expect, it } from 'vitest'
import type { CameraFeedInfo } from '../../render/api'
import { GigeCameraSession, gigeName, gigeSettings, type GigeApi, type GigePicture } from './gigeCamera'

const sensor = { exposureUs: 20_000, gainDb: 3, blackLevel: 0, gamma: 1, reverseX: false, reverseY: false, pixelFormat: 'Mono8' as const, trigger: false }
const info = (over: Partial<CameraFeedInfo> = {}): CameraFeedInfo => ({
  id: 'p1/eye', partId: 'p1', link: 'eye', fovDeg: 60, width: 32, height: 16, fps: 15, near: 0.05, far: 50, depth: false, noise: 0, sensor, ...over,
})

function rig() {
  const cams = [info()]
  const sent: unknown[] = []
  let draw: () => Promise<GigePicture> = () => Promise.reject(new Error('not asked'))
  let misses = 0
  const shell = { openError: '', status: { error: '', client: null as string | null, streaming: false, frames: 0, problem: '' }, closed: 0 }
  const api: GigeApi = {
    adapters: async () => ({ adapters: [] }),
    open: async (o) => (sent.push(o), { error: shell.openError }),
    settings: async (o) => (sent.push(o), { error: '' }),
    status: async () => shell.status,
    close: async () => void shell.closed++,
    onPicture: (d) => ((draw = d), () => undefined),
  }
  const s = new GigeCameraSession(
    api,
    { list: () => cams, capture: async () => (misses-- > 0 ? null : { camera: cams[0]!, rgba: new Uint8Array(32 * 16 * 4).fill(9) }) },
    () => 'Kamera Tür 1 left side',
  )
  return { s, cams, sent, shell, draw: () => draw(), miss: (n: number) => (misses = n) }
}

describe('network camera session', () => {
  it('opens with the camera of the scene and sends a later change of its settings once', async () => {
    const { s, cams, sent, shell } = rig()
    await s.start('p1/eye', '10.0.0.1')
    expect(s.state()).toMatchObject({ phase: 'on', camera: 'p1/eye', adapter: '10.0.0.1' })
    expect(sent[0]).toMatchObject({ adapter: '10.0.0.1', name: 'Kamera Tur 1 le', camera: { width: 32, exposureUs: 20_000 } })
    await s.update()
    expect(sent).toHaveLength(1)
    cams[0] = info({ sensor: { ...sensor, exposureUs: 500 } })
    shell.status = { error: '', client: '10.0.0.2', streaming: true, frames: 7, problem: '' }
    await s.update()
    await s.update()
    expect(sent.slice(1)).toEqual([{ camera: gigeSettings(cams[0]) }])
    expect(s.state()).toMatchObject({ client: '10.0.0.2', streaming: true, frames: 7 })
  })

  it('hands over the picture without the exposure, which the shell applies', async () => {
    const { s, draw, miss } = rig()
    await s.start('p1/eye', '10.0.0.1')
    miss(1)
    const p = await draw()
    expect([p.width, p.height, p.depth, p.bytes.length, p.bytes[0]]).toEqual([32, 16, false, 2048, 9])
    miss(2)
    await expect(draw()).rejects.toThrow(/no longer in the scene/)
  })

  it('goes off when it is refused, when the shell closes it and when the camera is deleted', async () => {
    const refused = rig()
    refused.shell.openError = 'Refused'
    await refused.s.start('p1/eye', '10.0.0.1')
    expect(refused.s.state()).toMatchObject({ phase: 'off', error: 'Refused' })

    const closed = rig()
    await closed.s.start('p1/eye', '10.0.0.1')
    closed.shell.status.error = 'not connected'
    await closed.s.update()
    expect(closed.s.state()).toMatchObject({ phase: 'off', error: 'not connected' })

    const deleted = rig()
    await deleted.s.start('p1/eye', '10.0.0.1')
    deleted.cams.length = 0
    await deleted.s.update()
    expect([deleted.s.state().phase, deleted.shell.closed]).toEqual(['off', 1])
  })

  it('leaves exposure out of a depth camera and keeps names to 15 plain characters', () => {
    expect(gigeSettings(info({ depth: true }))).toMatchObject({ exposureUs: 10_000, gainDb: 0, depth: true })
    expect(gigeName('  カメラ  ')).toBe('')
  })
})
