import type { ProjectEdit } from '../core/api/author'
import { MACHINE_PLC_ACTIONS } from '../core/machinePlc'
import { isOipScript } from '../core/parts/oipSource'
import type { PackageManifest } from '../core/parts/partPackage'
import type { ProjectJSON } from '../core/project/project'
import type { TestSpec } from '../core/project/projectTest'
import type { TestAction } from '../core/project/testActions'
import { MAX_SCENE_PLCS, PLC_PROTOCOLS } from '../core/scene/scenePlcs'
import { MAX_SIM_HZ, MIN_SIM_HZ } from '../core/types'
import type { RuntimeInput } from './apiRuntime'
import type { ExperimentOptions, Variant } from './experiments'
import type { RunLog } from './runLog'
import type { ProjectHistory, ProjectInput } from './webProjectInstances'

export type LinkedRecording = ProjectHistory<ProjectInput> & { backend: 'linked'; project: ProjectJSON }
export type CoreInput = RuntimeInput | ProjectInput

type Session = { session: string }
type Snapshot = Session & { draft?: string }
type Draft = Session & { draft: string }
type Run = Session & { run: string }

export interface CoreArguments {
  capabilities: object
  open: { project?: ProjectJSON | string }
  compilePart: { manifest: PackageManifest; behavior: string }
  close: Session
  stats: Session
  catalog: Snapshot & { packageId?: string }
  project: Snapshot
  save: Snapshot & { format?: 'json' | 'oip' }
  begin: Session & { revision?: number }
  edit: Draft & { edits: ProjectEdit[] }
  validate: Snapshot & { backend?: 'linked' }
  commit: Draft
  rollback: Draft
  plan: Snapshot & { backend?: 'general' | 'linked' }
  start: Snapshot & { plan?: string }
  step: Run & { steps: number; tags?: string[] }
  input: Run & { input: CoreInput }
  inspect: Session & { runs: string[]; tags?: string[] }
  frame: Run
  motion: Run
  checkpoint: Run
  restore: Session & { checkpoint?: string; run?: string; step?: number }
  recording: Run
  replay: Session & { log: LinkedRecording | (RunLog & { finalPlc?: number | null }) }
  release: Session & { handle: string }
  test: Snapshot & Pick<ExperimentOptions, 'trace' | 'cargo'> & { specs?: TestSpec[] }
  sweep: Snapshot & ExperimentOptions & { variants: Variant[]; jobs?: number }
}

export type Operation = keyof CoreArguments
export type CoreRequest<K extends Operation = Operation> = {
  [P in K]: { op: P } & CoreArguments[P]
}[K]

