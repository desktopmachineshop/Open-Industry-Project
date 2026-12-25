import { AuthorError, ProjectSession } from '../core/api/author'
import { compileScript, prepareScriptCompiler } from '../core/parts/oipBackend'
import { isOipScript } from '../core/parts/oipSource'
import { getPackage, listPackages, withProjectPackages } from '../core/parts/partRegistry'
import { NO_SANDBOX, partSandboxActive } from '../core/parts/partSandbox'
import { compilePartScript } from '../core/parts/partScript'
import { projectToOipBytes } from '../core/project/projectArchive'
import type { ProjectJSON } from '../core/project/project'
import type { ProjectFolderFile } from '../core/project/projectFolder'
import { prepareProgramCompiler, programCompilerReady } from '../plc/controllerCompiler'
import { programFiles } from '../plc/programFiles'
import { deferredPhysics, PlanCache } from './apiPlans'
import { replayRuntime, RuntimePlan, type RuntimeInstance } from './apiRuntime'
import { assertRequest, capabilities, InvalidRequest, type CoreArguments, type CoreRequest, type LinkedRecording, type Operation } from './apiSchema'
import { runTests } from './apiTests'
import { authorServices } from './author'
import { declinedEdit, projectEdit } from './projectRuntime'
import { runExperiments, type ParallelExperiments } from './experiments'
import { canLinkScene } from './physicsSignature'
import { readProjectData } from './projectData'
import { validatePart } from './validatePart'
import type { WebProjectInstance } from './webProjectInstances'

export type { CoreArguments, CoreInput, CoreRequest, LinkedRecording, Operation } from './apiSchema'
export type { RuntimeInput, RuntimeState } from './apiRuntime'
export type { ProjectEdit } from '../core/api/author'
export type { ParallelExperiments, ExperimentResult, Variant } from './experiments'

interface LinkedRun extends Omit<WebProjectInstance, 'recording' | 'checkpoint' | 'restore'> {
  recording(): LinkedRecording
  restore(step: number): LinkedRun
  checkpoint(): { step: number; method: 'copy' | 'replay'; restore(): LinkedRun; dispose(): void }
}

type Instance = RuntimeInstance | LinkedRun
type Plan = { backend: 'linked' | 'general'; start(): Instance }

class HandleError extends Error {
  constructor(readonly handle: string) { super('Unknown or released handle "' + handle + '"') }
}

function find<T>(values: Map<string, T>, handle: string): T {
  const value = values.get(handle)
  if (value === undefined) throw new HandleError(handle)
  return value
}

// Only explain a rejection. Rust decides compatibility using the complete storage layout.
function changedDeclaration(before: string | undefined, after: string): string {
  if (!before || !isOipScript(before) || !isOipScript(after)) return ''
  const fields = ['paramOrder', 'params', 'components', 'geometry.links', 'drawing', 'draw', 'unit', 'controller',
    'program.name', 'program.inputs', 'program.outputs', 'program.fields', 'program.modes']
  const read = (source: string) => JSON.parse(compileScript(source)) as Record<string, unknown>
  const a = read(before), b = read(after)
  const child = (value: unknown, key: string) => (value as Record<string, unknown> | undefined)?.[key]
  for (const field of fields) {
    const path = field.split('.')
    let left = path.reduce<unknown>(child, a)
    let right = path.reduce<unknown>(child, b)
    if (JSON.stringify(left) === JSON.stringify(right)) continue
    let name = field
    while (left && right && typeof left === 'object' && typeof right === 'object') {
      const key = [...new Set([...Object.keys(left), ...Object.keys(right)])]
        .find(k => JSON.stringify(child(left, k)) !== JSON.stringify(child(right, k)))
      if (key === undefined) break
      name += Array.isArray(left) ? '[' + key + ']' : '.' + key
      left = child(left, key)
      right = child(right, key)
    }
    return ' The first changed declaration is ' + name + '.'
  }
  return ' Check the stored state layout and binding types.'
}

