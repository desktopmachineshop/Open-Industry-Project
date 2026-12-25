import { COUNT_TRAVEL } from './partSchedule'
import type { Body, RigidWorld } from './rigidWorld'
import * as behavior from './embeddedBehavior'
import type { FrameBeamHit, ZoneMix } from '../core/frame'
import { reportPartDiagnostic } from '../core/parts/partDiagnostics'
import type { BehaviorBus } from './behaviorBus'
import type { ConveyorFacets } from './conveyorFacets'
import type { CargoFlow } from './cargoFlow'
import { visitCargoNear, wakeBounds } from './cargoWake'
import type { CargoRegistry } from './cargoRegistry'
import { SleepState, noteCall, stillWaiting, waitCheck } from './partSleep'
import { driveDeckEntries } from './deckDrive'
import type { SimFlowFacts } from './flowFacts'
import type { PilotCapsule } from './pilotCapsule'
import type { RigDriver } from './rigDriver'
import { printedOn, type SensorRegistry } from './sensorRegistry'
import type { LoadCells } from './loadCells'
import type { BehaviorRecord, LiveBox } from './worldTypes'

interface PartDependencies {
  bus: BehaviorBus
  facets: Pick<ConveyorFacets, 'syncPart' | 'bindLinear'>
  sensors: SensorRegistry
  loadCells: LoadCells
  rigDriver: Pick<RigDriver, 'moved' | 'wake'>
  pilot: Pick<PilotCapsule, 'body'>
  cargo: CargoRegistry
  flow: Pick<CargoFlow, 'fulfillSpawns' | 'fulfillDespawns' | 'fulfillCargoOps'>
  flowFacts: Pick<SimFlowFacts, 'spawned' | 'robotFailed' | 'setZoneSpeeds'> | null
  bodyInterface: RigidWorld
  wakeAllParts: boolean
  castAllBeams: boolean
  phaseMs: { beams: number; zones: number; script: number }
  scriptMsByPart: Map<string, number>
  worstScriptCall: { ms: number; partId: string; step: number }
}

/** Sensing and commands stay in attachment order. A spawn can affect a later sensor in this tick. */
export class PartExecution {
  constructor(private readonly deps: PartDependencies) {}

  private readonly hasSensors = (id: string) => !!(this.deps.sensors.beamsOf(id) ||
    this.deps.sensors.zonesOf(id) || this.deps.loadCells.has(id))

  /** Bind the completed input image without issuing commands or advancing a clock. */
  bindCheckpoint(): void {
    this.deps.bus.inputs?.latch(this.deps.bus.tags)
    this.bindSchedule()
  }

  private bindSchedule(dt?: number) {
    const bus = this.deps.bus
    const { behaviors, tags, driven } = bus
    // Snapshot every conveying part's commanded speed once, before the loop, so a spawner's interlock
    // (ctx.conveyorRunning) reads the same values regardless of behavior order - a deterministic 1-tick lag on
    // this tick's conveyor updates (which happen below), invisible at spawn cadences. undefined ⇒ no conveyors.
    const plan = bus.plan
    plan.compile(bus, this.deps.wakeAllParts || this.deps.castAllBeams || waitCheck.on, this.hasSensors, this.deps.facets)
    const conveyorSpeeds = !plan.devices.needsSpeeds && plan.driveCount + plan.devices.count === behaviors.length ? undefined : bus.speedSnapshot()
    const sensors = this.deps.sensors
    // Nothing every part is handed changed in a way only a call can answer: no click, no PLC memory to read, no
    // cargo inspected, and no test asking for every part or every beam.
    const calm = !this.deps.wakeAllParts && !this.deps.castAllBeams && !bus.anyUse
    const senseRev = sensors.rev * 4096 + this.deps.loadCells.rev
    const schedule = bus.schedule
    if (dt !== undefined) schedule.advanceClocks(dt)
    schedule.begin(
      behaviors.length, calm, tags, driven, conveyorSpeeds, senseRev, this.deps.rigDriver.moved,
      !!this.deps.pilot.body, plan,
    )
    return { conveyorSpeeds, calm, senseRev }
  }

  /** SDK decks still need surface publication after the parts phase. */
  run(step: number, hz: number, dt: number, perfParts: boolean): readonly BehaviorRecord[] {
    this.callCount = 0
    this.decks.length = 0
    this.deps.bus.partsPhase(true)
    try {
      this.deps.sensors.beginParts(this.deps.rigDriver.moved)
      this.tickBehaviors(step, step / hz, dt, perfParts)
      return this.decks
    } finally {
      this.deps.bus.schedule.commands.clear()
      this.deps.sensors.endParts()
      this.deps.bus.partsPhase(false)
    }
  }

