import { describe, expect, it } from 'vitest'
import { PoseStream } from '../../core/cargoChanges'
import { CARGO_KIND_PALLET, type BoxFrame } from '../../core/frame'
import { BodyPoses } from '../scene/bodyPoses'
import { apply, fromTRS } from '../../core/geometry/affine'
import { parcelRestPositions } from '../../core/parcelMesh'
import { PACKAGE_FORMAT } from '../../core/parts/partPackage'
import { registerPackage } from '../../core/parts/partRegistry'
import { qApply, type Quat } from '../../core/rig/rigPose'
import { cargoFrame as frame, partOf, recordPort, testFactory } from '../scene/fixture'
import { CARGO_BOX_TEXTURES, PALLET_TEXTURES, PRESENT_PAPERS } from '../scene/cargoTextures'
import { VERTEX_WORDS } from '../scene/mesh'
import { Projection, poseOf } from '../scene/projection'
import { Queries } from '../scene/queries'
import { Selection } from '../scene/selection'
import { pair, TILED } from '../scene/surface'
import { rowOf } from '../scene/table'
import { Warehouse } from '../scene/warehouse'

function setup() {
  const { factory, table, dispose } = testFactory()
  const { cargo, templates } = factory
  const { port, events } = recordPort()
  const item = (id: number) => cargo.bodies.get(id)!.slots[0]!.item
  const flush = () => {
    table.flush(port)
    return events.splice(0)
  }
  return { cargo, item, factory, table, templates, flush, dispose }
}

it('binds cardboard and wood maps once and keeps tint per product', () => {
  const f = testFactory()
  const boxes = frame(3)
  boxes.kinds[1] = CARGO_KIND_PALLET
  boxes.colors[0] = boxes.colors[8] = 1
  f.factory.apply(boxes)
  const a = f.factory.cargo.bodies.get(1)!.slots[0]!.item
  const b = f.factory.cargo.bodies.get(2)!.slots[0]!.item
  const c = f.factory.cargo.bodies.get(3)!.slots[0]!.item
  for (const [item, maps] of [[a, CARGO_BOX_TEXTURES], [b, PALLET_TEXTURES]] as const) {
    expect(item.surface.map).toBe(f.layers.get(maps.color))
    expect(item.surface.normalMap).toBe(f.layers.get(maps.normal))
    expect(item.surface.ormMap).toBe(f.layers.get(maps.roughness))
  }
  expect(c.batch).toBe(a.batch)
  expect(c.surface).toEqual(a.surface)
  expect(a.color).toEqual([1, 0, 0, 1])
  expect(c.color).toEqual([0, 0, 1, 1])
  f.dispose()
})

it('keeps both carton prints in one batch and preserves each print on reordered replay', () => {
  const { cargo, item, flush, dispose } = setup()
  const first = frame(16)
  cargo.apply(first)
  flush()
  const base = item(1)
  expect(base.surface.flags & TILED).toBe(TILED)
  const offsets = Array.from(first.ids, id => {
    const current = item(id)
    expect(current.batch).toBe(base.batch)
    const { light } = current.surface
    expect(current.surface).toEqual({ ...base.surface, light })
    return light
  })
  expect(new Set(offsets)).toEqual(new Set([0, pair(.5, 0)]))
  cargo.clear()
  const replay = frame(16)
  replay.ids.reverse()
  cargo.apply(replay)
  flush()
  expect(Array.from(first.ids, id => item(id).surface.light)).toEqual(offsets)
  dispose()
})

