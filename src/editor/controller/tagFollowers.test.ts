import { expect, it } from 'vitest'
import type { TagChange } from '../../core/live/tagChanges'
import { TagFollowers } from './tagFollowers'

const change = (tag: string, value: boolean, t = 0) => ({ t, tag, value })
const scan = (tag: string, value: boolean, n: number) => ({ ...change(tag, value), scan: n })

function follow(...tags: string[]) {
  const f = new TagFollowers(), heard: string[] = []
  const listener = (changes: readonly TagChange[], levels: boolean) => {
    for (const c of changes) heard.push(`${c.tag}${levels ? '=' : ' '}${c.value ? 1 : 0}`)
  }
  f.add(tags, listener)
  return { f, heard, listener }
}

it('tells a tag scan by scan where a controller does, and step by step where none does, never both', () => {
  const { f, heard } = follow('Shoot', 'Far')
  expect(f.names(['Speed'])).toEqual(['Speed', 'Shoot', 'Far'])
  f.scans({ from: 0, to: 0, initial: { Speed: 3, Shoot: false }, missing: ['Far'], changes: [] })
  // On for one scan of the two in this step: the step does not have it.
  f.scans({ from: 0, to: 0.02, changes: [scan('Shoot', true, 1), scan('Shoot', false, 2)] })
  f.steps([change('Far', true), change('Shoot', true), { ...change('Far', false), part: 'p1' }, change('Other', true)])
  expect(heard).toEqual(['Shoot=0', 'Shoot 1', 'Shoot 0', 'Far 1'])
})

it('goes on step by step when the scans are lost, until they begin again', () => {
  const { f, heard, listener } = follow('Shoot')
  f.scans({ from: 0, to: 0, initial: { Shoot: false }, changes: [] })
  f.scans({ from: 0, to: 1, changes: [scan('Shoot', true, 1)], changesOmitted: 9 })
  f.steps([change('Shoot', true)])
  f.scans({ from: 1, to: 1, initial: { Shoot: true }, changes: [scan('Shoot', false, 7)] })
  f.steps([change('Shoot', false)])
  expect(heard).toEqual(['Shoot=0', 'Shoot 1', 'Shoot=1', 'Shoot 0'])
  f.remove(listener)
  f.steps([change('Shoot', true)])
  expect([heard.length, f.any]).toEqual([4, false])
})

it('leaves the names of the recorder in their places and keeps to the limit of the controllers', () => {
  const { f } = follow(...Array.from({ length: 40 }, (_, i) => 'T' + i))
  const recorded = Array.from({ length: 50 }, (_, i) => 'V' + i)
  const names = f.names(recorded)
  expect([names.length, names.slice(0, 50)]).toEqual([64, recorded])
})
