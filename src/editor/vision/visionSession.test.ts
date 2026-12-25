import { beforeEach, describe, expect, it } from 'vitest'
import { registerPackage } from '../../core/parts/partRegistry'
import type { PartPackage } from '../../core/parts/partPackage'
import type { CameraSensor } from '../../core/parts/partCamera'
import type { PartInstance, SdkPart } from '../../core/types'
import type { CameraResult } from '../../core/vision/cameraResult'
import type { Lens } from '../../core/vision/lens'
import type { CameraFeedInfo, CameraFrame } from '../../render/api'
import type { Picture, PictureReader, ReadPicture } from './visionReader'
import { VisionSession, type Shown } from './visionSession'

// When pictures are taken, and what reaches the run. The view and the reader are stand-ins that answer when told to.

const lens: Lens = { width: 640, height: 480, focal: 415, eye: [0, 2, 0], right: [-1, 0, 0], up: [0, 0, 1], forward: [0, -1, 0] }
const cameraPackage = { id: 'test.camera', name: 'Camera', params: {}, geometry: { kind: 'rig', joints: [], links: [
  { name: 'eye', shape: { kind: 'frame' }, offset: [0, 2, 0], camera: { fovDeg: 60, width: 640, height: 480, fps: 10 } },
] } } as unknown as PartPackage
const camera = (id: string, params: SdkPart['params']): PartInstance => ({ id, type: 'part', packageId: 'test.camera', position: [0, 0, 0], rotationY: 0, params })
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

const neutral: CameraSensor = { exposureUs: 10_000, gainDb: 0, blackLevel: 0, gamma: 1, reverseX: false, reverseY: false, pixelFormat: 'Mono8', trigger: false, line: '' }

class Bench {
  parts: PartInstance[] = []
  depth = false
  sensor = neutral
  size = { width: 640, height: 480 }
  rgba = [0, 0, 0, 0]
  mm = [0]
  readonly captured: string[] = []
  readonly sent: [string, CameraResult][] = []
  readonly asks: { picture: Picture; done: (codes?: string[], x?: number) => Promise<void>; fail: () => Promise<void> }[] = []
  readonly session = new VisionSession({
    feeds: () => ({ list: () => this.feeds(), capture: (id, depth) => this.capture(id, depth) }),
    parts: () => this.parts,
    send: (id, result) => this.sent.push([id, result]),
  }, () => this.reader)

  private readonly reader: PictureReader = {
    read: (picture) => new Promise<ReadPicture>((done, fail) => this.asks.push({
      picture,
      done: (codes = [], x = 0) => {
        done({ ...picture, reading: { codes: codes.map((text, i) => ({ text, corners: [], modules: 21, x: x + i * 0.4, y: 0 })), ...(picture.mm ? { boxes: [] } : {}) } })
        return settle()
      },
      fail: () => {
        fail(Error('no reader'))
        return settle()
      },
    })),
    close() {},
  }

  private feeds(): CameraFeedInfo[] {
    return this.parts.map((p) => ({ id: `${p.id}/eye`, partId: p.id, link: 'eye', fovDeg: 60, ...this.size, fps: 10, near: 0.05, far: 50, depth: this.depth, noise: 0, sensor: this.sensor }))
  }

  private capture(id: string, depth?: boolean): Promise<CameraFrame> {
    this.captured.push(depth ? `${id} depth` : id)
    const info = this.feeds().find((f) => f.id === id)!
    return Promise.resolve(depth ? { camera: info, lens, mm: Uint16Array.from(this.mm) } : { camera: info, lens, rgba: Uint8Array.from(this.rgba) })
  }

  async at(time: number, run = 1) {
    this.session.frame(run, time)
    await settle()
  }
}

let bench: Bench
beforeEach(() => {
  registerPackage(cameraPackage)
  bench = new Bench()
})

