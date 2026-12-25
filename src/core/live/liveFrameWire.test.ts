import { describe, expect, it } from 'vitest'
import type { BoxFrame, FrameDressing } from '../frame'
import { PARCEL_VERTICES } from '../parcelMesh'
import { LiveFrameDecoder, LiveFrameEncoder } from './liveFrameWire'

interface Body {
  id: number
  pos: [number, number, number]
  quat?: [number, number, number, number]
  partId?: string | null
  shape?: string | null
  kind?: number
}

function frameOf(bodies: Body[], simTime: number, extra: Partial<BoxFrame> = {}): BoxFrame {
  const n = bodies.length
  const f: BoxFrame = {
    count: n,
    ids: new Uint32Array(bodies.map((b) => b.id)),
    positions: new Float32Array(bodies.flatMap((b) => b.pos)),
    quats: new Float32Array(bodies.flatMap((b) => b.quat ?? [0, 0, 0, 1])),
    halfExtents: new Float32Array(bodies.flatMap(() => [0.2, 0.15, 0.1])),
    colors: new Float32Array(bodies.flatMap((b) => [b.id / 100, 0.5, 1])),
    kinds: new Uint8Array(bodies.map((b) => b.kind ?? 0)),
    partIds: bodies.map((b) => b.partId ?? null),
    simTime,
    ...extra,
  }
  if (bodies.some((b) => b.shape)) f.shapes = bodies.map((b) => b.shape ?? null)
  return f
}

function bodiesOf(f: BoxFrame): Map<number, { pos: number[]; quat: number[]; partId: string | null; kind: number }> {
  const out = new Map<number, { pos: number[]; quat: number[]; partId: string | null; kind: number }>()
  for (let i = 0; i < f.count; i++) {
    out.set(f.ids[i]!, {
      pos: Array.from(f.positions.subarray(i * 3, i * 3 + 3)),
      quat: Array.from(f.quats.subarray(i * 4, i * 4 + 4)),
      partId: f.partIds[i] ?? null,
      kind: f.kinds[i]!,
    })
  }
  return out
}

/** every body in `got` is within the wire's precision of `want` (0.5 mm, and a rotation within ~0.02 degrees) */
function expectSameBodies(got: BoxFrame, want: BoxFrame): void {
  const a = bodiesOf(got)
  const b = bodiesOf(want)
  expect([...a.keys()].sort()).toEqual([...b.keys()].sort())
  for (const [id, w] of b) {
    const g = a.get(id)!
    for (let k = 0; k < 3; k++) expect(Math.abs(g.pos[k]! - w.pos[k]!)).toBeLessThan(0.0006)
    const dot = Math.abs(g.quat.reduce((s, x, k) => s + x * w.quat[k]!, 0))
    expect(dot).toBeGreaterThan(0.99999)
    expect(g.partId).toBe(w.partId)
    expect(g.kind).toBe(w.kind)
  }
}

