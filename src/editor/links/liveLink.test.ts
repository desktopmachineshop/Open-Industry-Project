import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../../core/sha256'
import { markKeySet } from '../../core/watchKeys'
import { memoryTable, type WatchValue } from '../../core/watchTable'
import { compile } from '../../plc/compile'
import { liveChanges } from '../controller/liveChanges'
import { LiveSourceState } from '../controller/liveSource'
import { LiveLinkSession, liveCameras, type LiveLinkApi, type LiveSource, type LiveWant } from './liveLink'

type Table = Record<string, WatchValue>

const STATE = { running: true, paused: false, speed: 1, time: 1.5, fault: null }
const keyed = (table: Table, set: object): Table => {
  markKeySet(table, set)
  return table
}

function rig(delivery?: () => Promise<unknown>) {
  const told: [string, unknown][] = []
  let want: (w: LiveWant | null) => void = () => {}
  let ask: (a: { n: number; what: string }) => void = () => {}
  const api = {
    attach: () => void told.push(['attach', null]),
    detach: () => void told.push(['detach', null]),
    program: (p) => void told.push(['program', p]),
    state: (s) => void told.push(['state', s]),
    values: (m) => {
      told.push(['values', m])
      return delivery?.()
    },
    forced: (n) => void told.push(['forced', n]),
    answer: (m) => void told.push(['answer', m]),
    onWant: (cb) => ((want = cb), () => {}),
    onAsk: (cb) => ((ask = cb), () => {}),
  } as Partial<LiveLinkApi> as LiveLinkApi
  const now: LiveSource = { program: null, watch: null, scan: 3, forced: {}, state: { ...STATE } }
  const session = new LiveLinkSession(api, () => now)
  const take = (kind?: string): unknown[] => {
    const out = told.filter(([k]) => kind === undefined || k === kind).map(([, v]) => v)
    told.length = 0
    return out
  }
  return { now, session, take, want: (w: LiveWant | null) => want(w), ask: (n: number, what: string) => ask({ n, what }) }
}

const text = (t: string): NonNullable<LiveSource['program']> => ({ text: t, module: null, typeOf: (n) => (n === 'A' ? 'INT' : undefined) })
const names = (...n: string[]): LiveWant => ({ all: false, names: n })

