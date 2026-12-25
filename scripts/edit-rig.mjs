// Change a part definition's rig by link and joint name, its materials by id, and its params' defaults, headless:
//
//   npm run edit-rig -- <part-folder...> [--links <json | @file>] [--joints <json | @file>] [--materials <json | @file>]
//                       [--defaults k=v,... | --defaults-file <file>] [--fit-bounds] [--dry-run]
//
// Each edit names a link or joint: a field given replaces that field (a `shape` or `offset` is replaced whole), null
// drops it, and a name the rig lacks adds a new one (src/core/parts/rigMerge.ts, the same merge as the agent tool
// save_part_definition's `links` and `joints`). So a model's collider is resized without sending its dozens of links
// back:
//
//   npm run edit-rig -- parts/wrapper --links '[{"name":"COL_Body_64","shape":{"kind":"box","size":[6.01,0.27,0.14]},"offset":[0,-0.13,0.52]}]'
//
// `--materials` merges into the manifest's materials by id. In JavaScript,
// `--defaults` edits the literal defaults in definePart's params (scripts/lib/paramDefaults.mjs).
// Edit OIP Script defaults and generated links directly in behavior.oips.
//
// The bounds follow the model: after an edit to the links, any side of `geometry.bounds` the model now passes (as
// check-part measures it at rest) is moved out to it, and the rest are kept, so a margin the author gave stays.
// `--fit-bounds` fits every side to the model, on its own or with an edit (core/parts/boundsFit.ts). A part with a
// conveyor bed takes its footprint from the bed, so only --fit-bounds touches its bounds.
//
// Several folders take the same edit (a project's copy and the copy a test project holds). Each folder's
// manifest.json is written only when check-part passes on the result; otherwise the folder is left as it was and
// check-part's problems are printed. The result's warnings are printed after a write, those the edit brought marked
// new. A folder whose part is written as one part.js is refused: its manifest.json is that file's build, so the rig
// changes in part.js. A change to a link a model made is replaced by the next `import-model --update`, which brings
// the model's links back as the model has them. A project keeps its own copy of a part, so an edit to the part's own
// folder reaches a project through `add-part <project> <folder>`, which this prints after a write.
//
// Exit 0 = written (or, with --dry-run, would be), 1 = check-part failed on a result or an edit did not apply,
// 2 = usage or IO.

import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { DefaultsError, setParamDefaults } from './lib/paramDefaults.mjs'
import { readParamsFile } from './lib/paramsFile.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'
import { jsonEndsEarly, jsonEndsEarlyMessage } from '../src/core/jsonArgs.ts'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = 'usage: npm run edit-rig -- <part-folder...> [--links <json | @file>] [--joints <json | @file>] [--materials <json | @file>] [--defaults k=v,... | --defaults-file <file>] [--fit-bounds] [--dry-run]'
const usage = (why) => {
  if (why) console.error(`✗ ${why}`)
  console.error(USAGE)
  console.error('For OIP Script, edit defaults and generated links directly in behavior.oips. Use --defaults only with behavior.js.')
  process.exit(2)
}

