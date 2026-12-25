import { TagChangeHistory, type TagChange, type TagValue } from './tagChanges'

/** One publication from a PLC. A new program or Watch selection sends a baseline. */
export interface ScanDelta {
  from: number
  to: number
  initial?: Record<string, TagValue>
  changes: (TagChange & { scan: number })[]
  missing?: string[]
  changesOmitted?: number
  unavailable?: boolean
}

/** The part of an update that is about `names`. */
export function scansOf(delta: ScanDelta, names: readonly string[]): ScanDelta {
  const { initial, changes, missing } = delta
  return {
    ...delta,
    changes: changes.filter((c) => names.includes(c.tag)),
    ...(initial && { initial: Object.fromEntries(Object.entries(initial).filter(([name]) => names.includes(name))) }),
    ...(missing && { missing: missing.filter((name) => names.includes(name)) }),
  }
}

interface Interval {
  to: number
  keys: string[]
  missing?: string[]
  values: TagChangeHistory
}

const MAX_CHANGES = 100_000
const MAX_TEXT = 2_000_000

/** JSON numbers cannot represent all PLC REAL values. */
const fileValue = (value: TagValue) => typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))
  ? { real: Object.is(value, -0) ? '-0' : String(value) } : value

/** Only report exact values inside an observed interval. Each program and
 * each restart after a gap has its own baseline and release numbering. */
export class ScanHistory {
  private readonly intervals: Interval[] = []
  private omitted = 0
  private unavailable = false
  private start = 0

  clear() {
    this.intervals.length = 0
    this.omitted = this.start = 0
    this.unavailable = false
  }

  private get count() { return this.intervals.reduce((n, r) => n + r.values.count, 0) }

  accept(delta: ScanDelta) {
    if (delta.unavailable) this.unavailable = true
    if (delta.changesOmitted) this.omitted += delta.changesOmitted
    if (delta.unavailable || delta.changesOmitted) return
    if (delta.initial) {
      const values = new TagChangeHistory(MAX_CHANGES, MAX_TEXT)
      values.record(false, delta.from)
      values.accept(Object.entries(delta.initial).map(([tag, value]) => ({ t: delta.from, tag, value })))
      values.record(true, delta.from)
      this.intervals.push({ values, to: delta.from, keys: Object.keys(delta.initial), missing: delta.missing })
    }
    const interval = this.intervals.at(-1)
    if (!interval) return
    interval.values.accept(delta.changes)
    interval.to = delta.to
    if (interval.values.exactFrom < this.start) interval.values.trimBefore(this.start)
    // A user can replace programs and change the Watch selection many times.
    while (this.intervals.length > 1 && (this.intervals.length > 8 || this.count > MAX_CHANGES ||
      this.intervals.reduce((n, r) => n + r.values.units, 0) > MAX_TEXT)) this.intervals.shift()
  }

  trimBefore(time: number) {
    if (time <= this.start) return
    this.start = time
    while (this.intervals.length > 1 && this.intervals[0]!.to < time) this.intervals.shift()
    this.intervals[0]?.values.trimBefore(time)
  }

  /** Drop everything at or after `time`. The next program update starts a new interval. */
  forget(time: number) {
    while (this.intervals.length && this.intervals.at(-1)!.values.exactFrom >= time) this.intervals.pop()
    const last = this.intervals.at(-1)
    if (!last || last.to < time) return
    last.values.forget(time)
    last.to = time
  }

  private *ranges(from: number, to: number) {
    for (const row of this.intervals) {
      const start = Math.max(row.values.exactFrom, from)
      const end = Math.min(row.to, to)
      if (start <= end) yield { ...row, from: start, to: end }
    }
  }

  private get scope() {
    return { ...(this.omitted && { changesOmitted: this.omitted }), ...(this.unavailable && { unavailable: true }) }
  }

  info() {
    const ranges = Array.from(this.ranges(this.start, Infinity), ({ from, to, keys, missing }) => ({ from, to, keys, missing }))
    return { ranges, changes: this.count, ...this.scope }
  }

  /** Preserve changes released at the same instant in PLC execution order. */
  read(name: string, from?: number, to?: number, afterScan?: number) {
    for (let i = this.intervals.length - 1; i >= 0; i--) {
      const row = this.intervals[i]!
      const start = from ?? row.values.exactFrom
      const end = to ?? row.to
      if (start < row.values.exactFrom || end > row.to || start > end) continue
      const key = row.keys.find(k => k.toUpperCase() === name.toUpperCase())
      if (!key) continue
      const changes = row.values.changesOf(key, start, end)
      const cursor = afterScan === undefined ? undefined : changes.find(c => c.t === start && c.scan === afterScan)
      if (afterScan !== undefined && !cursor) continue
      return { from: start, to: end, valueAtFrom: cursor?.value ?? row.values.valueAt(key, start)!.value,
        changes: changes.filter(c => c.t > start || (afterScan !== undefined && c.scan! > afterScan)) }
    }
  }

  at(time: number) {
    const row = Array.from(this.ranges(time, time)).at(-1)
    if (row) return Object.fromEntries(row.values.clip(time, time).start.map(c => [c.tag, c.value]))
  }

  clip(from: number, to: number) {
    const ranges = Array.from(this.ranges(from, to), row => {
      const { start, changes } = row.values.clip(row.from, row.to)
      return {
        from: row.from, to: row.to, missing: row.missing,
        initial: Object.fromEntries(start.map(c => [c.tag, fileValue(c.value)])),
        changes: changes.map(c => [c.t, c.scan, c.tag, fileValue(c.value)]),
      }
    })
    if (ranges.length || this.omitted || this.unavailable) return { ranges, ...this.scope }
  }
}
