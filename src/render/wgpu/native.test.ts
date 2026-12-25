import { afterEach, expect, it, vi } from 'vitest'
import { PoseStream } from '../../core/cargoChanges'
import { fromTRS } from '../../core/geometry/affine'
import { Beams } from '../scene/beams'
import { BodyPoses, MachineLink } from '../scene/bodyPoses'
import { cargoFrame, testFactory } from '../scene/fixture'
import { CUBE } from '../scene/mesh'
import type { Target } from '../scene/piece'
import { finish } from '../scene/surface'
import { rowOf } from '../scene/table'
import { NativeViewer } from './native'
import { cancelPreparation, moduleFor, nativeViewport, viewportDevice } from './load'

const canvas = { width: 900, height: 600 } as HTMLCanvasElement
const opening = new Uint8Array([79, 73, 82, 50])
const camera = new Float32Array(16)
const reply = (tail: number[] = []) => new Response(new Float64Array([31, 512, 1024, 1, 2, 16, ...tail]))

async function start() {
  const requests: { path: string; words: Uint32Array }[] = []
  const fetch = vi.fn(async (path: string, options: { body: Uint8Array | Blob }) => {
    const bytes = options.body instanceof Blob ? await options.body.arrayBuffer() : options.body.buffer
    requests.push({ path, words: new Uint32Array(bytes) })
    return reply()
  })
  vi.stubGlobal('window', { __oipNative: { token: 'test' } })
  vi.stubGlobal('devicePixelRatio', 1.5)
  vi.stubGlobal('innerWidth', 800)
  vi.stubGlobal('innerHeight', 500)
  vi.stubGlobal('fetch', fetch)
  const viewer = await NativeViewer.create(canvas, opening, undefined, undefined, 2048, true, false)
  return { viewer, requests, fetch }
}

/** Answers what the page asks within a call, and records the number and the words of each query. */
function answers(reply: (id: number, words: Uint32Array) => ArrayBuffer | string) {
  const read = vi.fn(reply)
  window.__oipNative!.query = (id, buffer, offset, length) =>
    read(id, new Uint32Array(buffer.slice(offset, offset + length)))
  return read
}
const nothing = () => new ArrayBuffer(0)