const argv = splitEqualsArgs()
const folders = []
const edits = {}
let dryRun = false
let fitBounds = false
let defaultsText
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--dry-run') dryRun = true
  else if (a === '--fit-bounds') fitBounds = true
  else if (a === '--defaults' || a === '--defaults-file') {
    const v = argv[++i]
    if (v === undefined) usage(`${a} wants ${a === '--defaults' ? 'k=v pairs' : 'a file'}`)
    if (defaultsText !== undefined) usage('give --defaults or --defaults-file once')
    try {
      defaultsText = a === '--defaults' ? v : readParamsFile(v)
    } catch (e) {
      usage(e.message)
    }
  } else if (a === '--links' || a === '--joints' || a === '--materials') {
    const v = argv[++i]
    if (v === undefined) usage(`${a} wants a JSON array, or @<file> holding one`)
    let text = v
    if (v.startsWith('@')) {
      try {
        text = readFileSync(v.slice(1), 'utf8')
      } catch (e) {
        usage(`${a}: cannot read ${v.slice(1)}: ${e.message}`)
      }
    }
    try {
      edits[a.slice(2)] = JSON.parse(text)
    } catch (e) {
      // the text a shell cut at a line break is the start of the JSON: say so, and the form that survives
      usage(!v.startsWith('@') && jsonEndsEarly(text) ? jsonEndsEarlyMessage(a, text, `${a} @<file>`) : `${a} is not JSON: ${e.message}`)
    }
  } else if (a.startsWith('--')) usage(`unknown flag ${a}`)
  else folders.push(resolve(a))
}
if (folders.length === 0) usage('give a part folder')
if (edits.links === undefined && edits.joints === undefined && edits.materials === undefined && defaultsText === undefined && !fitBounds) usage('give --links, --joints, --materials, --defaults or --fit-bounds')

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)
let exit = 0
try {
  const { mergeRigEdits, mergeMaterialEdits, RigMergeError } = await vite.ssrLoadModule('/src/core/parts/rigMerge.ts')
  const { boundsHolding } = await vite.ssrLoadModule('/src/core/parts/boundsFit.ts')
  const { parseParamArgs } = await vite.ssrLoadModule('/src/core/parts/partParamArgs.ts')
  let defaults
  try {
    defaults = defaultsText === undefined ? undefined : parseParamArgs(defaultsText, '--defaults-file <file>')
  } catch (e) {
    usage(`--defaults: ${e.message}`)
  }
  for (const folder of folders) {
    const manifestFile = join(folder, 'manifest.json')
    if (existsSync(join(folder, 'part.js'))) {
      console.error(`✗ ${folder}: the part is written as part.js, and manifest.json and behavior.js are its build. Make the change in part.js, then npm run build-parts -- ${folder}`)
      exit = Math.max(exit, 2)
      continue
    }
    let before
    try {
      before = readFileSync(manifestFile, 'utf8')
    } catch {
      console.error(`✗ ${folder}: no manifest.json`)
      exit = Math.max(exit, 2)
      continue
    }
    const manifest = JSON.parse(before)
    const behaviorFile = join(folder, 'behavior.js')
    let geometry = manifest.geometry
    let materials = manifest.materials
    let behavior
    const changes = []
    try {
      if (edits.links !== undefined || edits.joints !== undefined) {
        let scriptLinks
        const script = join(folder, 'behavior.oips')
        if (edits.links !== undefined && existsSync(script)) {
          const { compilePartScript } = await vite.ssrLoadModule('/src/core/parts/partScript.ts')
          const result = compilePartScript(readFileSync(script, 'utf8'))
          if (result.error) throw new RigMergeError(result.error)
          scriptLinks = result.geometry?.links.map(link => link.name)
        }
        geometry = mergeRigEdits(manifest.geometry ?? { kind: 'code' }, edits, scriptLinks)
      }
      if (edits.materials !== undefined) materials = mergeMaterialEdits(manifest.materials, edits.materials)
      if (defaults !== undefined) {
        if (existsSync(join(folder, 'behavior.oips'))) throw new RigMergeError('Edit the input, output or param defaults in behavior.oips directly')
        if (!existsSync(behaviorFile)) throw new RigMergeError('no behavior.js, so there are no params to set defaults on')
        const r = setParamDefaults(readFileSync(behaviorFile, 'utf8'), defaults)
        behavior = r.text
        for (const c of r.changes) if (c.from !== c.to) changes.push(`param ${c.key}.default: ${c.from ?? '(none)'} -> ${c.to}`)
      }
    } catch (e) {
      if (!(e instanceof RigMergeError) && !(e instanceof DefaultsError)) throw e
      console.error(`✗ ${folder}: ${e.message}`)
      exit = Math.max(exit, 1)
      continue
    }
    changes.unshift(...describe(manifest.geometry, geometry), ...describeMaterials(manifest.materials, materials))
    if (changes.length === 0 && !fitBounds) {
      console.log(`${folder}: nothing to change`)
      continue
    }
    // checked in a copy of the folder, so the folder itself changes only once the result passes. The folder as it is
    // and the result in one run, so the result's warnings can be told apart from those it had
    const trialRun = (manifestText) => {
      const trial = mkdtempSync(join(tmpdir(), 'oip-edit-rig-'))
      try {
        cpSync(folder, trial, { recursive: true })
        writeFileSync(join(trial, 'manifest.json'), manifestText)
        if (behavior !== undefined) writeFileSync(join(trial, 'behavior.js'), behavior)
        const check = spawnSync(process.execPath, [join(repo, 'scripts/check-part.mjs'), folder, trial, '--no-trial', '--existing-js', '--json'], { encoding: 'utf8' })
        try {
          const [was, now] = JSON.parse(check.stdout.slice(check.stdout.indexOf('[')))
          return { trial, was, now }
        } catch {
          return { trial, failed: (check.stdout + check.stderr).trim().replaceAll(trial, folder) }
        }
      } finally {
        rmSync(trial, { recursive: true, force: true })
      }
    }
    const manifestOf = () => JSON.stringify({ ...manifest, geometry, ...(materials ? { materials } : {}) }, null, 2) + '\n'
    let after = manifestOf()
    let run = trialRun(after)
    // the bounds follow the model: a link edit that takes the model past a side moves that side out to it (a margin
    // the author gave stays), and --fit-bounds fits every side. A conveyor bed's footprint is its bed, not its bounds
    const model = run.now?.ok ? run.now.summary?.measured?.model : undefined
    if (model && geometry?.kind === 'rig' && (fitBounds || (edits.links !== undefined && !manifest.conveyor?.bed))) {
      const bounds = boundsHolding(geometry.bounds, model, fitBounds)
      if (bounds) {
        changes.push(...describeBounds(geometry.bounds, bounds))
        geometry = { ...geometry, bounds }
        after = manifestOf()
        run = trialRun(after)
      }
    }
    if (changes.length === 0) {
      console.log(`${folder}: nothing to change${fitBounds ? ' (the bounds already hold the model)' : ''}`)
      continue
    }
    if (run.failed !== undefined) {
      console.error(`✗ ${folder}: check-part did not run:`)
      console.error(run.failed.replace(/^/gm, '    '))
      exit = Math.max(exit, 2)
      continue
    }
    const { trial, was, now } = run
    const own = (xs) => (xs ?? []).map((x) => (typeof x === 'string' ? x : x.message).replaceAll(trial, folder))
    if (!now.ok) {
      console.error(`✗ ${folder}: check-part fails on the result, so the folder is left as it was:`)
      for (const p of now.problems) console.error(`    ✗ [${p.kind}] ${p.where ? `${p.where}: ` : ''}${own([p.message])[0]}`)
      exit = Math.max(exit, 1)
      continue
    }
    const manifestChanged = after !== before
    if (!dryRun && manifestChanged) writeFileSync(manifestFile, after)
    if (!dryRun && behavior !== undefined) writeFileSync(behaviorFile, behavior)
    const files = [...(manifestChanged ? [manifestFile] : []), ...(behavior !== undefined ? [behaviorFile] : [])]
    console.log(`${dryRun ? 'would write' : 'wrote'} ${files.join(' and ')} (check-part passes)`)
    for (const c of changes) console.log(`  ${c}`)
    // a warning is advice, so it does not stop the write; one the edit brought is the one to read. A folder that failed
    // before the edit was never baked, so it has no warnings to compare: none is called new then
    const had = was.ok ? new Set(own(was.warnings)) : null
    const warnings = own(now.warnings)
    if (!had && warnings.length) console.log(`  (the folder failed check-part before this edit, so its warnings then are not known)`)
    for (const w of warnings) console.log(`  ! ${had && !had.has(w) ? 'new: ' : ''}${w}`)
    // a project holds its own copy of each part it uses, so an edit to the part's own folder reaches no project
    if (!dryRun && !(basename(dirname(folder)) === 'parts' && existsSync(join(folder, '..', '..', 'project.json')))) {
      console.log(`  a project that uses this part keeps its own copy: npm run add-part -- <project-folder> ${folder} replaces it`)
    }
  }
} finally {
  await vite.close()
}
process.exit(exit)

