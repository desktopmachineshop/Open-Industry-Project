import { expect, it } from 'vitest'
import { ScanHistory, scansOf } from './scanHistory'

it('indexes independent controller releases in time order and clips each selection separately', () => {
  const history = new ScanHistory()
  history.accept({ from: 0, to: 1, initial: { A: 1, B: false }, changes: [
    { t: 1, scan: 1, tag: 'A', value: 2 },
    { t: 0.5, scan: 2, tag: 'B', value: true },
    { t: 1, scan: 3, tag: 'B', value: false },
  ] })
  history.accept({ from: 2, to: 3, initial: { A: 5 }, changes: [
    { t: 2.5, scan: 1, tag: 'A', value: 6 },
  ] })
  expect(history.at(0.75)).toEqual({ A: 1, B: true })
  expect(history.at(1.5)).toBeUndefined()
  expect(history.read('A', 0, 3)).toBeUndefined()
  expect(history.read('a')).toMatchObject({ from: 2, to: 3, valueAtFrom: 5 })
  expect(history.clip(0.6, 2.1)?.ranges).toEqual([
    { from: 0.6, to: 1, initial: { A: 1, B: true }, changes: [[1, 1, 'A', 2], [1, 3, 'B', false]] },
    { from: 2, to: 2.1, initial: { A: 5 }, changes: [] },
  ])
  history.trimBefore(2.6)
  expect(history.read('B')).toBeUndefined()
  expect(history.read('A')).toEqual({ from: 2.6, to: 3, valueAtFrom: 6, changes: [] })
  history.clear()
  expect(history.clip(0, 10)).toBeUndefined()
})

it('keeps nonfinite PLC values and signed zero through JSON and bounds replacement intervals', () => {
  const history = new ScanHistory()
  for (let i = 0; i < 10; i++) history.accept({ from: i, to: i + 1, initial: { f: -0 }, changes: [
    { t: i + 0.1, scan: 1, tag: 'f', value: NaN },
    { t: i + 0.2, scan: 2, tag: 'f', value: Infinity },
  ] })
  expect(history.info().ranges).toHaveLength(8)
  expect(history.at(1)).toBeUndefined()
  const clip = JSON.parse(JSON.stringify(history.clip(9.01, 10)))
  expect(clip.ranges[0]).toMatchObject({ initial: { f: { real: '-0' } },
    changes: [[9.1, 1, 'f', { real: 'NaN' }], [9.2, 2, 'f', { real: 'Infinity' }]] })
})

it('takes the part of an update that is about some names', () => {
  const changes = [{ t: 1, scan: 1, tag: 'A', value: 2 }, { t: 1, scan: 1, tag: 'B', value: 3 }]
  expect(scansOf({ from: 0, to: 1, initial: { A: 1, B: 1 }, missing: ['C', 'D'], changes }, ['A', 'C']))
    .toEqual({ from: 0, to: 1, initial: { A: 1 }, missing: ['C'], changes: [changes[0]] })
  expect(scansOf({ from: 0, to: 1, changes }, ['B'])).toEqual({ from: 0, to: 1, changes: [changes[1]] })
})