describe('when a camera takes pictures', () => {
  it('takes none for a camera whose tags are blank', async () => {
    bench.parts = [camera('a', {}), camera('b', { labelTag: ' ' })]
    await bench.at(0)
    expect(bench.captured).toEqual([])
  })

  it('takes colour for labels, distances for boxes, and both for the label on a box', async () => {
    bench.parts = [camera('codes', { readTag: 'R' }), camera('boxes', { boxXTag: 'X' }), camera('both', { boxLabelTag: 'L' })]
    await bench.at(0)
    expect(bench.captured).toEqual(['codes/eye', 'boxes/eye depth', 'both/eye', 'both/eye depth'])
  })

  it('takes no colour with a depth camera', async () => {
    bench.depth = true
    bench.parts = [camera('a', { readTag: 'R', boxTag: 'B' })]
    await bench.at(0)
    expect(bench.captured).toEqual(['a/eye depth'])
  })

  it('reads what the sensor makes of the light', async () => {
    bench.parts = [camera('a', { boxLabelTag: 'L' })]
    bench.size = { width: 2, height: 1 }
    bench.rgba = [10, 20, 30, 255, 200, 200, 200, 255]
    bench.mm = [800, 1200]
    await bench.at(0)
    expect(bench.asks[0]!.picture).toEqual({ lens, surface: 0.8, rgba: Uint8Array.from(bench.rgba), mm: Uint16Array.from([800, 1200]) })
    await bench.asks[0]!.done()
    bench.sensor = { ...neutral, exposureUs: 1_000_000, reverseX: true }
    await bench.at(1)
    const { rgba, mm, lens: seen } = bench.asks[1]!.picture
    expect([...rgba!.slice(0, 4)]).toEqual([255, 255, 255, 255])
    expect(rgba![4]).toBeGreaterThan(80)
    expect([...mm!]).toEqual([1200, 800])
    expect([seen.right[0], seen.up]).toEqual([1, lens.up])
  })

  it('keeps to the frame rate in simulated time, with one picture in flight', async () => {
    bench.parts = [camera('a', { readTag: 'R' })]
    const at: number[] = []
    for (let k = 0; k < 60; k++) {
      const before = bench.captured.length
      await bench.at(k / 60)
      if (bench.captured.length > before) at.push(k)
      await bench.asks.at(-1)!.done()
    }
    expect(at).toHaveLength(10)
    // a reader that is slow to answer gets no second picture, and no burst of late ones after
    await bench.at(1)
    const waiting = bench.captured.length
    for (const t of [1.2, 1.4, 1.6]) await bench.at(t)
    expect(bench.captured).toHaveLength(waiting)
    await bench.asks.at(-1)!.done()
    for (const t of [1.61, 1.62, 1.63]) {
      await bench.at(t)
      await bench.asks.at(-1)!.done()
    }
    expect(bench.captured).toHaveLength(waiting + 1)
  })
})

describe('what reaches the run', () => {
  it('sends each label once with the time of its picture', async () => {
    bench.parts = [camera('a', { readTag: 'R' })]
    for (const [t, x] of [[1, 0], [1.1, 0.05], [1.2, 0.1]] as const) {
      await bench.at(t)
      await bench.asks.at(-1)!.done(['A', 'A'], x)
    }
    expect(bench.sent).toEqual([['a', { taken: 1, reads: ['A', 'A'] }], ['a', { taken: 1.1 }], ['a', { taken: 1.2 }]])
  })

  it('drops a reading of a run that has ended or gone back in time, and starts its labels over', async () => {
    bench.parts = [camera('a', { readTag: 'R' })]
    await bench.at(5)
    await bench.at(0, 2)
    await bench.asks[0]!.done(['OLD'])
    expect(bench.sent).toEqual([])
    await bench.asks[1]!.done(['A'])
    await bench.at(3, 2)
    await bench.at(1, 2)
    await bench.asks.at(-1)!.done(['A'])
    expect(bench.sent).toEqual([['a', { taken: 0, reads: ['A'] }], ['a', { taken: 1, reads: ['A'] }]])
  })

  it('takes the next picture after one that could not be read', async () => {
    bench.parts = [camera('a', { readTag: 'R' })]
    await bench.at(0)
    await bench.asks[0]!.fail()
    await bench.at(0.2)
    await bench.asks[1]!.done(['A'])
    expect(bench.sent).toEqual([['a', { taken: 0.2, reads: ['A'] }]])
  })
})

describe('the camera window', () => {
  it('shows a camera that no program reads, and sends nothing for it', async () => {
    bench.parts = [camera('a', {})]
    const shown: Shown[] = []
    const stop = bench.session.watch('a', (s) => shown.push(s))
    bench.session.look('a')
    await settle()
    await bench.asks[0]!.done(['A'])
    expect(shown).toHaveLength(1)
    // during a run it keeps to the frame rate
    for (const t of [0.5, 0.51, 0.52]) {
      await bench.at(t)
      await bench.asks.at(-1)!.done()
    }
    expect(shown).toHaveLength(2)
    expect(bench.sent).toEqual([])
    stop()
    await bench.at(2)
    expect(bench.captured).toHaveLength(4) // colour and depth, twice
  })

  it('shows labels and boxes to every viewer, and still sends only what the tags need', async () => {
    bench.parts = [camera('a', { readTag: 'R' })]
    const shown: Shown[] = []
    bench.session.watch('a', (s) => shown.push(s))
    const stop = bench.session.watch('a', (s) => shown.push(s))
    for (const [t, x] of [[0, 0], [0.5, 0.2]] as const) {
      await bench.at(t)
      await bench.asks.at(-1)!.done(['A'], x)
    }
    expect(bench.captured.slice(0, 2)).toEqual(['a/eye', 'a/eye depth'])
    expect(bench.sent).toEqual([['a', { taken: 0, reads: ['A'] }], ['a', { taken: 0.5 }]])
    expect(shown).toHaveLength(4)
    expect(shown[3]).toMatchObject({ time: 0.5, surface: 0.8, run: { reads: 1, last: 'A', motion: { x: 0.4, y: 0 } } })
    stop()
    await bench.at(1)
    await bench.asks.at(-1)!.done()
    expect(shown).toHaveLength(5)
  })

  it('says why there is no picture', async () => {
    bench.parts = [camera('a', {})]
    const shown: Shown[] = []
    bench.session.watch('a', (s) => shown.push(s))
    bench.session.look('a')
    await settle()
    await bench.asks[0]!.fail()
    expect(shown).toEqual([{ error: 'no reader' }])
  })
})