describe('presents', () => {
  const white = (count: number) => {
    const f = frame(count)
    f.colors.fill(1)
    return f
  }
  const wrapped = () => {
    const f = testFactory()
    f.factory.setPresents(true)
    const { cargo } = f.factory
    // In the order the scene lists them. A recoloured box is a new body, so the map's own order can differ.
    const maps = () => [...cargo.bodies.values()].sort((a, b) => a.id - b.id).map(b => b.slots[0]!.item.surface.map)
    return { ...f, cargo, maps }
  }

  it('draws cardboard until the view asks for presents, and again after', () => {
    const f = testFactory()
    const { cargo } = f.factory
    f.factory.apply(white(16))
    const maps = () => new Set([...cargo.bodies.values()].map(b => b.slots[0]!.item.surface.map))
    const cardboard = f.layers.get(CARGO_BOX_TEXTURES.color)
    expect(maps()).toEqual(new Set([cardboard]))
    f.factory.setPresents(true)
    expect(cargo.bodies.size).toBe(16)
    expect(maps()).toEqual(new Set(PRESENT_PAPERS.map(url => f.layers.get(url))))
    f.factory.setPresents(false)
    expect(cargo.bodies.size).toBe(16)
    expect(maps()).toEqual(new Set([cardboard]))
    f.dispose()
  })

  it('keeps each paper through Play and Stop, and shares one batch', () => {
    registerPackage({ format: PACKAGE_FORMAT, id: 'oip.box', name: 'Box', behavior: '', params: {}, geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.6, width: 0.4, height: 0.4 } } })
    const { factory, sync, cargo, maps, dispose } = wrapped()
    // Authored ids keep counting up through a session, so use some up before the scene under test.
    sync(...Array.from({ length: 5 }, (_, i) => partOf('oip.box', {}, 'earlier' + i)))
    sync()
    sync(...Array.from({ length: 16 }, (_, i) => partOf('oip.box', {}, 'box' + i)))
    const idle = maps()
    expect(new Set(idle).size).toBe(4)
    expect(new Set([...cargo.bodies.values()].map(b => b.slots[0]!.item.batch)).size).toBe(1)
    const run = white(16)
    expect([...cargo.bodies.keys()]).not.toEqual([...run.ids])
    factory.apply(run)
    expect(maps()).toEqual(idle)
    factory.stop()
    expect(maps()).toEqual(idle)
    dispose()
  })

  it('wraps a coloured box in white paper so its own colour shows', () => {
    const { factory, layers, cargo, maps, dispose } = wrapped()
    factory.apply(white(16))
    const papers = maps()
    const red = frame(16)
    for (let i = 0; i < 16; i++) red.colors[3 * i] = 1
    factory.apply(red)
    expect(new Set(maps())).toEqual(new Set([layers.get(PRESENT_PAPERS[0])]))
    expect(cargo.bodies.get(1)!.slots[0]!.item.color).toEqual([1, 0, 0, 1])
    factory.apply(white(16))
    expect(maps()).toEqual(papers)
    dispose()
  })
})

