import { signalInstance } from '../core/signalModule'
import type { ComponentIR } from '../core/parts/componentIR'
import type { ComponentOp } from '../core/parts/componentProgram'
import { componentDefinitions } from '../core/parts/componentDefinition'
import { migrateLogic, type LogicOp } from '../core/parts/componentLogic'
import type { BehaviorInput } from './behaviorTypes'

interface WasmBuffers {
  memory: { buffer: ArrayBuffer }
  device_result(): number
  device_result_words(): number
  device_capture(rows: number): number
  device_buffer(n: number): number
  device_restore(): boolean
  logic_bind(row: number, inputs: number, outputs: number): boolean
  logic_io(row: number): number
  logic_state(row: number): boolean
  sources_due(): number
  device_commands(words: number): number
  device_execute(count: number, dt: number): boolean
}

interface DeviceOps {
  component_bind(row: number, kind: number, nc: boolean, range: number, parameter: number, count: number, time: number): void
  component_release(row: number): void
  component_snapshot(row: number): number
  add_color(row: number, rgb: number): void
  component_beam(row: number, mode: Sample, controlled: number, muting: boolean,
    hit: boolean, distance: number, marked: boolean, red: number, green: number, blue: number): number
  component_actuator(row: number, position: number, on: boolean, speed: number, fpm: boolean, fx: number, fz: number): number
  component_enabled(extension: number, command: boolean): number
  component_source(row: number, extension: number, command: boolean, dt: number): number
  component_sink(row: number, blocked: boolean, occupied: boolean, count: number, age: number): number
  advance_sources(dt: number): number
  machine_create(kind: number, initial: number): number
  machine_release(slot: number): void
  machine_snapshot(slot: number): void
  tower(slot: number, manual: boolean, used: boolean, raw: number, mask: number, dt: number): number
  scanner(slot: number, n: number, marked: number, hit: boolean, scanned: boolean, dt: number): number
  scanner_code(slot: number, value: number): void
  scanner_line(slot: number, item: number, done: boolean, dt: number): boolean
  flex_changed(slot: number, mask: number, accumulate: boolean): number
  flex(slot: number, mask: number, accumulate: boolean, speed: number, fpm: boolean,
    running: boolean, released: boolean, now: number, gap: number): number
  turntable(slot: number, initial: number, command: number, enabled: boolean, top: number,
    speed: number, fpm: boolean, dt: number): number
}

export const machine = { tower: 0, scanner: 1, flex: 2, turntable: 3 } as const
export const enum Sample { Probe, Changed, Force }
export const enum Output { Selected = 1, Lit = 2, Write = 4, High = 8, Muting = 16, Again = 32 }

type DeviceExports = DeviceOps & WasmBuffers
export const DEVICE_WORDS = 10

function image(wasm: WasmBuffers, words: number) {
  const ptr = wasm.device_buffer(words)
  return new Float64Array(wasm.memory.buffer, ptr, words)
}

/** One plan per world. Only the staging area is borrowed across a scan. */
export class DeviceRuntime {
  private runtime?: DeviceExports
  private result?: Float64Array
  private sources = 0
  private readonly migrated = new WeakMap<LogicOp, Float64Array>()
  private work = new Float64Array(0)
  private readonly logicPorts: (Float64Array | undefined)[] = []
  get wasm() { return this.runtime ??= signalInstance() as DeviceExports }
  /** Scratch for a single physical operation. Logic uses the placement buffer. */
  get physicalResult() {
    const kernel = this.wasm
    if (!this.result?.length) this.result = new Float64Array(kernel.memory.buffer, kernel.device_result(), kernel.device_result_words())
    return this.result
  }

  commands(count: number): Float64Array {
    const words = count * DEVICE_WORDS
    if (this.work.length < words) {
      const kernel = this.wasm
      const at = kernel.device_commands(words)
      this.work = new Float64Array(kernel.memory.buffer, at, words)
    }
    return this.work
  }

  execute(count: number, dt: number): Float64Array {
    const kernel = this.wasm
    if (!kernel.device_execute(count, dt)) throw Error('Invalid component command batch')
    // Registering a source timer can grow Wasm memory during execution.
    return this.work.length ? this.work : this.commands(count)
  }

