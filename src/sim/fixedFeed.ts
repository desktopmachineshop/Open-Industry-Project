import { geometry } from '../core/cargoGeometry'
import { printedCode } from '../core/codes/printedCode'
import { getPackage } from '../core/parts/partRegistry'
import { CARGO_KIND_BOX, CARGO_KIND_PALLET, cargoKindProduct } from '../core/frame'
import type { ParamValue } from '../core/parts/partApi'
import { releaseArea } from './builtinFeed'
import { ConveyorLatch } from './conveyorState'
import type { BehaviorInput, BehaviorOutput, PartTags } from './embeddedBehavior'

export type FeedKind = 'boxFeed' | 'boxFeedWithModel' | 'palletFeed'
type Request = BehaviorOutput['spawns'][number]

export function newFeedState() {
  return { armed: false, paused: false, remaining: 0, spawned: 0 }
}

interface FeedTiming {
  periodSec: number
  keepSpacing: boolean
  rearm?: boolean
}

/** One feed clock for SDK and compiled lines. A held interval can reach
 * zero, but never accrues a burst of releases. */
export function advanceFeed(state: ReturnType<typeof newFeedState>, timing: FeedTiming, enabled: boolean, dt: number, limit: number): number {
  const d = geometry.data(4)
  d[0] = +state.armed
  d[1] = +state.paused
  d[2] = state.remaining
  d[3] = state.spawned
  const count = geometry.wasm.feed(enabled, !!timing.rearm, timing.keepSpacing, timing.periodSec, dt, limit)
  state.armed = !!d[0]
  state.remaining = d[2]!
  state.spawned = d[3]!
  return count
}

/** Only a fixed feed can reuse a single spawn request. Variable settings,
 * marks, palettes and random draws use the per-placement feed controller. */
export function fixedFeed(kind: FeedKind, p: Record<string, ParamValue>, key: (tag: string) => string, product: string) {
  const pallet = kind === 'palletFeed'
  // Alternate products keep their own dimensions even if selected as the script's default.
  if (product !== cargoKindProduct(pallet ? CARGO_KIND_PALLET : CARGO_KIND_BOX)) return
  const rate = pallet ? p.palletsPerMinute : p.boxesPerMinute
  const hex = pallet ? p.palletColor : p.boxColor
  if (!p.fixedRate || typeof rate !== 'number' || !(rate > 0) ||
      typeof hex !== 'string' || !/^#?[0-9a-f]{6}$/i.test(hex) ||
      typeof p.mass !== 'number' || !(p.mass > 0) || typeof p.runTag !== 'string' ||
      typeof p.countTag !== 'string' || typeof p.conveyorId !== 'string') return
  const rgb = parseInt(hex.replace('#', ''), 16)
  const request: Request = {
    color: [(rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255],
    mass: p.mass, offset: [0, pallet ? -0.2 : -0.4, 0],
  }
  if (pallet) {
    if (typeof p.palletSize !== 'string') return
    request.params = { size: p.palletSize }
  } else {
    if (p.boxColors || p.mixValues || p.randomSize || p.turnSpread || p.orientation === 'any' || p.uniqueId || releaseArea(p) ||
        typeof p.length !== 'number' || typeof p.height !== 'number' || typeof p.width !== 'number' ||
        typeof p.turn !== 'number') return
    request.params = { length: p.length, height: p.height, width: p.width }
    if (kind === 'boxFeedWithModel' && typeof p.productSettings === 'string' && p.productSettings) {
      try {
        const settings = JSON.parse(p.productSettings)
        if (settings && printedCode(getPackage(cargoKindProduct(CARGO_KIND_BOX)), settings)) return
        if (settings?.cargoModel === 'softParcel') request.params.cargoModel = 'softParcel'
      } catch { /* An invalid settings field uses the product defaults. */ }
    }
    request.base = true
    if (p.turn) request.yaw = p.turn * Math.PI / 180
  }
  request.part = product
  const run = key(p.runTag), count = p.countTag && key(p.countTag), conveyor = p.conveyorId
  const timing = { periodSec: 60 / rate, keepSpacing: p.keepSpacing === true, rearm: pallet || p.release === 'enable' }
  const state = newFeedState()
  return {
    run, conveyor, state, count, request, timing,
    step(input: BehaviorInput, tags: PartTags, out: BehaviorOutput, dt: number) {
      out.idle = false
      out.spawns.length = 0
      if (input.used) state.paused = !state.paused
      const speeds = input.conveyorSpeeds
      const running = !conveyor || (speeds instanceof ConveyorLatch ? speeds.running(conveyor) : speeds?.[conveyor] !== 0)
      const value = tags.driven[run] === undefined ? true : tags.read(run)
      const enabled = !p.disable && running && (typeof value === 'number' ? value !== 0 : value === true)
      const n = advanceFeed(state, timing, enabled, dt, pallet ? 4 : 8)
      for (let i = 0; i < n; i++) out.spawns.push(request)
      if (out.displays.spawned !== state.spawned) {
        out.displays = { spawned: state.spawned }
        if (count) out.tags = { [count]: state.spawned }
      }
      return out
    },
  }
}

export type FixedFeed = NonNullable<ReturnType<typeof fixedFeed>>