describe('cargo instance matrices', () => {
  it('draws the held box between physical samples without letting playback overwrite it', () => {
    const { cargo, item, flush, dispose } = setup()
    const stream = new PoseStream()
    const first = frame(2)
    const dt = 1 / 60
    stream.publish(first, undefined, {})
    cargo.apply(first)
    flush()
    const held = rowOf(item(1)), other = rowOf(item(2))
    cargo.carry(1, 0, dt, 1)
    flush()

    // Three camera frames between desktop publications, then a stop against a guard.
    const moved = { ...first, simTime: .05, positions: Float32Array.of(.15, 0, 0, 4, 0, 0) }
    stream.publish(moved, undefined, {})
    cargo.apply(moved)
    for (let i = 1; i <= 3; i++) {
      cargo.carry(1, i * .1, dt, 1)
      const events = flush()
      if (i === 1) expect(events).toContainEqual(['bind', [0, 1], [other], expect.any(Array)])
      expect(events).toContainEqual(['pose', [held], expect.closeTo(i * .05), 1])
      expect(cargo.pick(1)?.rotationY).toBeCloseTo(i * .1)
      expect(cargo.pick(2)?.position[0]).toBe(4)
    }
    cargo.carry(1, 3 * .1, dt, 1)
    expect(flush()).toEqual([])
    expect(cargo.pick(1)?.position[0]).toBe(moved.positions[0])
    expect(moved.quats[1]).toBe(0)

    const next = { ...moved, simTime: .15, positions: Float32Array.of(.3, 0, 0, 5, 0, 0) }
    stream.publish(next, undefined, {})
    cargo.apply(next)
    cargo.carry(1, .4, dt, 2)
    expect(item(1).model[12]).toBeCloseTo(.2)
    cargo.drop()
    const events = flush()
    expect(events).toContainEqual(['bind', [1, 2], [held, other], expect.any(Array)])
    expect(events).toContainEqual(['pose', [held], next.positions[0], 1])
    expect(cargo.pick(1)?.rotationY).toBe(0)
    dispose()
  })

  it('updates the picked geometry, bounds and selected rows when just the shell moves', () => {
    const { cargo, item, table, templates, factory, flush, dispose } = setup()
    const camera = new Projection(poseOf([4, 4, 0], [4, 1, 0]), 'orthographic', { width: 100, height: 100, left: 0, top: 0 })
    const queries = new Queries(factory, table, () => camera, () => new Float32Array())
    queries.running = true
    const parcel = partOf('cargo', {}, 'parcel')
    factory.scene = { ...factory.scene, parts: [parcel] }
    factory.parts.set(parcel.id, parcel)
    const selection = new Selection(factory, new Warehouse(table, templates.assets, templates.textures, () => {}), table)
    let rows: number[] = [], writes = 0
    const viewer = { highlight(pairs: Uint32Array) { rows = [...pairs]; writes++ } }
    const selected = () => {
      selection.choose(['parcel'])
      selection.flush(viewer)
      expect(rows).toHaveLength(2)
      return table.instance(rows[0]!)
    }
    const stream = new PoseStream()
    const f = frame(2)
    f.partIds = [null, 'parcel']
    f.colors.set([.2, .6, .8], 3)
    f.positions.set([4, 1, 0], 3)
    f.quats.set([0, Math.SQRT1_2, 0, Math.SQRT1_2], 4)
    const deformed = (half: number) => {
      const positions = parcelRestPositions([half, .2, .15])
      for (let i = 0; i < positions.length; i += 3) {
        positions[i] = positions[i]! + 4
        positions[i + 1] = positions[i + 1]! + 1
      }
      return { ...f, deformations: [{ id: 2, positions }] }
    }
    const width = () => {
      const box = queries.bounds(['parcel'])!
      return box.max[0]! - box.min[0]!
    }
    const wide = deformed(.3)
    stream.publish(wide)
    cargo.apply(wide)
    flush()
    expect([...table.visible()]).toHaveLength(2)
    expect(item(1).owner.frameId).toBe(1)
    expect(cargo.pick(2)).toMatchObject({ frameId: 2, partId: 'parcel', color: '#3399cc', position: [4, 1, 0] })
    const slot = item(2), mesh = slot.batch.mesh
    expect(mesh.max[0]).toBeGreaterThan(4.28)
    expect(selected()).toBe(slot)
    const normals = () => mesh.vertices.filter((_, i) => i % VERTEX_WORDS >= 3 && i % VERTEX_WORDS < 6)
    const initial = normals()
    const vertices = mesh.vertices
    expect(width()).toBeCloseTo(.6)
    expect(queries.partsInRect(48, 48, 52, 52)).toEqual(['parcel'])

    const narrow = deformed(.12)
    stream.publish(narrow, new Uint32Array())
    cargo.apply(narrow)
    expect(flush()).toEqual([['vertices', expect.any(Number)]])
    expect(mesh.max[0]).toBeLessThan(4.28)
    expect(item(2)).toBe(slot)
    expect(mesh.vertices).toBe(vertices)
    expect(normals().every(Number.isFinite)).toBe(true)
    expect(normals()).not.toEqual(initial)
    expect(width()).toBeCloseTo(.24)
    expect(selected()).toBe(slot)
    expect(writes).toBe(1)
    cargo.apply(narrow)
    expect(flush()).toEqual([])
    stream.publish(f, new Uint32Array())
    cargo.apply(f)
    flush()
    expect([...table.visible()]).not.toContain(slot)
    expect(item(1).batch).toBe(item(2).batch)
    expect(selected()).toBe(item(2))
    expect(writes).toBe(2)
    cargo.apply(wide)
    expect(item(2).batch.mesh.max[0]).toBeGreaterThan(4.28)
    cargo.clear()
    expect(cargo.pick(2)).toBeNull()
    expect([...table.visible()]).toHaveLength(0)
    dispose()
  })

  it('owns the drawn vertices across a transfer and detaches the mesh on disposal', () => {
    const { cargo, item, table, dispose } = setup()
    const positions = parcelRestPositions([.3, .2, .15])
    cargo.apply({ ...frame(1), deformations: [{ id: 1, positions }] })
    const mesh = item(1).batch.mesh
    structuredClone(positions, { transfer: [positions.buffer] })
    expect(positions.byteLength).toBe(0)
    expect(mesh.vertices.length).toBeGreaterThan(0)
    expect(mesh.max[0]).toBeCloseTo(.3)
    expect(cargo.pick(1)?.frameId).toBe(1)
    dispose()
    expect([...table.visible()]).toHaveLength(0)
    expect(cargo.pick(1)).toBeNull()
  })

  it('names the draw row and the frame row of each soft body, and no rigid one', () => {
    const { cargo, item, flush, dispose } = setup()
    const f = frame(3)
    const positions = parcelRestPositions([.3, .2, .15])
    cargo.apply({ ...f, deformations: [{ id: 3, positions }] })
    flush()
    expect([...cargo.filmRows()]).toEqual([rowOf(item(3)), 2])
    expect(rowOf(item(3))).not.toBe(rowOf(item(1)))
    // The first product leaves, so the bag takes another frame row.
    cargo.apply({ ...f, count: 2, ids: Uint32Array.of(2, 3), deformations: [{ id: 3, positions }] })
    flush()
    expect([...cargo.filmRows()]).toEqual([rowOf(item(3)), 1])
    cargo.apply(frame(3))
    expect(cargo.filmRows()).toHaveLength(0)
    dispose()
  })

  it('keeps the parcel slot through capacity growth and repacks it on a change of owner', () => {
    const { cargo, item, table, flush, dispose } = setup()
    const stream = new PoseStream()
    const f = frame(129)
    const positions = parcelRestPositions([.3, .2, .15])
    const small = { ...f, count: 2, deformations: [{ id: 1, positions }] }
    cargo.apply(small)
    flush()
    const parcel = item(1)
    const large = { ...f, deformations: small.deformations }
    stream.publish(large)
    cargo.apply(large)
    expect(flush()).toContainEqual(['grow', expect.any(Number), expect.any(Number)])
    expect(item(1)).toBe(parcel)
    expect(table.instance(rowOf(parcel))).toBe(parcel)
    const switched = { ...f, deformations: [{ id: 2, positions }] }
    stream.publish(switched, new Uint32Array())
    cargo.apply(switched)
    flush()
    expect([...table.visible()]).not.toContain(parcel)
    expect(item(1).batch).toBe(item(3).batch)
    expect(item(2).batch).not.toBe(item(3).batch)
    expect([...table.visible()].filter(i => i.batch === item(1).batch)).toHaveLength(f.count - 1)
    expect(table.instance(rowOf(item(2)))?.owner.frameId).toBe(2)
    dispose()
  })

  it('keeps a world-space shell out of rigid updates and refreshes shell and pose after compaction', () => {
    const stream = new PoseStream()
    const { cargo, table, item, flush, dispose } = setup()
    const a = frame(4)
    const publish = (f: BoxFrame, rows?: Uint32Array) => {
      stream.publish(f, rows, {})
      cargo.apply(f)
    }
    const shell = (x: number) => ({ id: 2, positions: parcelRestPositions([x, .2, .2]) })
    const first = { ...a, deformations: [shell(.35)] }
    publish(first)
    flush()
    const b = { ...first, positions: a.positions.slice(), deformations: [shell(.25)] }
    b.positions[3] = 4
    b.positions[9] = 6
    publish(b, Uint32Array.of(1, 3))
    const mesh = item(2).batch.mesh
    const points = b.deformations[0]!.positions
    structuredClone(points, { transfer: [points.buffer] })
    expect(mesh.max[0]).toBeCloseTo(.25)
    expect(item(2).model[12]).toBe(0)
    expect(cargo.pick(2)?.position[0]).toBe(4)
    expect(item(4).model[12]).toBe(6)
    const writes = flush()
    expect(writes[0]).toEqual(['vertices', expect.any(Number)])
    expect(writes[1]).toEqual(['bind', [1, 1, 2, 3], [rowOf(item(1)), rowOf(item(3)), rowOf(item(4))], Array(9).fill(.25)])
    expect(writes[2]).toEqual(['motion', [1, 3], [4, 0, 0, 6, 0, 0], []])
    const c = { ...b, positions: b.positions.slice(), deformations: [shell(.16)] }
    c.positions[9] = 9
    publish(c, Uint32Array.of(3))
    table.releaseUnused()
    expect(flush()).toEqual([['clear', expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number)]])
    expect(flush()).toEqual([])
    expect(mesh.max[0]).toBeCloseTo(.16)
    expect(item(4).model[12]).toBe(9)
    const d = { ...c, positions: c.positions.slice(), deformations: [shell(.18)] }
    d.positions[9] = 12
    publish(d, Uint32Array.of(3))
    const next = flush()
    expect(next[0]).toEqual(['vertices', expect.any(Number)])
    expect(next.at(-1)).toEqual(['motion', [3], [12, 0, 0], []])
    expect(item(4).model[12]).toBe(12)
    expect(mesh.max[0]).toBeCloseTo(.18)
    dispose()
  })

  it('seeds offset meshes with every orientation and reuses them for translations', () => {
    const { cargo, item, flush, dispose } = setup()
    const a = frame(4)
    cargo.apply(a)
    flush()
    const attached = Array.from(a.ids, id => ({
      slots: [{ item: item(id), local: fromTRS([id * 0.2, 0, 0]) }],
    }))
    const motion = new BodyPoses<ReturnType<typeof item>['owner']>()
    const { port, events } = recordPort()
    a.quats.set([0, 1, 0, 0], 0)
    a.positions[6] = 3
    const draw = () => {
      motion.stage(attached, a, Uint32Array.of(2), false)
      motion.flush(port, rowOf)
      return events.splice(0)
    }
    const first = draw()
    expect(first[0]).toEqual(['bind', [1, 2, 3, 4], attached.map(b => rowOf(b.slots[0]!.item)), attached.flatMap(b => b.slots[0]!.local)])
    expect(first[1]).toEqual(['motion', [], [...a.positions], [...a.quats]])
    a.positions[6] = 4
    expect(draw()).toEqual([['motion', [2], [4, 0, 0], []]])
    motion.invalidate()
    expect(draw()).toEqual([first[0], ['motion', [], [...a.positions], [...a.quats]]])
    dispose()
  })

  it('binds stable live rows once and merges sparse rotation and translation across draws', () => {
    const stream = new PoseStream()
    const { cargo, item, flush, dispose } = setup()
    const publish = (f: BoxFrame, rows?: Uint32Array) => {
      stream.publish(f, rows, {})
      cargo.apply(f)
    }
    const a = frame(8)
    publish(a)
    flush()
    const b = { ...a, quats: a.quats.slice() }
    b.quats.set([0, 1, 0, 0], 12)
    publish(b, Uint32Array.of(3))
    expect(item(4).model[0]).toBe(-.25)
    const c = { ...b, positions: b.positions.slice() }
    c.positions.set([9, 8, 7], 3)
    publish(c, Uint32Array.of(1))
    const first = flush()
    expect(first[0]).toEqual(['bind', [...a.ids], [...a.ids].map(id => rowOf(item(id))), [...a.halfExtents]])
    expect(first[1]).toEqual(['motion', [1, 3], [9, 8, 7, 0, 0, 0], [0, 0, 0, 1, 0, 1, 0, 0]])
    expect(first).toHaveLength(2)
    expect(cargo.pick(2)?.position).toEqual([9, 8, 7])
    const d = { ...c, positions: c.positions.slice() }
    d.positions[0] = 5
    publish(d)
    expect(flush()).toEqual([['motion', [], [...d.positions], []]])
    publish({ ...d }, new Uint32Array())
    expect(flush()).toEqual([])
    // A reorder between applying the worker frame and drawing must keep the final pose.
    const e = { ...d, positions: d.positions.slice() }
    e.positions[21] = 11
    publish(e, Uint32Array.of(7))
    const next = frame(8)
    next.ids.reverse()
    next.positions.set([11, 0, 0])
    cargo.apply(next)
    expect(cargo.pick(8)?.position).toEqual([11, 0, 0])
    const rows = flush()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual(['pose', expect.arrayContaining([rowOf(item(8))]), 0, 1])
    expect(item(8).model[12]).toBe(11)
    dispose()
  })

  it('rebinds by product after removal and carries an unflushed rotation into the new rows', () => {
    const stream = new PoseStream()
    const { cargo, item, flush, dispose } = setup()
    const publish = (f: BoxFrame, rows?: Uint32Array) => {
      stream.publish(f, rows, {})
      cargo.apply(f)
    }
    const a = frame(12)
    a.positions[33] = 51
    publish(a)
    flush()
    const dropped = item(12)
    const b = { ...a, quats: a.quats.slice() }
    b.quats.set([0, 1, 0, 0], 4)
    publish(b, Uint32Array.of(1))

    const c = frame(11)
    c.ids.reverse()
    c.quats.set([0, 1, 0, 0], 36)
    publish(c)
    const d = { ...c, positions: c.positions.slice() }
    d.positions[27] = 6
    publish(d, Uint32Array.of(9))
    expect(cargo.pick(2)?.position).toEqual([6, 0, 0])
    expect(item(2).model[0]).toBe(-.25)
    expect(cargo.pick(12)).toBeNull()
    expect(dropped.model[12]).toBe(51)
    const events = flush()
    expect(events[0]).toEqual(['bind', [...a.ids.slice(0, 11)], [...c.ids].map(id => rowOf(item(id))), [...c.halfExtents]])
    expect(events[1]).toEqual(['motion', [], [...d.positions], [...c.quats]])
    expect(events[2]).toEqual(['pose', [rowOf(dropped)], 51, 0])
    expect(events).toHaveLength(3)

    const e = { ...d, positions: d.positions.slice() }
    e.positions[27] = 13
    publish(e, Uint32Array.of(9))
    expect(flush()).toEqual([['motion', [9], [13, 0, 0], []]])
    dispose()
  })

  it('leaves a stationary queue in place when products arrive, depart or change order', () => {
    const stream = new PoseStream()
    const { cargo, item, flush, dispose } = setup()
    const publish = (f: BoxFrame) => {
      stream.publish(f, undefined, {})
      cargo.apply(f)
    }
    const a = frame(16)
    for (let i = 0; i < a.count; i++) a.positions[i*3] = a.ids[i]!
    publish(a)
    flush()
    const removed = rowOf(item(1))
    const b = frame(16)
    for (let i = 0; i < b.count; i++) b.positions[i*3] = b.ids[i] = 17 - i
    b.positions[3] = 48
    publish(b)
    const events = flush()
    expect(events[0]).toEqual(['pose', [removed, rowOf(item(16)), rowOf(item(17))], 1, 0])
    expect(events[1]).toEqual(['paint', rowOf(item(17))])
    expect(events).toHaveLength(2)
    expect(cargo.pick(16)?.position).toEqual([48, 0, 0])
    expect(cargo.pick(17)?.position).toEqual([17, 0, 0])

    const c = frame(16)
    c.ids.set(b.ids)
    c.positions.set(b.positions)
    for (let i = 0; i < c.count; i++) c.positions[i*3]! += 1
    publish(c)
    const next = flush()
    expect(next[1]).toEqual(['motion', [], [...c.positions], []])
    expect(next).toHaveLength(2)
    const replay = frame(16)
    cargo.apply(replay)
    expect(cargo.pick(16)?.position).toEqual([0, 0, 0])
    expect(cargo.pick(17)).toBeNull()
    expect(rowOf(item(1))).toBe(removed)
    flush()
    dispose()
  })

  it('updates moved slots and merges movement across a skipped frame', () => {
    const stream = new PoseStream()
    const a = setup(), full = setup()
    const compare = (f: BoxFrame) => {
      a.cargo.apply(f)
      full.cargo.apply({ ...f })
      for (const id of f.ids) {
        expect(a.item(id).model).toEqual(full.item(id).model)
        expect(a.item(id).color).toEqual(full.item(id).color)
        expect(a.cargo.pick(id)).toEqual(full.cargo.pick(id))
      }
      return a.flush()
    }
    const initial = frame(8)
    stream.publish(initial)
    compare(initial)
    const b = frame(8)
    b.positions[12] = 2
    b.quats.set([0, 1, 0, 0], 16)
    stream.publish(b, Uint32Array.of(4))
    const moved = rowOf(a.item(5))
    expect(compare(b)).toEqual([['pose', [moved], 2, 1]])
    stream.publish(frame(8), Uint32Array.of(4))
    const c = frame(8)
    stream.publish(c, new Uint32Array())
    expect(compare(c)).toEqual([['pose', [moved], 0, 1]])
    const d = frame(8)
    d.ids.reverse()
    d.colors[0] = 1
    stream.publish(d)
    compare(d)
    expect(a.cargo.pick(8)?.color).toBe('#ff0000')
    a.cargo.clear()
    const e = frame(8)
    e.ids.reverse()
    e.colors[0] = 1
    stream.publish(e, new Uint32Array())
    compare(e)
    expect([...a.table.visible()]).toHaveLength(8)
    a.dispose()
    full.dispose()
  })

  it('keeps unchanged rows off the upload queue and coalesces pending writes across reused frames', () => {
    const { cargo, item, flush, dispose } = setup()
    const f = frame(8)
    cargo.apply(f)
    flush()
    cargo.apply({ ...f })
    expect(flush()).toEqual([])
    f.positions[18] = 3
    cargo.apply(f)
    f.positions[6] = 1
    cargo.apply(f)
    expect(flush()).toEqual([['pose', [rowOf(item(3)), rowOf(item(7))], 1, 1]])
    f.quats.set([0, 1, 0, 0], 4)
    cargo.apply(f)
    expect(Math.abs(cargo.pick(2)!.rotationY)).toBeCloseTo(Math.PI)
    cargo.apply({ ...f, count: 4 })
    flush()
    expect(cargo.pick(7)).toBeNull()
    cargo.apply(f)
    expect(item(7).model[12]).toBe(3)
    dispose()
  })

  it('applies rotation, nonuniform scale and translation through capacity growth', () => {
    const { cargo, item, flush, dispose } = setup()
    const f = frame(129)
    for (let i = 0; i < f.count; i++) {
      f.positions.set([i, 0 - i, 0.7], 3 * i)
      const q = [0.2, i / f.count, -0.3, 0.7]
      f.quats.set(q.map(v => v / Math.hypot(...q)), 4 * i)
      f.halfExtents.set([0.2, 0.3, 0.4], 3 * i)
    }
    cargo.apply({ ...f, count: 1 })
    flush()
    cargo.apply(f)
    flush()
    f.quats.set([0, 1, 0, 0], 4)
    f.halfExtents[6] = 0.6
    f.positions[9] = 3.25
    cargo.apply({ ...f })
    for (let i = 0; i < f.count; i++) {
      const q = Array.from(f.quats.slice(4 * i, 4 * i + 4)) as Quat
      const { model, batch } = item(i + 1)
      expect(model.slice(12, 15)).toEqual(Array.from(f.positions.slice(3 * i, 3 * i + 3)))
      for (const sign of [-1, 1]) {
        const expected = qApply(q, [f.halfExtents[3 * i]! * sign, f.halfExtents[3 * i + 1]!, f.halfExtents[3 * i + 2]!])
        const world = apply(model, [sign * batch.mesh.max[0], batch.mesh.max[1], batch.mesh.max[2]])
        for (let j = 0; j < 3; j++) expect(world[j]).toBeCloseTo(expected[j]! + f.positions[i * 3 + j]!, 6)
      }
    }
    dispose()
  })
})
