import type { ScanDelta } from '../../core/live/scanHistory'
import type { TagChange } from '../../core/live/tagChanges'

/** Hears the changes of its tags in order. `levels` is true for the values that they already had. */
export type TagListener = (changes: readonly TagChange[], levels: boolean) => void

/** The controllers report at most this many names scan by scan (plcGroup.ts `startTrace`). */
const MAX_SCANNED = 64

/** Who hears the tags of a run as they change.
 *
 *  A controller can scan several times in a step, and the parts only see the last value. An output that is on for one
 *  scan can so pass unseen. A tag that a program of this run writes is therefore told scan by scan, and any other, as
 *  one of a PLC outside, step by step. */
export class TagFollowers {
  readonly #all = new Map<TagListener, ReadonlySet<string>>()
  /** the tags that are told scan by scan now */
  #scanned: ReadonlySet<string> = new Set()

  /** The run has to report the tags. */
  get any(): boolean {
    return this.#all.size > 0
  }

  add(tags: readonly string[], listener: TagListener): void {
    this.#all.set(listener, new Set(tags))
  }

  remove(listener: TagListener): void {
    this.#all.delete(listener)
  }

  /** The names to report scan by scan: `first`, which others need, and those that are followed, as far as there is room. */
  names(first: readonly string[]): string[] {
    this.#scanned = new Set()
    return [...new Set([...first, ...[...this.#all.values()].flatMap((tags) => [...tags])])].slice(0, Math.max(MAX_SCANNED, first.length))
  }

  steps(changes: readonly TagChange[]): void {
    this.#tell(changes.filter((c) => c.part === undefined && !this.#scanned.has(c.tag)))
  }

  scans({ initial, changes, from, unavailable, changesOmitted }: ScanDelta): void {
    if (unavailable || changesOmitted) this.#scanned = new Set()
    else if (initial) {
      this.#scanned = new Set(Object.keys(initial))
      this.#tell(Object.entries(initial).map(([tag, value]) => ({ t: from, tag, value })), true)
    }
    this.#tell(changes.filter((c) => this.#scanned.has(c.tag)))
  }

  #tell(changes: readonly TagChange[], levels = false): void {
    for (const [listener, tags] of this.#all) {
      const mine = changes.filter((c) => tags.has(c.tag))
      if (mine.length > 0) listener(mine, levels)
    }
  }
}