describe('the editor half of the live link', () => {
  it('tells of a program when its first values are here', () => {
    const r = rig()
    const set = {}
    r.now.program = text('one')
    r.session.update()
    expect(r.take('program')).toEqual([])
    r.now.watch = keyed({ A: 1, B: true }, set)
    r.session.update()
    expect(r.take('program')).toEqual([{ kind: 'text', id: sha256Hex('one'), source: sha256Hex('one'), variables: 2 }])
    // the same program's next table is no other program, and nor is an update with no table
    r.now.watch = keyed({ A: 2, B: true }, set)
    r.session.update()
    r.now.watch = null
    r.session.update()
    expect(r.take('program')).toEqual([])
    // a reload: the one before is not shown on while the new one's values are waited for
    r.now.program = text('two')
    r.session.update()
    expect(r.take('program')).toEqual([null])
    r.now.watch = keyed({ A: 1 }, {})
    r.session.update()
    expect(r.take('program')).toMatchObject([{ id: sha256Hex('two'), variables: 1 }])
  })

  it('says what a module was made from only when it is known', () => {
    const r = rig()
    r.now.program = { text: '', module: { id: 'f'.repeat(64), source: null }, typeOf: () => undefined }
    r.now.watch = keyed({ A: 1 }, {})
    r.session.update()
    expect(r.take('program')).toEqual([{ kind: 'module', id: 'f'.repeat(64), source: null, variables: 1 }])
  })

  it('reads no value while nobody watches', () => {
    const r = rig()
    const set = {}
    r.now.program = text('one')
    r.now.watch = keyed({ A: 1 }, set)
    r.session.update()
    expect(r.take('values')).toEqual([])
    r.want(names('A'))
    expect(r.take('values')).toHaveLength(1)
    r.want(null)
    r.now.watch = keyed({ A: 2 }, set)
    r.session.update()
    expect(r.take('values')).toEqual([])
  })

  it('sends every wanted value once, then the ones that changed', () => {
    const r = rig()
    const set = {}
    r.now.program = text('one')
    r.now.watch = keyed({ A: 1, B: NaN, C: 1 }, set)
    r.session.update()
    r.take()
    r.want(names('A', 'B', 'Nope'))
    expect(r.take('values')).toEqual([{ time: 1.5, scan: 3, values: [['A', 1], ['B', 'NaN']], missing: ['Nope'] }])
    r.now.watch = keyed({ A: 1, B: NaN, C: 2 }, set)
    r.session.update()
    expect(r.take('values')).toEqual([])
    r.now.watch = keyed({ A: 2, B: NaN, C: 2 }, set)
    r.session.update()
    expect(r.take('values')).toEqual([{ time: 1.5, scan: 3, values: [['A', 2]], missing: [] }])
    // another stream came: the shell keeps nothing, so all of it is sent again
    r.want(names('A', 'C'))
    expect(r.take('values')).toEqual([{ time: 1.5, scan: 3, values: [['A', 2], ['C', 2]], missing: [] }])
    r.want({ all: true, names: ['A', 'Gone'] })
    expect(r.take('values')).toEqual([{ time: 1.5, scan: 3, listed: 3, values: [['A', 2], ['B', 'NaN'], ['C', 2]], missing: ['Gone'] }])
  })

  it('keeps infinities and wide integer digits intact through JSON', () => {
    const r = rig()
    r.now.program = text('numeric')
    r.now.watch = keyed({ Low: -Infinity, High: Infinity, Count: '18446744073709551615' }, {})
    r.want(names('Low', 'High', 'Count'))
    expect(r.take('values')).toMatchObject([{ values: [['Low', '-Infinity'], ['High', 'Infinity'], ['Count', '18446744073709551615']] }])
  })

  it('reads a high bit by name without listing the array or treating digit text as an integer', () => {
    const p = compile("VAR Flags : ARRAY[0..9999] OF LWORD; Label : STRING[32]; END_VAR Flags[9999] := LWORD#16#8000000000000000; Label := '9223372036854775808';")
    p.scan(0.01)
    const plan = p.watchPlan!()!
    const r = rig()
    r.now.program = text('bits')
    r.now.watch = keyed(memoryTable(plan.layout, plan.memory.slice(0)), plan.layout)
    r.want(names('flags[9999].63', 'Flags[9999].64', 'Label.63'))
    r.session.update()
    expect(r.take('values')).toMatchObject([{ values: [['flags[9999].63', true]], missing: ['Flags[9999].64', 'Label.63'] }])
  })

  it('sends 10,000 inputs and 10,000 outputs by name in one scan, then just the changed tip', () => {
    const program = compile('VAR Eye : ARRAY[0..9999] OF BOOL; Lamp : ARRAY[0..9999] OF DINT; END_VAR Lamp[9999] := Lamp[9999] + 1;')
    const plan = program.watchPlan!()!
    const r = rig()
    r.now.program = text('array')
    const tags = ['Eye', 'Lamp'].flatMap((tag) => Array.from({ length: 10_000 }, (_, i) => `${tag}[${i}]`))
    r.now.watch = keyed(memoryTable(plan.layout, plan.memory.slice(0)), plan.layout)
    expect(r.session.variables()).toEqual([])
    r.want({ all: true, names: tags })
    const first = r.take('values') as Parameters<LiveLinkApi['values']>[0][]
    expect(first).toHaveLength(1)
    expect(first[0]!.values).toHaveLength(20_000)
    expect(first[0]!.values[9999]).toEqual(['Eye[9999]', false])
    expect(first[0]!.values.at(-1)).toEqual(['Lamp[9999]', 0])
    expect(first[0]!.listed).toBeUndefined()
    expect(first[0]!.missing).toEqual([])
    program.scan(0.01)
    r.now.scan++
    r.now.watch = keyed(memoryTable(plan.layout, plan.memory.slice(0)), plan.layout)
    r.session.update()
    const next = r.take('values') as Parameters<LiveLinkApi['values']>[0][]
    expect(next[0]!.values).toHaveLength(1)
    expect(next).toEqual([{ time: 1.5, scan: 4, values: [['Lamp[9999]', 1]], missing: [] }])
  })

  it('keeps one value sample in flight and resends the whole watch if delivery fails', async () => {
    let resolve!: () => void
    let reject!: (e: Error) => void
    const held = new Promise<void>((done) => { resolve = done })
    const failed = new Promise<void>((_, fail) => { reject = fail })
    const pending = [held, failed]
    const r = rig(() => pending.shift() ?? Promise.resolve())
    const keys = {}
    r.now.program = text('one')
    r.now.watch = keyed({ A: 1, B: 2 }, keys)
    r.want(names('A', 'B'))
    r.take()
    for (const a of [3, 4]) {
      r.now.watch = keyed({ A: a, B: 2 }, keys)
      r.session.update()
    }
    expect(r.take('values')).toEqual([])
    resolve()
    await held
    r.session.update()
    expect(r.take('values')).toMatchObject([{ values: [['A', 4]] }])
    reject(new Error('Lost sample'))
    await failed.catch(() => {})
    r.session.update()
    expect(r.take('values')).toMatchObject([{ values: [['A', 4], ['B', 2]] }])
  })

  it("sends a function block's input that is asked for, though it is not listed", () => {
    const program = compile('VAR Fill : TON; END_VAR\nFill(IN := TRUE, PT := T#5s);')
    program.scan(0.1)
    const plan = program.watchPlan!()!
    const r = rig()
    r.now.program = text('one')
    r.now.watch = memoryTable(plan.layout, plan.memory.slice(0))
    r.session.update()
    r.take()
    r.want(names('FILL.pt', 'Fill.start'))
    expect(r.take('values')).toEqual([{ time: 1.5, scan: 3, values: [['FILL.pt', 5000]], missing: ['Fill.start'] }])
    expect(r.session.variables().map((v) => v.name)).toEqual(['Fill.Q', 'Fill.ET'])
  })

  it('sends every wanted value of another program, the same as before or not', () => {
    const r = rig()
    r.now.program = text('one')
    r.now.watch = keyed({ A: 1 }, {})
    r.session.update()
    r.want(names('A', 'Nope'))
    r.take()
    r.now.program = text('two')
    r.now.watch = keyed({ A: 1 }, {})
    r.session.update()
    expect(r.take('values')).toEqual([{ time: 1.5, scan: 3, values: [['A', 1]], missing: ['Nope'] }])
  })

  it('tells of state changes, and of its time by the second', () => {
    const r = rig()
    r.take()
    r.now.state = { ...STATE, time: 1.9 }
    r.session.update()
    expect(r.take('state')).toEqual([])
    r.now.state = { ...STATE, time: 2.1 }
    r.session.update()
    expect(r.take('state')).toHaveLength(1)
    r.now.state = { ...STATE, time: 2.1, fault: 'divided by zero' }
    r.session.update()
    expect(r.take('state')).toMatchObject([{ fault: 'divided by zero' }])
  })

  it('numbers each set of values by the scan its table was read at', () => {
    const r = rig()
    const set = {}
    r.now.program = text('one')
    r.now.watch = keyed({ A: 1 }, set)
    r.want(names('A'))
    r.take()
    r.now.watch = keyed({ A: 2 }, set)
    r.now.scan = 41
    r.session.update()
    expect(r.take('values')).toEqual([{ time: 1.5, scan: 41, values: [['A', 2]], missing: [] }])
  })

  it("tells the program's forced names whenever they change, and again for another program", () => {
    const r = rig()
    r.now.forced = { B: true }
    r.now.program = text('one')
    r.session.update()
    // no program is told of until its values are here, and none has forces
    expect(r.take('forced')).toEqual([])
    r.now.watch = keyed({ A: 1, B: true }, {})
    r.session.update()
    expect(r.take('forced')).toEqual([['B']])
    // a new table of the same names says nothing
    r.now.forced = { B: true }
    r.session.update()
    expect(r.take('forced')).toEqual([])
    r.now.forced = { B: false, A: 3 }
    r.session.update()
    expect(r.take('forced')).toEqual([['A', 'B']])
    r.now.forced = {}
    r.session.update()
    expect(r.take('forced')).toEqual([[]])
    // the shell forgets a program's forces with it, so the next one's are told even when they are none
    r.now.program = text('two')
    r.now.watch = keyed({ A: 1 }, {})
    r.session.update()
    expect(r.take('forced')).toEqual([[]])
  })

  it('answers what the variables are', () => {
    const r = rig()
    r.now.program = text('one')
    r.now.watch = keyed({ A: 1, B: true, S: 'x', F: 1.5 }, {})
    r.take()
    r.ask(7, 'variables')
    r.ask(8, 'anything else')
    expect(r.take('answer')).toEqual([
      { n: 7, answer: [{ name: 'A', type: 'INT' }, { name: 'B', type: 'BOOL' }, { name: 'S', type: 'STRING' }, { name: 'F', type: 'LREAL' }] },
      { n: 8, answer: null },
    ])
  })
})