// A restored branch keeps its own revision, even after a commit or rollback.
function linkedRun(project: ProjectJSON, run: WebProjectInstance): LinkedRun {
  return {
    ...run,
    input(input) {
      if (input.type === 'applyProgram') {
        const source = projectEdit(project, input.source)
        try { return run.input({ ...input, source }) }
        catch (error) {
          // A scan that failed while the edit settled it ends the run. That error is the one to report.
          try { run.inspect() } catch { throw error }
          throw declinedEdit(source)
        }
      }
      if (input.type !== 'reloadPackage') return run.input(input)
      try { run.input(input) }
      catch (cause) {
        // Use the pinned project even if the session has since committed another revision.
        const { id, behavior } = input.pkg
        if (!project.scene.parts.some(p => p.type === 'part' && p.packageId === id))
          throw new InvalidRequest('$.input.pkg.id', `No placement of package "${id}" in this run`)
        // The linked compiler returns text. Request structured locations only on failure.
        const { error, code, line, column } = compilePartScript(behavior)
        const reason = cause instanceof Error ? cause.message : String(cause)
        if (error) throw new AuthorError('invalid_edit', reason, undefined,
          [{ kind: 'package', packageId: id, message: error, code, line, column }])
        const before = project.packages?.find(p => p.id === id)?.behavior
        const detail = changedDeclaration(before, behavior)
        throw Error(`Cannot reload package "${id}". ${reason}.${detail} Only compatible OIP Script logic can change in a running plan.`, { cause })
      }
    },
    recording: () => ({ backend: 'linked', project: structuredClone(project), ...run.recording() }),
    restore: step => linkedRun(project, run.restore(step)),
    checkpoint() {
      const point = run.checkpoint()
      return { ...point, restore: () => linkedRun(project, point.restore()) }
    },
  }
}

class Session {
  readonly document: ProjectSession
  readonly runs = new Map<string, Instance>()
  readonly plans = new Map<string, Plan>()
  readonly checkpoints = new Map<string, ReturnType<Instance['checkpoint']>>()
  private next = 1

  constructor(readonly cache: PlanCache, project: unknown) {
    this.document = new ProjectSession(project, authorServices(this.cache.kept))
  }

  async plan(draft?: string, backend?: Plan['backend']): Promise<Plan> {
    const project = this.document.checked(draft)
    if (backend === 'linked' || (!backend && withProjectPackages(project, () => canLinkScene(project.scene)))) {
      try {
        const linked = await this.cache.linked(project)
        return { backend: 'linked', start: () => linkedRun(project, linked.instance({ recordInputs: true })) }
      } catch (error) {
        if (backend || !(error instanceof (await import('./webProject')).ProjectRejected)) throw error
      }
    }
    const general = new RuntimePlan(project, await this.cache.factory(project), this.cache.kept)
    return { backend: 'general', start: () => general.start() }
  }

  async pin({ draft, backend }: CoreArguments['plan']) {
    const factory = await this.plan(draft, backend)
    const plan = 'p' + this.next++
    this.plans.set(plan, factory)
    return { plan, backend: factory.backend, parts: this.document.read(draft).scene.parts.length }
  }

  async replay(log: CoreArguments['replay']['log']) {
    if (!('backend' in log)) return this.add(await replayRuntime(log))
    const { backend: _backend, project, ...history } = structuredClone(log)
    const document = new ProjectSession(project, authorServices(this.cache.kept))
    if (document.repairs.length) throw Error('Recorded project requires repairs')
    const checked = document.checked()
    const linked = await this.cache.linked(checked)
    return this.add(linkedRun(checked, linked.replay(history)))
  }

  add(instance: Instance) {
    const run = 'r' + this.next++
    this.runs.set(run, instance)
    return { run }
  }

  checkpoint(run: string) {
    const point = find(this.runs, run).checkpoint()
    const checkpoint = 'c' + this.next++
    this.checkpoints.set(checkpoint, point)
    return { checkpoint, step: point.step, method: point.method, ...('fallback' in point && { fallback: point.fallback }) }
  }

  release(handle: string) {
    if (this.plans.delete(handle)) return
    const resource = this.runs.get(handle) ?? find(this.checkpoints, handle)
    this.runs.delete(handle)
    this.checkpoints.delete(handle)
    resource.dispose()
  }

  dispose() {
    for (const run of this.runs.values()) run.dispose()
    for (const checkpoint of this.checkpoints.values()) checkpoint.dispose()
    this.runs.clear()
    this.checkpoints.clear()
    this.plans.clear()
    this.cache.kept.clear()
  }
}

