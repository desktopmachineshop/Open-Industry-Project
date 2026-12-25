import { sameInstruction } from '../core/parts/componentDefinition'
import { cargoRequest, cargoSample, spawnRequest } from './cargoPort'
import { componentSuccessors } from './componentMigration'
import { ComponentIR } from '../core/parts/componentIR'
import type { ComponentOp, DriveOp } from '../core/parts/componentProgram'
import type { Actuator } from '../core/parts/componentIR'
import type { BehaviorInput, BehaviorOutput, PartTags } from './embeddedBehavior'
import type { DeckBatch } from './deckDrive'
import type { DriveBatch } from './driveBatch'
import { readDevice, type Reader } from './compiledReaders'
import { DEVICE_WORDS, Output, Sample } from './deviceRuntime'
import { machineSlot } from './deviceMachine'
import { ComponentSchedule, JointOutput } from './componentSchedule'
import { COUNT_TRAVEL, type PartSchedule } from './partSchedule'
import { WORLD_WORDS, type WorldCommands } from './worldCommands'
import { sinkDisplay, sinkReadout, sinkTags } from './sinkReadout'
import type { BehaviorRecord } from './worldTypes'

const EMPTY: Record<string, never> = Object.freeze({})

function write(out: BehaviorOutput, tag: string, value: number | boolean) {
  if (!tag || (typeof value === 'number' && !Number.isFinite(value))) out.tags = EMPTY
  else if (!Object.is(out.tags[tag], value)) out.tags = { [tag]: value }
}

export interface ComponentProgram {
  drive?: import('./turntableDrive').TurntableDrive | import('./flexDrive').FlexDrive
  feed?: import('./fixedFeed').FixedFeed
  reader?: Reader
  ops: readonly ComponentOp[]
  inputs: PartTags
  out: BehaviorOutput
}

const FPM = 0.00508
function publishTransfer(op: Extract<Actuator, { kind: 'transfer' }>, on: boolean,
  out: BehaviorOutput, result: Float64Array, at: number, values: BehaviorOutput['values']) {
  const speed = result[at + 1]!
  out.surfaceVelocity![0] = result[at + 2]!
  out.surfaceVelocity![2] = result[at + 3]!
  if (values[op.hand] === on && Object.is(values[op.speedParam], speed)) return values
  if (values === out.values) values = { ...values }
  values[op.hand] = on
  if (Number.isFinite(speed)) values[op.speedParam] = speed
  else delete values[op.speedParam]
  if (op.fpm) {
    const fpm = Math.round(speed / FPM)
    if (Number.isFinite(fpm)) values[op.fpmSpeedParam!] = fpm
    else delete values[op.fpmSpeedParam!]
  }
  return values
}

type SwitchTables = readonly [Record<string, boolean>, Record<string, boolean>]

function switchTables(byName: Map<string, SwitchTables>, name: string) {
  let pair = byName.get(name)
  if (!pair) byName.set(name, pair = [Object.freeze({ [name]: false }), Object.freeze({ [name]: true })])
  return pair
}

type BeamOp = Extract<ComponentOp, { beam: string }>
type LocalReader = { row: number; tag?: string; drive?: DriveOp }

interface Binding {
  slot: number
  program: ComponentProgram
  rows: number[]
  beams: number[]
  ordered: boolean
  fixed?: BehaviorRecord
  world?: WorldCommands
  batch: number
  offset: number
}

// Multiple writers of one lamp or hand readout must still run in declaration order.
function sharedOutput(ops: readonly ComponentOp[]) {
  if (ops.length === 1) return false
  const names = new Set<string>()
  for (const op of ops) {
    const keys = op.kind === 'cylinder' ? [op.homeLamp, op.awayLamp, op.hand]
      : op.kind === 'curtain' ? [op.clearLamp, op.stopLamp, op.mutingLamp]
      : op.kind === 'lampBank' ? [...op.lamps, op.maskParam]
      : 'lamp' in op ? [op.lamp] : 'joint' in op ? [op.hand] : []
    for (const key of keys) if (key) {
      if (names.has(key)) return true
      names.add(key)
    }
  }
  return false
}

export class ComponentPlan {
  constructor(private readonly drives: DriveBatch, private readonly decks: DeckBatch) {}

