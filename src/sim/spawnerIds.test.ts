/// <reference types="node" />
import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import type { BoxFrame, CargoShapeRef } from '../core/frame'
import type { PartPackage } from '../core/parts/partPackage'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { serialId, serialIds } from './builtinFeed'
import { shippedParts } from './shippedParts.node'
import { SimWorld } from './world'

// The Spawner's serial numbers, and the code printed on each box (docs/cargo-bodies.md, "Printed codes"). What has to
// hold: every item of a run gets the next number whatever way it was released, the same numbers come out of every run,
// and the label on a box says what the box was given when it was made.

const Contacts = await initContacts()
const parts = shippedParts()
const need = (id: string): PartPackage => parts.find(p => p.id === id)!

function world(params: Record<string, unknown>, extra: object[] = [], packages = ['oip.box', 'oip.box-spawner', 'oip.pallet', 'oip.despawner'].map(need)) {
  const res = validateScene({ version: SCENE_VERSION, packages, parts: [
    { id: 'feed', type: 'part', packageId: 'oip.box-spawner', position: [0, 3, 0], rotationY: 0, params: { boxesPerMinute: 120, ...params } }, ...extra] })
  if (!res.ok) throw Error(res.errors.join('; '))
  return new SimWorld(Contacts, res.scene)
}

const refs = (f: BoxFrame): (CargoShapeRef | undefined)[] => f.shapes!.map(key => key === null ? undefined : f.shapeRefs![key])
const printed = (w: SimWorld) => refs(w.frame()).map(ref => ref?.params.codeText)
const codes = (w: SimWorld) => w.cargoMarks().map(m => m?.code)
const run = (w: SimWorld, seconds: number) => { for (let i = 0; i < seconds * 60; i++) w.step(); return w }
const serial = (n: number, prefix = 'BOX-') => Array.from({ length: n }, (_, i) => prefix + String(i + 1).padStart(6, '0'))
const label = (settings: object) => ({ productSettings: JSON.stringify(settings) })

describe('a serial number for every spawned item', () => {
  it.each([
    ['one at a time', {}],
    ['faster than the step', { boxesPerMinute: 14400 }],
    ['several at once', { perRelease: 5 }],
    ['over an area', { releaseFrom: 'area', areaLength: 3, areaWidth: 3, perRelease: 9 }],
    ['where there is not room for all of them', { releaseFrom: 'area', areaLength: 1, areaWidth: 1, perRelease: 30, arrangement: 'scattered', orientation: 'any' }],
    ['with random sizes and times', { randomSize: true, fixedRate: false }],
    ['on another product', { product: 'oip.pallet' }],
  ])('counts items released %s, the same in every run', (_, params) => {
    const w = world({ uniqueId: true, ...params }), again = world({ uniqueId: true, ...params })
    try {
      run(w, 2)
      expect(w.frame().count).toBeGreaterThan(3)
      expect(codes(w)).toEqual(serial(w.frame().count))
      expect(codes(run(again, 2))).toEqual(codes(w))
      expect(again.stateHash()).toBe(w.stateHash())
    } finally { w.dispose(); again.dispose() }
  })

  it('changes nothing else about the run', () => {
    const plain = { boxColors: '#ff0000,#00ff00', randomColors: true, turnSpread: 20 }
    const w = world(plain), before = world({ ...plain, uniqueId: false, idPrefix: 'BOX-' })
    try {
      expect(run(before, 2).stateHash()).toBe(run(w, 2).stateHash())
    } finally { w.dispose(); before.dispose() }
  })

  it('keeps the other values of a mixed stream and replaces its own', () => {
    const w = world({ uniqueId: true, idPrefix: 'S', idDigits: 3, idStart: 998, mixAttribute: 'code,lot', mixValues: '7|A,8|B' })
    try {
      run(w, 1.2)
      expect(w.cargoMarks()).toEqual([{ code: 'S998', lot: 'A' }, { code: 'S999', lot: 'B' }, { code: 'S1000', lot: 'A' }])
    } finally { w.dispose() }
  })

  it('takes a setting out of range as the nearest one that works', () => {
    expect(serialIds({})).toBeUndefined()
    const ids = serialIds({ uniqueId: true, idAttribute: ' ', idPrefix: '', idStart: -4.5, idDigits: 40 })!
    expect(ids).toEqual({ attribute: 'code', prefix: '', start: 0, digits: 12 })
    expect(serialId(ids, 41)).toBe('000000000041')
  })
})

