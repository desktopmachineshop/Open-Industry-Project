import { CODE_PARAMS, printedCode } from '../core/codes/printedCode'
import { CARGO_KIND_BOX, CARGO_KIND_PALLET, cargoKindProduct, cargoView } from '../core/frame'
import type { PartContext } from '../core/parts/partApi'
import { getPackage } from '../core/parts/partRegistry'

type Fields = Record<string, string | number | boolean>
// The last two are only for this controller. ctx.spawn ignores them from a script.
type Spawn = NonNullable<Parameters<PartContext['spawn']>[0]> & { tumble?: [number, number, number, number]; placed?: () => void }
type Emit = (ctx: PartContext, at: number) => void

function settings(json: string): Fields {
  try {
    const value = JSON.parse(json || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* Invalid product settings use the product's defaults. */ }
  return {}
}

function rgb(hex: string, fallback: number): [number, number, number] {
  const h = (hex || '').replace('#', '')
  if (h.length < 6) return [1, 1, 1]
  const channel = (at: number) => {
    const n = parseInt(h.slice(at, at + 2), 16)
    return Number.isFinite(n) ? n / 255 : fallback
  }
  return [channel(0), channel(2), channel(4)]
}

function csv(text: string) {
  return (text || '').split(',').map(cell => cell.trim()).filter(Boolean)
}

function mark(text: string) {
  if (text === 'true' || text === 'false') return text === 'true'
  if (/^[+-]?0[0-9]/.test(text)) return text // Keep a barcode's leading zeroes.
  const n = Number(text)
  return Number.isFinite(n) ? n : text
}

function labels(attributes: string, values: string): Fields[] {
  const names = csv(attributes)
  if (!names.length) return []
  return csv(values).map(entry => {
    if (names.length === 1) return { [names[0]!]: mark(entry) }
    const cells = entry.split('|').map(cell => cell.trim())
    const row: Fields = {}
    names.forEach((name, i) => {
      if (cells[i]) row[name] = mark(cells[i]!)
    })
    return row
  })
}

/** Parse the project's fields once, for the script host and for the plan the Rust world gets. */
function release(p: PartContext['params'], pallet: boolean) {
  const part = p.product as string
  if (pallet) {
    const request: Spawn & { base?: true } = { part, offset: [0, -0.2, 0] }
    if (part === cargoKindProduct(CARGO_KIND_PALLET)) {
      request.params = { size: p.palletSize as string }
      request.color = rgb(p.palletColor as string, 0.5)
      request.mass = p.mass as number
    }
    return { request, params: {} as Fields, colors: [], marks: [], randomSize: false }
  }

  const colors = csv(p.boxColors as string).filter(hex => hex.length >= 6).map(hex => rgb(hex, 1))
  const marks = labels(p.mixAttribute as string, p.mixValues as string)
  const box = part === cargoKindProduct(CARGO_KIND_BOX)

  const product = settings(p.productSettings as string)
  const params: Fields = box
    ? { length: p.length as number, height: p.height as number, width: p.width as number }
    : product
  const request: Spawn & { base: true } = { part, params, offset: [0, -0.4, 0], base: true }
  if (box) {
    if (product.cargoModel === 'softParcel') params.cargoModel = 'softParcel'
    // Its settings stay with the product after the code is turned off, and must not tell two plain boxes apart.
    if (printedCode(getPackage(part), product)) for (const key of CODE_PARAMS) if (key in product) params[key] = product[key]!
    request.mass = p.mass as number
    if (!colors.length) request.color = rgb(p.boxColor as string, 1)
  }
  return { request, params, colors, marks, randomSize: box && !!p.randomSize }
}

// Spawner settings that a project's older copy does not have, and the value of
// each in a new one.
const ADDED: Fields = { releaseFrom: 'point', areaLength: 2, areaWidth: 2, arrangement: 'grid', orientation: 'upright', perRelease: 1,
  uniqueId: false, idAttribute: 'code', idPrefix: 'BOX-', idStart: 1, idDigits: 6 }

/** The parameters the random sequence is seeded from. At its default, a newer
 * setting leaves the sequence as it was before the setting existed. */
export function feedSeeding<P extends object>(params: P): P {
  return Object.fromEntries(Object.entries(params).filter(([key, value]) => !Object.hasOwn(ADDED, key) || ADDED[key] !== value)) as P
}

/** The release area of a spawner that has one, or releases several items at once. */
export function releaseArea(p: PartContext['params']) {
  const spread = p.releaseFrom === 'area'
  const length = spread ? Math.max(0, Number(p.areaLength)) : 0, width = spread ? Math.max(0, Number(p.areaWidth)) : 0
  const items = Math.min(200, Math.max(1, Math.floor(Number(p.perRelease ?? 1))))
  if (length > 0 || width > 0 || items > 1) return { length, width, items, scatter: spread && p.arrangement === 'scattered' }
}

/** How a spawner numbers its items, if it does. Item n of a run, from zero, gets number `start + n`. */
export function serialIds(p: PartContext['params']) {
  if (!p.uniqueId) return
  const whole = (value: unknown, fallback: number, min: number, max: number) => {
    const n = Number(value ?? fallback)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback
  }
  return { attribute: String(p.idAttribute ?? '').trim() || 'code', prefix: String(p.idPrefix ?? ''),
    start: whole(p.idStart, 1, 0, 999999999999), digits: whole(p.idDigits, 6, 1, 12) }
}

export type SerialIds = NonNullable<ReturnType<typeof serialIds>>

export const serialId = ({ prefix, start, digits }: SerialIds, n: number) =>
  prefix + String(start + n).padStart(digits, '0')

/** What a spawner with these settings makes, for a check that reads it before a run. */
export function feedProduct(p: PartContext['params']) {
  const { request, params, marks, randomSize } = release(p, false)
  return { part: request.part, params, marks, randomSize, ids: serialIds(p) }
}

// ctx.spawn copies the selected fields on each release.
function bind(d: Float64Array, p: PartContext['params'], pallet: boolean): Emit {
  const { request, params, colors, marks, randomSize } = release(p, pallet)
  d[3] = +pallet
  d[4] = Number(pallet ? p.palletsPerMinute : p.boxesPerMinute)
  d[5] = +!!p.fixedRate
  if (pallet) return ctx => ctx.spawn(request)
  d[6] = +(p.release === 'enable')
  d[7] = +!!p.keepSpacing
  d[8] = +!!p.randomColors
  d[9] = colors.length
  d[10] = marks.length
  d[11] = Number(p.turn)
  d[12] = Number(p.turnSpread)
  d[13] = +randomSize
  d[14] = +!!p.product
  d[22] = +(p.orientation === 'any')
  const ids = serialIds(p)
  const area = releaseArea(p)
  if (area) {
    d.set([area.items, area.length, area.width, +area.scatter], 23)
    const view = cargoView({ id: '', type: 'part', packageId: request.part!, position: [0, 0, 0], rotationY: 0, params: request.params ?? {} })
    if (view) d.set(view.halfExtents, 27)
    request.placed = () => { d[30]!++ }
  }

  return (ctx, at) => {
    if (colors.length) request.color = colors[d[at]!]
    if (marks.length) request.marks = marks[d[at + 1]!]
    if (ids) {
      // A release area counts an item once it has found room. Otherwise this step's are already in the total.
      const n = (area ? d[19]! : d[19]! - d[21]!) + (at - 35) / 12
      request.marks = { ...(marks.length ? marks[d[at + 1]!] : undefined), [ids.attribute]: serialId(ids, n) }
    }
    request.yaw = d[at + 2]
    if (randomSize) {
      params.length = d[at + 3]!
      params.height = d[at + 4]!
      params.width = d[at + 5]!
    }
    if (d[22]) request.tumble = [d[at + 6]!, d[at + 7]!, d[at + 8]!, d[at + 9]!]
    if (area) request.offset = [d[at + 10]!, -0.4, d[at + 11]!]
    ctx.spawn(request)
  }
}

/** The same feed for the Rust world, which draws from the seed itself. */
export function feedPlan(p: PartContext['params'], pallet: boolean, seed: number, key: (tag: string) => string) {
  const { request, colors, marks, randomSize } = release(p, pallet)
  const rate = Number(pallet ? p.palletsPerMinute : p.boxesPerMinute)
  const area = pallet ? undefined : releaseArea(p), ids = pallet ? undefined : serialIds(p)
  return {
    request,
    run: key(p.runTag as string), count: p.countTag ? key(p.countTag as string) : '', conveyor: p.conveyorId as string,
    timing: { periodSec: rate > 0 ? 60 / rate : 0, keepSpacing: !pallet && !!p.keepSpacing, rearm: pallet || p.release === 'enable' },
    pallet,
    variation: {
      rate, fixed: !!p.fixedRate, seed, colors, marks, randomSize,
      ...(!pallet && { shuffle: !!p.randomColors, turn: Number(p.turn), spread: Number(p.turnSpread) }),
      ...(!pallet && p.orientation === 'any' && { tumble: true }),
      ...(area && { area }), ...(ids && { ids }),
    },
  }
}

/** builtin_feed.rs owns the countdown, latch, counters and PRNG in columns
 * 15-21, and the queue of a release area in 30-34. Each of up to eight items
 * uses twelve words after the header. */
export function feed(run: (data: Float64Array) => void, seed: number, pallet: boolean) {
  const d = new Float64Array(35 + 8 * 12)
  d[15] = seed
  let emit: Emit | undefined
  const tick = (ctx: PartContext) => {
    const p = ctx.params
    emit ??= bind(d, p, pallet)
    d[0] = ctx.dt
    d[1] = +ctx.used()
    const runTag = p.runTag as string
    const stopped = !ctx.conveyorRunning(p.conveyorId as string) || (ctx.tagDriven(runTag) && !ctx.readTag(runTag))
    d[2] = +(!p.disable && !stopped)
    run(d)
    for (let i = 0; i < d[21]!; i++) emit(ctx, 35 + i * 12)
    ctx.display('spawned', d[19]!)
    if (p.countTag) ctx.writeNumber(p.countTag as string, d[19]!)
  }
  return { tick, state: d }
}

/** The queue of a component spawner that makes several items at once, over an area or tumbled. The component decides
 *  when a release starts. Answers how many items it has made. */
export function releaseQueue(run: (data: Float64Array) => void, batch: { length: number; width: number; items: number; scatter: boolean; tumble: boolean; seed: number },
  request: Spawn & { offset: [number, number, number] }) {
  const d = new Float64Array(35 + 8 * 12)
  // Every start signal begins a release of its own, however soon it follows the last.
  d[4] = 1e9
  d[5] = d[6] = d[14] = 1
  d[15] = batch.seed
  d[22] = +batch.tumble
  d.set([batch.items, batch.length, batch.width, +batch.scatter], 23)
  const view = cargoView({ id: '', type: 'part', packageId: request.part!, position: [0, 0, 0], rotationY: 0, params: request.params ?? {} })
  if (view) d.set(view.halfExtents, 27)
  const placed = () => { d[30]!++ }
  const [x, y, z] = request.offset
  return (ctx: PartContext, start: boolean): number => {
    const made = d[19]! + d[30]!
    d[0] = ctx.dt
    d[2] = +start
    run(d)
    for (let i = 0; i < d[21]!; i++) {
      const at = 35 + i * 12
      const item: Spawn = { ...request, offset: [x + d[at + 10]!, y, z + d[at + 11]!], placed }
      if (batch.tumble) item.tumble = [d[at + 6]!, d[at + 7]!, d[at + 8]!, d[at + 9]!]
      ctx.spawn(item)
    }
    // A waiting item looks for room on the next step, and a placed one is counted there.
    if (d[21]) ctx.again()
    return made
  }
}