function handlers(parallel?: ParallelExperiments) {
  const physics = deferredPhysics()
  const sessions = new Map<string, Session>()
  const session = (id: string) => find(sessions, id)
  const instance = (args: CoreArguments['frame']) => find(session(args.session).runs, args.run)
  const read = (args: CoreArguments['project']) => session(args.session).document.read(args.draft)
  let next = 1

  function open({ project }: CoreArguments['open']) {
    if (typeof project === 'string') {
      try { project = JSON.parse(project) }
      catch { throw new AuthorError('invalid_project', 'Invalid project JSON') }
    }
    const state = new Session(new PlanCache(physics), project)
    const id = 's' + next++
    sessions.set(id, state)
    const { document } = state
    return { session: id, revision: document.revision, name: document.read().name, repairs: document.repairs }
  }

  const operations = {
    capabilities: () => capabilities(!!parallel),
    open,
    compilePart: ({ manifest, behavior }) => withProjectPackages({}, () => validatePart(manifest, behavior)),
    async close(args) {
      const state = session(args.session)
      sessions.delete(args.session)
      state.dispose()
      await parallel?.release?.(args.session)
      return { closed: args.session }
    },
    stats(args) {
      const s = session(args.session)
      return { revision: s.document.revision, runs: s.runs.size, checkpoints: s.checkpoints.size,
        plans: s.plans.size, ...s.cache.stats() }
    },
    catalog(args) {
      return withProjectPackages(read(args), () => {
        if (!args.packageId) return { packages: listPackages().map(({ id, name, category }) => ({ id, name, category })) }
        const pkg = getPackage(args.packageId)
        if (!pkg) throw new HandleError(args.packageId)
        const { id, name, category, description, params } = pkg
        return { packages: [{ id, name, category, description, params: structuredClone(params) }] }
      })
    },
    project: args => read(args),
    save: args => args.format === 'oip'
      ? projectToOipBytes(read(args), { splitProgram: programFiles })
      : session(args.session).document.save(args.draft),
    begin: args => ({ draft: session(args.session).document.begin(args.revision) }),
    edit: args => ({ io: session(args.session).document.edit(args.draft, args.edits) }),
    async validate(args) {
      const s = session(args.session)
      const diagnostics = [...s.document.diagnostics(args.draft)]
      if (!diagnostics.length && args.backend === 'linked') {
        try {
          await s.plan(args.draft, 'linked')
        } catch (cause) {
          if (!(cause instanceof (await import('./webProject')).ProjectRejected)) throw cause
          diagnostics.push({ kind: 'binding', code: 'linked_binding', message: cause.message })
        }
      }
      return { valid: !diagnostics.length, diagnostics, errors: diagnostics.map(d => d.message) }
    },
    commit: args => ({ revision: session(args.session).document.commit(args.draft) }),
    rollback(args) {
      session(args.session).document.rollback(args.draft)
      return { discarded: args.draft }
    },
    plan: args => session(args.session).pin(args),
    async start(args) {
      const s = session(args.session)
      if (args.plan && args.draft) throw new InvalidRequest('$.plan', 'Choose a plan or draft')
      const factory = args.plan ? find(s.plans, args.plan) : await s.plan(args.draft)
      return { ...s.add(factory.start()), backend: factory.backend }
    },
    step(args) {
      const run = instance(args)
      run.step(args.steps)
      return run.inspect(args.tags)
    },
    input(args) {
      const run = instance(args)
      const { input } = args
      if (!('metrics' in run)) {
        if (input.type === 'fieldInput' || input.type === 'reloadPackage' || input.type === 'cameraResult')
          throw new InvalidRequest('$.input', input.type + ' requires a linked plan')
        run.input(input)
      } else if (input.type === 'usePart' && 'link' in input && input.link !== undefined)
        throw new InvalidRequest('$.input', 'This device action requires a general plan')
      else run.input(input)
      return { run: args.run }
    },
    inspect: args => args.runs.map(run => ({ run, ...instance({ session: args.session, run }).inspect(args.tags) })),
    frame: args => instance(args).frame(),
    motion: args => instance(args).motion(),
    checkpoint: args => session(args.session).checkpoint(args.run),
    restore(args) {
      const s = session(args.session)
      const { checkpoint, run, step } = args
      if (checkpoint !== undefined) {
        if (run !== undefined || step !== undefined)
          throw new InvalidRequest('$.checkpoint', 'Pass a checkpoint, or a run and a step')
        return s.add(find(s.checkpoints, checkpoint).restore())
      }
      if (run === undefined) throw new InvalidRequest('$.run', 'Pass a checkpoint, or a run and a step')
      if (step === undefined) throw new InvalidRequest('$.step', 'Expected the step to go back to')
      const from = find(s.runs, run)
      if (!('restore' in from))
        throw new InvalidRequest('$.step', 'Going back to a step requires a linked plan. Save a checkpoint on this run instead')
      return s.add(from.restore(step))
    },
    recording: args => instance(args).recording(),
    replay: args => session(args.session).replay(args.log),
    release(args) {
      session(args.session).release(args.handle)
      return { released: args.handle }
    },
    test(args) {
      const s = session(args.session)
      return runTests(s.document.checked(args.draft), s.cache, args)
    },
    sweep: async args => {
      const { variants, jobs = 1, test, seconds, trace, cargo } = args
      const s = session(args.session)
      const results = await runExperiments({ project: s.document.checked(args.draft), variants, jobs, test, seconds, trace, cargo },
        s.cache, parallel && (batch => parallel.run(batch, args.session)))
      return { passed: results.every(row => row.ok), results }
    },
  } satisfies { [K in Operation]: (args: CoreArguments[K]) => unknown }

  return {
    operations,
    trim: (id: string) => sessions.get(id)?.cache.trim(),
    async dispose() {
      await Promise.all([...sessions.keys()].map(session => operations.close({ session })))
    },
  }
}

