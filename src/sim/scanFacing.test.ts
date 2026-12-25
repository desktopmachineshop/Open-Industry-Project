/// <reference types="node" />
import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import type { PartPackage } from '../core/parts/partPackage'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import { SimulationEngine } from './engine'
import { resumeCheckpoint } from './reproduce'
import { shippedParts } from './shippedParts.node'
import { SimWorld } from './world'

// The Barcode Scanner with "Code must face the head" on: a case is read only while the code printed on it is where the
// head can see it, and a case that leaves the scan line unread pulses the no read tag once. The Rust world runs the
// same cases in engine/world/tests/scans/facing.rs.

const Contacts = await initContacts()
const parts = shippedParts()
const need = (id: string): PartPackage => parts.find(p => p.id === id)!
const deck = buildPackage(
  { id: 'acme.deck', name: 'Deck', geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [20, 0.1, 1.4] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 20, width: 1.4, top: 0.1 } } },
  'definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: 0.6, y: 0, z: 0 }) } })',
)
const HEIGHT = 0.3

/** One case after another through the arch, 0.8 m apart. A case is its settings, and where it stands if not alone. */
function scene(cases: { params: object; y?: number; z?: number; x?: number }[], scanner: object = {}, feed: object[] = []) {
  const res = validateScene({ version: SCENE_VERSION, packages: [deck, need('oip.box'), need('oip.box-spawner'), need('oip.barcode-scanner')], parts: [
    { id: 'deck', type: 'part', packageId: 'acme.deck', position: [0, 1, 0], rotationY: 0, params: {} },
    ...cases.map(({ params, x, y, z }, i) => ({ id: 'box' + i, type: 'part', packageId: 'oip.box', rotationY: 0,
      position: [x ?? -0.6 - 0.8 * i, 1 + HEIGHT / 2 + (y ?? 0), z ?? 0], params: { length: 0.4, width: 0.4, height: HEIGHT, ...params } })),
    { id: 'scan', type: 'part', packageId: 'oip.barcode-scanner', position: [0, 0, 0], rotationY: Math.PI / 2, params: { width: 1.6, surfaceHeight: 1, clearance: 0.6,
      checkFacing: true, readTag: 'Read', noReadTag: 'Miss', countTag: 'Count', codeTag: 'Code', labelTag: 'Label', ...scanner } },
    ...feed,
  ] })
  if (!res.ok) throw Error(res.errors.join('; '))
  return res.scene
}

/** What the arch did, in order: the label of each read, or null for a missed one. */
function pass(w: { step(): void; frame(): ReturnType<SimWorld['frame']> }, seconds: number) {
  const seen: (string | null)[] = []
  let read = false, miss = false
  for (let i = 0; i < seconds * 60; i++) {
    w.step()
    const tags = w.frame().tags!.scan!
    if (tags.Read && !read) seen.push(tags.Label as string)
    if (tags.Miss && !miss) seen.push(null)
    read = tags.Read === true
    miss = tags.Miss === true
  }
  return seen
}
function run(...args: Parameters<typeof scene>) {
  const w = new SimWorld(Contacts, scene(...args))
  try { return pass(w, 1.2 + args[0].length * 1.4) } finally { w.dispose() }
}
const code = (text: string, more: object = {}) => ({ params: { codeType: 'qr', codeText: text, ...more } })

describe('a scanner whose code must face the head', () => {
  it('reads a code on top, once, and reports every other case once', () => {
    expect(run([
      code('TOP-1'),
      ...['front', 'back', 'left', 'right', 'bottom'].map(codeFace => code('SIDE', { codeFace })),
      { params: {} }, // no code at all
      { params: { codeType: 'qr' } }, // a blank label
      code('0042', { codeType: 'code128', codeTurn: 30 }),
    ])).toEqual(['TOP-1', null, null, null, null, null, null, null, '0042'])
  })

  it('reads the attribute it is set to, off a label for that attribute', () => {
    const cases = [code('LOT-7', { codeAttribute: 'lot' }), code('A')]
    expect(run(cases)).toEqual([null, 'A'])
    expect(run(cases, { codeMark: 'lot' })).toEqual(['LOT-7', null])
  })

  it('reads as before with the check off, whichever way the code faces, and never pulses the no read tag', () => {
    expect(run([code('A', { codeFace: 'bottom' }), { params: {} }], { checkFacing: false })).toEqual(['A', ''])
  })

  it('does not read a code more than 60 degrees aside, or outside the window', () => {
    // The head is 0.3 m over the top of a case, so 60 degrees is 0.52 m aside.
    expect(run([{ ...code('NEAR'), z: 0.45 }, { ...code('FAR'), z: 0.58 }])).toEqual(['NEAR', null])
    // A window 0.1 m deep never holds both the middle of the case and a label 0.12 m ahead of it.
    expect(run([code('AHEAD', { codeX: 0.12, codeWidth: 0.05 }), code('MIDDLE')], { readDepth: 0.1 })).toEqual([null, 'MIDDLE'])
  })

  it('does not read a code under another case, and reads that case instead', () => {
    const under = code('UNDER'), cover = { ...code('COVER', { height: 0.1 }), x: -0.6, y: 0.2 }
    // The scan line crosses the lower case only.
    expect(run([under, cover])).toEqual([null])
    // A cover beside the label leaves it in view.
    expect(run([code('BESIDE', { codeX: 0.12, codeWidth: 0.1 }), { ...cover, x: -0.74, params: { ...cover.params, length: 0.1 } }])).toEqual(['BESIDE'])
  })

  it('reads a serial number off the label a box shows by itself, and off the chosen one instead', () => {
    const fed = (productSettings: object) => {
      const w = new SimWorld(Contacts, scene([], {}, [{ id: 'feed', type: 'part', packageId: 'oip.box-spawner', position: [-1, 1.5, 0], rotationY: 0,
        params: { length: 0.4, width: 0.4, height: HEIGHT, boxesPerMinute: 45, uniqueId: true, idPrefix: 'S', idDigits: 2, productSettings: JSON.stringify(productSettings) } }]))
      try { return pass(w, 6).slice(0, 3) } finally { w.dispose() }
    }
    expect(fed({})).toEqual(['S01', 'S02', 'S03'])
    expect(fed({ codeType: 'qr', codeFace: 'front' })).toEqual([null, null, null])
    expect(fed({ cargoModel: 'softParcel' })).toEqual([null, null, null])
  })

  it('goes on from a checkpoint taken while an unread case is on the line', () => {
    const engine = new SimulationEngine(Contacts, scene([code('X', { codeFace: 'left' }), code('NEXT')]), { recordInputs: true, hz: 60 })
    try {
      for (let i = 0; i < 60; i++) engine.step()
      const copy = resumeCheckpoint(Contacts, engine.checkpoint())
      try {
        const both = [engine, copy].map(e => pass({ step: () => e.step(), frame: () => e.world.frame() }, 3))
        expect(both[0]).toEqual([null, 'NEXT'])
        expect(both[1]).toEqual(both[0])
        expect(copy.world.componentState()).toBe(engine.world.componentState())
      } finally { copy.dispose() }
    } finally { engine.dispose() }
  })
})
