import { describe, expect, it, vi } from 'vitest'
import type { PictureTicket } from '../api'
import type { Factory } from './factory'
import { Feeds } from './feeds'

function fakeFactory(params: Record<string, unknown>): Factory {
  // Identity link matrix: eye at (0, 2, 0), +Z straight down (0, -1, 0), +Y along (0, 0, -1).
  const world = [
    1, 0, 0, 0,
    0, 0, -1, 0,
    0, -1, 0, 0,
    0, 2, 0, 1,
  ]
  const machine = {
    template: {
      params,
      rig: {
        links: [{
          name: 'eye',
          camera: {
            fovDeg: 60, width: 640, height: 480, fps: 15, near: 0.05, far: 25,
            depthParam: 'depth', noise: 0.001, noiseParam: 'noise',
          },
        }],
      },
    },
    world: () => world,
  }
  return { machines: new Map([['cam1', machine]]) } as unknown as Factory
}

describe('Feeds', () => {
  it('routes colour cameras to read and depth cameras to readDepth with resolved specs', async () => {
    const read = vi.fn(async (_vp: Float32Array, w: number, h: number) => new Uint8Array(w * h * 4))
    const readDepth = vi.fn(async (_vp: Float32Array, _w: number, _h: number, _far: number, _noise: number, _seed: number) => new Uint16Array([800, 1200]))
    const forward = vi.fn(async (_vp: Float32Array, _w: number, _h: number, _to: PictureTicket, _depth?: { far: number; noise: number; seed: number }) => undefined)

    const params: Record<string, unknown> = { depth: false }
    const feeds = new Feeds(fakeFactory(params), read, readDepth, forward)
    feeds.sync(['cam1'])

    expect(feeds.list()).toEqual([{
      id: 'cam1/eye', partId: 'cam1', link: 'eye',
      fovDeg: 60, width: 640, height: 480, fps: 15, near: 0.05, far: 25, depth: false, noise: 0.001,
      sensor: { exposureUs: 10_000, gainDb: 0, blackLevel: 0, gamma: 1, reverseX: false, reverseY: false, pixelFormat: 'Mono8', trigger: false, line: '' },
    }])

    const colorFrame = await feeds.capture('cam1/eye')
    expect(colorFrame && 'rgba' in colorFrame).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    expect(readDepth).not.toHaveBeenCalled()

    // Pictures for the shell are not shared, since each has its own place in a stream.
    expect(await Promise.all([1, 2].map((n) => feeds.send('cam1/eye', { page: 'p', n })))).toEqual([true, true])
    expect(await feeds.send('cam2/eye', { page: 'p', n: 3 })).toBe(false)
    expect(forward.mock.calls.map((c) => c.slice(1))).toEqual([[640, 480, { page: 'p', n: 1 }, undefined], [640, 480, { page: 'p', n: 2 }, undefined]])
    expect(forward.mock.calls[0]![0]).toEqual(read.mock.calls[0]![0])

    params.depth = true
    params.noise = 0.002
    feeds.sync(['cam1'])
    expect(feeds.list()[0]).toMatchObject({ depth: true, noise: 0.002 })

    const depthFrame = await feeds.capture('cam1/eye')
    expect(depthFrame && 'mm' in depthFrame ? [...depthFrame.mm] : null).toEqual([800, 1200])
    expect(readDepth).toHaveBeenCalledTimes(1)
    const [vp, w, h, far, noise, seed] = readDepth.mock.calls[0]!
    expect(vp).toHaveLength(16)
    expect([w, h, far, noise]).toEqual([640, 480, 25, 0.002])
    expect(Number.isInteger(seed) && seed >= 0).toBe(true)
    await feeds.send('cam1/eye', { page: 'p', n: 4 })
    expect(forward.mock.lastCall![4]).toMatchObject({ far: 25, noise: 0.002 })
  })

  it('takes colour or distances on request, both at once, and says where the lens was', async () => {
    const read = vi.fn(async () => new Uint8Array(4))
    const readDepth = vi.fn(async () => new Uint16Array(1))
    const feeds = new Feeds(fakeFactory({ depth: false }), read, readDepth, async () => undefined)
    feeds.sync(['cam1'])
    const [colour, depth, again] = await Promise.all([feeds.capture('cam1/eye', false), feeds.capture('cam1/eye', true), feeds.capture('cam1/eye')])
    expect([colour && 'rgba' in colour, depth && 'mm' in depth, again]).toEqual([true, true, colour])
    expect([read.mock.calls.length, readDepth.mock.calls.length]).toEqual([1, 1])
    expect(feeds.lens('cam1/eye')).toEqual(colour!.lens)
    expect(feeds.lens('gone/eye')).toBeNull()
    expect(colour!.lens).toMatchObject({ width: 640, height: 480, eye: [0, 2, 0] })
    colour!.lens.forward.forEach((v, k) => expect(v).toBeCloseTo([0, -1, 0][k]!, 6))
    colour!.lens.right.forEach((v, k) => expect(v).toBeCloseTo([1, 0, 0][k]!, 6))
    colour!.lens.up.forEach((v, k) => expect(v).toBeCloseTo([0, 0, -1][k]!, 6))
  })

  it('gives each asker of one picture pixels of its own, also when the first moves them away at once', async () => {
    const readDepth = vi.fn(async () => new Uint16Array([800, 1200]))
    const feeds = new Feeds(fakeFactory({ depth: true }), async () => new Uint8Array(4), readDepth, async () => undefined)
    feeds.sync(['cam1'])
    const pixels = async (moved: boolean) => {
      const frame = await feeds.capture('cam1/eye')
      if (!frame || !('mm' in frame)) throw Error('no distances')
      if (moved) structuredClone(frame.mm, { transfer: [frame.mm.buffer] })
      return frame.mm
    }
    const [first, ...others] = await Promise.all([pixels(true), pixels(false), pixels(false)])
    expect(readDepth).toHaveBeenCalledTimes(1)
    expect(first).toHaveLength(0)
    expect(others.map((mm) => [...mm])).toEqual([[800, 1200], [800, 1200]])
  })
})
