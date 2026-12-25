import { describe, expect, it } from 'vitest'
import type { FrameDressing } from '../core/frame'
import { CargoDressings } from './cargoDressings'
import { BehaviorBus } from './behaviorBus'
import { partOutputs } from './partFrames'
import { behaviorRecord, type BehaviorRecord } from './worldTypes'
import { FrameWireDecoder, FrameWireEncoder, RecordDecoder, RecordEncoder, withProcessImage } from './frameWire'

// The worker sends partIds / dressings only as far as they changed; the client must still hand every consumer
// the same complete frame the worker built. Each case runs the pair end to end through a structured clone, the
// way postMessage carries it, and checks the client's copy against the worker's own frame.

const dressing = (anchor: number, over: Partial<FrameDressing> = {}): FrameDressing => ({
  anchor,
  id: 'film',
  min: [-0.5, 0, -0.5],
  max: [0.5, 1.2, 0.5],
  color: [0.8, 0.85, 0.9],
  opacity: 0.4,
  ...over,
})
const web = (y1: number) => ({ from: [1, 2] as [number, number], to: [3, 4] as [number, number], y0: 0.1, y1 })

describe('compact signal frames', () => {
  it('keeps the last sample immutable and reports complete changed rows to the renderer', () => {
    const decoder = new FrameWireDecoder()
    const bank = { A: true, B: false, C: true }
    decoder.accept({ tags: { bank, old: { A: true } } })
    const first = decoder.records.tags!
    const expanded = decoder.accept({ recordPatches: { tags: {
      cells: { bank: { values: '010' } }, set: { second: { On: true } }, drop: ['old'],
    } } })
    const second = decoder.records.tags!
    expect(second).toEqual({ bank: { A: false, B: true, C: false }, second: { On: true } })
    expect(expanded?.tags?.set?.bank).toBe(second.bank)
    expect(expanded?.tags?.drop).toEqual(['old'])
    expect(first.bank).toEqual({ A: true, B: false, C: true })
    decoder.accept({ recordPatches: { tags: { cells: { bank: { set: { C: true } } } } } })
    expect(decoder.records.tags!.bank).toEqual({ A: false, B: true, C: true })
    expect(decoder.records.tags!.second).toBe(second.second)
    expect(second.bank!.C).toBe(false)
    decoder.accept({ tags: { bank: { Changed: 0, Name: 'initial' } } })
    decoder.accept({ recordPatches: { tags: { cells: { bank: { values: [-0, 'new'] } } } } })
    expect(decoder.records.tags!.bank).toEqual({ Changed: -0, Name: 'new' })
  })

  it('keeps wide PLC images readable after skipped frames, rewiring and reset', () => {
    const input = new RecordDecoder<boolean>()
    const output = new RecordDecoder<number>()
    const names = Array.from({ length: 10_000 }, (_, i) => 'Lamp[' + i + ']')
    const first = Object.fromEntries(names.map(name => [name, true]))
    const numbers = Object.fromEntries(names.map(name => [name, -1]))
    const initial = withProcessImage({}, input.capture(first, undefined, false), output.capture(numbers, undefined, false))
    const dense = withProcessImage({}, input.capture(undefined, { values: '0'.repeat(names.length) }, false),
      output.capture(undefined, { values: names.map((_, i) => i) }, false))
    const sparse = withProcessImage({}, input.capture(undefined, { set: { 'Lamp[9999]': true } }, false),
      output.capture(undefined, { set: { 'Lamp[9999]': -0 } }, false))
    const held = withProcessImage({}, input.capture(undefined, undefined, true), output.capture(undefined, undefined, true))
    for (let i = 0; i < 130; i++) {
      input.capture(undefined, { set: { [names[i]!]: true } }, false)
      output.capture(undefined, { set: { [names[i]!]: -i } }, false)
    }
    const changed = withProcessImage({}, input.capture(undefined, { drop: ['Lamp[0]'], set: { New: true } }, false),
      output.capture(undefined, { set: { Added: 1 } }, false))
    expect(input.capture(undefined, undefined, false)).toBeUndefined()
    expect(output.capture(undefined, undefined, false)).toBeUndefined()
    expect(initial.inputs).toBe(first)
    expect(initial.outputs).toBe(numbers)
    expect(dense.inputs['Lamp[9999]']).toBe(false)
    expect(dense.outputs['Lamp[9999]']).toBe(9999)
    expect(sparse.inputs['Lamp[9999]']).toBe(true)
    expect(sparse.inputs['Lamp[0]']).toBe(false)
    expect(sparse.outputs['Lamp[9999]']).toBe(-0)
    expect(held.inputs).toBe(sparse.inputs)
    expect(held.outputs).toBe(sparse.outputs)
    expect(Object.keys(held.inputs)).toEqual(names)
    expect(Object.keys(changed.inputs)).toEqual([...names.slice(1), 'New'])
    expect(changed.inputs['Lamp[129]']).toBe(true)
    expect(changed.inputs['Lamp[130]']).toBe(false)
    expect(changed.outputs['Lamp[9999]']).toBe(-0)
    expect(changed.outputs['Lamp[128]']).toBe(-128)
    expect(changed.outputs.Added).toBe(1)
    expect(structuredClone(held)).toEqual(sparse)
  })

  it('retains complete tag rows and renderer patches across mixed sparse and dense samples', () => {
    const frames = new FrameWireDecoder()
    const bank = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['Lamp' + i, false]))
    frames.accept({ tags: { station: bank, small: { On: true } } })
    const dense = frames.accept({ recordPatches: { tags: { cells: { station: { values: '1'.repeat(300) } } } } })
    const first = frames.records.tags!
    frames.accept({ recordsKept: ['tags'] })
    expect(frames.records.tags).toBe(first)
    const sparse = frames.accept({ recordPatches: { tags: {
      set: { small: { On: false } }, cells: { station: { set: { Lamp299: false } } },
    } } })
    const second = frames.records.tags!
    frames.accept({ recordPatches: { tags: { drop: ['small'], cells: { station: { set: { Lamp1: false } } } } } })
    const third = frames.records.tags!
    frames.accept({ recordPatches: { tags: { set: { station: { New: true } } } } })
    expect(frames.records.tags).toEqual({ station: { New: true } })
    expect(first.station!.Lamp299).toBe(true)
    expect(first.station).toBe(dense?.tags?.set?.station)
    expect(second.station).toBe(sparse?.tags?.set?.station)
    expect(second.station!.Lamp299).toBe(false)
    expect(second.station!.Lamp1).toBe(true)
    expect(second.small).toEqual({ On: false })
    expect(third.small).toBeUndefined()
    expect(third.station!.Lamp1).toBe(false)
    expect(third.station!.Lamp299).toBe(false)
    expect(structuredClone(third)).toEqual(third)
    expect(Object.keys(third.station!)).toEqual(Object.keys(bank))
    expect(Object.entries(structuredClone(sparse)!.tags!.set!.station as object)).toEqual(Object.entries(second.station!))
    frames.accept({ recordPatches: { tags: { cells: { station: { values: '0' } } } } })
    expect(frames.records.tags).toEqual({ station: { New: false } })
  })

  it('checks pending PLC columns without reading a snapshot', () => {
    const decoder = new RecordDecoder<boolean>()
    const bits = '0'.repeat(256)
    decoder.capture(Object.fromEntries(Array.from(bits, (_, i) => ['bit' + i, true])), undefined, false)
    decoder.capture(undefined, { values: bits }, false)
    expect(() => decoder.capture(undefined, { values: bits.slice(1) }, false)).toThrow('Invalid signal column')
    expect(() => decoder.capture(undefined, { values: bits.slice(1) + 'X' }, false)).toThrow('Invalid Boolean signal column')
    expect(decoder.value?.bit0).toBe(false)
  })

  it('rejects a missing baseline, a different width or a corrupt Boolean column', () => {
    const decoder = new RecordDecoder<boolean>()
    const apply = (values: string) => decoder.accept(undefined, { values }, false)
    expect(() => apply('0')).toThrow('Invalid signal column')
    decoder.accept({ A: false, B: true }, undefined, false)
    expect(() => apply('0')).toThrow('Invalid signal column')
    expect(() => apply('10x')).toThrow('Invalid signal column')
    expect(() => apply('1x')).toThrow('Invalid Boolean signal column')
    expect(apply('10')).toEqual({ A: true, B: false })
    expect(() => new FrameWireDecoder().accept({ recordPatches: { tags: { cells: {
      absent: { values: '10' },
    } } } })).toThrow('Missing signal baseline')
  })
})

