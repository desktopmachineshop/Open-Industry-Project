import { partPatchesSince, rigColumns } from '../../core/cargoChanges'
import { runSpeculativeWarm } from '../assetActivity'
import { buildAuthoredCargoFrame, cargoFramesEqual, memoizeAuthoredCargoFrame, type BoxFrame } from '../../core/frame'
import { getPackage, registryRevision } from '../../core/parts/partRegistry'
import { isCargoPackage, PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import type { SubPose } from '../../core/rig/rigPose'
import { effectivelyHiddenSet, partsById } from '../../core/scene/hierarchy'
import { emptyScene } from '../../core/scene/scene'
import { SceneDeltaBuilder, type SceneDelta } from '../../core/scene/sceneDelta'
import { renderResolvedKey, resolveScene } from '../../core/scene/sceneResolve'
import type { PartInstance, SceneJSON } from '../../core/types'
import { SceneConsumers, drawsSensorBeam } from '../viewport/viewSceneConsumers'
import { Assets, type Textures } from './assets'
import { Cargo } from './cargo'
import { fabricEpoch } from './fabric'
import { Machine, MachineMotion } from './machine'
import type { Target } from './piece'
import { rgb } from './surface'
import type { SceneTable } from './table'
import { Templates } from './templates'
import { Supports } from './supports'

// Keep an unresolved library reference selectable while its package loads.
const commands = ['basePoses', 'joints', 'subPoses', 'lamps', 'displays', 'values', 'conveyorSpeeds', 'conveyorMotion', 'copySpeeds', 'beamHits', 'squash'] as const

const missing: PartPackage = {
  format: PACKAGE_FORMAT, id: '', name: '', params: {}, behavior: '',
  geometry: { kind: 'rig', joints: [], bounds: { length: 1, width: 1, top: 0, bottom: -0.1 }, links: [
    { name: 'deck', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, -0.05, 0], finish: 'deck' },
    { name: 'marker', shape: { kind: 'box', size: [0.07, 0.012, 0.8] }, offset: [0.43, 0.008, 0],
      color: rgb(0xf2bd0f), metalness: 0.1, roughness: 0.5 },
  ] },
}

interface HandPose {
  joints?: Record<string, number>
  subPoses?: Record<string, SubPose>
  lamps?: Record<string, boolean>
}

/** Resolves authored project deltas and simulation frames into the same flat draw table. */
export class Factory {
  machines = new Map<string, Machine>()
  parts = new Map<string, PartInstance>()
  hidden = new Set<string>()
  readonly templates: Templates
  readonly cargo: Cargo
  readonly supports: Supports
  scene: SceneJSON = emptyScene()
  private layout = new Map<string, string>()
  private children?: Map<string, string[]>
  hierarchyRevision = 0
  private parked = new Map<string, Machine>()
  // Parked machines keep their templates, so they also follow script edits.
  private readonly byPackage = new Map<string, Set<Machine>>()
  private held = false
  readonly consumers = new SceneConsumers()
  private authored = memoizeAuthoredCargoFrame()
  private handPosed = new Set<string>()
  readonly motion = new MachineMotion()
  private relaxing = new Set<Machine>()
  private animated = new Set<string>()
  private ticking = new Map<string, Machine>()
  private resync = false
  staging: string | null = null
  private refresh = new Set<string>()
  private changed: () => void
  private table: SceneTable<Target>
  frame?: BoxFrame