  capture(rows: readonly number[], slots: readonly number[]) {
    const kernel = this.runtime
    if (!kernel || !(rows.length || slots.length)) return
    const n = rows.length + slots.length
    const order = image(kernel, n)
    order.set(rows)
    order.set(slots, rows.length)
    const data = image(kernel, kernel.device_capture(rows.length)).slice()
    if (!data.length) throw Error('Invalid checkpoint device order')
    return (fresh: DeviceRuntime) => {
      const next = fresh.wasm
      image(next, data.length).set(data)
      if (!next.device_restore()) throw Error('Checkpoint device layout mismatch')
      fresh.logicPorts.length = 0
    }
  }

  bind(ir: ComponentIR, row: number, restored?: { count: number; time: number }) {
    const op = ir.ops[row]!
    if (op.kind === 'logic') return this.bindLogic(row, op)
    const parameter = 'joint' in op ? op.stroke : op.kind === 'color' ? op.tolerance : op.kind === 'spawner' ? op.interval : 0
    this.wasm.component_bind(row, ir.code[row]!, !!ir.nc[row], ir.range[row]!, parameter, restored?.count ?? 0, restored?.time ?? 0)
    if (op.kind === 'color') for (const color of op.colors) this.wasm.add_color(row, color)
    if (op.kind === 'spawner') this.sources++
  }

  bindLogic(row: number, op: LogicOp) {
    const kernel = this.wasm
    kernel.component_bind(row, componentDefinitions.logic.code, false, 0, 0, 0, 0)
    const data = image(kernel, 2 + op.registers.length + op.code.length)
    data[0] = op.fields.length
    data[1] = op.registers.length
    data.set(op.registers, 2)
    data.set(op.code, 2 + op.registers.length)
    const fields = this.migrated.get(op)
    if (fields) {
      data.set(fields, 2)
      this.migrated.delete(op)
    }
    this.logicPorts[row] = undefined
    if (!kernel.logic_bind(row, op.inputs.length, op.outputs.length)) throw Error('Invalid logic program')
  }

  /** The VM keeps each row's inputs and outputs together. A memory growth
   * detaches every view, and a rebind can move one row inside the same memory. */
  logicIO(row: number, op: LogicOp): Float64Array {
    const kernel = this.wasm
    const known = this.logicPorts[row]
    if (known?.buffer === kernel.memory.buffer) return known
    const at = kernel.logic_io(row)
    if (!at) throw Error('Missing logic row')
    return this.logicPorts[row] = new Float64Array(kernel.memory.buffer, at, op.inputs.length + op.outputs.length)
  }

  logicState(row: number, op: LogicOp) {
    const kernel = this.wasm
    const n = op.fields.length
    const data = image(kernel, n)
    if (!kernel.logic_state(row)) throw Error('Invalid logic state')
    return data
  }

  migrate(row: number, op: LogicOp, successor: LogicOp) {
    this.migrated.set(successor, migrateLogic(op, this.logicState(row, op), successor))
  }

  release(row: number, op: ComponentOp) {
    if (op.kind === 'spawner') this.sources--
    if (op.kind === 'logic') this.logicPorts[row] = undefined
    this.wasm.component_release(row)
  }

  advance(dt: number) {
    if (!this.sources) return
    const kernel = this.wasm
    const n = kernel.advance_sources(dt)
    if (!n) return
    return new Uint32Array(kernel.memory.buffer, kernel.sources_due(), n)
  }

  beam(row: number, op: Extract<ComponentOp, { beam: string }>, beams: BehaviorInput['beams'],
    mode: Sample, controlled = -1, muting = false) {
    const s = beams?.[op.beam]
    const rgb = s?.color
    const marked = op.kind !== 'presence' || !op.mark || !!s?.marks?.[op.mark]
    return this.wasm.component_beam(row, mode, controlled, muting, !!s?.hit, s?.distance ?? 0, marked,
      rgb?.[0] ?? 0, rgb?.[1] ?? 0, rgb?.[2] ?? 0)
  }
}