function link() {
  const enc = new FrameWireEncoder()
  const dec = new FrameWireDecoder()
  const send = (partIds: (string | null)[], dressings?: FrameDressing[]) => {
    const wire = structuredClone(enc.encode(partIds, dressings))
    dec.accept(wire)
    // the invariant every case rests on: the client now holds exactly what the worker had
    expect(dec.partIds).toEqual(partIds)
    expect(dec.dressings).toEqual(dressings === undefined ? undefined : structuredClone(dressings))
    return wire
  }
  return { enc, dec, send }
}

describe('frame wire: partIds + dressings cross the worker boundary only as far as they changed', () => {
  it('sends in full first, then nothing but a Kept flag and an empty patch while the content holds', () => {
    const { send } = link()
    const d = [dressing(7), dressing(8)]
    expect(send(['a', null, 'b'], d)).toEqual({ partIds: ['a', null, 'b'], dressings: d })
    // equal content in fresh objects: nothing to send
    expect(send(['a', null, 'b'], [dressing(7), dressing(8)])).toEqual({ partIdsKept: true, dressingsPatch: { length: 2, changed: [] } })
  })

  it('compares equal layouts only once after the publisher rebuilds its tables', () => {
    const enc = new FrameWireEncoder()
    let reads = 0
    const observed = new Proxy(['a', null], {
      get(target, key, receiver) {
        if (key === '0') reads++
        return Reflect.get(target, key, receiver)
      },
    })
    const send = (ids: readonly (string | null)[]) => enc.encode(ids, undefined, ids, undefined, ids)
    send(['a', null])
    const kept = { partIdsKept: true, shapesKept: true, loadsKept: true }
    expect(send(observed)).toEqual(kept)
    expect(reads).toBe(3)
    expect(send(observed)).toEqual(kept)
    expect(reads).toBe(3)
  })

  it('an owner change with the same box count is sent (content, not length, decides)', () => {
    const { send } = link()
    send(['a', 'b'])
    expect(send(['a', 'c'])).toEqual({ partIds: ['a', 'c'] })
  })

  it('keeps a web for one tick and follows reordered, skipped and repeated snapshots', () => {
    const cargo = new CargoDressings()
    const enc = new FrameWireEncoder()
    const dec = new FrameWireDecoder()
    const publish = () => {
      const list = cargo.snapshot()
      const msg = structuredClone(enc.encode([], list))
      dec.accept(msg)
      expect(dec.dressings).toEqual(list)
      return msg
    }
    cargo.set(dressing(1))
    cargo.set(dressing(2))
    cargo.set(dressing(3))
    const initial = cargo.snapshot()
    publish()
    expect(cargo.snapshot()).toBe(initial)
    expect(publish().dressingsPatch?.changed).toEqual([])
    cargo.set(dressing(3, { web: web(1) }))
    cargo.set(dressing(1, { web: web(2) }))
    cargo.set(dressing(3, { web: web(3) }))
    const wrapped = cargo.snapshot()!
    expect(publish().dressingsPatch?.changed.map(([i]) => i)).toEqual([0, 2])
    expect(initial![0]!.web).toBeUndefined()
    cargo.clearWebs()
    expect(publish().dressingsPatch?.changed.map(([i]) => i)).toEqual([0, 2])
    expect(wrapped[2]!.web).toEqual(web(3))
    cargo.set(dressing(1, { opacity: 0.9 }))
    cargo.snapshot()
    cargo.set(dressing(2, { opacity: 0.8 }))
    expect(publish().dressingsPatch?.changed.map(([i]) => i)).toEqual([0, 1])
    cargo.set(dressing(1, { id: 'label', web: web(4) }))
    publish()
    expect(dec.dressings!.map(d => d.anchor)).toEqual([1, 1, 2, 3])
    cargo.delete(1)
    cargo.clearWebs()
    publish()
    enc.reset()
    expect(publish().dressings).toHaveLength(2)
    cargo.delete(2)
    cargo.delete(3)
    publish()
  })

  it('the demo case: one of many dressings is being wrapped - only that entry crosses', () => {
    const { send } = link()
    const live = Array.from({ length: 50 }, (_, i) => dressing(i))
    send(['x'], live)
    for (const y1 of [0.5, 0.6, 0.7]) {
      live[31]!.web = web(y1) // the world mutates its live object in place (identity is unchanged)
      expect(send(['x'], live).dressingsPatch).toEqual({ length: 50, changed: [[31, live[31]]] })
    }
    delete live[31]!.web // the wrap finishes
    expect(send(['x'], live).dressingsPatch?.changed.map(([i]) => i)).toEqual([31])
  })

  it('entries inserted or removed mid-list stay exact (shifted indices re-send)', () => {
    const { send } = link()
    send(['x'], [dressing(1), dressing(2), dressing(3)])
    send(['x'], [dressing(1), dressing(9), dressing(2), dressing(3)]) // insert
    send(['x'], [dressing(1), dressing(3)]) // remove two
    send(['x'], [dressing(1), dressing(3)])
  })

  it('a patch never mutates the array a consumer already holds', () => {
    const { dec, send } = link()
    send(['x'], [dressing(1), dressing(2)])
    const held = dec.dressings!
    send(['x'], [dressing(1), dressing(2, { opacity: 0.9 })])
    expect(held[1]!.opacity).toBe(0.4)
    expect(dec.dressings).not.toBe(held)
  })

  it('dressings going away clears the client copy, and coming back is sent in full', () => {
    const { send } = link()
    send(['x'], [dressing(1)])
    expect(send(['x'])).toEqual({ partIdsKept: true })
    expect(send(['x'], [dressing(1)])).toEqual({ partIdsKept: true, dressings: [dressing(1)] })
  })

  it('a reset (new world) sends both in full again even when unchanged', () => {
    const { enc, send } = link()
    send(['a'], [dressing(1)])
    enc.reset()
    expect(send(['a'], [dressing(1)])).toEqual({ partIds: ['a'], dressings: [dressing(1)] })
  })

  it('an empty scene round-trips (no boxes, nothing dressed)', () => {
    const { send } = link()
    expect(send([])).toEqual({ partIds: [] })
    expect(send([])).toEqual({ partIdsKept: true })
  })
})

