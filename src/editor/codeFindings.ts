// What is wrong with the codes and serial numbers a scene would print (docs/cargo-bodies.md, "Printed codes"). This
// holds the encoder, so problems.ts loads it only for a scene that uses them.

import { placeLabel, type PrintedCode, type PrintedCodeType } from '../core/codes/printedCode'
import { codeSymbol, type CodeProblem } from '../core/codes/symbol'
import { cargoView } from '../core/frame'
import type { PartPackage } from '../core/parts/partPackage'
import { getPackage } from '../core/parts/partRegistry'
import { resolvePartParams } from '../core/parts/partScript'
import type { PartInstance, SdkPart } from '../core/types'
import { feedProduct, serialId, type SerialIds } from '../sim/builtinFeed'

export type CodeFinding = { part: string } & (
  /** a text its code cannot hold, or not all of it */
  | { kind: CodeProblem; type: PrintedCodeType; text: string }
  /** a code with nothing to say, which is not printed */
  | { kind: 'blank'; attribute: string }
  /** a label that does not fit its face, and the size it is printed at in metres */
  | { kind: 'shrunk'; width: number; height: number }
  /** a serial number that replaces a value of the cycle list */
  | { kind: 'mixed'; attribute: string }
  /** a serial number another spawner gives too, once this one has made `after` items */
  | { kind: 'repeated'; other: string; after: number })

interface Checked { pkg: PartPackage; product: PartPackage | undefined; own: readonly CodeFinding[]; ids?: SerialIds }

/** Two spawners that start this far apart are taken to be numbered apart on purpose. */
const APART = 10_000

const FEED = ['product', 'productSettings', 'mixAttribute', 'mixValues']

function label(part: string, code: PrintedCode, texts: readonly string[], half: readonly [number, number, number] | null): CodeFinding[] {
  const out: CodeFinding[] = []
  if (texts.includes('')) out.push({ part, kind: 'blank', attribute: code.attribute })
  for (const text of new Set(texts)) {
    const made = text ? codeSymbol(code.type, text) : null
    if (typeof made !== 'string') continue
    out.push({ part, kind: made, type: code.type, text })
    break
  }
  if (half) {
    const { width, height } = placeLabel(half, code)
    if (width < code.size[0] * 0.999) out.push({ part, kind: 'shrunk', width, height })
  }
  return out
}

function check(part: SdkPart, pkg: PartPackage): Omit<Checked, 'pkg' | 'product'> {
  if (!FEED.every(key => pkg.params[key])) {
    const view = cargoView(part)
    return { own: view?.code ? label(part.id, view.code, [view.code.text], view.halfExtents) : [] }
  }
  const feed = feedProduct(resolvePartParams(pkg.params, part.params))
  const { ids, marks } = feed
  const own: CodeFinding[] = []
  if (ids && marks.some(row => ids.attribute in row)) own.push({ part: part.id, kind: 'mixed', attribute: ids.attribute })
  const view = feed.part ? cargoView({ ...part, packageId: feed.part, params: feed.params }) : null
  if (view?.code) {
    const { attribute, text } = view.code
    const texts = ids?.attribute === attribute ? [serialId(ids, 0)]
      : marks.length ? marks.map(row => String(row[attribute] ?? text)) : [text]
    own.push(...label(part.id, view.code, texts, feed.randomSize ? null : view.halfExtents))
  }
  return { own, ids }
}

// Parts are replaced when they change, so the answer for one holds until its definition or its product's changes.
const known = new WeakMap<SdkPart, Checked>()

function checked(part: SdkPart): Checked | null {
  const pkg = getPackage(part.packageId)
  if (!pkg) return null
  const makes = part.params.product ?? pkg.params.product?.default
  const product = typeof makes === 'string' ? getPackage(makes) : undefined
  let hit = known.get(part)
  if (hit?.pkg !== pkg || hit.product !== product) known.set(part, hit = { pkg, product, ...check(part, pkg) })
  return hit
}

/** How many items `a` makes before the first ID that `b` gives as well, or null when they share none. */
function repeatsAfter(a: SerialIds, b: SerialIds): number | null {
  if (a.attribute !== b.attribute || a.prefix !== b.prefix) return null
  // Numbers padded to different widths match once they have as many digits as the wider one.
  const same = Math.max(a.start, b.start, a.digits === b.digits ? 0 : 10 ** (Math.max(a.digits, b.digits) - 1))
  return Math.max(same - a.start, same - b.start) < APART ? same - a.start : null
}

export function codeFindings(parts: readonly PartInstance[]): CodeFinding[] {
  const out: CodeFinding[] = []
  const numbered = new Map<string, { part: SdkPart; ids: SerialIds }[]>()
  for (const part of parts) {
    if (part.type !== 'part') continue
    const { own, ids } = checked(part) ?? {}
    if (own) out.push(...own)
    if (!ids || part.params.disable === true) continue
    const key = JSON.stringify([ids.attribute, ids.prefix])
    const before = numbered.get(key) ?? []
    for (const other of before) {
      const after = repeatsAfter(ids, other.ids)
      if (after === null) continue
      out.push({ part: part.id, kind: 'repeated', other: other.part.id, after })
      break
    }
    numbered.set(key, [...before, { part, ids }])
  }
  return out
}