type Operations = ReturnType<typeof handlers>['operations']
export type CoreResult<K extends Operation> = Awaited<ReturnType<Operations[K]>>
export interface CoreError {
  code: 'invalid_request' | 'unknown_handle' | 'execution_failed' | 'disposed' | AuthorError['code']
  message: string
  index?: number
  path?: string
  handle?: string
  diagnostics?: AuthorError['diagnostics']
}
export type CoreReply<K extends Operation = Operation> = { elapsedMs: number } & (
  | { ok: true; value: CoreResult<K> }
  | { ok: false; error: CoreError }
)

function diagnostic(error: unknown): CoreError {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof AuthorError) return { code: error.code, index: error.index, message, diagnostics: error.diagnostics }
  if (error instanceof InvalidRequest) return { code: 'invalid_request', path: error.path, message }
  if (error instanceof HandleError) return { code: 'unknown_handle', handle: error.handle, message }
  return { code: 'execution_failed', message }
}

export interface CoreApi {
  request<Q extends CoreRequest>(request: Q): Promise<CoreReply<Q['op']>>
  dispatch(request: unknown): Promise<CoreReply>
  openFiles(files: readonly ProjectFolderFile[] | Uint8Array): Promise<CoreReply<'open'>>
  dispose(): Promise<void>
}

/** One engine host per realm. Requests on a host execute in arrival order.
 * The host supplies file bytes and optional isolated experiment workers. */
export async function createCore(options: { parallel?: ParallelExperiments } = {}): Promise<CoreApi> {
  if (!partSandboxActive()) throw Error(NO_SANDBOX)
  await Promise.all([prepareScriptCompiler(), programCompilerReady() ? undefined : prepareProgramCompiler()])
  const host = handlers(options.parallel)
  let disposed = false
  let pending = Promise.resolve()
  function enqueue<K extends Operation>(run: () => CoreResult<K> | Promise<CoreResult<K>>): Promise<CoreReply<K>> {
    if (disposed) return Promise.resolve({ ok: false, error: { code: 'disposed', message: 'Core disposed' }, elapsedMs: 0 })
    const execute = async (): Promise<CoreReply<K>> => {
      const start = performance.now()
      try {
        const value = await run()
        return { ok: true, value, elapsedMs: performance.now() - start }
      } catch (error) {
        return { ok: false, error: diagnostic(error), elapsedMs: performance.now() - start }
      }
    }
    const reply = pending.then(execute)
    pending = reply.then(() => {})
    return reply
  }

  function dispatch(data: unknown) {
    return enqueue<Operation>(async () => {
      assertRequest(data)
      // The discriminator and argument were validated together above.
      const operation = host.operations[data.op] as (args: CoreRequest) => CoreResult<Operation> | Promise<CoreResult<Operation>>
      try { return await operation(data) }
      finally { if ('session' in data) host.trim(data.session) }
    })
  }

  return {
    request: dispatch as CoreApi['request'],
    dispatch,
    openFiles: files => enqueue<'open'>(async () => {
      const loaded = await readProjectData(files)
      if (!loaded.ok) throw new AuthorError('invalid_project', loaded.errors.join('\n'))
      if (loaded.splitOff?.length) throw new AuthorError('invalid_project', 'Split this multi-scene project before opening')
      const opened = host.operations.open({ project: loaded.project })
      return { ...opened, repairs: [...loaded.repairs ?? [], ...opened.repairs] }
    }),
    async dispose() {
      disposed = true
      await pending
      await host.dispose()
    },
  }
}
