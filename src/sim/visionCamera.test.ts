import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PROJECT_VERSION, serializeProject, validateProject } from '../core/project/project'
import { testActions } from '../core/project/testActions'
import { emptyScene } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import type { SceneJSON, SdkPart } from '../core/types'
import { buildPackage } from './buildPackage'
import { linked, linkedReview } from './fixtures/linkedWorld'
import type { MainToWorker } from './protocol'
import { shippedBehavior } from './shippedParts.node'
import loadContacts from './contactModule'
import { openWebProject } from './webProject'
import { SimWorld } from './world'

// What the Rust world does with a Vision Camera's readings. The page takes and reads the pictures
// (editor/vision/visionSession.ts), so here each reading is given.

const product = (name: string) => buildPackage(JSON.parse(readFileSync(`examples/parts/${name}/rig.json`, 'utf8')), shippedBehavior(name))
const packages = ['belt-conveyor', 'box', 'box-spawner', 'vision-camera'].map(product)
// The engine has its own plan for the built-in camera, and compiles a camera that a project changed.
const own = { ...packages[3]!, id: 'acme.camera' }
const part = (id: string, name: string, position: [number, number, number], params: SdkPart['params']): SdkPart =>
  ({ id, type: 'part', packageId: `oip.${name}`, position, rotationY: 0, params })
const TAGS = { readTag: 'Read', labelTag: 'Label', codeTag: 'Code', countTag: 'Count', boxTag: 'Box', boxCountTag: 'Boxes', boxLabelTag: 'BoxLabel',
  boxXTag: 'X', boxYTag: 'Y', boxAngleTag: 'Angle', boxLengthTag: 'Length', boxWidthTag: 'Width', boxHeightTag: 'Height', ageTag: 'Age', pictureTag: 'Pictures' }
const scene = (camera: SdkPart['params'] = {}): SceneJSON => ({
  ...emptyScene(), packages, parts: [
    part('belt', 'belt-conveyor', [0, 0.8, 0], { segments: [[6, 0]], width: 0.8, speed: 0.5, fpmUnits: false }),
    part('feed', 'box-spawner', [0.5, 1.1, 0], { boxesPerMinute: 60, length: 0.3, width: 0.3, height: 0.3, mixAttribute: 'code', mixValues: '0042, B-7' }),
    part('cam', 'vision-camera', [3, 0, -0.6], { ...TAGS, ...camera }),
  ],
})
const seen = (taken: number, more: object = {}) => ({ type: 'cameraResult', partId: 'cam', taken, ...more }) as Extract<MainToWorker, { type: 'cameraResult' }>
const box = { x: 0.2, y: -0.1, angle: 30, length: 0.4, width: 0.3, height: 0.25, label: 'B-7' }