  private readonly bindings = new Map<BehaviorRecord, Binding>()
  // Program index to unmarked presence row. Zero selects the general component loop.
  private presence = new Uint32Array(0)
  private readonly programs: Binding[] = []
  private batch = 0
  private results = new Float64Array(0)
  private readonly ir = new ComponentIR()
  readonly schedule = new ComponentSchedule(this.ir)
  private readonly switches: (SwitchTables | undefined)[] = []
  private readonly devices = this.schedule.devices
  private readonly restored = new WeakMap<ComponentOp, { count: number; time: number }>()
  private readonly jointOutputs: (JointOutput | undefined)[] = []
  private readonly writes: BehaviorOutput['tags'][] = []
  private readonly feedback = new Map<BehaviorRecord, LocalReader[]>()
  private readonly pending = new Set<BehaviorRecord>()

  /** Publication follows the Rust scan. Latch changed inputs for the next one.
   * Dirty rows and queued ramps are already part of the checkpoint. */
  published(b: BehaviorRecord, previous: BehaviorRecord['tags'], tags: BehaviorOutput['tags']): void {
    if (!this.feedback.size) return
    const readers = this.feedback.get(b)
    if (!readers) return
    for (const { row, tag, drive } of readers) {
      if (tag !== undefined) {
        if (Object.is(Number(previous?.[tag] ?? 0), Number(tags[tag] ?? 0))) continue
        if (drive) this.drives.localCommand(drive, !!tags[tag])
      } else if (!this.schedule.feedbackChanged(row, previous, tags)) continue
      this.schedule.dirty[row] = 1
      this.pending.add(b)
    }
  }

  wakeFeedback(schedule: PartSchedule): void {
    if (!this.pending.size) return
    for (const b of this.pending) {
      b.sleep?.wake()
      schedule.wake(b)
    }
    this.pending.clear()
  }

  private bindFeedback(b: BehaviorRecord, rows: readonly number[]): void {
    let readers: LocalReader[] | undefined
    for (const row of rows) {
      const op = this.ir.ops[row]!
      if (op.kind === 'logic') {
        if (op.inputs.some(port => port.previous)) (readers ??= []).push({ row })
      } else if (op.kind === 'surfaceDrive' && op.runFrom) {
        ;(readers ??= []).push({ row, tag: op.runFrom, drive: op })
      } else if (op.kind === 'positionDrive' && op.targetFrom) {
        ;(readers ??= []).push({ row, tag: op.targetFrom })
      }
    }
    if (readers) this.feedback.set(b, readers)
  }

  private speedReaders = 0
  get needsSpeeds() { return this.speedReaders > 0 }
  get count() { return this.programs.length }

  private readonly previous = new WeakMap<BehaviorRecord, BehaviorRecord>()

  /** Keep the writer tables behind each published tag. A later row can
   * withdraw a write and expose the value of an earlier, sleeping row. */
  capture() {
    // Fresh plans allocate in declaration order. Edited plans reuse holes.
    const rows = this.programs.flatMap(binding => binding.rows)
    const slots = this.programs.map(binding => binding.slot).filter(slot => slot >= 0)
    const schedule = this.schedule.capture(rows, slots)
    const saved = structuredClone({
      writes: this.programs.flatMap(({ rows, program: { out } }) =>
        out.logicTags ? [out.logicTags.snapshot()] : rows.map(row => this.writes[row]!)),
      programs: this.programs.map(({ program: { out, feed, reader, drive } }) => ({
        feed: feed?.state, text: reader?.kind === 'scanner' ? reader.text : undefined,
        clock: drive?.kind === 'flex' ? drive.captureClock() : undefined,
        tags: out.logicTags?.snapshot() ?? out.tags,
        idle: out.idle, travel: out.travel, surfaceVelocity: out.surfaceVelocity, arc: out.arc,
      })),
    })
    return (fresh: ComponentPlan) => {
      schedule(fresh.schedule)
      const { writes, programs } = structuredClone(saved)
      writes.forEach((tags, i) => { fresh.writes[i] = tags })
      for (const [i, { program }] of fresh.programs.entries()) {
        const { feed, text, clock, ...output } = programs[i]!
        if (feed) Object.assign(program.feed!.state, feed)
        if (text !== undefined && program.reader?.kind === 'scanner') program.reader.text = text
        if (clock && program.drive?.kind === 'flex') program.drive.restoreClock(clock.seconds, clock.deadline)
        Object.assign(program.out, output)
      }
      // Retain the host's table identities. A new joint or lamp table would
      // wake the rig even if the device has no work on the next tick.
      for (const [b, { program }] of fresh.bindings) {
        const { joints, grips, values, displays, lamps, subPoses } = b
        Object.assign(program.out, { joints, grips, values, displays, lamps, subPoses })
      }
    }
  }