// JSON Schema for request envelopes. Existing domain readers validate
// project documents, test assertions, part source and recorded commands.
export interface Field {
  type?: string | string[]
  const?: string
  enum?: readonly string[]
  minimum?: number
  maximum?: number
  minLength?: number
  minItems?: number
  maxItems?: number
  items?: Field
  properties?: Record<string, Field>
  required?: string[]
  additionalProperties?: false | Field
  oneOf?: Field[]
  if?: { required: string[] }
  then?: Field
  title?: string
}
type Fields = Record<string, Field>
const str: Field = { type: 'string' }
const id: Field = { type: 'string', minLength: 1 }
const oipSource: Field = { ...id, title: 'Compatible OIP Script source for a linked run' }
const number: Field = { type: 'number' }
const count = (minimum: number, maximum = Number.MAX_SAFE_INTEGER): Field => ({ type: 'integer', minimum, maximum })
const list = (items: Field, minItems = 0): Field => ({ type: 'array', items, minItems })
const tuple = (size: number, items = number): Field => ({ ...list(items, size), maxItems: size })
const domain = (title: string): Field => ({ type: 'object', title })
const shape = (required: Fields, optional: Fields = {}): Field => ({
  type: 'object', properties: { ...required, ...optional }, required: Object.keys(required), additionalProperties: false,
})
const manifest = domain('PackageManifest')
const choices = (key: string, options: Record<string, Field>): Field => ({
  oneOf: Object.entries(options).map(([name, fields]) => ({
    ...fields, properties: { [key]: { const: name }, ...fields.properties }, required: [key, ...fields.required!],
  })),
})
const time: Field = { type: 'number', minimum: 0 }
const flag: Field = { type: 'boolean' }
const value: Field = { type: ['string', 'number', 'boolean'] }
const values: Field = { type: 'object', additionalProperties: value }
const controls = {
  moveBody: { partId: id, position: tuple(3), rotation: { ...tuple(4), type: ['array', 'null'] } },
  freezeBody: { partId: id, frozen: flag },
  forceTag: { name: id, value },
  setForces: { forces: values },
  writePlcVars: { values },
  controlMachinePlc: { name: id, action: { enum: MACHINE_PLC_ACTIONS } },
}
const scheduled = {
  ...controls,
  holdBody: { partId: id, held: flag },
  setHoldTarget: { partId: id, position: tuple(3), rotationY: number },
  setPilotBody: { position: { ...tuple(3), type: ['array', 'null'] } },
} satisfies Record<Exclude<TestAction['type'], 'cameraResult'>, Fields>
const picture = {
  reads: list(str), boxes: count(0, 65535),
  box: shape({ x: number, y: number, angle: number, length: number, width: number, height: number, label: str }),
}
function actions<T extends string>(fields: Record<T, Fields>, extra: Fields = {}) {
  return Object.fromEntries(Object.entries<Fields>(fields).map(([key, args]) => [key, shape({ ...extra, ...args })])) as Record<T, Field>
}
const operand: Field = { type: ['number', 'string', 'boolean', 'object'] }
const bounds = shape({}, { min: time, max: time })
const checkShape = shape({}, {
  tag: id, probe: domain('TestProbe'), at: time, from: time, until: time, within: time,
  always: flag, eventually: flag, lasts: bounds, every: bounds,
  equals: operand, notEquals: operand, min: operand, max: operand, near: operand, tolerance: { type: ['number', 'string'] },
})
const faultModes: Field = { enum: ['off', 'hold'] }
const events = {
  inputs: list(shape({ tag: id, at: time, value: operand })),
  uses: list(shape({ part: id, at: time }, { link: id })),
  actions: list(choices('type', {
    ...actions(scheduled, { at: time }),
    cameraResult: shape({ at: time, partId: id, taken: time }, picture),
  })),
  faults: list(choices('kind', {
    sensorStuck: shape({ at: time, part: id, value: flag }, { until: time, param: id }),
    actuatorDead: shape({ at: time, part: id }, { until: time, param: id }),
    commsLoss: shape({ at: time }, { until: time, part: id, statusTag: id, inputs: faultModes, outputs: faultModes }),
    jam: shape({ at: time, zone: shape({ min: tuple(3), max: tuple(3) }) }, { until: time }),
  })),
}
const spec = shape({ duration: number, checks: list(checkShape, 1) }, { name: str, scene: str, scanMs: number, ...events })
const plc = shape({ name: id, runsOn: { enum: ['app', 'plc'] }, protocol: { enum: PLC_PROTOCOLS }, connect: flag }, { watch: flag })
const placement = { position: tuple(3), rotation: number, params: domain('Equipment parameters') }
const edit = choices('op', {
  add: shape({ id, packageId: id }, { name: id, parent: id, ...placement }),
  update: shape({ id }, placement),
  remove: shape({ ids: list(id, 1) }),
  define: shape({ manifest, behavior: id }),
  program: shape({ source: str }, { scanMs: count(1, 1000), controller: { type: ['object', 'null'], title: 'Controller' } }),
  assignIo: shape({}, { csv: str, poll: tuple(2, count(0, 65535)) }),
  tests: shape({ tests: list(spec) }),
  settings: shape({}, { name: id, simHz: count(MIN_SIM_HZ, MAX_SIM_HZ), plcs: { ...list(plc), maxItems: MAX_SCENE_PLCS } }),
} satisfies Record<ProjectEdit['op'], Field>)
const input = choices('type', {
  ...actions(controls),
  usePart: shape({ partId: id }, { link: id }),
  dispense: shape({ partId: id, link: id }),
  setTags: shape({ tags: values }),
  setDrivenTags: shape({ tags: list(id) }),
  rebindProgram: shape({ wired: shape({ inputs: list(id), outputs: list(id) }) }, { controller: id }),
  applyProgram: shape({ source: id }, { warm: flag }),
  fieldInput: shape({ name: id, value }),
  cameraResult: shape({ partId: id, taken: time }, picture),
  setScanPeriod: shape({ periodSec: { type: 'number', minimum: Number.MIN_VALUE } }),
  reloadPackage: shape({ pkg: shape({ id, behavior: oipSource }) }),
} satisfies Record<CoreInput['type'], Field>)
const digest = count(-2147483648, 2147483647)
const plcDigest: Field = { type: ['number', 'null'] }
const linkedRecording = shape({
  backend: { const: 'linked' }, project: domain('ProjectJSON'),
  hz: count(MIN_SIM_HZ, MAX_SIM_HZ), end: count(0),
  inputs: list(shape({ step: count(0), input })),
  checks: list(shape({ step: count(1), world: digest, plc: plcDigest })),
  finalWorld: digest, finalPlc: plcDigest,
})
const session = { session: id }
const draft = { draft: id }
const run = { ...session, run: id }
const observations = { trace: list(id), cargo: list({ type: 'number', minimum: 0 }) }
const variant = shape({ name: id }, { params: domain('Parameters by part id'), ...events })