afterEach(() => {
  cancelPreparation()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('loads the native driver without probing browser graphics or fetching a Wasm renderer', async () => {
  expect(nativeViewport()).toBe(false)
  vi.stubGlobal('window', { __oipNative: { token: 'test' } })
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(await viewportDevice()).toEqual({ gpu: false, xr: false })
  expect(await moduleFor('Native')).toBe(NativeViewer)
  expect(fetch).not.toHaveBeenCalled()
})

it('batches sparse columns and padded texture bytes before one native draw and retains a still view', async () => {
  const { viewer, requests } = await start()
  expect([...requests[0]!.words]).toEqual([1, 900, 600, 2048, 1, 0, 4, 0x3252494f])
  const rect = { left: 10, top: 20, width: 600, height: 400 }
  viewer.resize(900, 600, rect)
  viewer.texture_layer(256, 0, new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 4))
  const rows = new Uint32Array([8, 9, 10])
  viewer.link_poses(rows.subarray(1, 2), new Float64Array([1.5]), new Float64Array())
  expect(requests).toHaveLength(1)
  expect(viewer.draw(camera, true, true)).toBe(true)
  expect(viewer.busy).toBe(true)
  rows.fill(0)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect(viewer.busy).toBe(false)
  expect([...requests[1]!.words]).toEqual([
    6, 256, 0, 3, 0x030201,
    20, 4, 9, 8, 0, 0x3ff80000, 0,
    22, 15, 30, 900, 600, 900, 600, 1200, 750, 0,
    23, 64, ...camera, 1,
  ])
  viewer.resize(900, 600, rect)
  expect(viewer.draw(camera, true, true)).toBe(false)
  expect(requests).toHaveLength(2)
  viewer.resize(900, 600, { ...rect, left: 15 })
  expect(viewer.draw(camera, true, true)).toBe(true)
  expect(requests[2]!.words[1]).toBe(23)
  expect(viewer.draw_calls()).toBe(31)
  expect(viewer.buffer_bytes()).toBe(512)
  expect(viewer.texture_bytes()).toBe(1024)
})

it('sends the press on a splitter at once, and then only the last place before each draw', async () => {
  const { viewer, requests } = await start()
  const rect = { left: 10, top: 20, width: 600, height: 400 }
  const draw = async () => {
    const count = requests.length
    viewer.draw(camera, true, true)
    await new Promise<void>(show => viewer.afterPresent(show))
    return requests.slice(count).map(r => [...r.words.subarray(0, -19)])
  }
  viewer.resize(900, 600, rect)
  await draw()
  viewer.resize(900, 600, rect, true)
  expect(await draw()).toEqual([[22, 15, 30, 900, 600, 900, 600, 1200, 750, 1]])
  for (const width of [560, 540, 500]) viewer.resize(width * 1.5, 600, { ...rect, width }, true)
  expect(await draw()).toEqual([[22, 15, 30, 750, 600, 750, 600, 1200, 750, 1]])
  viewer.resize(750, 600, { ...rect, width: 500 }, true)
  expect(await draw()).toEqual([])
  viewer.resize(750, 600, { ...rect, width: 500 })
  expect(await draw()).toEqual([[22, 15, 30, 750, 600, 750, 600, 1200, 750, 0]])
})

it('asks for the scene under the docks before the page paints another layout, unless it is there', async () => {
  const { viewer } = await start()
  const asked = answers(nothing)
  let now = 5000
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  viewer.resize(900, 600, { left: 10, top: 20, width: 600, height: 400 })
  viewer.spread()
  expect(asked).not.toHaveBeenCalled()
  now += 450
  viewer.spread()
  viewer.spread()
  expect(asked.mock.calls.map(([, words]) => [...words])).toEqual([[46]])
  now += 450
  viewer.spread()
  expect(asked).toHaveBeenCalledTimes(2)
})

it('sends the follow anchor with every draw while following, and once to stop', async () => {
  const { viewer, requests } = await start()
  const draw = async () => {
    const count = requests.length
    viewer.draw(camera, true, true)
    await new Promise<void>(show => viewer.afterPresent(show))
    return requests.slice(count).map(r => [...r.words.subarray(0, -19)])
  }
  viewer.resize(900, 600, { left: 0, top: 0, width: 600, height: 400 })
  await draw()
  viewer.anchor(new Uint32Array(0), 0)
  expect(await draw()).toEqual([])
  const rows = new Uint32Array([4])
  viewer.anchor(rows, 2)
  rows[0] = 9
  expect(await draw()).toEqual([[48, 2, 4, 4]])
  // the camera moved with the followed box: the anchor goes with it
  camera[12] = 1
  viewer.anchor(new Uint32Array([4]), 2)
  expect(await draw()).toEqual([[48, 2, 4, 4]])
  viewer.anchor(new Uint32Array(0), 0)
  expect(await draw()).toEqual([[48, 0, 0]])
  camera[12] = 2
  expect(await draw()).toEqual([[]])
  camera[12] = 0
})

it('sends the film rows with every live draw, since the host forgets them with each scene edit', async () => {
  const { viewer, requests } = await start()
  const frame = cargoFrame(2)
  new PoseStream().publish(frame, undefined, {}, undefined, 1, {}, undefined, 1)
  const film = async (bodies: boolean, rows: Uint32Array) => {
    const count = requests.length
    viewer.follow(frame, bodies)
    viewer.films(rows)
    camera[12]!++
    viewer.draw(camera, true, true)
    await new Promise<void>(show => viewer.afterPresent(show))
    const words = [...requests[count]!.words]
    return words.slice(0, -19).join().includes('51,8,6,1')
  }
  expect(await film(true, Uint32Array.of(6, 1))).toBe(true)
  expect(await film(true, Uint32Array.of(6, 1))).toBe(true)
  // Without live bodies the film stays where the editor drew it.
  expect(await film(false, Uint32Array.of(6, 1))).toBe(false)
  expect(await film(true, new Uint32Array(0))).toBe(false)
  camera[12] = 0
})

const f32Bits = (v: number) => new Uint32Array(Float32Array.of(v).buffer)[0]!

it('sends the gizmo anchor while tracking live rows, retains when still, and clears once', async () => {
  const { viewer, requests } = await start()
  const draw = async () => {
    const count = requests.length
    viewer.draw(camera, true, true)
    await new Promise<void>(show => viewer.afterPresent(show))
    return requests.slice(count).map(r => [...r.words.subarray(0, -19)])
  }
  viewer.resize(900, 600, { left: 0, top: 0, width: 600, height: 400 })
  await draw()
  viewer.gizmo(0, 0, [0, 0, 0], new Uint32Array(0), 0)
  expect(await draw()).toEqual([])
  const rows = new Uint32Array([4])
  viewer.gizmo(9, 27, [1.5, 2, -0.25], rows, 2)
  rows[0] = 9
  const expected = [49, 9, 27, f32Bits(1.5), f32Bits(2), f32Bits(-0.25), 2, 4, 4]
  expect(await draw()).toEqual([expected])
  // Unchanged gizmo and camera retain the frame; a camera move resends the active gizmo anchor.
  viewer.gizmo(9, 27, [1.5, 2, -0.25], new Uint32Array([4]), 2)
  expect(await draw()).toEqual([])
  camera[12] = 1
  expect(await draw()).toEqual([expected])
  // Clearing sends one empty anchor and stops on later draws.
  viewer.gizmo(0, 0, [0, 0, 0], new Uint32Array(0), 0)
  expect(await draw()).toEqual([[49, 0, 0, 0, 0, 0, 0, 0]])
  camera[12] = 2
  expect(await draw()).toEqual([[]])
  camera[12] = 0
})

it('batches white and roughness textures without serializing constant channels', async () => {
  const { viewer, requests } = await start()
  viewer.texture_white(512, 0)
  viewer.texture_roughness(512, 1, new Uint16Array([0x0102, 0x0304, 0x0506]))
  viewer.draw(camera, true, true)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect([...requests[1]!.words.slice(0, 10)]).toEqual([42, 512, 0, 43, 512, 1, 6, 0x03040102, 0x0506, 23])
})

it('sends large geometry as a binary blob and keeps camera requests small', async () => {
  const { viewer, requests, fetch } = await start()
  const mesh = new Uint8Array(100_000).fill(7)
  viewer.geometry(mesh, true)
  viewer.draw(camera, true, true)
  mesh.fill(0)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect(fetch.mock.calls[1]![1].body).toBeInstanceOf(Blob)
  expect([...requests[1]!.words.subarray(0, 3)]).toEqual([2, mesh.length, 0x07070707])
  viewer.draw(camera, true, false)
  const body = fetch.mock.calls[2]![1].body
  expect(body).toBeInstanceOf(Uint8Array)
  expect(body).toHaveLength(76)
})

it('preserves subarray offsets and padding across multiple large native upload blocks', async () => {
  const { viewer, requests } = await start()
  const mesh = new Uint8Array(100_002).fill(7).subarray(1, 100_001)
  const tile = new Uint16Array(40_002).fill(0x1234).subarray(1, 40_001)
  viewer.geometry(mesh, true, Uint32Array.of(4, 5))
  viewer.texture_layer(256, 4, Uint8Array.of(1, 2, 3))
  viewer.texture_roughness(256, 5, tile)
  viewer.draw(camera, true, false)
  mesh.fill(0)
  tile.fill(0)
  await new Promise<void>(show => viewer.afterPresent(show))
  const { words } = requests[1]!
  expect([...words.slice(0, 3)]).toEqual([2, 100_000, 0x07070707])
  expect([...words.slice(25_001, 25_016)]).toEqual([
    0x07070707, 1, 8, 4, 5, 6, 256, 4, 3, 0x030201, 43, 256, 5, 80_000, 0x12341234,
  ])
  expect([...words.slice(-20)]).toEqual([0x12341234, 23, 64, ...camera, 1])
})

it('binds cargo slots and forwards the latest publication with all sparse rows since the previous draw', async () => {
  const { viewer, requests } = await start()
  const { table, factory, dispose } = testFactory()
  const stream = new PoseStream()
  const base = cargoFrame(8)
  stream.publish(base, undefined, {}, undefined, 30)
  factory.apply(base)
  table.flush(viewer)
  viewer.draw(camera, true, true)
  await new Promise<void>(show => viewer.afterPresent(show))
  const a = { ...base, positions: base.positions.slice(), quats: base.quats.slice() }
  a.positions[6] = 2
  a.quats[9] = 1
  a.quats[11] = 0
  stream.publish(a, Uint32Array.of(2), {}, undefined, 31)
  factory.apply(a)
  const b = { ...a, positions: a.positions.slice() }
  b.positions[12] = 4
  stream.publish(b, Uint32Array.of(4), {}, undefined, 32)
  factory.apply(b)
  table.flush(viewer)
  viewer.draw(camera, true, true)
  await new Promise<void>(show => viewer.afterPresent(show))
  dispose()
  const words = requests[2]!.words
  expect([...words.slice(0, 4)]).toEqual([28, 32, 19, 0])
  expect([...words.slice(-26)]).toEqual([27, 32, 8, 2, 4, 6, 8, 23, 64, ...camera, 1])
  expect(window.__oipNative).toMatchObject({ forwarded: 1, bytesSaved: 44 })
})

it('hands off a new live stream between ticks only for a settled view', async () => {
  const { viewer } = await start()
  const stream = new PoseStream()
  const layout = {}
  const { table, dispose } = testFactory()
  const publish = (id: number, group: number) => {
    const frame = cargoFrame(2)
    stream.publish(frame, undefined, {}, undefined, id, layout, undefined, group)
    return frame
  }
  try {
    const first = publish(1, 1)
    expect(viewer.needsHandoff(first, camera)).toBe(false)
    viewer.beginMotion(first, table)
    viewer.follow(first, true)
    viewer.draw(camera, true, true)
    expect(viewer.needsHandoff(publish(2, 2), camera)).toBe(false)
    await new Promise<void>(show => viewer.afterPresent(show))
    expect(viewer.needsHandoff(publish(3, 1), camera)).toBe(false)
    const next = publish(4, 4)
    expect(viewer.needsHandoff(next, camera)).toBe(true)
    expect(viewer.needsHandoff(next, camera.slice().fill(1))).toBe(false)
    stream.releasePublication()
    expect(viewer.needsHandoff(next, camera)).toBe(false)
  } finally { dispose() }
})

it('leaves native-only motion queued and merges all skipped deltas before the next camera draw', async () => {
  const { viewer, requests } = await start()
  const { table, factory, dispose } = testFactory()
  const stream = new PoseStream()
  const layout = {}
  const base = cargoFrame(10)
  let frame = base
  const submit = async (id: number, row: number, force = false) => {
    const previous = frame
    frame = { ...previous, simTime: id / 60, positions: previous.positions.slice() }
    frame.positions[row * 3] = id
    if (id === 5) {
      frame.quats = previous.quats.slice()
      frame.quats[row * 4 + 2] = 1
      frame.quats[row * 4 + 3] = 0
    }
    if (id === 11) frame.conveyorSpeeds = { belt: -1 }
    if (id === 12) frame.conveyorSpeeds = { belt: 0 }
    stream.publish(frame, Uint32Array.of(row), {}, undefined, id, layout)
    factory.apply(frame)
    const defer = viewer.beginMotion(frame, table)
    const next = camera.slice()
    if (force) next[12] = 1
    if (!defer || !viewer.canRetain(next)) {
      viewer.set_motion_time(frame.simTime)
      table.flush(viewer)
    }
    viewer.follow(frame, table.bodies.boundTo(frame), table.links.boundLinks, table)
    const sent = viewer.draw(next, true, true)
    await new Promise<void>(show => viewer.afterPresent(show))
    return sent
  }
  try {
    for (let id = 1; id <= 3; id++) await submit(id, 0)
    const before = requests.length
    expect(await submit(4, 0)).toBe(false)
    expect(await submit(5, 2)).toBe(false)
    expect(await submit(6, 3)).toBe(false)
    expect(requests).toHaveLength(before)
    expect(await submit(7, 4, true)).toBe(true)
    const words = requests.at(-1)!.words
    expect([...words.slice(0, 2)]).toEqual([28, 7])
    expect([...words.slice(4, -19)]).toEqual([27, 7, 16, 0, 2, 3, 4, 12, 16, 34, 7, 10])
    const bank = table.rollers.allocate()
    table.rollers.drive(bank, 0.5)
    expect(await submit(8, 5)).toBe(true)
    expect(requests.at(-1)!.words[2]).toBe(33)
    expect(await submit(9, 6)).toBe(false)
    table.rollers.drive(bank, -0.5)
    expect(await submit(10, 7)).toBe(true)
    expect(requests.at(-1)!.words[2]).toBe(33)
    expect(await submit(11, 8, true)).toBe(true)
    expect([...requests.at(-1)!.words.slice(-22, -19)]).toEqual([34, 11, 0x8000000a])
    expect(await submit(12, 9)).toBe(true)
    expect([...requests.at(-1)!.words.slice(-22, -19)]).toEqual([34, 12, 10])
  } finally { dispose() }
})

it('sends regular pose columns if a binding addresses the bodies in a different order', async () => {
  const { viewer, requests } = await start()
  const frame = cargoFrame(2)
  new PoseStream().publish(frame, undefined, {}, undefined, 10)
  const poses = new BodyPoses()
  poses.stage([{ id: 2, slots: [] }, { id: 1, slots: [] }], frame, undefined, false)
  poses.flush(viewer, () => 0)
  viewer.draw(camera, true, true)
  const words = requests[1]!.words
  expect([...words.slice(0, 10)]).toEqual([19, 0, 8, 0, 0, 0, 0, 21, 0, 24])
  expect(window.__oipNative?.forwarded).toBe(0)
})

it('retries an expired publication with its exact sparse poses and intervening edits', async () => {
  const { viewer, requests, fetch } = await start()
  const stream = new PoseStream()
  const frame = cargoFrame(8)
  frame.positions[6] = 1
  stream.publish(frame, undefined, {}, undefined, 44)
  viewer.highlight(Uint32Array.of(7, 0))
  expect(viewer.body_publication(Uint32Array.of(2), frame, true)).toBe(true)
  expect(viewer.body_publication(Uint32Array.of(3), frame, true)).toBe(false)
  viewer.set_motion_time(1)
  fetch.mockResolvedValueOnce(new Response('Stale native publication', { status: 409 }))
  viewer.draw(camera, true, true)
  stream.publish(cargoFrame(8), undefined, {}, undefined, 45)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect([...requests[1]!.words]).toEqual([
    29, 44, 14, 8, 7, 0, 21, 4, 2, 12, 0x3f800000, 0, 0, 16, 0, 0, 0, 0x3f800000,
    12, 0x3f800000, 23, 64, ...camera, 1,
  ])
  expect(window.__oipNative).toMatchObject({ forwarded: 0, bytesSaved: 0 })
})

it('restores a rejected draw before a synchronous pick and retries a stale pick once', async () => {
  const { viewer, fetch } = await start()
  const stream = new PoseStream()
  const first = cargoFrame(1), second = cargoFrame(1)
  stream.publish(first, undefined, {}, undefined, 50)
  expect(viewer.body_publication(new Uint32Array(), first, false)).toBe(true)
  fetch.mockResolvedValueOnce(new Response('Stale native publication', { status: 409 }))
  viewer.draw(camera, true, true)
  stream.publish(second, undefined, {}, undefined, 51)
  expect(viewer.body_publication(new Uint32Array(), second, false)).toBe(true)
  const stats = new Float64Array([99, 1, 1, 1, 1, 1])
  const replies = ['Pending native retry', stats.buffer, 'Stale native publication', nothing()]
  const read = answers(() => replies.shift()!)
  expect(viewer.ray(0, 1, 0, 0, -1, 0, 10)).toHaveLength(0)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect(read.mock.calls.map(([, words]) => [...words.slice(0, 3)])).toEqual([[28, 51, 27], [29, 50, 21], [28, 51, 27], [29, 51, 21]])
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(viewer.draw_calls()).toBe(99)
  expect(window.__oipNative?.forwarded).toBe(0)
})

it('binds scaled mobile beam arrays once and hands them back when the link layout changes', async () => {
  const { viewer, requests } = await start()
  const { table, dispose } = testFactory()
  const stream = new PoseStream()
  const links = { arm: [9, 2] as const }
  const sources = [['arm', 'eye#1'], ['arm', 'eye#0']] as const
  const frame = cargoFrame(0)
  frame.basePoses = { arm: { pos: [3, 1, 0], yaw: 0 } }
  let matrix = fromTRS([3, 1, 0], undefined, [2, 2, 2])
  const beams = new Beams(table, {
    kind: 'rig', joints: [], links: [
      { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
      { name: 'eye', shape: { kind: 'frame' }, offset: [0, 0, 0], array: { copies: 2, step: [0.25, 0, 0] },
        beam: { axis: [0, 0, -1], range: 4, tint: 'hit' } },
    ],
  }, {}, () => matrix, 2)
  const submit = async (id: number, layout: typeof links | Record<string, never>) => {
    stream.publish(frame, undefined, {}, undefined, id, layout, sources)
    beams.probe(frame, 'arm')
    viewer.follow(frame, false, table.links.boundLinks, table)
    viewer.draw(camera, true, false)
    await new Promise<void>(show => viewer.afterPresent(show))
    return requests.at(-1)!.words.slice(0, -19)
  }
  const bindings = (commands: Uint32Array) => {
    const op = commands.indexOf(35)
    expect(op).toBeGreaterThanOrEqual(0)
    const bytes = commands[op + 1]!
    expect(bytes).toBe(2 * 18 * Float64Array.BYTES_PER_ELEMENT)
    return new Float64Array(commands.slice(op + 2, op + 2 + bytes / 4).buffer)
  }
  try {
    table.opening()
    const rows = bindings(await submit(1, links))
    const [a, b] = [...table.beams.keys()].map(rowOf)
    expect([...rows.slice(0, 11)]).toEqual([a, 1, 10, 4, 0.006, 0, 0, 0, 0, 0, -1])
    expect([...rows.slice(18, 29)]).toEqual([b, 0, 10, 4, 0.006, 0.5, 0, 0, 0, 0, -1])
    expect([rows[17], rows[35]]).toEqual([1, 1])
    matrix = fromTRS([4, 1, 0], undefined, [2, 2, 2])
    expect([...(await submit(2, links))]).toEqual([30, 2, 0])
    expect([...(await submit(3, {}))]).toEqual([35, 0])
    expect(viewer.beginMotion(frame, table)).toBe(false)
    frame.basePoses = undefined
    const fixed = bindings(await submit(4, {}))
    expect([...fixed.slice(18, 26)]).toEqual([b, 0, -1, 4, 0.006, 4.5, 1, 0])
    beams.show(false)
    expect([...(await submit(5, links))]).toEqual([35, 0])
  } finally {
    beams.dispose()
    dispose()
  }
})

it('maps rig rows once, mixes editor links with solver links and retries both columns in order', async () => {
  const { viewer, requests, fetch } = await start()
  const stream = new PoseStream()
  const frame = cargoFrame(2)
  const links = { robot: [3, 1] as const }
  const bound = ['robot', 'decor'].map((id, row) => {
    const link = new MachineLink({ part: { id }, linkPoses: new Float64Array(7),
      template: { scale: 0.5 }, world: () => [] }, 0, id)
    link.row = row
    return link
  })
  stream.publish(frame, undefined, {}, undefined, 70, links)
  viewer.follow(frame, true, bound)
  viewer.draw(camera, true, true)
  await new Promise<void>(show => viewer.afterPresent(show))
  const words = (values: Float64Array) => [...new Uint32Array(values.buffer)]
  expect([...requests[1]!.words.slice(0, -19)]).toEqual([31, 40, ...words(Float64Array.of(0, 3, 0.5, 0, 0)), 30, 70, 2])

  stream.publish(frame, undefined, {}, undefined, 71, links)
  viewer.beginMotion(frame)
  expect(viewer.body_publication(Uint32Array.of(1), frame, false)).toBe(true)
  viewer.set_motion_time(1)
  const poses = Float64Array.of(1, 2, 3, 0, 0, 0, 1, 4, 5, 6, 0, 0, 0, 1)
  const original = poses.slice()
  viewer.link_poses(new Uint32Array(), poses, new Float64Array())
  viewer.follow(frame, true, bound)
  fetch.mockResolvedValueOnce(new Response('Stale native publication', { status: 409 }))
  viewer.draw(camera, true, true)
  poses.fill(-1)
  await new Promise<void>(show => viewer.afterPresent(show))
  const sent = fetch.mock.calls[2]![1].body as Uint8Array
  expect([...new Uint32Array(sent.buffer).slice(0, -19)]).toEqual([
    28, 71, 27, 71, 4, 1, 3, 0, 12, 0x3f800000,
    32, 2, 0, 56, ...words(original.slice(7)), 0, 30, 71, 2,
  ])
  expect([...requests[2]!.words.slice(0, -19)]).toEqual([
    29, 71, 21, 4, 1, 12, ...new Uint32Array(frame.positions.slice(3).buffer), 0,
    12, 0x3f800000, 20, 0, 112, ...words(original), 0, 30, 71, 2,
  ])
  // A pick that bound new rows between ticks invalidates the previous mapping.
  viewer.bind_motion(true, Uint32Array.of(0, 0), new Uint32Array(), new Float64Array())
  viewer.beginMotion(frame)
  viewer.link_poses(new Uint32Array(), poses, new Float64Array())
  viewer.follow(frame, true, bound)
  viewer.draw(camera, true, true)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect([...requests[3]!.words.slice(0, 10)]).toEqual([19, 1, 8, 0, 0, 0, 0, 20, 0, 112])
  stream.releasePublication()
  viewer.beginMotion(frame)
  viewer.link_poses(new Uint32Array(), poses, new Float64Array())
  viewer.follow(frame, true, bound)
  viewer.draw(camera, true, true)
  expect([...requests[4]!.words.slice(0, -19)]).toEqual([20, 0, 112, ...words(poses), 0])
})

it('maps squashing suction-cup links with their compression and flushes only when compression changes', async () => {
  const { viewer, requests } = await start()
  const { table, dispose } = testFactory()
  const stream = new PoseStream()
  const frame = cargoFrame(0)
  const links = { robot: [4, 1] as const }
  const source = { part: { id: 'robot' }, linkPoses: new Float64Array(7), template: { scale: 1 }, world: () => [] }
  const cups = new MachineLink<Target>(source, 0, 'eoat', { amount: 0.15, lamp: 'vacuumLamp', anchor: -0.15 })
  cups.compression = 1
  const slot = table.add({ partId: 'robot' }, CUBE, finish(0xffffff), undefined, true, cups)
  try {
    table.links.move(cups)
    stream.publish(frame, undefined, {}, undefined, 80, links)
    viewer.beginMotion(frame, table)
    table.flush(viewer)
    viewer.follow(frame, false, table.links.boundLinks, table)
    viewer.draw(camera, true, true)
    await new Promise<void>(show => viewer.afterPresent(show))
    const words = (values: Float64Array) => [...new Uint32Array(values.buffer)]
    const sent = requests.at(-1)!.words
    const op = sent.indexOf(31)
    expect(op).toBeGreaterThanOrEqual(0)
    expect([...sent.slice(op, op + 12)]).toEqual([31, 40, ...words(Float64Array.of(0, 4, 1, 0.15, -0.15))])
    // One steady draw arms direct mode; subsequent moves while compression is steady stay covered.
    table.links.move(cups)
    stream.publish(frame, undefined, {}, undefined, 81, links)
    viewer.beginMotion(frame, table)
    table.flush(viewer)
    viewer.follow(frame, false, table.links.boundLinks, table)
    viewer.draw(camera, true, true)
    await new Promise<void>(show => viewer.afterPresent(show))
    table.links.move(cups)
    stream.publish(frame, undefined, {}, undefined, 82, links)
    expect(viewer.beginMotion(frame, table)).toBe(true)
    // Changing compression requires flushing the new squash adjustment.
    cups.compression = 0.5
    expect(viewer.beginMotion(frame, table)).toBe(false)
  } finally {
    table.remove(slot)
    dispose()
  }
})

it('orders a synchronous pick after edits and preserves the next redraw', async () => {
  const { viewer, requests } = await start()
  const first = Number(requests[0]!.path.split('/').pop())
  const hit = new Float32Array([123, 11.5, 0, 0.125, -0.75])
  const read = answers(() => hit.buffer)
  viewer.draw(camera, true, true)
  viewer.highlight(new Uint32Array([11, 0xff00ff00]))
  expect(viewer.ray(0, 1, 0, 0, -1, 0, Infinity)).toEqual(hit)
  expect(read).toHaveBeenCalledExactlyOnceWith(first + 2, Uint32Array.of(
    14, 8, 11, 0xff00ff00, 24, 0, 0x3f800000, 0, 0, 0xbf800000, 0, 0x7f800000))
  await new Promise<void>(show => viewer.afterPresent(show))
  expect(viewer.draw(camera, true, true)).toBe(true)
  expect(requests[2]!.path).toBe('/__native/test/' + (first + 3))
  expect(requests[2]!.words[0]).toBe(23)
})

it('asks about a large edit and the ray behind it in one query', async () => {
  const { viewer, requests } = await start()
  const first = Number(requests[0]!.path.split('/').pop())
  const hit = Float32Array.of(9, 3.5, 0, 1, 0)
  const read = answers(() => hit.buffer)
  viewer.geometry(new Uint8Array(70000), false)
  expect(viewer.ray(0, 1, 0, 0, -1, 0, Infinity)).toEqual(hit)
  expect(read).toHaveBeenCalledOnce()
  const [id, words] = read.mock.calls[0]!
  expect([id, words[0], words[1], words.at(-8)]).toEqual([first + 1, 2, 70000, 24])
  viewer.draw(camera, true, false)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect(requests[1]!.path).toBe('/__native/test/' + (first + 2))
})

it('reuses matching raw rays and orders distinct requests with edits and in-flight draws', async () => {
  const { viewer, requests } = await start()
  const first = Number(requests[0]!.path.split('/').pop())
  const hit = Float32Array.of(9, 3.5, 0, 1, 0)
  const read = answers(() => hit.slice().buffer)
  const cast = (x = 0, far = Infinity) => viewer.ray(x, 1, 0, 0, -1, 0, far)
  cast()[0] = 42
  expect(cast()).toEqual(hit)
  expect(read).toHaveBeenCalledExactlyOnceWith(first + 1,
    Uint32Array.of(24, 0, 0x3f800000, 0, 0, 0xbf800000, 0, 0x7f800000))
  expect(cast(-0)).toEqual(hit)
  expect(cast(-0, 4)).toEqual(hit)
  expect(read).toHaveBeenCalledTimes(3)
  viewer.update(Uint32Array.of(9), new Float32Array(16))
  read.mockReturnValueOnce(nothing())
  expect(cast(-0, 4)).toHaveLength(0)
  expect(cast(-0, 4)).toHaveLength(0)
  expect(read).toHaveBeenCalledTimes(4)
  viewer.update(Uint32Array.of(9), new Float32Array(16))
  viewer.draw(camera, true, false)
  expect(cast(-0, 4)).toEqual(hit)
  expect(viewer.busy).toBe(true)
  expect(cast(2)).toEqual(hit)
  expect(read.mock.calls.map(([id]) => id - first)).toEqual([1, 2, 3, 4, 6, 7])
  await new Promise<void>(show => viewer.afterPresent(show))
})

it('can read past a camera and highlight submission without consuming its sequence or passing an edit', async () => {
  const { viewer, requests } = await start()
  const read = answers(nothing)
  viewer.highlight(Uint32Array.of(7, 0xffffffff))
  viewer.draw(camera, true, true)
  const id = Number(requests[1]!.path.split('/').pop())
  viewer.ray(1, 1, 1, 0, -1, 0, 10)
  read.mockReturnValueOnce(Uint32Array.of(0).buffer)
  viewer.rays(Float32Array.of(1, 1, 1, 0, -1, 0, 10))
  viewer.update(Uint32Array.of(7), new Float32Array(20))
  viewer.ray(2, 1, 1, 0, -1, 0, 10)
  const commands = read.mock.calls.map(([id, words]) => [id, ...words.slice(0, 2)])
  expect(commands).toEqual([[id, 44, 24], [id, 44, 37], [id + 1, 4, 4]])
  await new Promise<void>(show => viewer.afterPresent(show))
})

it('orders a read when native motion has to restore the editor baseline first', async () => {
  const { viewer, requests } = await start()
  const read = answers(nothing).mockReturnValueOnce('Ordered pick required')
  viewer.draw(camera, true, false)
  const id = Number(requests[1]!.path.split('/').pop())
  viewer.ray(1, 1, 1, 0, -1, 0, 10)
  expect(read.mock.calls.map(([id, words]) => [id, words[0]])).toEqual([[id, 44], [id + 1, 24]])
  await new Promise<void>(show => viewer.afterPresent(show))
})

it('uses prepared hits only at the same camera ray and after all pending edits', async () => {
  const { viewer, fetch } = await start()
  const read = answers(nothing)
  const hit = Float32Array.of(3, 0.5, 0, 1, 0)
  const prepare = () => {
    fetch.mockResolvedValueOnce(new Response(hit.buffer))
    return viewer.prepareRay(1, 1, 1, 0, -1, 0)
  }
  viewer.highlight(Uint32Array.of(3, 0xffffffff))
  await prepare()
  const data = fetch.mock.calls.at(-1)![1].body as Uint8Array
  expect([...new Uint32Array(data.buffer).subarray(0, 5)]).toEqual([14, 8, 3, 0xffffffff, 24])
  expect(viewer.ray(1, 1, 1, 0, -1, 0, Infinity)).toEqual(hit)
  expect(read).not.toHaveBeenCalled()
  expect(viewer.ray(2, 1, 1, 0, -1, 0, Infinity)).toHaveLength(0)
  await prepare()
  viewer.update(Uint32Array.of(3), new Float32Array(20))
  expect(viewer.ray(1, 1, 1, 0, -1, 0, Infinity)).toHaveLength(0)
  expect(read).toHaveBeenCalledTimes(2)
  expect(read.mock.calls[1]![1][0]).toBe(4)
})

it('does not let a late preview replace a pick after a drop or consume a pending publication', async () => {
  const { viewer, fetch } = await start()
  const read = answers(nothing)
  const hit = Float32Array.of(9, 3, 0, 1, 0)
  fetch.mockResolvedValueOnce(new Response(hit.buffer))
  const query = viewer.prepareRay(1, 1, 1, 0, -1, 0)
  expect(viewer.ray(1, 1, 1, 0, -1, 0, Infinity)).toHaveLength(0)
  await query
  expect(viewer.ray(1, 1, 1, 0, -1, 0, Infinity)).toHaveLength(0)
  expect(read).toHaveBeenCalledTimes(1)
  const frame = cargoFrame(1)
  new PoseStream().publish(frame, undefined, {}, undefined, 45)
  expect(viewer.body_publication(new Uint32Array(), frame, false)).toBe(true)
  expect(viewer.prepareRay(1, 1, 1, 0, -1, 0)).toBeUndefined()
})

it('splits groups of downward casts at 64 rays and preserves hits and empty rows', async () => {
  const { viewer } = await start()
  const read = answers((_id, words) => {
    expect(words[0]).toBe(37)
    expect(words[1]).toBe(words.byteLength - 8)
    const rows = new Uint32Array(words[1]! / 28 + 5)
    rows[0] = 1
    new Float32Array(rows.buffer, 4, 5).set([3, 1.5, 0, 1, 0])
    return rows.buffer
  })
  const result = viewer.rays(new Float32Array(65 * 7))
  expect(read).toHaveBeenCalledTimes(2)
  expect(result).toHaveLength(65)
  expect([...result[0]!]).toEqual([3, 1.5, 0, 1, 0])
  expect(result[1]).toHaveLength(0)
  expect(result[64]).toEqual(result[0])
  read.mockReturnValueOnce(Uint32Array.of(1).buffer)
  expect(() => viewer.rays(new Float32Array(7))).toThrow('Truncated')
  read.mockReturnValueOnce(Uint32Array.of(0, 0).buffer)
  expect(() => viewer.rays(new Float32Array(7))).toThrow('Unexpected')
  expect(() => viewer.rays(new Float32Array(6))).toThrow('Invalid')
})

it('keeps the replacement device hooks live while disposing a lost device', async () => {
  const { fetch } = await start()
  const host = window.__oipNative!
  host.bench = true
  const create = () => NativeViewer.create(canvas, opening, undefined, undefined, 2048, true, false)
  const old = await create()
  fetch.mockResolvedValueOnce(new Response('GPU device lost (test)', { status: 400 }))
  await host.loseDevice!()
  expect(old.device_lost()).toBe(true)
  const fresh = await create()
  expect(host.devices).toBe(2)
  const idle = host.idle
  // The host reports a loss between two frames to the viewer in use.
  host.lost!()
  expect(fresh.device_lost()).toBe(true)
  old.free()
  expect(host.lost).toBeTypeOf('function')
  expect(host.idle).toBeTypeOf('function')
  expect(host.idle).toBe(idle)
  expect(host.loseDevice).toBeTypeOf('function')
  fresh.free()
  expect(host.lost).toBeUndefined()
  expect(host.idle).toBeUndefined()
  expect(host.loseDevice).toBeUndefined()
})

it('carries the native frame counters into the browser meter and reports asynchronous failures', async () => {
  const { viewer, fetch } = await start()
  expect(viewer.presentedFrames).toBe(1)
  fetch.mockResolvedValueOnce(new Response(Float64Array.of(31, 512, 1024, 15, 2, 16, 2000, 0.5, 0.4)))
  expect([...(await viewer.frame_stats())]).toEqual([2000, 0.5, 0.4])
  expect(viewer.presentedFrames).toBe(15)
  fetch.mockResolvedValueOnce(new Response('Invalid geometry', { status: 400 }))
  viewer.draw(camera, true, true)
  answers(nothing)
  const cast = () => viewer.ray(0, 1, 0, 0, -1, 0, Infinity)
  expect(cast()).toHaveLength(0)
  const reveal = vi.fn()
  viewer.afterPresent(reveal)
  await vi.waitFor(() => expect(viewer.busy).toBe(false))
  expect(reveal).not.toHaveBeenCalled()
  expect(cast).toThrow('Invalid geometry')
  expect(() => viewer.draw(camera, true, true)).toThrow('Invalid geometry')
})

it('uses async IPC submit for small batches, falls back to fetch for large blobs, and retries stale publications', async () => {
  const ipc: { id: number; words: Uint32Array }[] = []
  const metrics = new Float64Array([31, 512, 1024, 1, 2, 16]).buffer
  const submit = vi.fn(async (id: number, buffer: ArrayBuffer, offset: number, length: number) => {
    ipc.push({ id, words: new Uint32Array(buffer.slice(offset, offset + length)) })
    return metrics
  })
  const fetch = vi.fn(async () => reply())
  vi.stubGlobal('window', { __oipNative: { token: 'test', submit } })
  vi.stubGlobal('devicePixelRatio', 1)
  vi.stubGlobal('innerWidth', 800)
  vi.stubGlobal('innerHeight', 500)
  vi.stubGlobal('fetch', fetch)
  const viewer = await NativeViewer.create(canvas, opening, undefined, undefined, 2048, true, false)
  expect(fetch).not.toHaveBeenCalled()
  expect(ipc).toHaveLength(1)

  // Small camera draw goes over IPC without touching HTTP.
  viewer.draw(camera, true, false)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect(fetch).not.toHaveBeenCalled()
  expect(ipc).toHaveLength(2)
  expect(ipc[1]!.words[0]).toBe(23)

  // Large geometry > 64 KB still streams as an HTTP Blob.
  viewer.geometry(new Uint8Array(100_000).fill(7), true)
  viewer.draw(camera, true, false)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect(fetch).toHaveBeenCalledTimes(1)

  // Stale publication over IPC triggers the same fallback retry as HTTP 409.
  const stream = new PoseStream()
  const frame = cargoFrame(1)
  stream.publish(frame, undefined, {}, undefined, 42)
  expect(viewer.body_publication(new Uint32Array(), frame, false)).toBe(true)
  submit.mockRejectedValueOnce(new Error('Stale native publication'))
  viewer.draw(camera, true, false)
  await new Promise<void>(show => viewer.afterPresent(show))
  expect(ipc.at(-1)!.words[0]).toBe(29)

  // Device loss reported over IPC marks the viewer lost.
  submit.mockRejectedValueOnce(new Error('GPU device lost (test)'))
  viewer.draw(camera, true, false)
  await vi.waitFor(() => expect(viewer.busy).toBe(false))
  expect(viewer.device_lost()).toBe(true)
})

it('renders offscreen captures and row-filtered previews over HTTP and retries stale publications', async () => {
  const { viewer, requests, fetch } = await start()
  const replyOnce = (res: Response) => {
    fetch.mockImplementationOnce(async (path: string, options: { body: Uint8Array | Blob }) => {
      const bytes = options.body instanceof Blob ? await options.body.arrayBuffer() : options.body.slice().buffer
      requests.push({ path, words: new Uint32Array(bytes) })
      return res
    })
  }

  const rgba = new Uint8Array(4 * 2 * 4).fill(200)
  replyOnce(new Response(rgba))
  const shot = await viewer.capture(camera, 4, 2)
  expect([...shot]).toEqual([...rgba])
  expect([...requests.at(-1)!.words]).toEqual([47, 4, 2, 64, ...camera, 0])

  const thumb = new Uint8Array(2 * 2 * 4).fill(99)
  replyOnce(new Response(thumb))
  const preview = await viewer.preview(camera, 2, 2, new Uint32Array([3, 7]))
  expect([...preview]).toEqual([...thumb])
  expect([...requests.at(-1)!.words]).toEqual([47, 2, 2, 64, ...camera, 8, 3, 7])

  const depth = new Uint16Array([0, 800, 1200, 65535])
  replyOnce(new Response(new Uint8Array(depth.buffer)))
  const depthShot = await viewer.capture_depth(camera, 2, 2, 50, 0.001, 42)
  expect([...depthShot]).toEqual([...depth])
  expect([...requests.at(-1)!.words]).toEqual([50, 2, 2, f32Bits(50), f32Bits(0.001), 42, 64, ...camera])

  // The shell takes these pixels itself, so the reply has none.
  replyOnce(new Response(new Uint8Array()))
  await viewer.send_picture(camera, 4, 2, { page: 'p', n: 7 })
  expect([...requests.at(-1)!.words]).toEqual([47, 4, 2, 64, ...camera, 0])
  const [, sent] = fetch.mock.lastCall as unknown as [string, RequestInit]
  expect(JSON.parse((sent.headers as Record<string, string>)['X-OIP-Picture']!)).toEqual({ page: 'p', n: 7, width: 4, height: 2, depth: false })

  const stream = new PoseStream()
  const frame = cargoFrame(1)
  stream.publish(frame, undefined, {}, undefined, 55)
  expect(viewer.body_publication(new Uint32Array(), frame, false)).toBe(true)
  replyOnce(new Response('Stale native publication', { status: 409 }))
  replyOnce(new Response(rgba))
  const retried = await viewer.capture(camera, 4, 2)
  expect([...retried]).toEqual([...rgba])
  expect(requests.at(-1)!.words[0]).toBe(29)
})

it('runs afterPresent after clearing busy so a deferred camera draw submits immediately', async () => {
  const { viewer, requests, fetch } = await start()
  let release!: (res: Response) => void
  fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
  const nextCamera = new Float32Array(16)
  nextCamera[0] = 2
  expect(viewer.draw(camera, true, false)).toBe(true)
  expect(viewer.busy).toBe(true)

  const submitted = vi.fn(() => {
    expect(viewer.busy).toBe(false)
    expect(viewer.draw(nextCamera, true, true)).toBe(true)
  })
  viewer.afterPresent(submitted)
  release(reply())
  await vi.waitFor(() => expect(submitted).toHaveBeenCalledTimes(1))
  await new Promise<void>(show => viewer.afterPresent(show))
  expect(requests).toHaveLength(2)
  expect(requests.at(-1)!.words[0]).toBe(23)
})
