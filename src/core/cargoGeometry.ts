import type { Quat, Vec3 } from './rig/rigPose'
import { coreWasmModule } from './wasmStore'

declare const WebAssembly: {
  Instance: new (module: object, imports: object) => { exports: unknown }
}

interface WasmGeometry {
  memory: { buffer: ArrayBuffer }
  cargo_data(size: number): number
  deck_drive(kind: number, speed: number, cos: number, sin: number, radius: number): number
  drive_samples(): void
  deck_batch(): boolean
  deck_copies(): void
  wake_bounds(): void
  wake_contacts(count: number): number
  pose_compose(relative: boolean): void
  rig_targets(bodies: number, beams: number): number
  bounds(grow: number): void
  piece_bounds(): void
  tote_collider(hx: number, hy: number, hz: number): void
  overlaps(): number
  turn_between(): number
  slot_facing(step: number): number
  reaches_slot(tolerance: number, reach: number, turn: number): number
  slots(count: number): number
  riders(root: number, count: number): number
  station_bind(): number
  station_layer(held: boolean): number
  station_keys(): number
  station_collisions(): void
  station_rows(start: boolean, count: number, layout: boolean, poses: boolean): void
  station_next(accepted: boolean): number
  station_split(left: number, fixture: boolean): number
  station_finish(part: number, unit: number, riders: number, nested: boolean, held: boolean, parent: number, seat: number): number
  grip_targets(members: number): number
  take_action(index: number): number
  become_rows(): number
  wrap_reach(dy: number): number
  wrap_anchor(): number
  wrap(pallet: boolean, explicit: boolean): number
  web_corner(): void
  grow_dressing(maxY: number, existing: boolean): number
  feed(enabled: boolean, rearm: boolean, spacing: boolean, period: number, dt: number, limit: number): number
  spawn_batch(fx: number, fz: number): void
  spawn_tumble(): void
  spawn_clear(): number
  spawn_body(kind: number, product: boolean, base: boolean, boxMass: number, toteMass: number): void
  spawn_marks(count: number, joined: boolean): number
  unit_plan(): number
  carry(yaw: number): void
  pickup(zone: boolean, radius: number): number
  despawn(now: number): number
  life_arrive(id: number, born: number): void
  life_depart(id: number, spent: boolean): void
  life_inherit(id: number): number
  life_restore(): void
  life_totals(completed: number, seconds: number): void
  life_completed(): number
  life_seconds(): number
  hold_transition(kind: number, release: boolean): number
  line_init(feeds: number, sinks: number): number
  line_use(feed: number): void
  line_eyes(): void
  line_sense(count: number, recast: boolean): number
  line_plan(now: number, dt: number, wake: boolean, watching: boolean): number
  line_state(tick: number, full: boolean): number
  line_restore(count: number): void
  sink_readout(elapsed: number): void
  boxes_overlap(): number
  label_place(face: number): void
  label_sight(face: number, turned: boolean): number
  zone_point(x: number, y: number, z: number, cx: number, cy: number, cz: number,
    hx: number, hy: number, hz: number, c: number, s: number): number
  zone_body(overlap: boolean): number
  zone_counts(now: number, labels: number): number
  watch_layout(): void
  watch_snapshot(): number
  watch_restore(): boolean
  watch_arrival(key: number, id: number, filter: number): number
  watch_finish(key: number, exit: boolean): number
  ray_box(x: number, y: number, z: number, dx: number, dy: number, dz: number,
    qx: number, qy: number, qz: number, qw: number, hx: number, hy: number, hz: number): number
  ray_capsule(x: number, y: number, z: number, dx: number, dy: number, dz: number, h: number, r: number): number
  ray_pieces(): number
  cast(range: number): number
  casts_cross_boxes(castCount: number, boxCount: number): number
  weigh(deck: number, dt: number): number
  forget_scale(deck: number): void
  grip_plan(cargo: boolean): number
  grip_volume(zone: boolean, scale: number, reach: number, rowRadius: number): number
  grip_select(scale: number, reach: number, turns: number): number
  grip_capture(scale: number, snap: boolean): number
  grip_checkpoint(slot: number): number
  grip_restore(): number
  grip_follow(slot: number): number
  grip_release(slot: number, taken: boolean): number
  grip_forget(slot: number, id: number): number
}

interface ContactReader {
  touching(a: number, b: number): boolean
  overlaps(lo: Vec3, hi: Vec3): Uint32Array
  bounds(key: number): Float32Array
}

/** Stateless commands share one instance. Persistent state uses an instance per owner. */
export class CargoGeometry {
  constructor(private readonly world?: ContactReader) {}
  private instance?: WasmGeometry
  private view?: Float64Array

  get wasm(): WasmGeometry {
    if (this.instance) return this.instance
    let hits: Uint32Array
    const contact = {
      touching: (a: number, b: number) => this.world!.touching(a, b),
      overlaps: (x: number, y: number, z: number, x1: number, y1: number, z1: number) => {
        hits = this.world!.overlaps([x, y, z], [x1, y1, z1])
        return hits.length
      },
      hit: (i: number) => hits[i]!,
      read_bounds: (key: number, ptr: number) => {
        new Float64Array(this.instance!.memory.buffer, ptr, 6).set(this.world!.bounds(key))
      },
    }
    return this.instance = new WebAssembly.Instance(coreWasmModule('cargo-geometry'), { contact }).exports as WasmGeometry
  }

  /** Call again after commands that can allocate output or sorting scratch. */
  data(size: number): Float64Array {
    const m = this.wasm
    const ptr = m.cargo_data(size)
    const buffer = m.memory.buffer
    if (this.view?.buffer !== buffer || this.view.byteOffset !== ptr || this.view.length !== size)
      this.view = new Float64Array(buffer, ptr, size)
    return this.view
  }
}

export const geometry = new CargoGeometry()

export function vecAt(d: Float64Array, i = 0): Vec3 {
  return [d[i]!, d[i + 1]!, d[i + 2]!]
}

export function quatAt(d: Float64Array, i = 0): Quat {
  return [d[i]!, d[i + 1]!, d[i + 2]!, d[i + 3]!]
}