  constructor(table: SceneTable<Target>, assets: Assets, textures: Textures, changed: () => void) {
    this.changed = changed
    this.table = table
    this.templates = new Templates(assets, textures)
    this.supports = new Supports(table)
    this.cargo = new Cargo(table, this.templates, changed)
    this.consumers.register({
      name: 'idleCargoFrame',
      // Parent edges affect unit loads and visibility even when the parent has no cargo.
      reads: 'self',
      apply: () => { if (!this.frame) this.applyAuthored() },
      audit: () => {
        const kept = this.cargo.current
        const ok = !!this.frame || !!kept && cargoFramesEqual(kept, buildAuthoredCargoFrame(this.authoredParts()))
        return { ok, reason: ok ? '' : 'The displayed products differ from the authored scene' }
      },
    })
    this.consumers.register({
      name: 'sensorBeams',
      reads: drawsSensorBeam,
      apply: delta => {
        const frame = this.cargo.current
        if (this.frame || !frame) return
        for (const id of delta.full ? this.animated : delta.changed.keys()) this.machines.get(id)?.beams?.probe(frame)
      },
      audit: () => {
        const frame = this.cargo.current
        if (frame) for (const [id, machine] of this.machines) {
          const stale = machine.beams?.audit(frame, this.frame ? id : undefined)
          if (stale !== undefined) return { ok: false, reason: `Sensor beam ${id} / ${stale} is stale` }
        }
        return { ok: true, reason: '' }
      },
    })
  }

  // Camera framing and highlights need the same descendants even through a live reparent.
  members(roots: readonly string[]) {
    const members = new Set<string>()
    for (const id of roots) if (this.parts.has(id)) members.add(id)
    if (!members.size) return members
    if (!this.children) {
      const index = this.children = new Map<string, string[]>()
      for (const p of this.parts.values()) if (p.parent !== undefined) {
        const ids = index.get(p.parent)
        if (ids) ids.push(p.id)
        else index.set(p.parent, [p.id])
      }
    }
    if (this.children.size) for (const id of members) {
      const children = this.children.get(id)
      if (children) for (const child of children) members.add(child)
    }
    return members
  }

  sync(scene: SceneJSON, load = false): SceneDelta {
    const revision = registryRevision()
    const delta = new SceneDeltaBuilder(load || revision !== this.consumers.syncedRegistryRev || !!this.refresh.size)
    if (!load && scene.parts === this.scene.parts && this.consumers.syncedRegistryRev === revision && !this.refresh.size && !this.parked.size) return delta.build()
    this.resync = true
    const prev = this.parts, hidden = this.hidden
    const byId = partsById(scene.parts)
    let hierarchyChanged = load || prev.size !== byId.size
    this.parts = byId
    this.hidden = effectivelyHiddenSet(scene.parts, byId)
    const resolved = resolveScene(scene.parts, 'render')
    for (const [id, before] of prev) if (!byId.has(id)) {
      delta.record(id, before, undefined)
      const machine = this.machines.get(id)
      if (machine) {
        this.machines.delete(id)
        this.animated.delete(id)
        this.ticking.delete(id)
        if (this.held) {
          machine.show(false)
          this.parked.set(id, machine)
        } else this.releaseMachine(machine)
      }
      this.layout.delete(id)
      this.supports.remove(id)
    }
    for (const part of scene.parts) {
      const id = part.id, before = prev.get(id)
      if (!before || part.parent !== before.parent) hierarchyChanged = true
      const ctx = resolved.get(id)
      const layout = renderResolvedKey(id, ctx)
      const layoutChanged = this.layout.get(id) !== layout
      this.layout.set(id, layout)
      const pkg = part.type === 'part' && (getPackage(part.packageId) ?? missing)
      const old = this.machines.get(id) ?? this.parked.get(id)
      const machinePart = !!pkg && !pkg.unit && !isCargoPackage(pkg)
      const forced = machinePart && (old?.pkg !== pkg || this.refresh.has(pkg.id))
      if (before !== part || layoutChanged || forced || hidden.has(id) !== this.hidden.has(id)) delta.record(id, before, part)
      if (part.type !== 'part' || !machinePart) {
        if (before !== part || this.consumers.syncedRegistryRev !== revision || (pkg && this.refresh.has(pkg.id))) {
          if (part.type === 'part' && pkg && isCargoPackage(pkg)) this.supports.sync(part, true, part, this.consumers.syncedRegistryRev !== revision || this.refresh.has(pkg.id))
          else this.supports.remove(id)
        }
        if (old) {
          this.releaseMachine(old)
          this.machines.delete(id)
          this.parked.delete(id)
          this.animated.delete(id)
          this.ticking.delete(id)
        }
        continue
      }
      const visible = !this.hidden.has(id)
      if (old && before === part && !layoutChanged && !forced) {
        old.show(visible, this.frame)
        continue
      }
      this.parked.delete(id)
      const template = this.templates.get(part, pkg, ctx, this.refresh.has(pkg.id) ? undefined : old)
      if (part !== before || template !== old?.template) this.supports.sync(part, false, template, false)
      let machine = old
      if (machine && machine.template.pieces === template.pieces && machine.template !== template) {
        machine.rebind(pkg, template)
        machine.move(part)
      } else if (!machine || machine.template !== template || forced) {
        if (machine) this.releaseMachine(machine)
        machine = new Machine(this.table, part, pkg, template, this.changed, ctx, this.motion)
        let placements = this.byPackage.get(pkg.id)
        if (!placements) this.byPackage.set(pkg.id, placements = new Set())
        placements.add(machine)
        if (this.frame) machine.frame(this.frame, 0)
        else if (!load && old?.jogged) machine.restoreJog(old)
      } else {
        machine.move(part)
        if (layoutChanged) machine.recut(ctx)
      }
      if (machine.animates || template.models.length) this.animated.add(id)
      else this.animated.delete(id)
      if (machine.ticks || template.models.length) this.ticking.set(id, machine)
      else this.ticking.delete(id)
      machine.show(visible, this.frame)
      this.machines.set(id, machine)
    }
    if (this.frame?.shapes && (revision !== this.consumers.syncedRegistryRev || this.refresh.size)) this.cargo.apply(this.frame)
    this.consumers.syncedRegistryRev = revision
    this.scene = scene
    if (hierarchyChanged) {
      this.hierarchyRevision++
      this.children = undefined
    }
    this.refresh.clear()
    const changes = delta.build()
    this.consumers.run(changes)
    if (!this.held) this.releaseParked()
    if (load && this.table.hasUnused) this.table.releaseUnused()
    this.changed()
    return changes
  }