/** Each bounds field that differs, old -> new. */
function describeBounds(was, now) {
  const lines = []
  for (const f of ['length', 'width', 'top', 'bottom', 'centerX', 'centerZ']) {
    const a = was?.[f]
    const b = now[f]
    if (a !== b) lines.push(`bounds.${f}: ${a ?? '(none)'} -> ${b ?? '(none)'}`)
  }
  return lines
}

/** Each field of a material that differs, old -> new, and each one added. */
function describeMaterials(was, now) {
  const lines = []
  const old = new Map((was ?? []).map((m) => [m.id, m]))
  for (const m of now ?? []) {
    const o = old.get(m.id)
    if (!o) {
      lines.push(`material ${m.id}: added`)
      continue
    }
    for (const f of new Set([...Object.keys(o), ...Object.keys(m)])) {
      const a = JSON.stringify(o[f])
      const b = JSON.stringify(m[f])
      if (a !== b) lines.push(`material ${m.id}.${f}: ${a ?? '(none)'} -> ${b ?? '(none)'}`)
    }
  }
  return lines
}

/** Which of its parent's axes a turned link's own x, y and z run along ("-z, y, x"), or undefined for a link that is
 *  not turned. A turn that is not a quarter turn about each axis is given as its nearest axes, marked "about". */
