// Changes to a part's rig given by link and joint name, merged into the rig: what the agent tool save_part_definition
// (`links`, `joints`) and the edit-rig CLI apply. A rig of many links (an imported model has dozens) changes by the
// link that differs, never by sending the whole geometry back.

import type { PartMaterial, PartPackageGeometry, RigJoint, RigLink } from './partPackage'

/** A change that cannot be merged: the message says why, in terms of the edit given. */
export class RigMergeError extends Error {}

/** One link's or joint's change: `name` picks it, a field given replaces that field, null drops it. */
export type RigEdit = Record<string, unknown>

/**
 * `links` and `joints` merged into `geometry` by name: a field given replaces that field of the link or joint (a
 * `shape` or `offset` is replaced whole), null drops it, and a name the rig lacks adds a new one, which then needs
 * `shape` (a link) or `link` (a joint). Throws RigMergeError for geometry built in code or an edit that names nothing.
 */
export function mergeRigEdits(
  geometry: PartPackageGeometry,
  edits: { links?: unknown; joints?: unknown },
  scriptLinks?: readonly string[],
): Extract<PartPackageGeometry, { kind: 'rig' }> {
  if (geometry.kind !== 'rig') throw new RigMergeError('this part builds its geometry in code (geometry()), so it has no links or joints to change')
  const merge = <T extends { name: string }>(key: 'links' | 'joints', have: readonly T[], needs: string): T[] => {
    const given = edits[key]
    if (given === undefined) return [...have]
    if (!Array.isArray(given) || given.length === 0) throw new RigMergeError(`'${key}' must be a non-empty array of objects, each with a 'name'`)
    const out = [...have]
    given.forEach((g: unknown, i) => {
      const patch = (typeof g === 'object' && g !== null && !Array.isArray(g) ? g : {}) as RigEdit
      if (typeof patch.name !== 'string' || patch.name === '') throw new RigMergeError(`${key}[${i}] needs a 'name'`)
      if (key === 'links' && scriptLinks?.includes(patch.name))
        throw new RigMergeError(`Edit link '${patch.name}' in the geometry block of behavior.oips`)
      const at = out.findIndex((x) => x.name === patch.name)
      if (at < 0 && !(needs in patch)) {
        throw new RigMergeError(`the rig has no ${key.slice(0, -1)} '${patch.name}' (it has: ${namesOf(out)}); a new one needs '${needs}' and the rest of its fields`)
      }
      const next = { ...(at >= 0 ? out[at] : {}), ...patch } as Record<string, unknown>
      for (const k of Object.keys(next)) if (next[k] === null) delete next[k]
      if (at >= 0) out[at] = next as unknown as T
      else out.push(next as unknown as T)
    })
    return out
  }
  return { ...geometry, links: merge<RigLink>('links', geometry.links, 'shape'), joints: merge<RigJoint>('joints', geometry.joints, 'link') }
}

/** the names a rig has, the first 30 of a long list */
function namesOf(xs: readonly { name: string }[]): string {
  if (xs.length === 0) return 'none'
  const shown = xs.slice(0, 30).map((x) => x.name).join(', ')
  return xs.length > 30 ? `${shown} and ${xs.length - 30} more` : shown
}

/**
 * `edits` merged into a part's `materials` by id, as links merge by name: a field given replaces that field, null
 * drops it, and an id the part lacks adds a material. edit-rig's `--materials`.
 */
export function mergeMaterialEdits(materials: readonly PartMaterial[] | undefined, edits: unknown): PartMaterial[] {
  if (!Array.isArray(edits) || edits.length === 0) throw new RigMergeError("'materials' must be a non-empty array of objects, each with an 'id'")
  const out = [...(materials ?? [])]
  edits.forEach((g: unknown, i) => {
    const patch = (typeof g === 'object' && g !== null && !Array.isArray(g) ? g : {}) as Record<string, unknown>
    if (typeof patch.id !== 'string' || patch.id === '') throw new RigMergeError(`materials[${i}] needs an 'id'`)
    const at = out.findIndex((m) => m.id === patch.id)
    const next = { ...(at >= 0 ? out[at] : {}), ...patch } as Record<string, unknown>
    for (const k of Object.keys(next)) if (next[k] === null) delete next[k]
    if (at >= 0) out[at] = next as unknown as PartMaterial
    else out.push(next as unknown as PartMaterial)
  })
  return out
}
