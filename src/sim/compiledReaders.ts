import type { ParamValue } from '../core/parts/partApi'
import type { DeviceRuntime } from './deviceRuntime'
import type { BehaviorInput, BehaviorOutput, PartTags } from './embeddedBehavior'

/** UTF-16 units carried by one text tag on the controller wire. */
export const MAX_TAG_TEXT = 1024

function scanLabel(text: string): string {
  if (text.length <= MAX_TAG_TEXT) return text
  const last = text.charCodeAt(MAX_TAG_TEXT - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_TAG_TEXT - 1 : MAX_TAG_TEXT)
}

type Params = Record<string, ParamValue>
type Key = (name: string) => string

export type Reader = {
  kind: 'scanner'
  mark: string
  read: string
  count: string
  code: string
  label: string
  text: string
  /** Read the printed code only while the head can see it. */
  facing: boolean
  miss: string
} | {
  kind: 'tower'
  tag: string
  mask: number
  value: number
}

export function compileReader(kind: Reader['kind'], p: Params, key: Key): Reader | undefined {
  if (kind === 'tower') {
    if (typeof p.tag !== 'string' || typeof p.segments !== 'number' || typeof p.value !== 'number') return
    const tiers = Math.min(8, Math.max(1, Math.round(p.segments)))
    return { kind, tag: key(p.tag), mask: (1 << tiers) - 1, value: Math.round(p.value) }
  }
  if (typeof p.codeMark !== 'string' || typeof p.readTag !== 'string' || typeof p.countTag !== 'string' ||
      typeof p.codeTag !== 'string' || typeof p.labelTag !== 'string') return
  return { kind, mark: p.codeMark, read: key(p.readTag), count: key(p.countTag), code: key(p.codeTag),
    label: key(p.labelTag), text: '', facing: p.checkFacing === true,
    miss: typeof p.noReadTag === 'string' ? key(p.noReadTag) : '' }
}

const enum Scan { Read = 1, Good = 2, Present = 4 }

export function readDevice(devices: DeviceRuntime, slot: number, r: Reader, input: BehaviorInput, tags: PartTags, out: BehaviorOutput, dt: number): BehaviorOutput {
  if (r.kind === 'tower') {
    tags.begin()
    tags.track(r.tag)
    const auto = tags.driven[r.tag] !== undefined
    const raw = auto ? tags.read(r.tag) : r.value
    const lit = devices.wasm.tower(slot, !auto, !!input.used, typeof raw === 'number' ? raw : Number(raw === true), r.mask, dt)
    const value = devices.physicalResult[0]!
    out.idle = devices.physicalResult[1] === 0
    if (out.values.value !== value) out.values = { value }
    out.lamps = tiers(lit)
    return out
  }
  const line = input.beams?.scanLine
  const scanned = !!line?.marks?.scanned
  const printed = r.facing && !scanned ? input.readCode?.(r.mark) : undefined
  const flags = devices.wasm.scanner(slot, input.zones?.read ?? 0, input.zoneMarks?.read?.scanned ?? 0,
    !!line?.hit && (!r.facing || !!printed), scanned, dt)
  const read = !!(flags & Scan.Read)
  const good = !!(flags & Scan.Good)
  const present = !!(flags & Scan.Present)
  // A person on the line hides the item behind them.
  const item = input.beamBoxes?.scanLine
  const missed = r.facing && !!devices.wasm.scanner_line(slot, item ? item.id + 1 : line?.hit ? -1 : 0, read || scanned, dt)
  out.cargoOps = undefined
  if (read) {
    const v = printed ?? line!.marks?.[r.mark]
    const numeric = typeof v === 'number' && Number.isFinite(v)
    const code = numeric ? v : typeof v === 'string' && /^\s*-?\d+\s*$/.test(v) ? Number(v) : Number(v === true)
    devices.wasm.scanner_code(slot, Number.isFinite(code) ? code : 0)
    r.text = typeof v === 'string' ? scanLabel(v) : numeric ? String(v) : ''
    out.cargoOps = [{ op: 'markHit', beam: 'scanLine', key: 'scanned', value: true }]
  }
  if (read || out.lamps.read !== good || (r.miss && out.tags[r.miss] !== missed)) {
    const values: BehaviorOutput['tags'] = {}
    if (r.read) values[r.read] = good
    if (r.count) values[r.count] = devices.physicalResult[0]!
    const code = devices.physicalResult[1]!
    if (r.code && Number.isFinite(code)) values[r.code] = code
    if (r.label) values[r.label] = r.text
    if (r.miss) values[r.miss] = missed
    out.tags = values
  }
  // Lamp insertion order is part of the recording hash.
  if (out.lamps.read !== good || out.lamps.scan !== present) out.lamps = { scan: present, read: good }
  out.idle = false
  return out
}

const patterns = new Map<number, BehaviorOutput['lamps']>()
function tiers(bits: number) {
  const known = patterns.get(bits)
  if (known) return known
  const lamps: BehaviorOutput['lamps'] = {}
  for (let i = 0; i < 8; i++) lamps['seg' + (i + 1)] = !!(bits & (1 << i))
  patterns.set(bits, Object.freeze(lamps))
  return lamps
}