describe('a Vision Camera in the running world', () => {
  it.each([['built in', {}, 'oip.vision-camera'], ['of a project', { mountHeight: 2.4, tiltDeg: 10 }, own.id]])('sets the tags it names, %s', async (_, camera, packageId) => {
    const line = scene(camera)
    line.packages = [...packages, own]
    line.parts = line.parts.map((p) => (p.id === 'cam' ? { ...p, packageId } as SdkPart : p))
    const run = await linked(line)
    const tags = async (steps: number, seq: number) => {
      await run.step(steps, seq)
      return run.frames.records.tags!['cam']!
    }
    expect(await tags(100, 1)).toMatchObject({ Read: false, Label: '', Count: 0, Box: false, Pictures: 0, Age: 0 })
    // the picture was taken 0.05 s before its reading arrives
    await run.session.command(seen(0.95, { reads: ['0042', 'B-7'], boxes: 2, box }))
    const now = await tags(1, 2)
    expect(now).toMatchObject({ Read: true, Label: '0042', Code: 42, Count: 1, Box: true, Boxes: 2, BoxLabel: 'B-7', X: 0.2, Y: -0.1, Angle: 30, Length: 0.4, Width: 0.3, Height: 0.25, Pictures: 1 })
    expect(now['Age']).toBeCloseTo(0.06, 6)
    // each label gets a pulse of its own: 0.1 s on, 0.1 s off
    expect(await tags(12, 3)).toMatchObject({ Read: false, Label: '0042', Count: 1 })
    expect(await tags(10, 4)).toMatchObject({ Read: true, Label: 'B-7', Code: 0, Count: 2 })
    await run.session.command(seen(1.2, { boxes: 0 }))
    const empty = await tags(20, 5)
    expect(empty).toMatchObject({ Read: false, Label: 'B-7', Count: 2, Box: false, Boxes: 0, BoxLabel: '', Pictures: 2 })
    expect(empty['Age']).toBeCloseTo(0.23, 6)
  })

  it('starts with the same tags in compatibility mode', async () => {
    const line = scene()
    const run = await linked(line)
    await run.step(5, 1)
    for (const pkg of packages) registerPackage(pkg, true)
    const world = new SimWorld(await loadContacts(), line, { hz: 60 })
    try {
      for (let i = 0; i < 5; i++) world.step()
      expect(world.frame().tags!['cam']).toEqual(run.frames.records.tags!['cam'])
      expect(Object.keys(world.frame().tags!['cam']!).sort()).toEqual(Object.values(TAGS).sort())
    } finally { world.dispose() }
  })

  it('leaves the tags of a camera without any alone, and a camera that has gone', async () => {
    const plain = scene()
    plain.parts = plain.parts.map((p) => (p.id === 'cam' ? part('cam', 'vision-camera', [3, 0, -0.6], {}) : p))
    const run = await linked(plain)
    await run.session.command(seen(0, { reads: ['A'] }))
    await run.session.command({ ...seen(0, { reads: ['A'] }), partId: 'gone' })
    await run.step(5, 1)
    expect(run.frames.records.tags?.['cam'] ?? {}).toEqual({})
    expect(run.legacy).toEqual([])
  })

  it('publishes the code on each box as its label', async () => {
    const run = await linked(scene())
    const frame = await run.step(320, 1)
    expect(frame.type).toBe('frame')
    expect(run.frames.labels!.slice(0, 3)).toEqual(['0042', 'B-7', '0042'])
    expect(run.frames.labels).toHaveLength(run.frames.partIds.length)
  })

  it('replays the readings from the recording', async () => {
    const run = await linked(scene())
    await run.step(150, 1)
    await run.session.command(seen(1.4, { reads: ['0042'], boxes: 1, box }))
    await run.step(150, 2)
    const log = await run.readRun(3)
    expect(log.inputs.map((i) => i.input)).toEqual([seen(1.4, { reads: ['0042'], boxes: 1, box })])
    const review = await linkedReview()
    const sample = await review({ log, seek: { time: log.end / log.hz, variables: [] } })
    expect(sample.worldHash).toBe(log.finalWorld)
    expect(sample.frame.tags!['cam']).toEqual(run.frames.records.tags!['cam'])
  })

  it('gives a program its readings in a project test', async () => {
    const { packages: used, ...line } = scene()
    const project = {
      version: PROJECT_VERSION, name: 'Sort by code', scene: line, packages: used,
      stProgram: `VAR_INPUT Read : BOOL; Label : STRING; X : REAL; Age : REAL; END_VAR
VAR_OUTPUT Reads : INT; Reject : BOOL; Now : REAL; END_VAR
VAR Edge : R_TRIG; END_VAR
Edge(CLK := Read);
IF Edge.Q THEN
  Reads := Reads + 1;
  Reject := Label = 'B-7';
END_IF;
Now := X - 0.5 * Age;`,
      tests: [{
        name: 'rejects B-7', duration: 2,
        actions: [
          { at: 0.5, ...seen(0.48, { reads: ['0042'], boxes: 1, box }) },
          { at: 1, ...seen(0.98, { reads: ['B-7'], boxes: 1, box }) },
        ],
        checks: [
          { at: 0.9, tag: 'Reads', equals: 1 }, { at: 0.9, tag: 'Reject', equals: false },
          { at: 1.5, tag: 'Reads', equals: 2 }, { at: 1.5, tag: 'Reject', equals: true },
          // the box was 0.2 m to the right at 0.98 s, and the belt runs to the left at 0.5 m/s
          { at: 1.5, tag: 'Now', near: 0.2 - 0.5 * 0.52, tolerance: 0.5 * 2.5 / 60 },
        ],
      }],
    }
    const web = await openWebProject(new TextEncoder().encode(JSON.stringify(project)))
    expect(web.test(1)).toMatchObject({ ok: true })
    const saved = validateProject(JSON.parse(serializeProject(project as never)))
    expect(saved).toMatchObject({ ok: true, project: { tests: [{ actions: project.tests[0]!.actions }] } })
  })

  it('refuses a result in a test that is not one', () => {
    const errors: string[] = []
    testActions([{ at: 0, ...seen(0) }, { at: 0, ...seen(-1) }, { at: 0, ...seen(0), extra: 1 }, { at: 0, ...seen(0, { reads: [7] }) }], 1, errors)
    expect(errors).toHaveLength(3)
  })
})