  replace(before: BehaviorRecord, after: BehaviorRecord): void {
    this.previous.set(after, this.previous.get(before) ?? before)
  }

  /** With stable attachment indices, parts contains only replacements. Retire
   * their old rows together before any replacement can claim a released slot. */
  reconcile(parts: ReadonlyMap<BehaviorRecord, ComponentProgram>, indexOf?: (b: BehaviorRecord) => number): void {
    if (!indexOf) {
      this.programs.length = 0
      if (this.presence.length < parts.size) this.presence = new Uint32Array(parts.size)
    }
    const outputs = new Map<string, JointOutput>()
    const pairs = new Map<string, SwitchTables>()
    const replacements = new Map<BehaviorRecord, BehaviorRecord>()
    for (const b of parts.keys()) {
      const old = this.previous.get(b)
      if (old) replacements.set(old, b)
      this.previous.delete(b)
    }
    const reused = new Map<ComponentOp, number>()
    for (const b of indexOf ? parts.keys() : this.bindings.keys()) {
      const binding = this.bindings.get(b)!
      if (parts.get(b) === binding.program) continue
      if (binding.program.feed?.conveyor) this.speedReaders--
      if (binding.slot >= 0) this.devices.wasm.machine_release(binding.slot)
      const owner = replacements.get(b)
      const next = owner && parts.get(owner)?.ops
      const successors = next && componentSuccessors(binding.program.ops, next)
      for (const [index, row] of binding.rows.entries()) {
        binding.world?.detach(row)
        const op = this.ir.ops[row]!
        const successor = successors?.[index]
        // The axis stores its physical coordinate in the published joint table.
        // A replacement can own a new record even when the joint is retained.
        if (owner && op.kind === 'positionDrive' && successor?.kind === 'positionDrive') {
          const out = parts.get(owner)!.out
          out.joints = { ...out.joints, [op.axis]: binding.program.out.joints[op.axis] ?? 0 }
        }
        // Keep the instruction, subscriptions and queued motion. The fresh
        // output object needs one publication even for a sleeping device.
        if (owner && successor && sameInstruction(op, successor)) {
          reused.set(successor, row)
          this.ir.ops[row] = successor
          this.writes[row] = EMPTY
          this.schedule.replaceOwner(row, owner)
          continue
        }
        if (successor && (op.kind === 'spawner' || op.kind === 'despawner' || op.kind === 'lampBank')) {
          this.devices.wasm.component_snapshot(row)
          this.restored.set(successor, this.totals())
        }
        if (op.kind === 'logic' && successor?.kind === 'logic') this.devices.migrate(row, op, successor)
        this.schedule.detach(row, successor)
        this.ir.remove(row)
        this.switches[row] = this.jointOutputs[row] = undefined
        this.writes[row] = EMPTY
      }
      this.bindings.delete(b)
      this.feedback.delete(b)
      this.pending.delete(b)
    }
    this.schedule.prune()
    for (const [b, program] of parts) {
      let binding = this.bindings.get(b)
      if (!binding) {
        if (!program.reader) program.out.tags = program.out.displays = EMPTY
        const rows = program.ops.map(op => {
          const retained = reused.get(op)
          if (retained !== undefined) return retained
          const row = this.ir.add(op)
          this.schedule.attach(row, b)
          this.devices.bind(this.ir, row, this.restored.get(op))
          this.restored.delete(op)
          const name = 'joint' in op ? op.hand : 'lamp' in op ? op.lamp : undefined
          this.switches[row] = name ? switchTables(pairs, name) : undefined
          this.writes[row] = EMPTY
          if ('joint' in op) this.jointOutputs[row] = JointOutput.bind(outputs, op.joint)
          return row
        })
        this.ir.connect(rows)
        this.bindFeedback(b, rows)
        const slot = machineSlot(this.devices, program)
        const fixed = slot < 0 && !program.feed && rows.length && program.ops.every(op =>
          'joint' in op || op.kind === 'indicator' || (op.kind === 'gripper' && !op.holdingTag) || op.kind === 'surfaceDrive')
        binding = { slot, program, rows, beams: rows.filter(row => 'beam' in this.ir.ops[row]!), ordered: sharedOutput(program.ops),
          fixed: fixed ? b : undefined, batch: -1, offset: 0 }
        this.bindings.set(b, binding)
        if (program.feed?.conveyor) this.speedReaders++
      }
      const op = program.ops[0]
      const index = indexOf ? indexOf(b) : this.programs.length
      this.presence[index] = program.ops.length === 1 && op?.kind === 'presence' && !op.mark && !program.drive
        ? binding.rows[0]! + 1 : 0
      this.programs[index] = binding
    }
  }

