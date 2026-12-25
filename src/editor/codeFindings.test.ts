import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import type { SdkPart } from '../core/types'
import { DEFAULT_SIM_HZ } from '../core/types'
import { shippedParts } from '../sim/shippedParts.node'
import { codesOf, collectProblems } from './problems'

beforeAll(() => { for (const pkg of shippedParts()) registerPackage(pkg, true) })
afterAll(clearPackages)

const part = (id: string, packageId: string, params: Record<string, unknown>) =>
  ({ id, type: 'part', packageId, params, position: [0, 0, 0], rotationY: 0 }) as unknown as SdkPart
const box = (params: Record<string, unknown>) => part('box', 'oip.box', params)
const feed = (params: Record<string, unknown>, product?: Record<string, unknown>, id = 'feed') =>
  part(id, 'oip.box-spawner', { ...params, ...(product && { productSettings: JSON.stringify(product) }) })

async function problems(...parts: SdkPart[]) {
  const report = collectProblems({ parts, stProgram: '', runtime: [], buildErrors: {}, stepHz: DEFAULT_SIM_HZ, codes: await codesOf(parts) })
  const rows = report.problems.filter(p => p.key.startsWith('code:'))
  expect(rows.every(p => p.severity === 'warning')).toBe(true)
  return rows.map(p => p.message)
}

describe('problems with printed codes', () => {
  it('has nothing to say about codes that print', async () => {
    expect(await problems(box({}), feed({}))).toEqual([])
    for (const codeType of ['qr', 'dataMatrix', 'code128', 'gs1128'])
      expect(await problems(box({ codeType, codeText: 'BOX-000001' }), feed({ uniqueId: true }, { codeType }))).toEqual([])
    expect(await problems(feed({ mixAttribute: 'lot,code', mixValues: '1|A,2|B' }, { codeType: 'qr' }))).toEqual([])
    expect(await problems(box({ codeType: 'qr', codeText: 'größe' }), box({ codeType: 'gs1128', codeText: '(01)09501101530003(21)5' }))).toEqual([])
  })

  it('names a text its code cannot hold', async () => {
    expect(await problems(box({ codeType: 'code128', codeText: 'größe' }))).toEqual(['Code 128 cannot hold "größe", so no code is printed'])
    expect((await problems(box({ codeType: 'gs1128', codeText: '(01)123' })))[0]).toMatch(/^GS1-128 cannot hold "\(01\)123".*application identifiers/)
    expect((await problems(box({ codeType: 'code128', codeText: 'X'.repeat(60) })))[0]).toMatch(/^"X{40}…" is too long for Code 128/)
    // The text comes from whatever gives the box its value.
    expect((await problems(feed({ uniqueId: true, idPrefix: 'É' }, { codeType: 'dataMatrix', codeText: 'fine' })))[0]).toMatch(/^Data Matrix cannot hold "É000001"/)
    expect((await problems(feed({ mixAttribute: 'code', mixValues: 'A,É' }, { codeType: 'code128' })))[0]).toMatch(/^Code 128 cannot hold "É"/)
  })

  it('says when a label has nothing to print', async () => {
    expect((await problems(box({ codeType: 'qr' })))[0]).toMatch(/^no code is printed, because the box has no value for its attribute code/)
    expect(await problems(feed({}, { codeType: 'qr' }))).toHaveLength(1)
    expect(await problems(feed({ uniqueId: true, idAttribute: 'serial' }, { codeType: 'qr' }))).toHaveLength(1)
    expect(await problems(feed({ uniqueId: true, idAttribute: 'serial' }, { codeType: 'qr', codeAttribute: 'serial' }))).toEqual([])
    expect(await problems(feed({ mixAttribute: 'lot,code', mixValues: '1|A,2' }, { codeType: 'qr' }))).toHaveLength(1)
  })

  it('gives the size of a label that does not fit its face', async () => {
    const code = { codeType: 'qr', codeText: 'A', codeWidth: 0.5 }
    // It stays clear of the rounded edges, 1.5% of the face on each side.
    expect(await problems(box({ ...code, width: 0.3 }))).toEqual(['the printed label is larger than the face it is on, so it shrinks to 291 by 291 mm'])
    expect(await problems(feed({ width: 0.3 }, code))).toHaveLength(1)
    // Random size gives some boxes a small face by design.
    expect(await problems(feed({ width: 0.3, randomSize: true }, code))).toEqual([])
  })

  it('finds spawners that give the same serial numbers', async () => {
    const ids = (id: string, params: object) => feed({ uniqueId: true, ...params }, undefined, id)
    expect(await problems(ids('a', {}), ids('b', {}))).toEqual(['gives the same IDs as a: change the prefix or the first number of one of them'])
    expect((await problems(ids('a', { idStart: 101 }), ids('b', {})))[0]).toMatch(/^gives the same IDs as a after 100 items/)
    expect(await problems(ids('a', {}), ids('b', { idPrefix: 'B-' }))).toEqual([])
    expect(await problems(ids('a', {}), ids('b', { idAttribute: 'serial' }))).toEqual([])
    expect(await problems(ids('a', {}), ids('b', { idStart: 500_000 }))).toEqual([])
    expect(await problems(ids('a', {}), ids('b', { disable: true }))).toEqual([])
    // 001 and 0001 differ. 1000 is written the same way by both.
    expect((await problems(ids('a', { idDigits: 3 }), ids('b', { idDigits: 4 })))[0]).toMatch(/after 999 items/)
  })

  it('says when a serial number replaces a value of the cycle list', async () => {
    const mix = { mixAttribute: 'code,lot', mixValues: '1|A' }
    expect((await problems(feed({ uniqueId: true, ...mix })))[0]).toMatch(/^Unique ID replaces the values that the cycle list gives code/)
    expect(await problems(feed({ uniqueId: true, idAttribute: 'serial', ...mix }))).toEqual([])
  })
})