describe('what the simulator runs, for the live link', () => {
  type Args = Parameters<LiveSourceState['read']>
  const link = (): unknown => ({ watch: {}, varInfo: () => undefined })
  const program = (more: object): Args[0] => ({ plcAttached: true, uaProgram: link(), runningSource: 'one', runningModule: null, attached: null, lastFault: null, ...more }) as unknown as Args[0]
  const app = (watch: Table | null): Args[1] => ({ store: { getState: () => ({ running: true, paused: false, timeScale: 1 }) }, sim: { plcState: watch && { watch } }, lastFrame: { simTime: 4 } }) as unknown as Args[1]

  it('is the program that runs, not the one a refused reload asked for', () => {
    const module = { hash: 'm', wasm: null, manifest: { source: 's' } }
    const read = new LiveSourceState().read(program({ attached: { source: 'refused', module: { name: 'refused' } } }), app({ A: 1 }))
    expect(read.program).toMatchObject({ text: 'one', module: null })
    expect(new LiveSourceState().read(program({ runningModule: module, runningSource: null }), app({ A: 1 })).program).toMatchObject({ module: { id: 'm', source: 's' } })
  })

  it('publishes a program with only a compact watch range', () => {
    const plc = compile('VAR Eye : ARRAY[0..9999] OF BOOL; END_VAR Eye[9999] := TRUE;')
    plc.scan(0.01)
    const plan = plc.watchPlan!()!
    const watch = keyed(memoryTable(plan.layout, plan.memory.slice(0)), plan.layout)
    const source = new LiveSourceState().read(program({}), app(watch))
    expect(source.watch?.['Eye[9999]']).toBe(true)
  })

  it('leaves out the values of the program before a reload', () => {
    const s = new LiveSourceState()
    const [a, b] = [{}, {}]
    const p = program({})
    expect(s.read(p, app(keyed({ A: 1 }, a))).watch).toEqual({ A: 1 })
    const next = { ...p, uaProgram: link(), runningSource: 'two' } as Args[0]
    // the worker scans the first until the second has compiled, and the app already holds the second
    for (let i = 0; i < 3; i++) expect(s.read(next, app(keyed({ A: 2 }, a)))).toMatchObject({ program: { text: 'two' }, watch: null })
    expect(s.read(next, app({})).watch).toBeNull()
    expect(s.read(next, app(keyed({ A: 3 }, b))).watch).toEqual({ A: 3 })
    expect(s.read(next, app(keyed({ A: 4 }, b))).watch).toEqual({ A: 4 })
  })

  it('takes a key set again after a stop', () => {
    const s = new LiveSourceState()
    const a = {}
    const p = program({})
    s.read(p, app(keyed({ A: 1 }, a)))
    expect(s.read({ ...p, plcAttached: false } as Args[0], app(null))).toMatchObject({ program: null, watch: null })
    expect(s.read({ ...p, uaProgram: link() } as Args[0], app(keyed({ A: 1 }, a))).watch).toEqual({ A: 1 })
  })
})