  bindWorld(world: WorldCommands, parts: ReadonlyMap<BehaviorRecord, ComponentProgram>,
    hasSensors: (id: string) => boolean, indexOf: (b: BehaviorRecord) => number): void {
    this.schedule.world = world
    for (const [b, program] of parts) {
      const binding = this.bindings.get(b)!
      binding.world = undefined
      if (!binding.fixed || binding.ordered || b.mobile || b.counter || b.entry || b.conveyorEntries ||
          b.copyDecks || !b.partId || hasSensors(b.partId)) continue
      if (!program.ops.every(op => ('joint' in op && op.kind !== 'transfer') ||
          ((op.kind === 'indicator' || op.kind === 'gripper') && op.requires < 0))) continue
      binding.world = world
      const at = indexOf(b)
      for (const row of binding.rows) world.bind(row, at, this.ir, this.schedule.slot(row))
    }
  }

  restoreSink(op: ComponentOp, totals: { count: number; time: number }): void {
    this.restored.set(op, totals)
  }

  private totals() {
    const result = this.devices.physicalResult
    return { count: result[0]!, time: result[1]! }
  }

  /** Serialize in declaration order. Slot numbers can change on edits. */
  snapshot(b: BehaviorRecord) {
    const binding = this.bindings.get(b)
    if (!binding) return
    if (binding.program.feed) return [{ kind: 'fixedFeed', ...binding.program.feed.state }]
    if (binding.slot >= 0) {
      this.devices.wasm.machine_snapshot(binding.slot)
      const data = this.devices.physicalResult
      if (binding.program.drive) return [binding.program.drive.snapshot(data)]
      const reader = binding.program.reader!
      return [reader.kind === 'tower' ? { kind: reader.kind, test: data[0] }
        : { kind: reader.kind, count: data[0], pulse: data[1], code: data[2], text: reader.text,
          ...(reader.facing && { item: data[3], missed: data[4] }) }]
    }
    return binding.rows.map(row => {
      const op = this.ir.ops[row]!
      const i = this.ir.motion[row]!
      const sample = this.devices.wasm.component_snapshot(row)
      const state = 'joint' in op ? this.schedule.snapshot(i)
        : op.kind === 'positionDrive' ? { position: binding.program.out.joints[op.axis] }
        : op.kind === 'logic' ? { name: op.name, fields: Object.fromEntries(
          Array.from(this.devices.logicState(row, op), (v, i) => [op.fields[i], op.fields[i] === 'machine' ? op.modes[v] : v])) }
        : op.kind === 'surfaceDrive' ? { speed: this.drives.ir.driveSpeed(op) }
        : op.kind === 'lampBank' ? { test: this.totals().time }
        : op.kind === 'spawner' || op.kind === 'despawner' ? this.totals() : undefined
      return { kind: op.kind, dirty: this.schedule.dirty[row], sample: Number.isNaN(sample) ? undefined : sample, ...state }
    })
  }

  presenceRow(index: number, name: string): number {
    const row = this.presence[index]! - 1
    return row >= 0 && (this.ir.ops[row] as BeamOp).beam === name ? row : -1
  }