  /** A part that waits through this step: its travel is counted (travelCount.ts). Stopped, the count and the tags
   *  stand. */
  private countWaiting(b: BehaviorRecord, dt: number): void {
    // A later branch can read an edge on a tag this part did not read last time.
    const inputs = b.sleep?.tags
    if (inputs && inputs.cur !== this.deps.bus.tags) inputs.cur = this.deps.bus.tags
    const { bus } = this.deps
    if (b.counter && bus.counters.running(b.counter)) {
      const tags = bus.counters.advance(b.counter, dt, b.tags)
      if (tags) bus.setPartTags(b, tags)
    }
  }

  private callCount = 0
  private readonly decks: BehaviorRecord[] = []
  private tickBehaviors(step: number, simTime: number, dt: number, perfParts: boolean): void {
    const bus = this.deps.bus
    const behaviors = bus.behaviors
    // a film web lasts one tick: a wrapper that is still wrapping asks for it again below (fulfillWraps)
    this.deps.cargo.dressings.clearWebs()
    // A controller-only run still records PLC and external tag changes.
    bus.beginTick(simTime)
    if (behaviors.length === 0) return
    // the PLC→part half of the device-IO bus: the latest ST tag values, the same flat (global) map for every
    // behavior; a behavior reads the tag names it knows from its params.
    const tags = bus.tags
    const driven = bus.driven // (output ownership: set between steps, never inside one)
    // the conveying decks that went stopped→running this tick: a box that slept on a stopped belt must be woken
    // or the surface velocity below never reaches it (see wakeCargoOn). Edge-triggered, so no work at steady state.
    const started: BehaviorRecord[] = []
    const startedDecks: Body[] = [] // single decks of a zoned bed that started (see wasDeckConveying)
    const { conveyorSpeeds, calm, senseRev } = this.bindSchedule(dt)
    const { schedule, plan } = bus
    const sensors = this.deps.sensors
    let cargoRev = this.deps.cargo.listRev
    plan.advance(bus, dt)
    schedule.world.advance(plan.devices.schedule)
    let presence: Float32Array | null | undefined
    const check = waitCheck.on
    for (let at = check ? 0 : schedule.nextWork(0, plan, dt); at < behaviors.length;
      at = check ? at + 1 : schedule.nextWork(at + 1, plan, dt)) {
      const b = behaviors[at]!
      const counterOnly = check ? schedule.counterOnly(at) : schedule.instruction === COUNT_TRAVEL
      if (counterOnly && !check) {
        const written = bus.counters.advance(b.counter!, dt, b.tags)
        if (written) bus.setPartTags(b, written)
        continue
      }
      const instruction = check ? plan.instruction(at) : schedule.instruction
      if (instruction > 0) {
        if (check && schedule.next(at) !== at) continue
        if (counterOnly) this.countWaiting(b, dt)
        else {
          this.callCount++
          plan.publish(bus, b, instruction - 1, dt, this.deps.facets, started)
        }
        continue
      }
      if (instruction < 0) {
        const commands = plan.devices.commands(-1 - instruction)
        if (commands) {
          this.callCount++
          schedule.commands.record(b, commands)
          bus.setPartTags(b, commands.tags)
          continue
        }
      }
      const skipped = check && (counterOnly || schedule.next(at) !== at)
      // a waiting part with nothing new to be handed is left out before its input is put together (partSleep.ts)
      let unasked = false
      const waiting = calm && stillWaiting(b, tags, driven, conveyorSpeeds, senseRev, sensors, this.deps.loadCells, sensors.native?.woken.has(b))
      if (waiting === true) {
        if (!skipped) schedule.park(b, at)
        if (!check) {
          this.countWaiting(b, dt)
          continue
        }
        unasked = true // (a test's check: asked the long way below, which has to agree)
      }
      if (skipped && !unasked) throw new Error(`part '${b.partId}' was left out of the schedule with changed inputs`)
      // C-sensing: cast this part's sensor beams against cargo and hand the nearest hits in as `input.beams`
      const beamOnly = waiting === 'cast' && !check
      const emitters = beamOnly ? b.sense!.emitters : b.partId ? sensors.beamsOf(b.partId) : undefined
      const single = emitters?.length === 1 && emitters[0]!.link === undefined
      let beams: Record<string, FrameBeamHit> | undefined
      if (emitters) {
        const tb = perfParts ? performance.now() : 0
        // The record by link name is built again only on a step where a beam reads something new. Most beams
        // read the same on most steps, and on a line with 840 of them building every entry each step cost a third of
        // the time this loop spends outside the parts.
        const list = (b.beamList ??= [])
        const n = emitters.length
        // every beam read clear last time and nothing is near any of them: they read clear again, and none is cast
        // The first query also prepares the bounds for the next step.
        const quiet = !this.deps.castAllBeams && waiting !== 'cast' && b.beamsClear !== false &&
          sensors.nothingNear(emitters, b) && b.beamsClear === true && b.beamHits !== undefined && list.length === n
        if (quiet) {
          beams = b.beamHits
          b.beamBoxes = undefined
        } else if (single) {
          // A single ray has no row to reduce. The body can change even if the reading stays the same.
          const e = emitters[0]!
          const was = list[0]
          const row = beamOnly && instruction < 0 ? plan.devices.presenceRow(-1 - instruction, e.name) : -1
          if (row >= 0 && presence === undefined) presence = sensors.presenceBatch()
          const now = row >= 0 && presence
            ? sensors.castPresence(presence, e, b.beamBounds, was)
            : sensors.castBeam(e.origin, e.dir, e.range, was, e)
          const hit = sensors.lastBeamHit.box
          b.beamsClear = !now.hit && now.distance === e.range
          if (now === was && hit !== (b.beamBoxes?.[e.name] ?? null)) bus.noteSensor(b)
          if (!hit) b.beamBoxes = undefined
          else if (b.beamBoxes?.[e.name] !== hit) b.beamBoxes = { [e.name]: hit }
          beams = b.beamHits
          if (now !== was || !beams || list.length !== 1) {
            list[0] = now
            list.length = 1
            beams = { [e.name]: now }
            bus.setBeams(b, beams)
            if (row >= 0 && !plan.devices.presenceChanged(row, now.hit, now.distance)) b.sleep!.refreshBeams(beams)
          }
        } else {
          let changed = b.beamHits === undefined || list.length !== n
          let hitBoxes: Record<string, LiveBox> | undefined
          let clear = true
          let batch: ReturnType<typeof sensors.beamCandidates> | undefined
          for (let i = 0; i < n; i++) {
            const e = emitters[i]!
            const was = list[i]
            if (!this.deps.castAllBeams && (!batch || i === batch.end)) batch = sensors.beamCandidates(emitters, i)
            const now = sensors.castBeam(e.origin, e.dir, e.range, was, e, batch)
            const hit = sensors.lastBeamHit.box
            if (now === was && hit !== (b.beamBoxes?.[e.name] ?? null)) bus.noteSensor(b)
            if (hit) (hitBoxes ??= {})[e.name] = hit
            if (now.hit || now.distance !== e.range) clear = false
            if (now !== was) {
              changed = true
              list[i] = now
            }
          }
          if (changed) {
            list.length = n
            beams = {}
            for (let i = 0; i < n; i++) {
              const e = emitters[i]!
              const now = list[i]!
              beams[e.name] = now
              // a row of beams also reads as one, under its link's name: its nearest hit, or clear
              if (e.link !== undefined) {
                const row = beams[e.link]
                if (row === undefined || (now.hit && (!row.hit || now.distance < row.distance))) beams[e.link] = now
              }
            }
          } else beams = b.beamHits!
          // Use the same winning ray for marks and flow, including when the pilot is nearest.
          if (hitBoxes) for (let i = 0; i < n; i++) {
            const e = emitters[i]!
            if (e.link !== undefined && beams[e.link] === list[i] && hitBoxes[e.name]) hitBoxes[e.link] = hitBoxes[e.name]!
          }
          bus.setBeams(b, beams)
          b.beamBoxes = hitBoxes // what ctx.markHit marks, so the mark lands on the body the part saw
          b.beamsClear = clear
        }
        if (perfParts) this.deps.phaseMs.beams += performance.now() - tb
        // The full reading is already published. Only the compiled rows' inputs can wake the device.
        if (beamOnly && instruction < 0 && beams !== b.sleep!.beams && !plan.devices.beamsChanged(-1 - instruction, beams)) {
          b.sleep!.refreshBeams(beams)
        }
        if (waiting === 'cast' && beams === b.sleep!.beams) {
          if (!check) {
            this.countWaiting(b, dt)
            continue
          }
          unasked = true
        }
      }
      const inp = (b.input ??= { simTime, position: b.pos, forward: b.fwd })
      const sl = (b.sleep ??= new SleepState(behavior.partTags(b.handle), schedule.reactions))
      inp.simTime = simTime
      inp.tags = tags
      inp.beams = beams
      inp.beamBoxes = b.beamBoxes
      inp.conveyorSpeeds = conveyorSpeeds
      // A changed single ray has no row aliases. stillWaiting already checked pose, feedback,
      // zones, weights and tag reads. A click from an earlier step must still clear.
      if (beamOnly && single) {
        inp.used = false
        inp.usedLinks = undefined
        sl.wake()
      } else {
        const zoneList = b.partId ? sensors.zonesOf(b.partId) : undefined // C-despawn
        let zones: Record<string, number> | undefined
        let zoneAges: Record<string, number> | undefined
        let zoneMarks: Record<string, Record<string, number>> | undefined
        let zoneMix: Record<string, ZoneMix> | undefined
        if (zoneList) {
          const tz = perfParts ? performance.now() : 0
          zones = {}
          zoneAges = {}
          for (const z of zoneList) {
            zones[z.name] = sensors.countZone(z, b.partId)
            zoneAges[z.name] = sensors.lastZoneAge
            if (sensors.lastZoneMarks) (zoneMarks ??= {})[z.name] = sensors.lastZoneMarks
            if (sensors.lastZoneMix) (zoneMix ??= {})[z.name] = sensors.lastZoneMix
          }
          if (perfParts) this.deps.phaseMs.zones += performance.now() - tz
        }
        const used = b.partId ? bus.wasUsed(b.partId) : false // C-interaction: a click this tick
        // Overwrite optional inputs too, so a missing value clears the previous step's.
        inp.position = b.pos
        inp.forward = b.fwd
        inp.driven = driven
        inp.zones = zones
        inp.zoneAges = zoneAges
        inp.zoneMarks = zoneMarks
        inp.zoneMix = zoneMix
        const crossing = b.beamBoxes?.scanLine
        const window = crossing && printedOn(crossing) && zoneList?.find(z => z.name === 'read')
        inp.readCode = window ? attribute => sensors.readCode(window, crossing, attribute) : undefined
        inp.contacts = b.partId && this.deps.loadCells.has(b.partId) ? {} : undefined
        inp.weights = b.partId ? this.deps.loadCells.readingsOf(b.partId, inp.contacts) : undefined
        inp.joints = b.measuredJoints
        inp.grips = b.heldGrips
        inp.gripWidths = b.heldWidths
        inp.used = used
        inp.usedLinks = used && b.partId ? bus.usedLinks(b.partId) : undefined
        if (sl.waits(inp, this.deps.wakeAllParts || (b.partId !== undefined && bus.wasPoked(b.partId)))) {
          // (its inputs are what it was last handed, so the read-back is as it was then)
          b.calmRev = b.feedbackRev ?? 0
          this.countWaiting(b, dt)
          continue
        }
        if (unasked) throw new Error(`part '${b.partId ?? ''}' would have been left out of this step, but its inputs are not what it was last handed (partSleep.ts: stillWaiting and waits disagree)`)
      }
      this.callCount++
      if (b.entry || b.conveyorEntries || b.copyDecks) this.decks.push(b)
      const ts = perfParts ? performance.now() : 0
      const parsed = instruction < 0 ? plan.devices.step(-1 - instruction, inp, dt) : behavior.stepDirect(b.handle, inp, dt, b.tags)
      if (perfParts) {
        const tsd = performance.now() - ts
        this.deps.phaseMs.script += tsd
        const sk = b.partId ?? '#anon'
        this.deps.scriptMsByPart.set(sk, (this.deps.scriptMsByPart.get(sk) ?? 0) + tsd)
        if (tsd > this.deps.worstScriptCall.ms) {
          this.deps.worstScriptCall.ms = tsd
          this.deps.worstScriptCall.partId = sk
          this.deps.worstScriptCall.step = step
        }
      }
      if (!parsed) {
        // a throwing step() would vanish here - report it (deduped: one entry, a bumped count) so the
        // author sees why the part froze at its last-good output instead of debugging a silent stall.
        const msg = behavior.error()
        if (msg) reportPartDiagnostic({ source: 'step', partId: b.partId ?? '', message: msg, simTime })
        continue
      }
      try {
        const speed = driveDeckEntries(b, parsed, started, startedDecks)
        if (b.partId && (b.conveyorEntries || b.entry)) bus.setConveyorSpeed(b.partId, speed)
        if (Array.isArray(parsed.deckSpeed) || b.zoneSpeeds) this.deps.flowFacts?.setZoneSpeeds(b, parsed.deckSpeed)
        schedule.commands.record(b, parsed)
        // a behavior's tag writes are captured for any part (deck or rig): the part→PLC half of the bus.
        // (copied before the travel count is added: an output table is the runtime's, and one the part did not write
        // is shared by every part)
        const written = parsed.travel !== undefined ? { ...parsed.tags } : (parsed.tags ?? {})
        // ctx.countTravel: this step's travel, at the speed the part just gave. A call that did not ask stops the count.
        if (parsed.travel) {
          const counter = b.counter ??= bus.counters.allocate()
          bus.counters.command(counter, parsed.travel, dt, written)
        } else if (b.counter) bus.counters.stop(b.counter)
        bus.setPartTags(b, written, parsed.logicTags)
        // C-spawn: fulfill cargo-spawn requests at the part's pose + (rotated) local offset
        if (parsed.spawns && parsed.spawns.length > 0) {
          const before = this.deps.cargo.boxes.length
          this.deps.flow.fulfillSpawns(b, parsed.spawns)
          if (this.deps.flowFacts && b.partId) this.deps.flowFacts.spawned(before, b.partId) // a fact about the box can name where it came from
        }
        // a robot job that ended on a failed step: a fact saying which step and why
        if (parsed.robotFailed && this.deps.flowFacts && b.partId) this.deps.flowFacts.robotFailed(b.partId, b.pos, parsed.robotFailed)
        // C-despawn: remove cargo in the requested zones (a sink)
        if (parsed.despawns && parsed.despawns.length > 0) this.deps.flow.fulfillDespawns(b, parsed.despawns)
        // product state: mark / dress / join / split the cargo in a zone (ctx.mark etc.), in call order
        if (parsed.cargoOps && parsed.cargoOps.length > 0) {
          const marked = this.deps.flow.fulfillCargoOps(b, parsed.cargoOps)
          // A mark written now must reach later readers during this same step.
          if (marked && this.deps.cargo.listRev === cargoRev) {
            sensors.native?.wakeChangedHits(reader => schedule.wakeEdited(reader, at))
          }
        }
        if (noteCall(sl, inp, parsed) && !sl.clock?.scheduled) {
          const clock = behavior.partClock(b.handle)
          if (clock) schedule.trackClock(b, clock)
        }
        b.calmRev = b.feedbackRev ?? 0
       } catch {
         // a script error already surfaced via behavior.error(); leave the last velocity/joints in place
      }
      if (this.deps.cargo.listRev !== cargoRev) {
        cargoRev = this.deps.cargo.listRev
        presence = undefined
        schedule.cargoEdited(at)
      }
    }
    schedule.commands.publish(bus, this.deps.rigDriver, simTime, dt)
    schedule.world.finish()
    schedule.finishDrives()
    for (const b of started) this.wakeCargoOn(b)
    if (startedDecks.length) this.wakeCargoOnDecks(startedDecks)
    bus.clearUses() // each "use" pulses ctx.used() for exactly the tick after the click
  }