describe('names asked for in another case', () => {
  it('are sent as they were asked for, and one that is not there is missing once', () => {
    const r = rig()
    r.now.program = text('one')
    r.now.watch = keyed({ 'L1.Count': 5, b: 1 }, {})
    r.want(names('l1.count', 'L1.Count', 'B', 'nope'))
    r.session.update()
    expect(r.take('values')).toEqual([{ time: 1.5, scan: 3, values: [['l1.count', 5], ['L1.Count', 5], ['B', 1]], missing: ['nope'] }])
    // another program's names are its own
    r.now.program = text('two')
    r.now.watch = keyed({ 'L1.COUNT': 6 }, {})
    r.session.update()
    expect(r.take('values')).toEqual([{ time: 1.5, scan: 3, values: [['l1.count', 6], ['L1.Count', 6]], missing: ['B', 'nope'] }])
  })
})

describe('what a client of the live link changes', () => {
  const changing = () => {
    const did: unknown[] = []
    const answers: unknown[] = []
    let ask: (a: { n: number; what: string; data?: unknown }) => void = () => {}
    const api = { attach() {}, detach() {}, program() {}, state() {}, values() {}, answer: (m) => void answers.push(m.answer), onWant: () => () => {}, onAsk: (cb) => ((ask = cb), () => {}) } as Partial<LiveLinkApi> as LiveLinkApi
    const now: LiveSource = { program: text('one'), watch: keyed({ A: 1 }, {}), scan: 0, forced: {}, state: { ...STATE } }
    const put = (kind: string) => (name: string, v: string): string | null => (name === 'Nope' ? 'no such value' : (did.push([kind, name, v]), null))
    const step = (ask: object): Promise<{ time: number; steps: number } | string> => (did.push(['step', ask]), Promise.resolve('until' in ask && ask.until !== undefined ? 'the sim is already at 9 s' : { time: 2.5, steps: 3 }))
    const load = (name: string, wasm: Uint8Array, manifest: unknown): Promise<string | null> => (did.push(['load', name, [...wasm], manifest]), Promise.resolve(name === 'bad' ? 'not a module' : null))
    new LiveLinkSession(api, () => now, { write: put('write'), force: put('force'), holds: (n) => n !== 'Loose', release: (n) => void did.push(['release', n]), control: (a, sp) => (a === 'run' ? 'running already' : (did.push(sp === undefined ? [a] : [a, sp]), null)), step, load })
    return { now, did, answers, send: (what: string, data: unknown) => (ask({ n: 1, what, data }), answers.at(-1)) }
  }
  const program = sha256Hex('one')

  it('sets each value it can, and says why not of the rest', () => {
    const r = changing()
    expect(r.send('write', { program, values: { A: 2, Nope: 1, B: true } })).toEqual({ done: true, refused: { Nope: 'no such value' } })
    expect(r.send('force', { program, values: { A: false } })).toEqual({ done: true, refused: {} })
    expect(r.send('release', { program, names: ['A', 'B'] })).toEqual({ done: true })
    expect(r.send('release', { program, all: true })).toEqual({ done: true })
    expect(r.did).toEqual([['write', 'A', '2'], ['write', 'B', 'true'], ['force', 'A', 'false'], ['release', 'A'], ['release', 'B'], ['release', undefined]])
  })

  it('accepts decimal text for long integers and refuses a rounded JSON number per name', () => {
    const r = changing()
    r.now.program = { ...text('one'), typeOf: name => name === 'Batch' ? 'LINT' : 'LREAL' }
    r.now.watch = keyed({ Batch: 0, Speed: 0 }, {})
    for (const what of ['write', 'force']) {
      expect(r.send(what, { program, values: { batch: 2 ** 53, Speed: -0 } })).toEqual({
        done: true, refused: { batch: expect.stringMatching(/quoted decimal digits/) },
      })
      expect(r.send(what, { program, values: { Batch: '-9223372036854775808' } })).toEqual({ done: true, refused: {} })
    }
    expect(r.did).toEqual([
      ['write', 'Speed', '-0'], ['write', 'Batch', '-9223372036854775808'],
      ['force', 'Speed', '-0'], ['force', 'Batch', '-9223372036854775808'],
    ])
  })

  it('uses the same canonical bit name on write, force and release', () => {
    const r = changing()
    r.now.watch = keyed({ 'Cell.Flags': '9223372036854775808' }, {})
    for (const what of ['write', 'force']) r.send(what, { program, values: { 'cell.flags.63': false } })
    r.send('release', { program, names: ['CELL.FLAGS.63'] })
    expect(r.did).toEqual([
      ['write', 'Cell.Flags.63', 'false'], ['force', 'Cell.Flags.63', 'false'], ['release', 'Cell.Flags.63'],
    ])
  })

  it('finds a name in any case, and says which forces are not held through a scan', () => {
    const r = changing()
    r.now.watch = keyed({ 'L1.Count': 1, Loose: 2 }, {})
    expect(r.send('write', { program, values: { 'l1.count': 2, loose: 1 } })).toEqual({ done: true, refused: {} })
    expect(r.send('force', { program, values: { 'L1.COUNT': 3, loose: 4 } })).toEqual({ done: true, refused: {}, around: ['loose'] })
    r.send('release', { program, names: ['l1.COUNT', 'gone'] })
    expect(r.did).toEqual([['write', 'L1.Count', '2'], ['write', 'Loose', '1'], ['force', 'L1.Count', '3'], ['force', 'Loose', '4'], ['release', 'L1.Count'], ['release', 'gone']])
  })

  it('does nothing to a program that has just taken the place of the one the client saw', () => {
    const r = changing()
    r.now.program = text('two')
    for (const [what, more] of [['write', { values: { A: 2 } }], ['force', { values: { A: 2 } }], ['release', { all: true }]] as const) expect(r.send(what, { program, ...more })).toHaveProperty('error')
    r.now.program = text('one')
    r.now.watch = null
    expect(r.send('write', { program, values: { A: 2 } })).toHaveProperty('error')
    expect(r.did).toEqual([])
  })

  it('controls the run, and answers nothing it does not know', () => {
    const r = changing()
    expect(r.send('control', { action: 'stop' })).toEqual({ done: true })
    expect(r.send('control', { action: 'run' })).toEqual({ error: 'running already' })
    expect(r.send('control', { action: 'speed', speed: 4 })).toEqual({ done: true })
    expect(r.send('load', { program })).toBeNull()
    expect(r.did).toEqual([['stop'], ['speed', 4]])
  })

  it('steps the run and answers where it stopped, or why it did not', async () => {
    const r = changing()
    r.send('control', { action: 'step', steps: 3 })
    r.send('control', { action: 'step', until: 1 })
    await new Promise((done) => setTimeout(done, 0))
    expect(r.answers).toEqual([{ done: true, time: 2.5, steps: 3 }, { error: 'the sim is already at 9 s' }])
    expect(r.did).toEqual([['step', { steps: 3, seconds: undefined, until: undefined }], ['step', { steps: undefined, seconds: undefined, until: 1 }]])
  })

  it('loads a program it was sent, of whatever runs or none, and answers once it is in', async () => {
    const r = changing()
    r.now.program = null
    r.now.watch = null
    const head = [0, 0x61, 0x73, 0x6d]
    r.send('program', { wasm: 'AGFzbQ==', manifest: { oip: 1 }, name: 'line' })
    r.send('program', { wasm: 'AGFzbQ==', manifest: {} })
    r.send('program', { wasm: 'AGFzbQ==', manifest: {}, name: 'bad' })
    // (refused before anything is loaded, so answered at once and first)
    r.send('program', { wasm: '!!', manifest: {} })
    expect(r.answers).toEqual([{ error: 'wasm is not base64' }])
    await new Promise((done) => setTimeout(done, 0))
    expect(r.answers).toEqual([{ error: 'wasm is not base64' }, { done: true }, { done: true }, { error: 'not a module' }])
    expect(r.did).toEqual([['load', 'line', head, { oip: 1 }], ['load', 'program', head, {}], ['load', 'bad', head, {}]])
  })

  it('goes by the state the run is in', () => {
    const did: string[] = []
    const s = { running: false, paused: false }
    let outOfDate = false
    let blocker: string | null = null
    const speeds: number[] = []
    const ec = { forceHolds: (n: string) => n === 'A', setTimeScale: (v: number) => void speeds.push(v), store: { getState: () => s }, run: () => void (s.running = true), stop: () => void (s.running = false), togglePause: () => void (s.paused = !s.paused), reloadProgram: () => void did.push('reload'), get programOutOfDate() { return outOfDate }, get programReloadBlocker() { return blocker } } as unknown as Parameters<typeof liveChanges>[0]
    const c = liveChanges(ec)
    expect([c.holds('A'), c.holds('B')]).toEqual([true, false])
    for (const a of ['stop', 'pause', 'resume', 'reload']) expect(c.control(a), a).toBe('the simulation is stopped')
    // the speed is set stopped too, as the toolbar's button sets it, and only to one of its own
    expect([c.control('speed', 4), c.control('speed', 3), c.control('speed'), speeds]).toEqual([null, 'a speed is one of 0.5, 1, 2, 4, 8', 'a speed is one of 0.5, 1, 2, 4, 8', [4]])
    expect([c.control('run'), s.running]).toEqual([null, true])
    expect(c.control('run')).toMatch(/already/)
    for (const [a, paused] of [['resume', false], ['pause', true], ['pause', true], ['resume', false]] as const) expect([c.control(a), s.paused], a).toEqual([null, paused])
    expect(c.control('reload')).toMatch(/up to date/)
    outOfDate = true
    blocker = 'partScene'
    expect(c.control('reload')).toMatch(/cannot be reloaded/)
    blocker = null
    expect([c.control('reload'), did]).toEqual([null, ['reload']])
    expect(c.control('load')).toBe('not an action')
    expect([c.control('stop'), s.running]).toEqual([null, false])
  })

  it('lists camera intrinsics and encodes depth camera frames as 16-bit PNG regardless of requested format', async () => {
    const cam = {
      id: 'p1/eye', partId: 'p1', link: 'eye',
      fovDeg: 60, width: 640, height: 480, fps: 15, near: 0.05, far: 50, depth: true, noise: 0.001,
      sensor: { exposureUs: 10_000, gainDb: 0, blackLevel: 0, gamma: 1, reverseX: false, reverseY: false, pixelFormat: 'Mono8' as const, trigger: false, line: '' },
    }
    const cams = liveCameras({
      list: () => [cam],
      capture: async (id) => (id === 'p1/eye' ? { camera: { ...cam, width: 2, height: 1 }, mm: new Uint16Array([800, 1200]) } : null),
    }, () => 4.25)

    const [listed] = cams.list()
    expect(listed).toMatchObject({ id: 'p1/eye', depth: true, noise: 0.001, cx: 319.5, cy: 239.5 })
    expect(listed!.fx).toBeCloseTo(240 / Math.tan(Math.PI / 6), 6)
    expect(listed!.fy).toBeCloseTo(listed!.fx, 6)

    const frame = await cams.frame('p1/eye', 'jpeg', 0.85)
    expect(frame).not.toBeNull()
    expect(frame!.format).toBe('png')
    expect(frame!.time).toBe(4.25)
    expect(frame!.fps).toBe(15)
    expect(frame!.bytes[24]).toBe(16)
    expect(frame!.bytes[25]).toBe(0)
    expect(await cams.frame('missing', 'jpeg', 0.85)).toBeNull()
  })
})
