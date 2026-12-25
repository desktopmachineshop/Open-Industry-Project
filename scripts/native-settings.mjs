// Change each setting of every shipped part in turn. The desktop engine must
// run the part without the compatibility worker and end up where the script
// host does. native-catalog.mjs covers the parts at their default settings.
//
//   node scripts/native-settings.mjs [--debug] [--exe <oip-headless>] [--part <id>] [--shard 1/3]
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { bakeFolder } from './lib/projectLibrary.mjs'
import { openWorker } from '../apps/native/headless/worker-client.mjs'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

// The engine refuses these at first and accepts the plan the sandbox builds
// for them. Remove a row once the engine compiles the setting itself. A row can
// name one choice of a setting.
const GUARD_CUTS = ['guardHoles', 'guardMitres', 'railCuts']
const REBUILT = {
  'oip.belt-conveyor': [...GUARD_CUTS, 'guardExtents', 'legRests', 'shapePreset'],
  'oip.curved-conveyor': ['guardHoles'],
  'oip.curved-roller-conveyor': ['guardHoles'],
  'oip.spur-conveyor': GUARD_CUTS,
  'oip.spur-roller-conveyor': GUARD_CUTS,
  'oip.gantry': ['frameLength', 'frameWidth', 'frameHeight', 'mode="position"', 'speed', 'accel', 'vacuumOn', 'waypoints'],
  'oip.stretch-wrapper': ['standHeight', 'frameColor', 'armColor', 'showBeam'],
  'oip.vision-camera': ['mountHeight', 'reach', 'tiltDeg', 'fovDeg', 'resX', 'resY', 'fps', 'depth', 'surfaceHeight',
    'pixelFormat', 'exposureUs', 'gainDb', 'blackLevel', 'gamma', 'reverseX', 'reverseY', 'trigger'],
}
const STEPS = 60
const WORKERS = 4