describe('live frame wire', () => {
  it('keeps the version 1 empty delta byte for byte', () => {
    const packet = Uint8Array.of(1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
    expect(new LiveFrameEncoder().encode(frameOf([], 0))).toEqual(packet)
    const d = new LiveFrameDecoder()
    expect(d.apply(packet)).toBe('applied')
    expect(d.frame().deformations).toBeUndefined()
  })

  it('preserves v1 pose bytes for rounding ties, high ids and 33-bit zigzag deltas', () => {
    const enc = new LiveFrameEncoder('recording')
    const frame = frameOf([
      { id: 0xffffffff, pos: [209000, -.03125, .5], quat: [-1, 0, 0, 0] },
      { id: 0, pos: [-.03125, .03125, 1.5], quat: [.5, -.5, .5, -.5] },
    ], 0)
    const first = enc.encode(frame)
    // The v1 wire stores all metadata first, then the poses and an empty tail.
    const poses = Uint8Array.of(2,
      255, 255, 255, 255, 15, 128, 250, 150, 201, 15, 239, 4, 144, 78, 0, 0, 0, 0, 0, 0, 0,
      0, 239, 4, 242, 4, 176, 234, 1, 0, 126, 165, 130, 90, 126, 165, 0)
    expect(first.slice(-poses.length)).toEqual(poses)
    const dec = new LiveFrameDecoder()
    dec.apply(first)
    const before = dec.frame()
    frame.positions[0] = -209000
    frame.quats.set([.35, .1, .4, -.9])
    frame.simTime = 1
    const update = Uint8Array.of(1, 1, 2, 0, 0, 0, 0, 0, 0, 240, 63, 0, 0, 1,
      255, 255, 255, 255, 15, 255, 243, 173, 146, 31, 0, 0, 3, 169, 195, 195, 238, 11, 187, 0)
    expect(enc.encode(frame, null, Uint32Array.of(0))).toEqual(update)
    expect(dec.apply(update)).toBe('applied')
    expect(before.positions[0]).toBe(209000)
    expect(dec.frame().positions[0]).toBe(-209000)
    const late = new LiveFrameDecoder()
    late.apply(enc.snapshot())
    expect(late.frame()).toEqual(dec.frame())
  })

  it('rejects malformed pose data before reading the tail', () => {
    const packet = new LiveFrameEncoder().encode(frameOf([{ id: 1, pos: [0, 0, 0] }], 0))
    const decode = (bytes: Uint8Array) => new LiveFrameDecoder().apply(bytes)
    expect(() => decode(packet.slice(0, -2))).toThrow(/ends early/)
    const invalid = packet.slice()
    invalid[packet.length - 8] = 4
    expect(() => decode(invalid)).toThrow(/quaternion/)
    invalid.fill(255, packet.length - 12)
    expect(() => decode(invalid)).toThrow(/pose integer/)
  })

  it('updates parcel vertices independently of rigid poses and retains each historical mesh', () => {
    const enc = new LiveFrameEncoder()
    const dec = new LiveFrameDecoder()
    const bodies: Body[] = [{ id: 7, pos: [1, 0, 0] }, { id: 3, pos: [2, 0, 0] }]
    const meshes = bodies.map(({ id }) => ({ id, positions: new Float32Array(3 * PARCEL_VERTICES).fill(id) }))
    const first = enc.encode(frameOf(bodies, 0, { deformations: meshes }))
    dec.apply(first)
    const retained = dec.frame().deformations!
    const stationary = enc.encode(frameOf(bodies, 1, { deformations: meshes }))
    expect(stationary.length).toBeLessThan(32)
    dec.apply(stationary)
    const positions = meshes[0]!.positions
    positions[4] = -2
    const moved = enc.encode(frameOf(bodies, 2, { deformations: meshes }), null, new Uint32Array())
    expect(moved.length).toBeLessThan(positions.byteLength + 64)
    dec.apply(moved)
    expect(retained[0]!.positions[4]).toBe(7)
    expect(dec.frame().deformations?.[1]).toBe(retained[1])
    expect(dec.frame().deformations).toEqual(meshes)
    positions[4] = 8
    const late = new LiveFrameDecoder()
    late.apply(enc.snapshot())
    expect(late.frame().deformations?.[0]?.positions[4]).toBe(-2)
    const remove = enc.encode(frameOf(bodies.slice(1), 3, { deformations: meshes.slice(1) }))
    for (const d of [late, dec]) {
      d.apply(remove)
      expect(d.frame().deformations).toEqual(meshes.slice(1))
    }
    dec.apply(enc.encode(frameOf(bodies.slice(1), 4)))
    expect(dec.frame().deformations).toBeUndefined()
    late.apply(enc.snapshot())
    expect(late.frame().deformations).toBeUndefined()
  })

  it('sends the code printed on a box once, and to a client that joins late', () => {
    const enc = new LiveFrameEncoder(), dec = new LiveFrameDecoder(), late = new LiveFrameDecoder()
    const bodies: Body[] = [{ id: 4, pos: [0, 0, 0] }, { id: 7, pos: [1, 0, 0] }]
    const labels = ['A-1', null]
    const first = enc.encode(frameOf(bodies, 0, { labels }))
    dec.apply(first)
    expect(dec.frame().labels).toEqual(labels)
    const same = enc.encode(frameOf(bodies, 1, { labels }))
    expect(new TextDecoder().decode(first)).toContain('A-1')
    expect(new TextDecoder().decode(same)).not.toContain('A-1')
    dec.apply(same)
    late.apply(enc.snapshot())
    for (const d of [dec, late]) expect(d.frame().labels).toEqual(labels)
    dec.apply(enc.encode(frameOf([bodies[1]!, { id: 9, pos: [2, 0, 0] }], 2, { labels: [null, '20417'] })))
    expect(dec.frame().labels).toEqual([null, '20417'])
  })

  it('rejects malformed mesh payloads before publishing vertices', () => {
    const positions = new Float32Array(3 * PARCEL_VERTICES)
    const frame = frameOf([{ id: 7, pos: [0, 0, 0] }], 0, { deformations: [{ id: 7, positions }] })
    const packet = new LiveFrameEncoder().encode(frame)
    const decode = (bytes: Uint8Array) => new LiveFrameDecoder().apply(bytes)
    expect(() => decode(packet.slice(0, -1))).toThrow(/ends early/)
    expect(() => decode(Uint8Array.from([...packet, 0]))).toThrow(/trailing data/)
    const unknown = packet.slice()
    unknown[packet.length - positions.byteLength - 2] = 42
    expect(() => decode(unknown)).toThrow(/invalid parcel mesh/)
    new DataView(packet.buffer).setFloat32(packet.length - 4, NaN, true)
    expect(() => decode(packet)).toThrow(/invalid vertex/)
    frame.deformations = [{ id: 7, positions: positions.slice(1) }]
    expect(() => new LiveFrameEncoder().encode(frame)).toThrow(/invalid parcel mesh/)
  })

  it('updates metadata on a stationary body and resets its position after removal', () => {
    const enc = new LiveFrameEncoder()
    const dec = new LiveFrameDecoder()
    const f = frameOf([{ id: 7, pos: [1, -2, 3] }], 0)
    dec.apply(enc.encode(f))
    f.colors[2] = 0.5
    f.halfExtents[1] = 2
    f.caps = Uint8Array.of(1)
    dec.apply(enc.encode(f))
    expect(dec.frame().colors).toEqual(f.colors)
    expect(dec.frame().halfExtents).toEqual(f.halfExtents)
    expect(dec.frame().caps).toEqual(f.caps)
    dec.apply(enc.encode(frameOf([], 1)))
    dec.apply(enc.encode(f))
    expectSameBodies(dec.frame(), f)
  })

  it('round-trips bodies as they spawn, move, change owner and leave', () => {
    const enc = new LiveFrameEncoder()
    const dec = new LiveFrameDecoder()
    const s = Math.SQRT1_2
    const frames = [
      frameOf([{ id: 1, pos: [0, 0.5, 0] }, { id: 2, pos: [-3.25, 1, 12.5], quat: [0, s, 0, s] }], 0.05),
      frameOf([{ id: 1, pos: [0.025, 0.5, 0] }, { id: 2, pos: [-3.25, 1, 12.5], quat: [0, s, 0, s] }, { id: 7, pos: [5, 0.2, -1], partId: 'case-1' }], 0.1),
      frameOf([{ id: 1, pos: [0.05, 0.5, 0], partId: 'pallet-3' }, { id: 7, pos: [5, 0.2, -0.95], quat: [0, 0, -s, s], partId: 'case-1' }], 0.15),
    ]
    for (const f of frames) {
      const msg = enc.encode(f)
      expect(dec.apply(msg)).toBe('applied')
      expectSameBodies(dec.frame(), f)
      expect(dec.frame().simTime).toBe(f.simTime)
    }
  })

  it('sends nothing for a body that did not move', () => {
    const enc = new LiveFrameEncoder()
    const still = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, pos: [i * 0.7, 0.4, -2] as [number, number, number] }))
    const first = enc.encode(frameOf(still, 0.05)).length
    const rest = enc.encode(frameOf(still, 0.1)).length
    expect(first).toBeGreaterThan(500 * 30)
    expect(rest).toBeLessThan(20)
  })

  it('preserves the drive origin when a skipped reversal changes only the travel', () => {
    const enc = new LiveFrameEncoder(), dec = new LiveFrameDecoder()
    const speed = { belt: .85 }
    const send = (time: number, distance: number) => {
      const conveyorMotion = { belt: { time, travel: 0, distance, reverse: false } }
      dec.apply(enc.encode(frameOf([], time + .1, { conveyorSpeeds: speed, conveyorMotion })))
      expect(dec.frame().conveyorMotion).toEqual(conveyorMotion)
    }
    send(0, 0)
    send(1 / 3, .85 / 3)
    dec.apply(enc.encode(frameOf([], 1)))
    expect(dec.frame().conveyorMotion).toBeUndefined()
  })

  it('keeps exact belt speed across long steady runs and very slow motion', () => {
    const enc = new LiveFrameEncoder(), dec = new LiveFrameDecoder()
    const conveyorSpeeds = { feed: 1 / 3, creep: -1e-5 }
    for (const t of [0, 1000]) {
      dec.apply(enc.encode(frameOf([], t, { conveyorSpeeds })))
      expect(dec.frame().conveyorSpeeds).toEqual(conveyorSpeeds)
    }
  })

  it('keeps signed zero through tag and Watch deltas and late snapshots', () => {
    const enc = new LiveFrameEncoder(), dec = new LiveFrameDecoder()
    for (const [t, value] of [0, -0, -0, 0].entries()) {
      const tags = { eye: { Reading: value } }
      const watch = { Command: value }
      expect(dec.apply(enc.encode(frameOf([], t, { tags }), watch))).toBe('applied')
      const late = new LiveFrameDecoder()
      expect(late.apply(enc.snapshot())).toBe('applied')
      for (const reader of [dec, late]) {
        expect(reader.frame().tags).toEqual(tags)
        expect(reader.watch()).toEqual(watch)
      }
    }
  })

  it('keeps scalar types distinct and owns compound values in snapshots', () => {
    const enc = new LiveFrameEncoder(), dec = new LiveFrameDecoder()
    const pos: [number, number, number] = [1, 2, 0]
    for (const [i, value] of [3, '3', false, 3].entries()) {
      pos[0] = i
      const tags = { arm: { value } }
      const f = frameOf([], i, { tags, basePoses: { agv: { pos, yaw: .25 } } })
      expect(dec.apply(enc.encode(f))).toBe('applied')
      pos[0] = 42
      const late = new LiveFrameDecoder()
      expect(late.apply(enc.snapshot())).toBe('applied')
      for (const reader of [dec, late]) {
        expect(reader.frame().tags).toEqual(tags)
        expect(reader.frame().basePoses?.agv?.pos).toEqual([i, 2, 0])
      }
    }
  })

  it('carries per-part records as changes, including a part that drops out', () => {
    const enc = new LiveFrameEncoder()
    const dec = new LiveFrameDecoder()
    const f1 = frameOf([], 0.05, {
      joints: { arm: { j1: 0.123456, j2: -1 } },
      lamps: { eye: { led: true } },
      tags: { eye: { Eye1: true }, motor: { Speed: 1.5 } },
      conveyorSpeeds: { belt: 0.5 },
      copySpeeds: { spur: {} },
      basePoses: { agv: { pos: [1.000021, 0, 2], yaw: 0.500011 } },
      subPoses: { agv: { forks: { position: [0, .000067, 0] } } },
    })
    dec.apply(enc.encode(f1))
    expect(dec.frame().basePoses).toEqual({ agv: { pos: [1, 0, 2], yaw: 0.5 } })
    expect(dec.frame().subPoses).toEqual({ agv: { forks: { position: [0, .0001, 0] } } })
    expect(dec.frame().joints).toEqual({ arm: { j1: 0.1235, j2: -1 } })
    expect(dec.frame().copySpeeds).toEqual({ spur: {} })
    expect(dec.frame().tags).toEqual({ eye: { Eye1: true }, motor: { Speed: 1.5 } })
    const f2 = frameOf([], 0.1, {
      joints: { arm: { j1: 0.2 } },
      tags: { eye: { Eye1: false }, motor: { Speed: 1.5 } },
      conveyorSpeeds: { belt: 0.5 },
      basePoses: { agv: { pos: [1.5, 0, 2], yaw: 0.5 } },
    })
    const msg = enc.encode(f2)
    dec.apply(msg)
    const got = dec.frame()
    expect(got.joints).toEqual({ arm: { j1: 0.2 } })
    expect(got.lamps).toBeUndefined()
    expect(got.copySpeeds).toBeUndefined()
    expect(got.tags).toEqual({ eye: { Eye1: false }, motor: { Speed: 1.5 } })
    expect(got.conveyorSpeeds).toEqual({ belt: 0.5 })
    expect(got.basePoses).toEqual({ agv: { pos: [1.5, 0, 2], yaw: 0.5 } })
    // only what changed is on the wire: the motor's tag and the belt's speed are not
    const text = new TextDecoder().decode(msg)
    expect(text).not.toContain('"Speed"')
    expect(text).not.toContain('"belt"')
  })

  it("carries the sharer's PLC variables as changes, and whole in a snapshot", () => {
    const enc = new LiveFrameEncoder()
    const dec = new LiveFrameDecoder()
    dec.apply(enc.encode(frameOf([], 0.05), { Cases: 3, Running: true, Mode: 'auto' }))
    expect(dec.watch()).toEqual({ Cases: 3, Running: true, Mode: 'auto' })
    const msg = enc.encode(frameOf([], 0.1), { Cases: 4, Running: true })
    expect(new TextDecoder().decode(msg)).not.toContain('Running')
    dec.apply(msg)
    expect(dec.watch()).toEqual({ Cases: 4, Running: true })
    const late = new LiveFrameDecoder()
    late.apply(enc.snapshot())
    expect(late.watch()).toEqual({ Cases: 4, Running: true })
    dec.apply(enc.encode(frameOf([], 0.15)))
    expect(dec.watch()).toEqual({})
  })

  it('patches dressings and sends each shape ref once', () => {
    const enc = new LiveFrameEncoder()
    const dec = new LiveFrameDecoder()
    const film = (y1: number): FrameDressing => ({ anchor: 1, id: 'film', min: [0, 0, 0], max: [1, y1, 1], color: [1, 1, 1], opacity: 0.4 })
    const ref = { packageId: 'oip.box', params: { width: 0.4 } }
    const bodies = [{ id: 1, pos: [0, 0, 0] as [number, number, number], shape: 'box:a' }]
    dec.apply(enc.encode(frameOf(bodies, 0.05, { dressings: [film(0.5)], shapeRefs: { 'box:a': ref } })))
    expect(dec.frame().dressings).toEqual([film(0.5)])
    expect(dec.frame().shapes).toEqual(['box:a'])
    expect(dec.frame().shapeRefs).toEqual({ 'box:a': ref })
    const msg = enc.encode(frameOf(bodies, 0.1, { dressings: [film(0.6)], shapeRefs: { 'box:a': ref } }))
    expect(new TextDecoder().decode(msg)).not.toContain('oip.box')
    dec.apply(msg)
    expect(dec.frame().dressings).toEqual([film(0.6)])
    dec.apply(enc.encode(frameOf(bodies, 0.15, { shapeRefs: { 'box:a': ref } })))
    expect(dec.frame().dressings).toBeUndefined()
  })

  it('drops the shape refs of cargo that has gone, and sends one again when it comes back', () => {
    const enc = new LiveFrameEncoder()
    const dec = new LiveFrameDecoder()
    // The table a frame comes with can still name cargo that has gone.
    const refs: NonNullable<BoxFrame['shapeRefs']> = Object.fromEntries(
      Array.from({ length: 600 }, (_, i) => ['box:' + i, { packageId: 'oip.box', params: { codeText: String(i) } }]))
    const at = (ids: number[], time: number, shape = (id: number) => 'box:' + (id - 1)) =>
      frameOf(ids.map(id => ({ id, pos: [0, 0, 0] as [number, number, number], shape: shape(id) })), time, { shapeRefs: refs })
    let most = 0
    for (let n = 0; n < 500; n++) {
      const frame = at(Array.from({ length: 10 }, (_, i) => n + i + 1), n / 20)
      dec.apply(enc.encode(frame))
      most = Math.max(most, Object.keys(dec.frame().shapeRefs!).length)
      for (const key of frame.shapes!) expect(dec.frame().shapeRefs![key!]).toEqual(refs[key!])
    }
    expect(most).toBeLessThan(100)
    dec.apply(enc.encode(at([700], 30, () => 'box:3')))
    expect(dec.frame().shapeRefs!['box:3']).toEqual(refs['box:3'])
    const late = new LiveFrameDecoder()
    late.apply(enc.snapshot())
    expect(late.frame().shapeRefs).toEqual(dec.frame().shapeRefs)
  })

  it('refuses a delta that skips one, and starts over from a snapshot', () => {
    const enc = new LiveFrameEncoder()
    const dec = new LiveFrameDecoder()
    expect(dec.apply(enc.encode(frameOf([{ id: 1, pos: [0, 0, 0] }], 0.05)))).toBe('applied')
    const lost = enc.encode(frameOf([{ id: 1, pos: [1, 0, 0] }], 0.1))
    expect(lost.length).toBeGreaterThan(0)
    const next = frameOf([{ id: 1, pos: [2, 0, 0] }, { id: 2, pos: [0, 1, 0] }], 0.15)
    const delta = enc.encode(next)
    expect(dec.apply(delta)).toBe('gap')
    dec.apply(enc.snapshot())
    expect(dec.lastSeq).toBe(enc.lastSeq)
    expectSameBodies(dec.frame(), next)
    expect(dec.apply(delta)).toBe('gap') // older than the snapshot it already holds
  })

  it('a viewer joining from a snapshot sees what a viewer there from the start sees', () => {
    const enc = new LiveFrameEncoder()
    const early = new LiveFrameDecoder()
    early.apply(enc.snapshot())
    let late: LiveFrameDecoder | null = null
    for (let t = 1; t <= 120; t++) {
      const bodies: Body[] = []
      for (let id = 1; id <= 40; id++) {
        if (id % 7 === t % 7 && t > 60) continue // some leave and come back
        bodies.push({ id, pos: [id * 0.5 + (id % 3 === 0 ? t * 0.025 : 0), 0.3, Math.sin(t / 10 + id)], partId: id % 5 === 0 ? `p${id}` : null })
      }
      const f = frameOf(bodies, t / 20, { lamps: { stack: { green: t % 20 < 10 } }, joints: { arm: { j1: t / 100 } } })
      const msg = enc.encode(f)
      expect(early.apply(msg)).toBe('applied')
      if (t === 50) {
        late = new LiveFrameDecoder()
        late.apply(enc.snapshot())
      } else if (late) expect(late.apply(msg)).toBe('applied')
      expectSameBodies(early.frame(), f)
    }
    expectSameBodies(late!.frame(), early.frame())
    expect(late!.frame().lamps).toEqual(early.frame().lamps)
    expect(late!.frame().joints).toEqual(early.frame().joints)
  })
})