  /**
   * A deck just started: wake the cargo resting on it, so a box that slept on the stopped belt starts riding again
   * (a sleeping body gets no contact callbacks, so the deck's surface velocity can't reach it otherwise). Anything
   * stacked on that cargo wakes with it next step, as the solver wakes a sleeping body an active one touches.
   *
   * Only the cargo on that deck: waking every cargo body in the scene has a cost. Each wake settles a resting
   * stack a little further into the penetration slop, so the demo's floor stock of empty pallets, woken at every
   * start, would ratchet down and lean until it fell through itself (palletStack.test.ts; bodyFactory.ts
   * buildPalletShape holds that stack up either way), and every sleeping pile would rejoin the solver on the tick
   * the line starts.
   *
   * Only cargo, too. Cargo and the kinematic bodies of parts share a layer, so activating every body in the deck's
   * bounds also woke the frames, guards and sensors there. On a 420-part line whose program starts every conveyor
   * together that was 2,900 bodies awake for over a second, and 5 ms a step in the solver with two boxes on the line.
   */
  private wakeCargoOn(b: BehaviorRecord): void {
    this.wakeCargoOnDecks(b.deckBodies ?? (b.body ? [b.body] : []))
  }

  private wakeCargoOnDecks(decks: readonly Body[]): void {
    if (this.deps.cargo.boxes.length === 0 || decks.length === 0) return
    const { cargo, bodyInterface } = this.deps
    visitCargoNear(cargo, wakeBounds(decks), (box) => cargo.activity.startDeck(box, bodyInterface))
  }
}