function turnedAxes(link) {
  let [qx, qy, qz, qw] = [0, 0, 0, 1]
  if (Array.isArray(link.quat) && link.quat.length === 4) [qx, qy, qz, qw] = link.quat
  else if (Array.isArray(link.rotation) && link.rotation.length === 3) {
    // Euler XYZ (intrinsic), as three.js reads it
    const [a, b, c] = link.rotation.map((r) => r / 2)
    const [c1, c2, c3, s1, s2, s3] = [Math.cos(a), Math.cos(b), Math.cos(c), Math.sin(a), Math.sin(b), Math.sin(c)]
    qx = s1 * c2 * c3 + c1 * s2 * s3
    qy = c1 * s2 * c3 - s1 * c2 * s3
    qz = c1 * c2 * s3 + s1 * s2 * c3
    qw = c1 * c2 * c3 - s1 * s2 * s3
  }
  // the columns of the rotation matrix: where each own axis points in the parent
  const cols = [
    [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qz * qw), 2 * (qx * qz - qy * qw)],
    [2 * (qx * qy - qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qx * qw)],
    [2 * (qx * qz + qy * qw), 2 * (qy * qz - qx * qw), 1 - 2 * (qx * qx + qy * qy)],
  ]
  let exact = true
  const names = cols.map((v) => {
    const i = [0, 1, 2].reduce((best, k) => (Math.abs(v[k]) > Math.abs(v[best]) ? k : best), 0)
    if (Math.abs(Math.abs(v[i]) - 1) > 1e-3) exact = false
    return `${v[i] < 0 ? '-' : ''}${'xyz'[i]}`
  })
  if (exact && names.join() === 'x,y,z') return undefined
  return `${exact ? '' : 'about '}${names.join(', ')}`
}

/** Each field of a link or joint that differs, old -> new, and each one added or removed. */
function describe(was, now) {
  const lines = []
  if (!was || !now || was === now) return lines
  for (const key of ['links', 'joints']) {
    const old = new Map((was[key] ?? []).map((x) => [x.name, x]))
    for (const x of now[key]) {
      const o = old.get(x.name)
      if (!o) {
        lines.push(`${key.slice(0, -1)} ${x.name}: added`)
        continue
      }
      let shaped = false
      for (const f of new Set([...Object.keys(o), ...Object.keys(x)])) {
        const a = JSON.stringify(o[f])
        const b = JSON.stringify(x[f])
        if (a !== b) {
          lines.push(`${key.slice(0, -1)} ${x.name}.${f}: ${a ?? '(none)'} -> ${b ?? '(none)'}`)
          if (f === 'shape' || f === 'offset') shaped = true
        }
      }
      const turned = key === 'links' && shaped ? turnedAxes(x) : undefined
      if (turned) lines.push(`  (${x.name} is turned in ${x.parent ? `link ${x.parent}` : 'the part'}: its size is in its own axes, and its x, y, z run along the parent's ${turned}; its offset is in the parent's axes)`)
    }
  }
  return lines
}