  private authoredParts() {
    const parts = this.scene.parts
    return this.hidden.size ? parts.filter(p => !this.hidden.has(p.id)) : parts
  }

  private applyAuthored() {
    const frame = this.authored(this.authoredParts())
    const delta = this.cargo.authored(frame)
    if (!delta) return
    for (const id of this.animated) this.machines.get(id)?.beams?.probe(frame, undefined, delta)
  }

  setPresents(on: boolean) {
    if (this.cargo.presents === on) return
    this.cargo.presents = on
    if (!this.cargo.current) return
    // Cardboard and wrapping are separate draws, so every box needs a new instance.
    this.cargo.clear()
    if (this.frame) this.cargo.apply(this.frame)
    else this.applyAuthored()
    this.changed()
  }

  private delivery = 0
  apply(frame: BoxFrame) {
    this.relaxing.clear()
    const before = this.frame
    const rewind = before && frame.simTime < before.simTime
    const dt = Math.max(0, frame.simTime - (before?.simTime ?? 0))
    if (rewind) {
      for (const m of this.machines.values()) m.reset()
      this.table.rollers.setTime(frame.simTime)
    }
    const patches = before && !rewind && !this.resync ? partPatchesSince(before, frame) : undefined
    this.resync = false
    this.frame = frame
    this.cargo.apply(frame)
    // Commands from different fields can address the same machine.
    const delivery = ++this.delivery
    const rigs = patches ? rigColumns(frame) : undefined
    const route = (id: string) => {
      const m = this.machines.get(id)
      if (!m || m.delivered === delivery) return
      m.delivered = delivery
      m.frame(frame, dt, this.handPosed.has(id), rigs, before)
      if (m.hasFabric && !m.template.models.length) {
        if (m.ticks) this.ticking.set(id, m)
        else this.ticking.delete(id)
      }
    }
    for (const key of commands) {
      const map = frame[key]
      if (patches && map === before![key]) continue
      // Outlet displays derive elapsed time on the client as well as receiving patches.
      const patch = key !== 'displays' && patches?.[key]
      if (patch) {
        if (patch.set) for (const id in patch.set) route(id)
        if (patch.drop) for (const id of patch.drop) route(id)
      } else {
        if (map) for (const id in map) route(id)
        // A full publication after an edit can omit the last command for a machine.
        if (before && map !== before[key]) for (const id in before[key]) if (!map?.[id]) route(id)
      }
    }
    if (!patches) for (const id of this.animated) route(id)
    else if (fabricEpoch(before!.simTime) !== fabricEpoch(frame.simTime)) {
      // The shader clock wrapped. Rebase even strips that had no speed change.
      for (const id of this.animated) {
        const m = this.machines.get(id)!
        if (m.delivered !== delivery) m.tick(frame, dt)
      }
    } else for (const m of this.ticking.values()) if (m.delivered !== delivery) m.tick(frame, dt)
    this.table.rollers.setTime(frame.simTime)
    this.changed()
  }