const operations = {
  capabilities: shape({}),
  open: shape({}, { project: { type: ['object', 'string'], title: 'ProjectJSON or serialized project' } }),
  compilePart: shape({ manifest, behavior: id }),
  close: shape(session),
  stats: shape(session),
  catalog: shape(session, { ...draft, packageId: id }),
  project: shape(session, draft),
  save: shape(session, { ...draft, format: { enum: ['json', 'oip'] } }),
  begin: shape(session, { revision: count(0) }),
  edit: shape({ ...session, ...draft, edits: list(edit, 1) }),
  validate: shape(session, { ...draft, backend: { const: 'linked' } }),
  commit: shape({ ...session, ...draft }),
  rollback: shape({ ...session, ...draft }),
  plan: shape(session, { ...draft, backend: { enum: ['general', 'linked'] } }),
  start: shape(session, { ...draft, plan: id }),
  step: shape({ ...run, steps: count(1) }, { tags: list(id) }),
  input: shape({ ...run, input }),
  inspect: shape({ ...session, runs: list(id, 1) }, { tags: list(id) }),
  frame: shape(run),
  motion: shape(run),
  checkpoint: shape(run),
  restore: shape(session, { checkpoint: id, run: id, step: count(0) }),
  recording: shape(run),
  replay: shape({ ...session, log: {
    ...domain('RunLog or LinkedRecording'), if: { required: ['backend'] }, then: linkedRecording,
  } }),
  release: shape({ ...session, handle: id }),
  test: shape(session, { ...draft, ...observations, specs: list(spec, 1) }),
  sweep: shape({ ...session, variants: list(variant, 1) }, {
    ...draft, ...observations, jobs: count(1, 8), test: spec, seconds: { type: 'number', minimum: 0 },
  }),
} satisfies Record<Operation, Field>

const schema = { $schema: 'http://json-schema.org/draft-07/schema#', ...choices('op', operations) }
export function capabilities(parallel: boolean) {
  return {
    version: 1, operations: Object.keys(operations), maxJobs: parallel ? 8 : 1,
    faults: ['sensorStuck', 'actuatorDead', 'commsLoss', 'jam'],
    binary: ['frame', 'motion', 'save'], backends: ['general', 'linked'], schema: structuredClone(schema),
  }
}

export class InvalidRequest extends Error {
  constructor(readonly path: string, message: string) { super(path + ': ' + message) }
}

// These shapes have only discriminated choices. Index them once so a
// thousand placements do not each try every kind of edit.
const branches = new WeakMap<Field, { key: string; byName: Map<string, Field> }>()
function check(field: Field, data: unknown, path: string): void {
  const fail = (message: string): never => { throw new InvalidRequest(path, message) }
  const record = data as Record<string, unknown>
  if (field.oneOf) {
    let index = branches.get(field)
    if (!index) {
      const key = field.oneOf[0]!.required![0]!
      index = { key, byName: new Map(field.oneOf.map(f => [f.properties![key]!.const!, f])) }
      branches.set(field, index)
    }
    const next = index.byName.get(record?.[index.key] as string)
    if (!next) throw new InvalidRequest(path + '.' + index.key, 'Unknown or missing operation')
    return check(next, data, path)
  }
  if (field.enum && !field.enum.includes(data as string)) fail('Expected one of ' + field.enum.join(', '))
  if (field.const !== undefined && field.const !== data) fail('Expected ' + field.const)
  if (field.type) {
    const actual = data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data
    const valid = field.type === 'integer' ? Number.isSafeInteger(data) :
      Array.isArray(field.type) ? field.type.includes(actual) : field.type === actual
    if (!valid) fail('Expected ' + field.type)
  }
  if (typeof data === 'number' && (!Number.isFinite(data) || data < (field.minimum ?? -Infinity) ||
    data > (field.maximum ?? Infinity))) fail('Number outside allowed range')
  if (typeof data === 'string') {
    if (field.minLength && !data.trim()) fail('Expected a nonempty string')
    if (field === oipSource && !isOipScript(data)) fail('Expected OIP Script source')
  }
  if (Array.isArray(data) && field.items) {
    if (data.length < (field.minItems ?? 0) || data.length > (field.maxItems ?? Infinity)) fail('Invalid list length')
    for (let i = 0; i < data.length; i++) check(field.items, data[i], path + '[' + i + ']')
  }
  for (const key of field.required ?? []) if (!Object.hasOwn(record, key)) throw new InvalidRequest(path + '.' + key, 'Required')
  if (field.then && field.if?.required.every(key => key in record)) check(field.then, data, path)
  if (field.properties || field.additionalProperties) {
    for (const key of Object.keys(record)) {
      const child = field.properties && Object.hasOwn(field.properties, key) ? field.properties[key] : field.additionalProperties
      if (!child) throw new InvalidRequest(path + '.' + key, 'Unexpected field')
      if (record[key] === undefined && field.properties && !field.required?.includes(key)) continue
      check(child, record[key], path + '.' + key)
    }
  }
}

export function assertRequest(data: unknown): asserts data is CoreRequest {
  check(schema, data, '$')
}
