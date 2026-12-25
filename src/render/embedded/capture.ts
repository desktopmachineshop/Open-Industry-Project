import type { BoxFrame } from '../../core/frame'
import { corners } from '../../core/geometry/affine'
import { growBox } from '../../core/glbBox'
import type { SceneJSON } from '../../core/types'
import { Assets } from '../scene/assets'
import { Factory } from '../scene/factory'
import { packet, writePose, writeSurface, type Batch, type BatchRow } from '../scene/packet'
import type { Target } from '../scene/piece'
import { SHELL } from '../scene/surface'
import { SceneTable, type Instance } from '../scene/table'
import { Warehouse } from '../scene/warehouse'
import { Atlas } from '../wgpu/atlas'
import type { CaptureFrame, SceneCapture } from './format'
import { REPLAY_QUALITY } from './quality'

type Slot = Instance<Target>
interface Track {
  slot: Slot
  initial: BatchRow
  last: Uint32Array
  animated: boolean
  visible: boolean
  row: number
}
interface Sample {
  time: number
  changes: { track: Track; words: Uint32Array }[]
  rollers: Uint32Array
}

function changed(a: Uint32Array, b: Uint32Array) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true
  return false
}

function frameOf(sample: Sample): CaptureFrame {
  const { time, changes, rollers } = sample
  // The renderer applies sparse updates in strictly increasing row order.
  changes.sort((a, b) => a.track.row - b.track.row)
  const rows = new Uint32Array(changes.length)
  const poses = new Float32Array(20 * rows.length)
  const bits = new Uint32Array(poses.buffer)
  const materials = new Uint32Array(4 * rows.length)
  for (let i = 0; i < rows.length; i++) {
    const { track, words } = changes[i]!
    rows[i] = track.row
    bits.set(words.subarray(0, 20), i * 20)
    materials.set(words.subarray(20), i * 4)
  }
  return { time, rows, poses, materials, rollers }
}

/** The live table recycles slots when a box leaves the line. Keep one playback
 * row per instance so a seek can show any box without rebuilding GPU bindings. */