describe('the code printed on a box', () => {
  it('says what the spawner gave the box, and stays as it was made', () => {
    const w = world({ uniqueId: true, ...label({ codeType: 'qr', codeFace: 'front', codeWidth: 0.2 }) })
    try {
      run(w, 1.2)
      expect(printed(w)).toEqual(serial(3))
      expect(refs(w.frame())[0]!.params).toMatchObject({ codeType: 'qr', codeFace: 'front', codeWidth: 0.2, length: 0.6 })
      w['boxes'][0]!.marks = { code: 'later' }
      w.step()
      expect(printed(w)[0]).toBe('BOX-000001')
    } finally { w.dispose() }
  })

  it('prints a cycle list, and its own text where the list has no value', () => {
    const w = world({ mixAttribute: 'code,lot', mixValues: '0012|A,|B,7|C', ...label({ codeType: 'code128', codeText: 'NONE' }) })
    try {
      run(w, 1.2)
      expect(printed(w)).toEqual(['0012', 'NONE', '7'])
      expect(codes(w)).toEqual(['0012', 'NONE', 7])
    } finally { w.dispose() }
  })

  it('leaves the other settings of a box without a code out of what it is', () => {
    const w = world(label({ codeType: 'none', codeText: 'X', codeWidth: 0.3 }))
    try {
      run(w, 0.1)
      expect(refs(w.frame())[0]!.params).toEqual({ length: 0.6, height: 0.4, width: 0.4 })
      expect(codes(w)).toEqual([undefined])
    } finally { w.dispose() }
  })

  it('is the attribute of a placed box too', () => {
    const w = world({ disable: true }, [
      { id: 'a', type: 'part', packageId: 'oip.box', position: [0, 1, 0], rotationY: 0, params: { codeType: 'qr', codeText: 'A1', codeAttribute: 'lot' } },
      { id: 'b', type: 'part', packageId: 'oip.box', position: [2, 1, 0], rotationY: 0, params: { codeText: 'B1' } },
    ])
    try {
      w.step()
      expect(w.cargoMarks()).toEqual([{ lot: 'A1' }, null])
      expect(w['boxes'].map(b => b.code?.text)).toEqual(['A1', undefined])
    } finally { w.dispose() }
  })

  it('follows the defaults of a project\'s own box', () => {
    const own = structuredClone(need('oip.box'))
    own.params.codeType!.default = 'dataMatrix'
    const w = world({ uniqueId: true }, [], [own, need('oip.box-spawner')])
    try {
      run(w, 0.6)
      expect(w['boxes'].map(b => b.code)).toMatchObject([{ type: 'dataMatrix', text: 'BOX-000001' }, { type: 'dataMatrix', text: 'BOX-000002' }])
      expect(printed(w)).toEqual(serial(2))
    } finally { w.dispose() }
  })

  it('goes with the box: no reference to one that has left stays in the frame', () => {
    const w = world({ uniqueId: true, boxesPerMinute: 600, ...label({ codeType: 'qr' }) }, [
      { id: 'out', type: 'part', packageId: 'oip.despawner', position: [0, 0, 0], rotationY: 0, params: { length: 3, width: 3, height: 1 } }])
    try {
      let most = 0
      for (let i = 0; i < 40 * 60; i++) { w.step(); most = Math.max(most, w.frame().count) }
      const f = w.frame()
      expect(w['boxes'].at(-1)!.code!.text).toBe('BOX-000400')
      expect(most).toBeLessThan(40)
      expect(Object.keys(f.shapeRefs!).sort()).toEqual([...f.shapes!].sort())
      expect(w['cargo'].shapeRefs.size).toBeLessThan(2 * most + 70)
    } finally { w.dispose() }
  })
})
