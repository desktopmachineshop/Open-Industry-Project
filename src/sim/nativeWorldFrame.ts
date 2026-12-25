import type { BoxFrame } from '../core/frame'
import { CargoWireDecoder } from './cargoDecode'
import { FRAME_RECORDS, FrameWireDecoder, type FrameRecordField, type FrameRecords } from './frameDecode'
import type { nativeWatchPlan } from './nativePlcPlan'
import type { StepStats, WorkerToMain } from './protocol'

type Frame = Extract<WorkerToMain, { type: 'frame' }>
type Layout = Required<Pick<BoxFrame, 'ids' | 'halfExtents' | 'colors' | 'kinds' | 'caps'>>
type Stat = Pick<StepStats, 'totalMs' | 'steps' | 'maxMs' | 'bodies' | 'active' | 'behaviorCount' | 'rigCount' |
  'frameTotalMs' | 'frames' | 'plcTotalMs'> & Partial<StepStats>
type Header = Omit<Extract<Frame, { shared: true }>, 'layout' | 'poses' | 'shared' | 'poseRows' | 'stepStats'> &
  Partial<Record<keyof Layout | 'poseRows', number[]>> & { stepStats: Stat }
type Poses = Pick<BoxFrame, 'positions' | 'quats'>

const decoder = new TextDecoder('utf-8', { fatal: true })

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid native world publication')
}

export function readWorldPacket(bytes: Uint8Array) {
  check(bytes.byteLength >= 4)
  const n = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true)
  check(n <= bytes.length - 4)
  const message = JSON.parse(decoder.decode(bytes.subarray(4, 4 + n)))
  check(typeof message?.type === 'string')
  return { message, payload: bytes.subarray(4 + n) }
}

/** A complete, standalone sample for a replay probe or headless client. */
export function decodeFullFrame(m: Parameters<NativeWorldFrames['frame']>[0], payload: Uint8Array): BoxFrame {
  return new WorldFrameDecoder().accept(new NativeWorldFrames(0).frame(m, payload))
}

/** Consume every packet in order. The next packet can reuse the pose columns. */
export class WorldFrameDecoder {
  private readonly cargo = new CargoWireDecoder()
  private readonly wire = new FrameWireDecoder()

  accept(sample: Frame): BoxFrame {
    const columns = this.cargo.accept(sample)
    this.wire.accept(sample)
    const { partIds, shapes, loads, labels, shapeRefs, dressings, records } = this.wire
    return { ...columns, ...records, partIds, shapes, loads, labels, shapeRefs,
      dressings, deformations: sample.deformations, simTime: sample.simTime, count: sample.count }
  }
}

/** Only UI samples pass here. Live renderer motion stays in the native ring.
 * Worker postMessage clones changed columns, so this cache remains writable. */
export class NativeWorldFrames {
  private poses?: Poses
  private readonly records = new Set<FrameRecordField>()
  private dressings = 0
  private watch?: ReturnType<typeof nativeWatchPlan>
  private firstWatch = true
  private watchKeys: number

  constructor(private readonly rigLayout: number, private readonly web = false) { this.watchKeys = rigLayout }

  attach(watch: ReturnType<typeof nativeWatchPlan>) {
    this.watch = watch
    this.firstWatch = true
    this.watchKeys++
  }

  frame(header: Header & { sceneRevision?: number; surfaces?: [number, number][]; operable?: string[]; magazines?: [string, string][]; watchBytesLength?: number }, payload: Uint8Array): Frame {
    const { ids, colors, halfExtents, caps, kinds, poseRows, surfaces, operable: _operable, magazines: _magazines, stepStats, sceneRevision = 0, watchBytesLength = 0, ...fields } = header
    const n = fields.count
    check(Number.isSafeInteger(n) && n >= 0)
    let layout: Layout | undefined
    if (ids) {
      check(ids.length === n && kinds?.length === n && caps?.length === n && colors?.length === n * 3 &&
        halfExtents?.length === n * 3 && fields.partIds?.length === n && !poseRows)
      layout = { ids: new Uint32Array(ids), kinds: new Uint8Array(kinds), caps: new Uint8Array(caps),
        colors: new Float32Array(colors), halfExtents: new Float32Array(halfExtents) }
    }
    const changed = poseRows?.length ?? n
    const words = surfaces?.reduce((n, [, length]) => n + length, 0) ?? 0
    check(payload.byteLength === changed * 28 + words * 4 + watchBytesLength)
    if (layout) this.poses = { positions: new Float32Array(3 * n), quats: new Float32Array(4 * n) }
    check(this.poses && this.poses.positions.length === 3 * n)
    const { positions, quats } = this.poses
    const data = new DataView(payload.buffer, payload.byteOffset, payload.length)
    for (let i = 0; i < changed; i++) {
      const row = poseRows ? poseRows[i]! : i
      check(Number.isSafeInteger(row) && row >= 0 && row < n)
      for (let j = 0; j < 3; j++) positions[3 * row + j] = data.getFloat32(i * 28 + j * 4, true)
      for (let j = 0; j < 4; j++) quats[4 * row + j] = data.getFloat32(i * 28 + 12 + j * 4, true)
    }

    let offset = changed * 28
    const deformations = surfaces?.map(([id, length]) => {
      check(Number.isSafeInteger(id) && Number.isSafeInteger(length) && length > 0 && length % 3 === 0)
      const positions = new Float32Array(length)
      for (let i = 0; i < length; i++, offset += 4) positions[i] = data.getFloat32(offset, true)
      return { id, positions }
    })
    const recordsKept: FrameRecordField[] = []
    const records: FrameRecords = fields
    for (const key of FRAME_RECORDS) {
      if (records[key] || fields.recordPatches?.[key]) this.records.add(key)
      else if (this.records.has(key)) recordsKept.push(key)
    }
    if (fields.dressings) this.dressings = fields.dressings.length
    else if (fields.dressingsPatch) this.dressings = fields.dressingsPatch.length
    else if (this.dressings) fields.dressingsPatch = { length: this.dressings, changed: [] }
    if (watchBytesLength) {
      check(fields.plc && !fields.plc.watch && this.watch && this.watch.size === watchBytesLength)
      fields.plc.watchBytes = payload.slice(offset).buffer
      if (this.firstWatch) fields.plc.watchLayout = this.watch.layout
      this.firstWatch = false
    }
    if (fields.plc?.watch || fields.plc?.watchBytes) fields.plc.watchKeys = this.watchKeys

    return {
      ...fields, ...(deformations && { deformations }), shared: true, recordsKept, rigLayout: this.rigLayout + sceneRevision,
      ...(layout ? { layout } : { partIdsKept: true, shapesKept: true, loadsKept: true, labelsKept: true }),
      ...(layout || changed ? { poses: this.poses } : {}),
      ...(poseRows ? { poseRows: new Uint32Array(poseRows) } : {}),
      stepStats: {
        phases: { cull: 0, behaviors: 0, beams: 0, zones: 0, script: 0, scriptTags: 0, scriptSetup: 0, scriptBody: 0,
          drives: 0, facets: 0, solver: 0, flow: 0 },
        scriptMsByPart: {}, rigMsByPart: {}, ...stepStats,
        runtime: { kind: this.web ? 'wasm' : 'native' },
        ...(this.web ? { nativeWorld: undefined, rustSteps: stepStats.nativeSteps } : { nativeWorld: true as const }),
      },
    }
  }
}