  idle(id: string, pose: HandPose) {
    if (this.frame && !this.handPosed.has(id)) return
    this.machines.get(id)?.pose(pose.joints, pose.subPoses, pose.lamps)
    this.changed()
  }

  get hasHandPose() { return this.handPosed.size > 0 }

  setHandPosed(ids: readonly string[]) {
    if (this.handPosed.size !== ids.length || ids.some(id => !this.handPosed.has(id))) {
      this.handPosed = new Set(ids)
      this.resync = true
    }
  }

  relax(dt: number) {
    if (!this.relaxing.size) return
    for (const m of this.relaxing) if (!m.compress(dt)) this.relaxing.delete(m)
  }

  stop() {
    this.frame = undefined
    this.cargo.clear()
    for (const m of this.machines.values()) if (m.reset(true)) this.relaxing.add(m)
    this.table.rollers.setTime(0)
    this.applyAuthored()
    this.changed()
  }

  stage(partId: string | null) {
    this.staging = partId
    this.changed()
  }

  refreshPackage(id: string) {
    const pkg = getPackage(id)
    if (pkg) this.templates.forget(pkg)
    this.cargo.refreshProduct(id)
    this.refresh.add(id)
    this.sync(this.scene)
  }

  replaceBehavior(previous: PartPackage, next: PartPackage) {
    this.templates.reuse(previous, next)
    for (const machine of this.byPackage.get(previous.id) ?? []) {
      if (machine.pkg !== previous) continue
      machine.pkg = next
      // A script that no longer sets a lamp or a joint may have no idle pose to apply.
      if (!this.frame) machine.pose(machine.template.idle, {}, {})
    }
    this.changed()
  }

  warm(part: PartInstance) {
    if (part.type !== 'part') return
    const pkg = getPackage(part.packageId)
    if (!pkg) return
    const t = runSpeculativeWarm(() => this.templates.get(part, pkg))
    void Promise.allSettled(t.models)
  }

  // Back disables holding before sync. Reattach returning parts before releasing the rest.
  hold(on: boolean) { this.held = on }

  private releaseMachine(machine: Machine) {
    const id = machine.pkg.id
    const placements = this.byPackage.get(id)
    if (placements?.delete(machine) && !placements.size) this.byPackage.delete(id)
    machine.dispose()
  }

  private releaseParked() {
    for (const m of this.parked.values()) this.releaseMachine(m)
    this.parked.clear()
  }

  audit() {
    const checks = this.consumers.audit()
    const stale = this.table.audit()
    checks.push({ name: 'instances', ok: !stale, reason: stale ?? '' })
    const bad = checks.find(c => !c.ok)
    return { ok: !bad, reason: bad?.reason ?? '', checks }
  }

  get pending() {
    let count = this.cargo.pendingModels
    for (const m of this.machines.values()) if (m.pending) count++
    return count
  }

  dispose() {
    this.releaseParked()
    this.supports.clear()
    this.cargo.clear()
    for (const m of this.machines.values()) m.dispose()
    this.byPackage.clear()
    this.relaxing.clear()
    this.machines.clear()
    this.ticking.clear()
    this.templates.assets.dispose()
  }
}