  presenceChanged(row: number, hit: boolean, distance: number): boolean {
    return !this.schedule.bound(row) && !!this.devices.wasm.component_beam(row, Sample.Probe, -1, false,
      hit, distance, true, 0, 0, 0)
  }

  /** Called only for a waiting attachment whose other dependencies are unchanged. */
  beamsChanged(index: number, beams: BehaviorInput['beams']): boolean {
    const binding = this.programs[index]!
    const drive = binding.program.drive
    if (drive && 'changed' in drive) return drive.changed(this.devices, binding.slot, beams)
    for (const row of binding.beams) {
      if (this.schedule.bound(row)) continue
      const op = this.ir.ops[row]! as BeamOp
      if ('enable' in op) return true
      if (this.devices.beam(row, op, beams, Sample.Probe)) return true
    }
    return false
  }

  /** The PLC image, stroke positions and each stationary device's direction
   * are fixed for this phase. Beams, zones and sources run at publication
   * time because earlier commands can change the cargo they observe. */
  prepare(work: Int32Array, length: number, dt: number): void {
    this.batch++
    let count = 0
    for (let i = 1; i < length; i += 2) {
      const instruction = work[i]!
      if (instruction >= 0 || instruction === COUNT_TRAVEL) continue
      const binding = this.programs[-1 - instruction]!
      if (!binding.fixed || binding.world) continue
      binding.batch = this.batch
      binding.offset = count * DEVICE_WORDS
      count += binding.rows.length
    }
    if (!count) return
    const words = count * DEVICE_WORDS
    if (this.results.length < words) this.results = new Float64Array(words)
    const data = this.devices.commands(count)
    for (let i = 1; i < length; i += 2) {
      const instruction = work[i]!
      if (instruction >= 0 || instruction === COUNT_TRAVEL) continue
      const binding = this.programs[-1 - instruction]!
      if (binding.batch !== this.batch) continue
      this.stage(data, binding.offset, binding, undefined)
    }
    // Other devices may reuse the command buffer before the last publication.
    const result = this.devices.execute(count, dt)
    for (let i = 0; i < words; i++) this.results[i] = result[i]!
  }