const option = name => {
  const i = process.argv.indexOf(name)
  return i < 0 ? undefined : process.argv[i + 1]
}
const profile = process.argv.includes('--debug') ? 'debug' : 'release'
const exe = resolve(option('--exe') ?? join('apps/native/target', profile, process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless'))
if (!existsSync(exe)) throw Error('Build the Rust host with npm run native:headless:build first')
const only = option('--part')
const [shard, shards] = (option('--shard') ?? '1/1').split('/').map(Number)

const vite = await createServer()
const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
try {
  await lockDownForParts(vite)
  const { packages } = await declareBuiltIns(vite)
  const { clearPackages, getPackage, registerPackage } = await load('core/parts/partRegistry')
  const { definitionsUsedBy } = await load('core/parts/partPackage')
  const { packageParamSpecs } = await load('core/packageParams')
  const { hiddenParamArgs, paramArgValue } = await load('core/parts/partParamArgs')
  const { SCENE_VERSION } = await load('core/types/index')
  const { nativeScene } = await load('sim/nativeScene')
  const { prepareNativeWorld } = await load('sim/nativeWorldPlan')
  const { SimWorld } = await load('sim/world')
  const contacts = await (await load('sim/contactModule')).default()

  const parts = [...packages]
  for (const root of ['examples/oip-script', 'src/sim/fixtures/containers']) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const { pkg, error } = await bakeFolder(vite, resolve(root, entry.name))
      if (!pkg) throw Error(entry.name + ': ' + error)
      registerPackage(pkg, true)
      parts.push(pkg)
    }
  }
  const products = parts.filter(p => p.geometry?.kind === 'cargo' || p.cargo).map(p => p.id)

  /** One legal value away from the default, or every other choice where there is a list. */
  function changes(spec) {
    const { kind, default: initial } = spec
    const first = values => {
      for (const value of values) {
        try { return [paramArgValue(spec, value)] } catch { /* Out of range. Try the next one. */ }
      }
      return []
    }
    switch (kind) {
      case 'enum': return spec.options.map(o => o.value).filter(v => v !== initial)
      case 'boolean': return [!initial]
      case 'number': {
        const step = spec.step || 0.1
        const fit = n => +(Math.round(n / step) * step).toFixed(6)
        return first([fit(initial * 1.25), fit(initial + step), fit(initial - step), spec.max, spec.min]
          .filter(v => typeof v === 'number' && v !== initial))
      }
      case 'color': return first([spec.list ? '#3498db,#e74c3c' : '#3498db'])
      case 'tagRef': return first(['SettingTag'])
      case 'text': return spec.product ? products.filter(id => id !== initial) : first(['Setting'])
      case 'numberList': {
        const rows = initial.length ? initial : [Array(spec.arity).fill(0)]
        return first([0.1, 1, -0.1].map(add => rows.map((row, i) => i ? row : row.map((n, j) => j ? n : +(n + add).toFixed(6)))))
      }
      default: return []
    }
  }

  const cases = []
  const part = (id, packageId, extra) =>
    ({ id, type: 'part', packageId, params: {}, position: [0, 0.8, 0], rotationY: 0, ...extra })
  const add = (name, rebuilt, ...scene) => {
    if (only && scene[0].packageId !== only) return
    // The test spawner below borrows its settings from the box spawner, so its `item` is not known to name a product.
    const packages = definitionsUsedBy(scene, getPackage, scene.flatMap(p => p.params.item ?? []))
    cases.push({ name, rebuilt, scene: { version: SCENE_VERSION, parts: scene, packages } })
  }
  // The engine cannot compile a tilted belt, so it takes the whole scene from the rebuilt plan.
  const tilted = part('tilted', 'oip.belt-conveyor', { position: [30, 1, 30], rotationX: 0.1 })
  for (const pkg of parts) {
    const unit = part('unit', pkg.id)
    add(pkg.id, false, unit)
    add(pkg.id + ' turned', false, { ...unit, rotationY: 0.3 })
    for (const spec of packageParamSpecs(pkg)) {
      for (const value of changes(spec)) {
        const params = { [spec.key]: value }
        const setting = spec.key + '=' + JSON.stringify(value)
        const name = pkg.id + ' ' + setting.slice(0, 60)
        add(name, !!REBUILT[pkg.id]?.some(row => row === spec.key || row === setting), { ...unit, params })
        if (packages.includes(pkg) && !hiddenParamArgs(unit, params).length)
          add(name + ' beside a tilted belt', true, { ...unit, params }, tilted)
      }
    }
  }
  const soft = '{"cargoModel":"softParcel"}'
  const bag = { product: 'oip.polybag', productSettings: '{"fill":0.4,"height":0.1}' }
  for (const [name, params] of Object.entries({
    'soft parcels': { productSettings: soft },
    'soft parcels in random sizes': { productSettings: soft, randomSize: true },
    'polybags': bag,
    'an area of tumbled polybags': { ...bag, orientation: 'any', releaseFrom: 'area', areaLength: 2, areaWidth: 2, perRelease: 9 },
    'labelled boxes': { mixAttribute: 'lot,ok', mixValues: '003|true,004|false', boxColors: '#ff0000,#00ff00', randomColors: true },
    'numbered boxes': { uniqueId: true, idPrefix: 'S-', idStart: 98, idDigits: 2, perRelease: 3, mixAttribute: 'code,lot', mixValues: '1|A,2|B' },
    'numbered boxes with codes': { uniqueId: true, productSettings: '{"codeType":"qr","codeFace":"front"}' },
    'boxes with codes from a list': { mixAttribute: 'code', mixValues: '003,004', productSettings: '{"codeType":"code128"}', randomSize: true },
    'an area of numbered boxes': { uniqueId: true, productSettings: '{"codeType":"gs1128"}', releaseFrom: 'area', areaLength: 1.5, areaWidth: 1.5, perRelease: 9, arrangement: 'scattered', orientation: 'any' },
    'numbered pallets': { product: 'oip.pallet', uniqueId: true },
    'turned pallets': { product: 'oip.pallet', turn: 20, turnSpread: 10, fixedRate: false },
    'tumbled boxes': { orientation: 'any', randomSize: true, fixedRate: false },
    'tumbled pallets': { product: 'oip.pallet', orientation: 'any' },
    'tumbled soft parcels': { productSettings: soft, orientation: 'any' },
    'a layer of boxes': { releaseFrom: 'area', areaLength: 3.5, areaWidth: 2.5, perRelease: 25 },
    'a full release point': { perRelease: 6 },
    'a scattered, tumbled pile': { releaseFrom: 'area', areaLength: 1.5, areaWidth: 1.5, perRelease: 30, arrangement: 'scattered', orientation: 'any', randomSize: true },
    'a row of pallets with random turns': { product: 'oip.pallet', releaseFrom: 'area', areaLength: 4, areaWidth: 0, perRelease: 3, turnSpread: 180, fixedRate: false },
    'an area of soft parcels': { productSettings: soft, releaseFrom: 'area', areaLength: 2, areaWidth: 2, perRelease: 9 },
  })) {
    const feed = part('unit', 'oip.box-spawner', { position: [0, 1.6, 0], params: { ...params, boxesPerMinute: 120 } })
    add('box spawner with ' + name, false, feed)
    add('box spawner with ' + name + ' beside a tilted belt', true, feed, tilted)
  }
  // The scanner reads what the boxes show, so its count and its tags end up in the state.
  const code = (id, x, params) => part(id, 'oip.box', { position: [x, 1.2, 0], params: { length: 0.4, codeType: 'qr', codeText: id, ...params } })
  const deck = part('deck', 'oip.belt-conveyor', { position: [-2, 1, 0], params: { segments: [[5, 0]] } })
  for (const [name, params] of [['any code', {}], ['codes that face it', { checkFacing: true }]]) {
    const scanner = part('unit', 'oip.barcode-scanner', { position: [0, 0, 0], params: { surfaceHeight: 1, codeTag: 'Code', countTag: 'Count', readTag: 'Read', noReadTag: 'Missed', ...params } })
    const line = [scanner, deck, code('30', -0.5, {}), code('40', -1.1, { codeFace: 'front' })]
    add('barcode scanner that reads ' + name, false, ...line)
    add('barcode scanner that reads ' + name + ' beside a tilted belt', true, ...line, tilted)
    // No code is chosen, so each box shows its number by itself.
    const feed = part('feed', 'oip.box-spawner', { position: [-0.5, 1.6, 0], params: { length: 0.4, uniqueId: true, idPrefix: '', boxesPerMinute: 60 } })
    add('barcode scanner that reads ' + name + ' from serial numbers', false, scanner, deck, feed)
  }
  // A script's own spawner releases through the same queue.
  registerPackage({ ...getPackage('oip.box-spawner'), id: 'test.dump', origin: undefined, behavior: `oip Dump {
    param item: string = "oip.box" { product: true };
    param every: number = 0.4;
    param items: number = 1;
    param long: number = 0;
    param wide: number = 0;
    param tumble: bool = false;
    output made: int = "Made";
    component spawner { productParam: "item", intervalParam: "every", offset: [0.2, 0.5, 0.1], countTagParam: "made",
      perReleaseParam: "items", areaLengthParam: "long", areaWidthParam: "wide", tumbleParam: "tumble", OPTIONS };
  }` }, true)
  const { behavior } = getPackage('test.dump')
  for (const [name, options, params] of [
    ['a layer', 'offsetTo: "underside"', { items: 12, long: 2.4, wide: 1.8 }],
    ['a loose pile', 'arrangement: "scattered", offsetTo: "underside"', { items: 20, long: 1.5, wide: 1.5, tumble: true }],
    ['tumbled boxes about their centres', 'offsetTo: "center"', { tumble: true, items: 2 }],
    ['tumbled pallets', 'offsetTo: "underside"', { item: 'oip.pallet', tumble: true }],
  ]) {
    registerPackage({ ...getPackage('test.dump'), behavior: behavior.replace('OPTIONS', options) }, true)
    add('script spawner with ' + name, false, part('unit', 'test.dump', { position: [0, 1.6, 0], rotationY: 0.3, params }))
  }

  // Binding a plan replaces the page's part registry, so one case uses it at a time.
  let turn = Promise.resolve()
  const alone = work => {
    const result = turn.then(work)
    turn = result.catch(() => {})
    return result
  }

  function reference(scene) {
    // Only the scene's own definitions. One that is missing then fails every time, whichever case ran before.
    clearPackages()
    for (const pkg of scene.packages) registerPackage(pkg, true)
    const world = new SimWorld(contacts, scene, { hz: 60 })
    try {
      for (let i = 0; i < STEPS; i++) world.step()
      return world.stateHash()
    } finally { world.dispose() }
  }

  async function run({ name, rebuilt, scene }) {
    const commands = [{ type: 'setPaused', paused: true }]
    const worker = openWorker(exe)
    try {
      worker.send({ type: 'compile', scene: nativeScene(scene, true), hz: 60, commands, recordInputs: true })
      const refusal = await worker.receive('ready').then(m => { worker.guided = m.guided }, e => e.message.split('\n')[0])
      if (refusal) {
        const plan = await alone(() => prepareNativeWorld({ type: 'start', scene, hz: 60 }, commands))
        if (!plan) return 'needs the compatibility worker: ' + refusal
        worker.send({ type: 'init', plan, commands, recordInputs: true })
        const reason = await worker.receive('ready').then(m => { worker.guided = m.guided }, e => e.message.split('\n')[0])
        if (reason) return 'needs the compatibility worker: ' + refusal + ', then ' + reason
        if (!rebuilt) return 'now needs a rebuilt plan: ' + refusal
      } else if (rebuilt) return 'no longer needs a rebuilt plan. Remove it from REBUILT'
      worker.send({ type: 'step', steps: STEPS, seq: 1 })
      await worker.receive('stepped')
      // The lane solver has its own state. native-catalog.mjs checks it.
      if (worker.guided) return
      worker.send({ type: 'readRun', seq: 2 })
      const { log } = await worker.receive('runLog')
      const expected = await alone(() => reference(scene))
      const actual = log.checks.find(c => c.step === STEPS)?.world
      if (actual !== expected) return 'ends in a different state from the script host after ' + STEPS + ' steps'
    } catch (error) {
      return error.message
    } finally { worker.close() }
  }

  if (shards > 1) cases.splice(0, cases.length, ...cases.filter((_, i) => i % shards === shard - 1))
  const failures = []
  let next = 0
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < cases.length) {
      const one = cases[next++]
      const problem = await run(one)
      if (problem) failures.push(one.name + ': ' + problem)
    }
  }))
  for (const line of failures.sort()) console.error('FAIL', line)
  console.log(cases.length - failures.length, 'of', cases.length, 'settings run on the desktop engine')
  if (!cases.length || failures.length) process.exitCode = 1
} finally { await vite.close() }