describe("each body's own shape (core/cargoBody.ts)", () => {
  const ref = (packageId: string, size: number) => ({ packageId, params: { size } })

  it('keeps only the current sampled shapes across complete Rust layouts', () => {
    const dec = new FrameWireDecoder()
    const first = { a: ref('oip.box', 1) }
    dec.accept({ shapes: ['a'], shapeRefs: first })
    const old = dec.shapeRefs
    const next = { b: ref('oip.box', 2) }
    dec.accept({ shapes: ['b'], shapeRefs: next })
    dec.accept({ shapesKept: true })
    expect(dec.shapeRefs).toEqual(next)
    expect(dec.shapes).toEqual(['b'])
    expect(old).toEqual(first)
    dec.accept({ shapes: [], shapeRefs: {} })
    expect(dec.shapeRefs).toEqual({})
  })

  it('sends the shapes like partIds, and each shape ref once', () => {
    const enc = new FrameWireEncoder()
    const dec = new FrameWireDecoder()
    const send = (shapes: (string | null)[] | undefined, refs?: Record<string, ReturnType<typeof ref>>) => {
      const wire = structuredClone(enc.encode([], undefined, shapes, refs))
      dec.accept(wire)
      expect(dec.shapes).toEqual(shapes)
      return wire
    }
    const first = send(['a', null], { a: ref('acme.drum', 1) })
    expect(first.shapes).toEqual(['a', null])
    expect(first.shapeRefsNew).toEqual({ a: ref('acme.drum', 1) })
    // unchanged: neither the shapes nor the ref go again
    const second = send(['a', null], { a: ref('acme.drum', 1) })
    expect(second.shapesKept).toBe(true)
    expect(second.shapeRefsNew).toBeUndefined()
    // a new shape: only its ref goes, and the client holds both
    const third = send(['a', 'b'], { a: ref('acme.drum', 1), b: ref('acme.drum', 2) })
    expect(third.shapeRefsNew).toEqual({ b: ref('acme.drum', 2) })
    expect(dec.shapeRefs).toEqual({ a: ref('acme.drum', 1), b: ref('acme.drum', 2) })
    // no body with its own shape: none on the wire, and the client drops its shapes (its refs stay for the run)
    expect(send(undefined, { a: ref('acme.drum', 1), b: ref('acme.drum', 2) })).toEqual({ partIdsKept: true })
  })

  it('holds as many refs as there are bodies with one of their own, however many have passed', () => {
    const enc = new FrameWireEncoder()
    const dec = new FrameWireDecoder()
    let most = 0
    for (let n = 0; n < 2000; n++) {
      const shapes = Array.from({ length: 10 }, (_, i) => 'box ' + (n + i))
      const refs = Object.fromEntries(shapes.map((key, i) => [key, ref('oip.box', n + i)]))
      dec.accept(structuredClone(enc.encode([], undefined, shapes, refs)))
      most = Math.max(most, Object.keys(dec.shapeRefs).length)
      for (const key of shapes) expect(dec.shapeRefs[key]).toEqual(refs[key])
    }
    expect(most).toBeLessThan(100)
    // A body that comes back after its ref was dropped brings it again.
    dec.accept(structuredClone(enc.encode([], undefined, ['box 3'], { 'box 3': ref('oip.box', 3) })))
    expect(dec.shapeRefs['box 3']).toEqual(ref('oip.box', 3))
  })

  it('sends the loads like the shapes: in full when they change, Kept while they hold, absent when none', () => {
    const enc = new FrameWireEncoder()
    const dec = new FrameWireDecoder()
    const send = (loads: (string | null)[] | undefined) => {
      const wire = structuredClone(enc.encode([], undefined, undefined, undefined, loads))
      dec.accept(wire)
      expect(dec.loads).toEqual(loads)
      return wire
    }
    expect(send(['oip.unit-load', null]).loads).toEqual(['oip.unit-load', null])
    expect(send(['oip.unit-load', null]).loadsKept).toBe(true)
    expect(send([null, 'oip.unit-load']).loads).toEqual([null, 'oip.unit-load'])
    expect(send(undefined).loads).toBeUndefined()
    enc.reset()
    expect(send(['oip.unit-load']).loads).toEqual(['oip.unit-load'])
  })

  it('sends every ref again after a reset (a new world)', () => {
    const enc = new FrameWireEncoder()
    enc.encode([], undefined, ['a'], { a: ref('acme.drum', 1) })
    enc.reset()
    expect(enc.encode([], undefined, ['a'], { a: ref('acme.drum', 1) }).shapeRefsNew).toEqual({ a: ref('acme.drum', 1) })
  })
})