  private stage(data: Float64Array, offset: number, binding: Binding, live: BehaviorInput | undefined) {
    const { rows, ordered } = binding
    const { schedule, ir } = this
    for (let i = 0; i < rows.length; i++) {
      const at = offset + i * DEVICE_WORDS
      const row = rows[i]!
      const op = ir.ops[row]!
      const forced = ordered || !!schedule.dirty[row] || (op.kind === 'lampBank' && !!live?.used)
        || (op.kind === 'gripper' && !!op.holdingTag)
      data[at] = row
      data[at + 1] = Number(forced)
      // Physical readings can change without a signal, stroke or timer wake.
      if ('enable' in op) {
        const sample = cargoSample(op, live)
        data[at + 2] = op.kind === 'cargoMass' ? 4 : op.type === 'BOOL' ? 1 : op.type === 'INT' ? 2 : op.type === 'DINT' ? 3 : 0
        data[at + 3] = sample ?? NaN
        data[at + 4] = Number(sample !== null)
        data[at + 5] = op.enableFrom ? schedule.local(row, op.enableFrom)
          : Number(!!op.enable && !!op.value && schedule.bit(row))
        data[at + 6] = op.valueFrom ? schedule.local(row, op.valueFrom) : op.value ? schedule.auxiliary(row) : 0
        continue
      }
      if (op.kind === 'contact') {
        data[at + 2] = Number(live!.contacts?.[op.link] ?? false)
        continue
      }
      if (op.kind === 'loadCell') {
        data[at + 2] = live!.weights?.[op.link] ?? 0
        continue
      }
      if (!forced && !('beam' in op)) continue
      if ('beam' in op) {
        const bound = schedule.bound(row)
        data[at + 2] = bound ? Number(forced && schedule.bit(row)) : -1
        if (bound && !forced) continue
        const hit = live!.beams?.[op.beam!]
        data[at + 3] = Number(op.kind === 'curtain' && !!op.muting && schedule.auxiliary(row) !== 0)
        data[at + 4] = +!!hit?.hit
        data[at + 5] = hit?.distance ?? 0
        data[at + 6] = Number(op.kind !== 'presence' || !op.mark || !!hit?.marks?.[op.mark])
        data[at + 7] = hit?.color?.[0] ?? 0
        data[at + 8] = hit?.color?.[1] ?? 0
        data[at + 9] = hit?.color?.[2] ?? 0
      } else if (op.kind === 'positionDrive') {
        data[at + 2] = binding.program.out.joints[op.axis] ?? 0
        data[at + 3] = op.targetFrom ? schedule.local(row, op.targetFrom)
          : schedule.bound(row) ? schedule.numeric(row) : NaN
        data[at + 4] = op.min
        data[at + 5] = op.max
        data[at + 6] = op.speed
      } else if ('joint' in op) {
        const i = ir.motion[row]!
        data[at + 2] = schedule.positions[i]!
        data[at + 3] = schedule.on[i]!
        data[at + 4] = op.kind === 'transfer' ? (op.setpoint ? schedule.auxiliary(row) : op.speed) : 0
        data[at + 5] = Number(op.kind === 'transfer' && op.fpm)
        const forward = live?.forward ?? binding.fixed?.fwd
        data[at + 6] = forward?.[0] ?? 0
        data[at + 7] = forward?.[2] ?? 0
      } else if (op.kind === 'logic') {
        schedule.stageLogic(row, op)
      } else if (op.kind === 'lampBank') {
        const driven = schedule.bound(row)
        data[at + 2] = (driven ? schedule.signals[schedule.slot(row)]! : op.value) >>> 0
        data[at + 3] = op.mask
        data[at + 4] = !driven && live?.used ? op.testSeconds : 0
      } else if (op.kind === 'despawner') {
        const input = live!
        const n = input.zones?.[op.zone] ?? 0
        const filter = input.zoneMix?.[op.zone]?.products[op.only]
        data[at + 2] = Number(!!op.tag && schedule.bit(row))
        data[at + 3] = n
        data[at + 4] = op.only ? filter?.n ?? 0 : n
        data[at + 5] = op.only ? filter?.age ?? 0 : input.zoneAges?.[op.zone] ?? 0
      } else if (op.kind !== 'surfaceDrive') {
        const source = ir.prerequisite[row]!
        data[at + 2] = source < 0 ? 1 : schedule.positions[source]!
        data[at + 3] = Number(op.kind === 'spawner' ? !!op.product && (!op.tag || schedule.bit(row))
          : !!op.tag && schedule.bit(row))
      }
    }
  }

  /** Reassemble tag writers in declaration order when a row changes. A watched
   * presence sensor can withdraw its write and expose a preceding writer. */
  commands(index: number): BehaviorOutput | undefined {
    const binding = this.programs[index]!
    if (binding.world) return this.outputs(index, binding, binding.world.results, 0, 0)
  }

  step(index: number, input: BehaviorInput, dt: number): BehaviorOutput | null {
    const binding = this.programs[index]!
    const { program, rows, slot } = binding
    const { inputs, out } = program
    inputs.cur = input.tags!
    inputs.driven = input.driven!
    if (program.feed) return program.feed.step(input, inputs, out, dt)
    if (program.drive) return program.drive.step(this.devices, slot, input, inputs, out, dt)
    if (program.reader) return readDevice(this.devices, slot, program.reader, input, inputs, out, dt)
    if (binding.batch === this.batch) return this.outputs(index, binding, this.results, binding.offset, dt, input)
    this.stage(this.devices.commands(rows.length), 0, binding, input)
    return this.outputs(index, binding, this.devices.execute(rows.length, dt), 0, dt, input)
  }