export class CaptureRows {
  private readonly tracks = new Map<Slot, Track>()
  private readonly groups = new Map<Slot['batch'], Track[]>()
  private readonly samples: Sample[] = []
  private readonly bounds: SceneCapture['bounds'] = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }

  private add(slot: Slot) {
    const initial: BatchRow = {
      model: [...slot.model], color: [...slot.color], visible: !this.samples.length, surface: { ...slot.surface },
    }
    const last = new Uint32Array(24)
    writePose(new Float32Array(last.buffer), 0, initial)
    writeSurface(last, 20, initial.surface)
    const track: Track = { slot, initial, last, animated: false, visible: initial.visible, row: -1 }
    this.tracks.set(slot, track)
    let group = this.groups.get(slot.batch)
    if (!group) this.groups.set(slot.batch, group = [])
    group.push(track)
    if (!slot.owner.building) {
      const { min, max } = slot.batch.mesh
      for (const p of corners(initial.model, min, max)) growBox(this.bounds, p)
    }
    return track
  }

  sample(table: SceneTable<Target>, time: number) {
    const sample: Sample = { time, changes: [], rollers: new Uint32Array(0) }
    table.rollers.flush({ rollers: words => { sample.rollers = words.slice() } }, true)
    const words = new Uint32Array(24)
    const poses = new Float32Array(words.buffer)
    for (const slot of table.visible()) {
      const track = this.tracks.get(slot) ?? this.add(slot)
      track.visible = true
      writePose(poses, 0, slot)
      writeSurface(words, 20, slot.surface)
      // Compare packed bits, including signed zero and material words.
      if (!changed(track.last, words)) continue
      track.animated = true
      track.last = words.slice()
      sample.changes.push({ track, words: track.last })
    }
    for (const track of this.tracks.values()) {
      if (!track.visible || track.slot.visible) continue
      track.visible = false
      track.animated = true
      track.last = track.last.slice()
      track.last.fill(0, 16, 20)
      sample.changes.push({ track, words: track.last })
    }
    this.samples.push(sample)
  }

  private cutaway(warehouse: Warehouse): SceneCapture['warehouse'] {
    const { sections, ...bounds } = warehouse.cutaway
    const groups = []
    for (const { side, slots } of sections) {
      const tracks = slots.flatMap(slot => this.tracks.get(slot) ?? []).sort((a, b) => a.row - b.row)
      if (!tracks.length) continue
      const rows = Uint32Array.from(tracks, t => t.row)
      const visible = new Float32Array(20 * rows.length)
      const hidden = new Float32Array(20 * rows.length)
      tracks.forEach(({ initial }, i) => {
        writePose(visible, i * 20, initial)
        writePose(hidden, i * 20, { ...initial, visible: false, reflectedOnly: !!(initial.surface.flags & SHELL) })
      })
      groups.push({ side, rows, visible, hidden })
    }
    return { ...bounds, sections: groups }
  }

  finish(warehouse?: Warehouse) {
    const first = this.samples[0]
    if (!first || !Number.isFinite(this.bounds.min[0])) throw Error('No equipment in the capture')
    const partIds: SceneCapture['partIds'] = []
    const batches: Batch[] = []
    for (const [batch, group] of this.groups) {
      const slots = group.map(track => {
        track.row = partIds.length
        const owner = track.slot.owner
        partIds.push(owner.building || owner.ignorePick || owner.volume || owner.overlay ? null : owner.partId ?? null)
        if (track.animated) {
          const words = new Uint32Array(24)
          writePose(new Float32Array(words.buffer), 0, track.initial)
          writeSurface(words, 20, track.initial.surface)
          first.changes.push({ track, words })
        }
        return track.initial
      })
      batches.push({ mesh: batch.mesh, surface: batch.surface, slots, capacity: slots.length })
    }
    const geometry = packet(batches, REPLAY_QUALITY.samples, true)
    const pages = Uint32Array.from(batches, b => b.surface.page ?? 0)
    return { geometry, pages, partIds, bounds: this.bounds, frames: this.samples.map(frameOf),
      warehouse: warehouse && this.cutaway(warehouse) }
  }
}

/** Compile against the project's active library in the authoring host. Only
 * draw data crosses into the player, including the textures needed for rewind. */
export async function captureScene(scene: SceneJSON, frames: readonly BoxFrame[]): Promise<SceneCapture> {
  const table = new SceneTable<Target>(REPLAY_QUALITY.samples, true)
  const opening = table.opening()
  const assets = new Assets()
  const wake = () => {}
  const atlas = new Atlas(assets.signal, wake)
  // Released cargo can still be visible in earlier samples. Pin its layers.
  table.textures = { bind: surface => atlas.pages.bind(surface), release: wake, trim: wake }
  atlas.codes.pinned = true
  const warehouse = new Warehouse(table, assets, atlas, wake)
  const factory = new Factory(table, assets, atlas, wake)
  try {
    factory.sync(scene, true)
    warehouse.sync(scene, factory.hidden)
    await Promise.all([...factory.machines.values()].flatMap(m => m.template.models))
    await warehouse.loading
    const rows = new CaptureRows()
    for (const frame of frames) {
      if (frame.deformations?.length) throw Error('A rigid capture cannot include deforming parcels')
      factory.apply(frame)
      if (factory.cargo.pendingModels) await factory.cargo.settled()
      rows.sample(table, frame.simTime)
      factory.motion.finishFrame()
    }
    await atlas.settled()
    const textures: SceneCapture['textures'] = []
    atlas.flush({ texture_layer: (size, layer, data) => textures.push({ size, layer, data }) })
    return { opening, textures, ...rows.finish(warehouse) }
  } finally {
    warehouse.dispose()
    factory.dispose()
  }
}