describe('a record that crosses only as far as it changed', () => {
  /** send `record` through a fresh wire copy, as postMessage would, and give the receiver's whole copy */
  const wire = (): { send: (record: Record<string, unknown> | undefined) => { got: Readonly<Record<string, unknown>> | undefined; how: string } } => {
    const encoder = new RecordEncoder()
    const decoder = new RecordDecoder<unknown>()
    return {
      send: (record) => {
        const sent = structuredClone(encoder.encode(record))
        const how = typeof sent === 'string' ? sent : 'patch' in sent ? 'patch' : 'whole'
        const got = decoder.accept(typeof sent !== 'string' && 'whole' in sent ? sent.whole : undefined, typeof sent !== 'string' && 'patch' in sent ? sent.patch : undefined, sent === 'kept')
        return { got, how }
      },
    }
  }

  it('sends empty records and forgets removed keys even when the record stays the same size', () => {
    const { send } = wire()
    expect(send({})).toEqual({ how: 'whole', got: {} })
    expect(send({ a: 1 }).how).toBe('whole')
    expect(send({ b: 2 })).toEqual({ how: 'whole', got: { b: 2 } })
    expect(send({ b: 2 }).how).toBe('kept')
    expect(send({ a: 1 })).toEqual({ how: 'whole', got: { a: 1 } })
  })

  it('preserves signed zero and distinguishes scalar types', () => {
    const { send } = wire()
    send({ a: NaN, b: -0, c: false })
    expect(send({ a: Infinity, b: -0, c: false }).how).toBe('kept')
    expect(send({ a: Infinity, b: 0, c: false }).how).toBe('patch')
    expect(send({ a: 1, b: '0', c: 'false' }).got).toEqual({ a: 1, b: '0', c: 'false' })
  })

  it('goes whole first, then not at all while nothing changes, then as the entries that did', () => {
    const { send } = wire()
    const lamps = { eye1: { on: false }, eye2: { on: false }, eye3: { on: true } }
    expect(send(lamps)).toEqual({ got: lamps, how: 'whole' })
    expect(send(lamps)).toEqual({ got: lamps, how: 'kept' })
    lamps.eye2.on = true // the world changes its records in place
    expect(send(lamps)).toEqual({ got: lamps, how: 'patch' })
    expect(send(lamps).how).toBe('kept')
  })

  it("keeps the receiver's copy listing its keys as the sender's does", () => {
    const { send } = wire()
    let record: Record<string, number> = { a: 1, b: 2, c: 3 }
    send(record)
    record = { a: 1, c: 4 } // one dropped, one changed
    let r = send(record)
    expect(r.how).toBe('patch')
    expect(Object.entries(r.got!)).toEqual(Object.entries(record))
    record = { a: 1, b0: 9, c: 4 } // a new key, in the middle
    r = send(record)
    expect(r.how).toBe('whole')
    expect(Object.entries(r.got!)).toEqual(Object.entries(record))
    expect(send({}).got).toEqual({})
  })

  it('hands on a new object when the record changed, and the same entries where they did not', () => {
    const { send } = wire()
    const first = send({ a: { v: 1 }, b: { v: 2 } }).got!
    const same = send({ a: { v: 1 }, b: { v: 2 } }).got!
    expect(same).toBe(first)
    const next = send({ a: { v: 1 }, b: { v: 3 } }).got!
    expect(next).not.toBe(first)
    expect(next['a']).toBe(first['a'])
    expect(next['b']).toEqual({ v: 3 })
    expect(first['b']).toEqual({ v: 2 }) // the last frame's copy is not changed under whoever holds it
  })

  it('is no record again when the frame has none, and whole when it comes back', () => {
    const { send } = wire()
    send({ a: 1 })
    expect(send(undefined)).toEqual({ got: undefined, how: 'none' })
    expect(send({ a: 1 })).toEqual({ got: { a: 1 }, how: 'whole' })
  })

  it('gives the receiver every frame the sender had, over a long run of small changes', () => {
    const { send } = wire()
    const parts = Array.from({ length: 60 }, (_, i) => `part${i}`)
    const record: Record<string, Record<string, number | boolean>> = Object.fromEntries(parts.map((p, i) => [p, { speed: i, on: false }]))
    let seed = 7
    const random = (n: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n
    for (let frame = 0; frame < 300; frame++) {
      const touched = random(4)
      for (let k = 0; k < touched; k++) {
        const p = parts[random(parts.length)]!
        if (random(10) === 0) delete record[p]
        else record[p] = { speed: random(50), on: random(2) === 0 }
      }
      const { got } = send(record)
      expect(JSON.stringify(got), `frame ${frame}`).toBe(JSON.stringify(record))
    }
  })
})

describe("a frame's records by part", () => {
  const writer = (partId: string) => behaviorRecord(1, [0, 0, 0], [1, 0, 0], null, { partId })

  it('resamples a shared readout on each publication and detects entries splitting apart', () => {
    const encoder = new RecordEncoder()
    const shared = { speed: 1 }
    const values = { a: shared, b: shared, c: { speed: 2 } }
    expect(encoder.encode(values)).toEqual({ whole: values })
    shared.speed = 3
    expect(encoder.encode(values)).toEqual({ patch: { set: { a: shared, b: shared } } })
    values.b = { speed: 0 }
    expect(encoder.encode(values)).toEqual({ patch: { set: { b: values.b } } })
    expect(encoder.encode(values)).toBe('kept')
  })

  it('keeps publications independent through inspections, late writes, clears and reattachment', () => {
    const bus = new BehaviorBus()
    const a = { ...writer('a'), lamps: { lit: true } }
    const b = { ...writer('b'), lamps: { lit: false }, displays: { count: 0 } }
    bus.add(a)
    bus.add(b)
    const encoder = new FrameWireEncoder()
    const decoder = new FrameWireDecoder()
    const publish = () => {
      const expected = partOutputs(bus.behaviors, bus.conveyorSpeeds)
      const sent = encoder.encodeParts(bus, undefined)
      decoder.accept(sent)
      expect(decoder.records).toEqual(expected)
      return sent
    }
    const first = publish()
    a.lamps = { lit: false }
    bus.noteCommands('a')
    const inspection = partOutputs(bus.behaviors, bus.conveyorSpeeds)
    publish()
    expect(first.lamps?.a?.lit).toBe(true)
    a.lamps = { lit: true }
    a.displays = { count: 1 }
    bus.noteCommands('a')
    publish()
    expect(inspection.lamps?.a?.lit).toBe(false)
    expect(Object.keys(decoder.records.displays!)).toEqual(['a', 'b'])
    a.displays = {}
    bus.noteCommands('a')
    publish()
    expect(decoder.records.displays).toEqual({ b: { count: 0 } })
    bus.detach([a])
    bus.add(a)
    publish()
    expect(Object.keys(decoder.records.lamps!)).toEqual(['b', 'a'])
    encoder.reset()
    expect(publish().lamps).toEqual(decoder.records.lamps)
  })

  it('only rechecks lights and cup edges when their commands change between poses', () => {
    const bus = new BehaviorBus()
    let reads = 0
    let on = false
    const arm = { ...writer('arm'), joints: { lift: 0 },
      get lamps() { reads++; return { cup: on } },
      get squash() { reads++; return { cup: { time: 1, target: on ? 1 as const : 0 as const, from: 0 } } },
    }
    bus.add(arm)
    const encoder = new FrameWireEncoder()
    const decoder = new FrameWireDecoder()
    const publish = () => decoder.accept(structuredClone(encoder.encodeParts(bus, undefined)))
    publish()
    const first = decoder.records
    reads = 0
    arm.joints.lift = 1
    bus.noteCommands('arm', false)
    publish()
    expect(reads).toBe(0)
    expect(decoder.records.joints?.arm?.lift).toBe(1)
    expect(first.joints?.arm?.lift).toBe(0)
    on = true
    bus.noteCommands('arm')
    bus.noteCommands('arm', false)
    publish()
    expect(decoder.records.lamps?.arm?.cup).toBe(true)
    expect(decoder.records.squash?.arm?.cup?.target).toBe(1)
  })

  it('compares tag values exactly even when a part reuses its output object', () => {
    const encoder = new FrameWireEncoder()
    const probe = { Reading: 0, Enabled: false, Name: 'probe' }
    const send = () => encoder.encodeRecords({ tags: { probe } })
    send()
    probe.Reading = -0
    expect(send().recordPatches?.tags?.set).toEqual({ probe: { ...probe, Reading: -0 } })
    expect(send().recordsKept).toEqual(['tags'])
    probe.Enabled = true
    expect(send().recordPatches?.tags?.set).toEqual({ probe })
    probe.Name = 'other'
    expect(send().recordPatches?.tags?.set).toEqual({ probe })
  })

  it('compares mutable and shared joints in key order with wire number equality', () => {
    const encoder = new FrameWireEncoder()
    const send = (arm: Record<string, number>) => encoder.encodeRecords({ joints: { arm } })
    const commands = { turn: 0, lift: NaN }
    send(commands)
    commands.turn = -0
    commands.lift = Infinity
    expect(send(commands).recordsKept).toEqual(['joints'])
    commands.turn = 1
    expect(send(commands).recordPatches?.joints?.set).toEqual({ arm: commands })
    const shared = Object.freeze({ lift: Infinity, turn: 1 })
    expect(send(shared).recordPatches?.joints?.set).toEqual({ arm: shared })
    expect(send(shared).recordsKept).toEqual(['joints'])
    expect(send({ ...shared }).recordsKept).toEqual(['joints'])
  })

  it('does not read a sleeping part again while another writer updates its value', () => {
    const bus = new BehaviorBus()
    let reads = 0
    const idle = { ...writer('idle'), get joints() { reads++; return { x: 0 } } }
    const moving = { ...writer('moving'), joints: { x: 1 } }
    bus.add(idle)
    bus.add(moving)
    const encoder = new FrameWireEncoder()
    encoder.encodeParts(bus, undefined)
    reads = 0
    moving.joints = { x: 2 }
    bus.noteCommands('moving')
    const next = encoder.encodeParts(bus, undefined)
    expect(next.recordPatches?.joints?.set).toEqual({ moving: { x: 2 } })
    expect(reads).toBe(0)

    moving.squash = { vacuum: { time: 1, target: 1, from: 0 } }
    bus.noteCommands('moving')
    const grip = encoder.encodeParts(bus, undefined)
    expect(grip.squash).toEqual({ moving: moving.squash })
    moving.squash = {}
    bus.noteCommands('moving')
    const release = encoder.encodeParts(bus, undefined)
    expect(release.squash).toBeUndefined()
    expect(release.recordsKept).not.toContain('squash')
    expect(grip.squash?.moving?.vacuum?.target).toBe(1)
    expect(reads).toBe(0)
  })

  it('reuses a complete delivery in part order and retains earlier deliveries', () => {
    const reader = new RecordDecoder<number>()
    const first = reader.accept({ a: 0, b: 0 }, undefined, false)
    const set = { a: 1, b: 2 }
    expect(reader.accept(undefined, { set }, false)).toBe(set)
    const next = reader.accept(undefined, { set: { b: 3, a: 4 } }, false)!
    expect(Object.entries(next)).toEqual([['a', 4], ['b', 3]])
    expect(reader.accept(undefined, { set: { c: 5, a: 6 } }, false)).toEqual({ a: 6, b: 3, c: 5 })
    expect(reader.accept(undefined, { drop: ['b'], set: { a: 7 } }, false)).toEqual({ a: 7, c: 5 })
    expect(set).toEqual({ a: 1, b: 2 })
    expect(first).toEqual({ a: 0, b: 0 })
  })

  it('reads only the nominated entries and preserves order through drops and additions', () => {
    const encoder = new RecordEncoder()
    const decoder = new RecordDecoder<number>()
    let reads = 0
    const record: Record<string, number> = { get a() { reads++; return 1 }, b: 2, c: 3, d: 4 }
    const pass = (...ids: string[]) => {
      const msg = structuredClone(encoder.encode(record, new Set(ids)))
      return decoder.accept(typeof msg === 'object' && 'whole' in msg ? msg.whole : undefined,
        typeof msg === 'object' && 'patch' in msg ? msg.patch : undefined, msg === 'kept')
    }
    const first = pass()
    reads = 0
    delete record.b
    record.c = 5
    expect(pass('c', 'b')).toEqual({ a: 1, c: 5, d: 4 })
    expect(pass()).toEqual({ a: 1, c: 5, d: 4 })
    expect(reads).toBe(0)
    expect(first?.b).toBe(2)
    record.b = 8
    expect(Object.keys(pass('b')!)).toEqual(['a', 'c', 'd', 'b'])
    encoder.reset()
    expect(pass()).toEqual(record)
  })

  it('collects changes across ticks and keeps watching marks on an unchanged beam hit', () => {
    const bus = new BehaviorBus()
    const eye = { partId: 'eye' } as BehaviorRecord
    bus.add(eye)
    const marks = { batch: 1 }
    bus.setBeams(eye, { lens: { hit: true, distance: 1, color: [1, 1, 1], marks } })
    const encoder = new FrameWireEncoder()
    const decoder = new FrameWireDecoder()
    const publish = () => {
      const frame = { beamHits: { eye: eye.beamHits!, other: {} } }
      decoder.accept(structuredClone(encoder.encodeRecords(frame, bus.drainFrameChanges())))
      return decoder.records.beamHits
    }
    const first = publish()
    marks.batch++
    expect(publish()?.eye?.lens?.marks?.batch).toBe(2)
    expect(first?.eye?.lens?.marks?.batch).toBe(1)
    bus.partsPhase(true)
    bus.setPartTags(eye, { seen: true })
    bus.noteCommands('lamp')
    bus.setConveyorSpeed('belt', 1)
    bus.setConveyorSpeed('belt', 2)
    bus.partsPhase(false)
    expect(bus.drainFrameChanges()).toEqual({
      commands: new Set(['lamp']), lamps: new Set(['lamp']), tags: new Set(['eye']), speeds: new Set(['belt']), beams: new Set(['eye']),
    })
    bus.detach([eye])
    expect(bus.drainFrameChanges()).toBeUndefined()
    expect(bus.drainFrameChanges()?.beams.size).toBe(0)
  })

  it('reach the client whole on every frame, sent as far as each changed', () => {
    const encoder = new FrameWireEncoder()
    const decoder = new FrameWireDecoder()
    const frame = {
      lamps: { eye1: { on: false }, eye2: { on: true } },
      tags: { belt1: { run: true, speed: 1.2 }, eye1: { seen: false } },
      conveyorSpeeds: { belt1: 1.2 },
    }
    const pass = (f: Parameters<FrameWireEncoder['encodeRecords']>[0]): ReturnType<FrameWireEncoder['encodeRecords']> => {
      const sent = structuredClone(encoder.encodeRecords(f))
      decoder.accept(sent)
      return sent
    }
    expect(pass(frame)).toEqual(frame)
    expect(decoder.records).toEqual(frame)
    // nothing changed: nothing but the names crosses
    expect(pass(frame)).toEqual({ recordsKept: ['lamps', 'tags', 'conveyorSpeeds'] })
    expect(decoder.records).toEqual(frame)
    // one sensor sees a box
    frame.tags.eye1.seen = true
    frame.lamps.eye1.on = true
    expect(pass(frame)).toEqual({ recordsKept: ['conveyorSpeeds'], recordPatches: { lamps: { set: { eye1: { on: true } } }, tags: { set: { eye1: { seen: true } } } } })
    expect(decoder.records).toEqual(frame)
    // a record the frame no longer has is gone from the client's too
    const { conveyorSpeeds: _gone, ...rest } = frame
    pass(rest)
    expect(decoder.records).toEqual(rest)
    // a new world starts whole
    encoder.reset()
    expect(pass(rest)).toEqual(rest)
  })
})

it('patches a single beam by value across distance, color, mark and array changes', () => {
  const encoder = new FrameWireEncoder()
  const decoder = new FrameWireDecoder()
  const lens = { hit: true, distance: 1, color: [1, 0, 0] as [number, number, number] }
  const beamHits = { eye: { lens }, other: { lens } }
  const publish = () => {
    const wire = encoder.encodeRecords({ beamHits })
    decoder.accept(structuredClone(wire))
    expect(decoder.records.beamHits).toEqual(beamHits)
    return wire
  }
  publish()
  expect(publish().recordsKept).toContain('beamHits')
  const previous = decoder.records.beamHits!
  lens.distance = 0.5
  expect(publish().recordPatches?.beamHits).toBeDefined()
  lens.color[1] = 1
  publish()
  expect(previous.eye!.lens).toEqual({ hit: true, distance: 1, color: [1, 0, 0] })
  const marks = { code: 1 }
  Object.assign(lens, { marks })
  publish()
  marks.code++
  publish()
  Object.assign(beamHits.eye, { second: { ...lens, distance: 2 } })
  publish()
})