  private outputs(device: number, binding: Binding, data: Float64Array, offset: number,
    dt: number, input?: BehaviorInput): BehaviorOutput {
    const { rows, program: { ops, out } } = binding
    const ir = this.ir
    const schedule = this.schedule
    let joints = out.joints, values = out.values, lamps = out.lamps
    const single = ops.length === 1
    let changed = false
    out.idle = true
    out.spawns.length = out.despawns.length = 0
    out.cargoOps = undefined
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!
      const at = (binding.world ? row * WORLD_WORDS : offset + index * DEVICE_WORDS) + 2
      const flags = data[at - 1]!
      if (!(flags & Output.Selected)) continue
      const op = ir.ops[row]!
      schedule.dirty[row] = 0
      if (op.kind === 'surfaceDrive') {
        const drive = this.drives.ir.rowOf(op)
        if (this.drives.active[drive]) {
          schedule.dirty[row] = 1
          out.idle = false
        }
        values = this.drives.outputs.readout(drive, op, values)
        if (op.running || op.velocity) {
          this.drives.outputs.tags(drive, op, this.writes[row] = {})
          changed = true
        }
        if (op.encoder) {
          const travel = out.travel ??= { ...op.encoder, speed: 0 }
          travel.speed = this.drives.outputs.speed(drive)
        }
        this.decks.componentSurface(device, op, out)
        continue
      }
      if (op.kind === 'logic' || op.kind === 'lampBank' || op.kind === 'positionDrive') {
        if (flags & Output.Again) {
          schedule.dirty[row] = 1
          out.idle = false
        }
        if (op.kind === 'positionDrive') {
          const value = data[at]!, done = !!(flags & Output.High)
          if (joints[op.axis] !== value) {
            if (joints === out.joints) joints = { ...joints }
            joints[op.axis] = value
          }
          const writes = this.writes[row]!
          if ((op.positionTag && !Object.is(writes[op.positionTag], value)) || (op.inPositionTag && writes[op.inPositionTag] !== done)) {
            const next: BehaviorOutput['tags'] = {}
            if (op.positionTag) next[op.positionTag] = value
            if (op.inPositionTag) next[op.inPositionTag] = done
            this.writes[row] = next
            changed = true
          }
          continue
        }
        if (op.kind === 'lampBank') {
          const value = data[at]!
          if (values[op.maskParam] !== value) {
            if (values === out.values) values = { ...values }
            values[op.maskParam] = value
          }
          const mask = data[at + 1]!
          for (let i = 0; i < op.lamps.length; i++) {
            const name = op.lamps[i]!
            const lit = !!(mask & (1 << i))
            if (lamps[name] === lit) continue
            if (lamps === out.lamps) lamps = { ...lamps }
            lamps[name] = lit
          }
          continue
        }
        const writes = this.writes[row]!
        const next = schedule.publishLogic(row, op, writes, single ? out : undefined)
        if (next !== writes) {
          this.writes[row] = next
          changed = true
        }
        continue
      }
      const tag = op.tag
      if ('enable' in op) {
        // Mass and product identity can change with a stationary beam hit.
        out.idle = false
        const valid = !!(flags & Output.High)
        const sample = valid ? data[at + 1]! : 0
        const value = op.type === 'BOOL' ? !!sample : sample
        const before = this.writes[row]!
        if ((tag && !Object.is(before[tag], value)) || (op.valid && before[op.valid] !== valid)) {
          const next: BehaviorOutput['tags'] = {}
          if (tag) next[tag] = value
          if (op.valid) next[op.valid] = valid
          this.writes[row] = next
          changed = true
        }
        if (flags & Output.Write) (out.cargoOps ??= []).push(cargoRequest(op, data[at + 4]!))
        continue
      }
      if (op.kind === 'contact') {
        if (tag) changed = this.store(row, tag, !!data[at]) || changed
        continue
      }
      if (op.kind === 'loadCell') {
        if (tag) changed = this.store(row, tag, data[at]!) || changed
        continue
      }
      if (op.kind === 'spawner' || op.kind === 'despawner') {
        if (op.kind === 'spawner') {
          if (flags & Output.Write) out.spawns.push(spawnRequest(op))
          const count = data[at]!
          if (out.displays.spawned !== count) out.displays = { ...out.displays, spawned: count }
          if (op.count) changed = this.store(row, op.count, count) || changed
        } else {
          if (flags & Output.Write) out.despawns.push(op.zone)
          // The rate uses elapsed simulation time even between removals.
          schedule.dirty[row] = 1
          out.idle = false
          const values = sinkReadout({ count: data[at]!, time: data[at + 1]! }, (input!.simTime ?? 0) + dt)
          const { count, rate, cycle } = values
          if (out.displays.count !== count || out.displays.rate !== rate || out.displays.cycle !== cycle) {
            out.displays = { ...out.displays, ...sinkDisplay(values) }
            const tags: BehaviorOutput['tags'] = {}
            sinkTags(op, values, tags)
            this.writes[row] = tags
            changed = true
          }
        }
        continue
      }
      if ('joint' in op) {
        const i = ir.motion[row]!
        const on = schedule.on[i] === 1
        if (schedule.moving[i]) out.idle = false
        const transfer = op.kind === 'transfer'
        const value = data[at]!
        if (op.kind === 'cylinder') {
          const home = !!(flags & Output.Lit)
          if ((op.homeLamp && lamps[op.homeLamp] !== home) || (op.awayLamp && lamps[op.awayLamp] !== !home)) {
            if (lamps === out.lamps) lamps = { ...lamps }
            if (op.homeLamp) lamps[op.homeLamp] = home
            if (op.awayLamp) lamps[op.awayLamp] = !home
          }
        }
        if (!Object.is(joints[op.joint], value)) {
          if (single) joints = this.jointOutputs[row]!.at(value)
          else {
            if (joints === out.joints) joints = { ...joints }
            joints[op.joint] = value
          }
        }
        if (op.kind === 'gate') {
          const high = !!(flags & Output.High)
          if (single) write(out, tag, high)
          else if (tag) changed = this.store(row, tag, high) || changed
        } else if (op.kind === 'jointActuator' && op.positionTag) {
          if (single) write(out, op.positionTag, value)
          else changed = this.store(row, op.positionTag, value) || changed
        }
        if (transfer) values = publishTransfer(op, on, out, data, at, values)
        else if (op.hand && values[op.hand] !== on) {
          if (single) values = this.switches[row]![Number(on)]!
          else {
            if (values === out.values) values = { ...values }
            values[op.hand] = on
          }
        }
        continue
      }
      const lit = !!(flags & Output.Lit)
      if (op.kind === 'indicator' || op.kind === 'gripper') {
        if (op.kind === 'gripper' && out.grips[op.gripper] !== lit) out.grips = { ...out.grips, [op.gripper]: lit }
        if (op.kind === 'gripper' && op.holdingTag)
          changed = this.store(row, op.holdingTag, input!.grips?.[op.gripper] === true) || changed
      } else {
        const high = !!(flags & Output.High)
        if (op.kind === 'curtain') {
          const clear = lit
          const muting = !!(flags & Output.Muting)
          if (lamps[op.clearLamp] !== clear || lamps[op.stopLamp] !== !clear || lamps[op.mutingLamp] !== muting) {
            if (lamps === out.lamps) lamps = { ...lamps }
            lamps[op.clearLamp] = clear
            lamps[op.stopLamp] = !clear
            lamps[op.mutingLamp] = muting
          }
          if (single) write(out, tag, clear)
          else if (tag) changed = this.store(row, tag, clear) || changed
          continue
        }
        const value = op.kind === 'presence' ? high : data[at]!
        const publish = !!(flags & Output.Write)
        if (single) write(out, publish ? tag : '', value)
        else if (tag) changed = this.store(row, tag, publish ? value : undefined) || changed
      }
      const lamp = 'lamp' in op ? op.lamp : undefined
      if (lamp && lamps[lamp] !== lit) {
        if (single) lamps = this.switches[row]![Number(lit)]!
        else {
          if (lamps === out.lamps) lamps = { ...lamps }
          lamps[lamp] = lit
        }
      }
    }
    if (changed && single) out.tags = this.writes[rows[0]!]!
    else if (changed) {
      const tags = {}
      for (const row of rows) Object.assign(tags, this.writes[row])
      out.tags = tags
    }
    out.joints = joints
    out.values = values
    out.lamps = lamps
    return out
  }

  private store(row: number, tag: string, value: number | boolean | undefined): boolean {
    if (typeof value === 'number' && !Number.isFinite(value)) value = undefined
    if (Object.is(this.writes[row]![tag], value)) return false
    this.writes[row] = value === undefined ? EMPTY : { [tag]: value }
    return true
  }
}
