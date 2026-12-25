// Screenshot a project folder, headless, for an agent that cannot look at the app:
//
//   node scripts/shot-project.mjs <project-folder> [--out <dir>] [--at <t>,<t>,...] [--when <tag=value>[+<s>],...]
//                                 [--until <t>] [--tags <tag>,<tag>,...] [--test <file-name-or-path>]
//                                 [--parts <id>,<id>,...] [--focus <x>,<y>,<z>,<r>] [--views iso,top,front,side]
//                                 [--clip <from>-<to>] [--fps <n>] [--beside <earlier.mp4>]
//
// Writes iso.png and top.png of the project's scene at REST into --out (default <project-folder>/shots/), framed on
// its parts (a building is left out of the frame, or a line would be a speck in its hall). --parts frames only those
// parts. --focus frames a sphere of radius r round the world point (x, y, z), for a close-up.
//
// --at adds a set at each sim time: the project is played in the editor, held, and stepped to that time with the
// program scanning, so a picture shows the cargo and the machines where a test at that time finds them
// (`iso-t12.5.png`). --test holds that test's `inputs` on the way, which is how a line that waits for Start is
// seen running. Times run in order in one run; a time past the test's duration is still stepped to.
//
// --when pictures the run at the first step a tag condition holds, so a moment is named by what the program is doing
// and not by a time found beforehand: `--when PusherOut=true`, `--when Step=9`, `Count>=3` (also != > < <=). `+<s>`
// pictures it that many seconds later (`Step=9+0.3`, a stroke part way). Conditions joined by `&` must all hold on the
// same step (`M_Belt=true&M_Arm=true`, every machine running at once). Every condition is watched from the start of
// the run, to --until (default: the test's duration, else 60 s); one that never holds is an error. The picture is
// named by its sim time, and the line printed for it says which condition that was.
// --tags prints those tags' values at every pictured time, which says what the picture is a picture of.
//
// --clip <from>-<to> (or --clip <to>, from 0) makes an MP4 of the run between those sim times, for a pull request's
// evidence. The run is stepped one video frame at a time (--fps, default 25), each frame is a clean shot of the first
// of --views, and ffmpeg joins them (scripts/lib/ffmpeg.mjs). So a clip shows the run at its own speed on any machine,
// and the same command makes the same clip. Nothing is recorded but those pictures of the editor page, which runs in
// a browser with no window. --beside <earlier.mp4> also writes this clip to the right of an earlier one (taken before
// a change, with the same command), as one before-and-after video.
//
// How, all existing machinery:
//   - READ: the folder through scripts/lib/projectFolderFiles.mjs and core's folderFilesToProject, as test-project does.
//   - RENDER: the real editor via e2e/_server.mjs startServer(), the scene loaded as a scene file
//     (window.__oip.loadSceneText), shot with e2e/_shot.mjs cleanShot().
//   - SETTLE: every part has its view entry and window.__oip.assetsBusy() is false.
//   - RUN: the controller's own Play, Pause and stepBy({ until }), the toolbar's Step. A test input is written with
//     writePlcValue, as typing a value into the running program does.
//   - FRAME: as shot-part: the world box of every visible mesh of the framed parts, a perspective camera fitted to
//     its bounding sphere. iso = from (+X, +Y, +Z), top = from +Y (X right), front = from +Z, side = from +X. The
//     views but top frame the parts with the app's own focusOn, which keeps the camera under the roof of the hall
//     they stand in (a building part, or the hall drawn behind a scene with none), so a long line is seen from inside.
//
// A project's copy of a part the app ships is drawn as the app's own: those ids are the registry's.
//
// Exit 0 = shots written, 1 = render or run problem, 2 = usage/IO, 3 = the project does not load.

/* global window */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { readProjectFolder } from './lib/projectFolderFiles.mjs'
import { pickFolderTests } from './lib/projectTests.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'
import { FFMPEG_MISSING, besideMp4, ffmpegBinary, framesToMp4 } from './lib/ffmpeg.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = 'usage: npm run shot-project -- <project-folder> [--out <dir>] [--at <t>,<t>,...] [--when <tag=value>[&<tag=value>...][+<s>],...] [--until <t>] [--tags <tag>,...] [--test <file-name-or-path>] [--parts <id>,<id>,...] [--focus <x>,<y>,<z>,<r>] [--views iso,top,front,side] [--clip <from>-<to>] [--fps <n>] [--beside <earlier.mp4>] [--headed]'
const usage = (msg) => {
  if (msg) console.error(msg)
  console.error(USAGE)
  process.exit(2)
}

const ALL_VIEWS = {
  iso: { az: 45, el: 30 },
  top: { az: 0, el: 89.5 },
  front: { az: 0, el: 0 },
  side: { az: 90, el: 0 },
}

// ---- args -------------------------------------------------------------------------------------------------
const argv = splitEqualsArgs()
const opt = { out: null, at: null, when: null, until: null, test: null, parts: null, focus: null, views: null, tags: null, clip: null, fps: null, beside: null }
let folder = null
const headed = argv.includes('--headed')
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--headed') continue
  if (a.startsWith('--')) {
    const key = a.slice(2)
    if (!(key in opt)) usage(`unknown option ${a}`)
    const v = argv[++i]
    if (v === undefined) usage(`${a} needs a value`)
    opt[key] = v
  } else if (folder === null) folder = a
  else usage(`one project folder only (got ${folder} and ${a})`)
}
if (!folder) usage()
folder = resolve(folder)
if (!existsSync(folder) || !statSync(folder).isDirectory()) usage(`not a folder: ${folder}`)
const outDir = resolve(opt.out ?? join(folder, 'shots'))
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean)
const times = opt.at === null ? [] : list(opt.at).map(Number).sort((a, b) => a - b)
if (times.some((t) => !Number.isFinite(t) || t < 0)) usage(`--at: expected sim times in seconds, got "${opt.at}"`)
// --when: <tag><op><value>[&<tag><op><value>...][+<seconds>], each value read as a test reads one (true, false, a
// number, else text); the conditions joined by & hold together
const WHEN = /^([^=!<>\s]+)\s*(>=|<=|!=|=|>|<)\s*(.*?)(?:\+(\d+(?:\.\d+)?))?$/
const conditions =
  opt.when === null
    ? []
    : list(opt.when).map((text) => {
        const parts = text.split('&')
        let after = 0
        const all = parts.map((part, i) => {
          const m = WHEN.exec(part.trim())
          if (!m || m[3] === '') usage(`--when: expected <tag>=<value> (also != >= <= > <, & to join more, and +<seconds> after it), got "${text}"`)
          if (m[4] !== undefined && i < parts.length - 1) usage(`--when: +<seconds> goes at the end, after the last condition, in "${text}"`)
          if (m[4] !== undefined) after = Number(m[4])
          const raw = m[3]
          const value = raw === 'true' ? true : raw === 'false' ? false : raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw
          if (m[2] !== '=' && m[2] !== '!=' && typeof value !== 'number') usage(`--when: ${m[2]} compares numbers, got "${text}"`)
          return { tag: m[1], op: m[2], value }
        })
        return { text, all, after }
      })
const untilArg = opt.until === null ? null : Number(opt.until)
if (untilArg !== null && !(untilArg > 0)) usage(`--until: expected a sim time in seconds, got "${opt.until}"`)
// --clip: the sim times a clip runs between, and its frames a second
let clip = null
if (opt.clip !== null) {
  const m = /^(?:(\d+(?:\.\d+)?)-)?(\d+(?:\.\d+)?)$/.exec(opt.clip.trim())
  const from = m ? Number(m[1] ?? 0) : NaN
  const to = m ? Number(m[2]) : NaN
  if (!(to > from)) usage(`--clip: expected <from>-<to> in sim seconds with <to> later, or <to> alone (from 0), got "${opt.clip}"`)
  const fps = opt.fps === null ? 25 : Number(opt.fps)
  if (!Number.isInteger(fps) || fps < 1 || fps > 60) usage(`--fps: expected a whole number of frames a second from 1 to 60, got "${opt.fps}"`)
  clip = { from, to, fps, frames: Math.round((to - from) * fps) + 1 }
  if (!ffmpegBinary()) usage(`--clip: ${FFMPEG_MISSING}`)
} else if (opt.fps !== null) usage('--fps needs --clip')
if (opt.beside !== null) {
  if (!clip) usage('--beside needs --clip: the clip to place beside the earlier one')
  if (!existsSync(opt.beside)) usage(`--beside: no such file: ${opt.beside}`)
}
if (opt.test !== null && times.length === 0 && conditions.length === 0 && !clip) usage('--test needs --at, --when or --clip: the moments to picture the run at')
const partIds = opt.parts === null ? null : list(opt.parts)
const tagNames = opt.tags === null ? null : list(opt.tags)
const focus = opt.focus === null ? null : opt.focus.split(',').map(Number)
if (focus && (focus.length !== 4 || !focus.every(Number.isFinite) || focus[3] <= 0)) usage(`--focus: expected <x>,<y>,<z>,<r> in metres, got "${opt.focus}"`)
const viewNames = opt.views === null ? ['iso', 'top'] : list(opt.views)
for (const v of viewNames) if (!(v in ALL_VIEWS)) usage(`--views: no view "${v}" (${Object.keys(ALL_VIEWS).join(', ')})`)

// ---- read the folder (node side) --------------------------------------------------------------------------
let sceneText, sceneParts, projectName, inputs = [], testDuration = null
{
  const vite = await createServer({
    configFile: false,
    root: repo,
    logLevel: 'error',
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  })
  await lockDownForParts(vite)
  try {
    await declareBuiltIns(vite)
    const { folderFilesToProject } = await vite.ssrLoadModule('/src/core/project/projectFolder.ts')
    const { projectToScene } = await vite.ssrLoadModule('/src/core/project/project.ts')
    const { serializeScene } = await vite.ssrLoadModule('/src/core/scene/scene.ts')
    const { validateTestSpec } = await vite.ssrLoadModule('/src/core/project/projectTest.ts')
    const { validatePart, formatPartDiagnostics } = await vite.ssrLoadModule('/src/sim/validatePart.ts')
    const bakePart = (manifestJson, behaviorJs) => {
      let manifest
      try {
        manifest = JSON.parse(manifestJson)
      } catch {
        return { error: 'manifest.json is not valid JSON' }
      }
      const r = validatePart(manifest, behaviorJs)
      return r.ok && r.package ? { package: r.package } : { error: formatPartDiagnostics(r.diagnostics) }
    }
    const loaded = folderFilesToProject(readProjectFolder(folder), { bakePart })
    if (!loaded.ok) {
      console.error(`✗ ${folder}: the project does not load`)
      for (const e of loaded.errors) console.error(`    ✗ ${e}`)
      console.error('  (npm run validate-project -- <folder> explains more)')
      process.exit(3)
    }
    const project = loaded.project
    projectName = project.name
    if (project.module && (times.length > 0 || conditions.length > 0 || clip)) usage('--at / --when / --clip: this project runs a compiled program module, which this command does not load')
    if (opt.test !== null) {
      const { specs, ambiguous } = pickFolderTests(loaded, folder, opt.test, validateTestSpec)
      if (specs.length !== 1) usage(`--test "${opt.test}": ${specs.length === 0 ? 'no such test' : `matches ${specs.length} tests`}${ambiguous?.length ? ` (${ambiguous.join(', ')})` : ''}`)
      // the test's timeline: its tag inputs, and the parts an operator uses (`uses`), in time order
      inputs = [...(specs[0].spec.inputs ?? []), ...(specs[0].spec.actions ?? []), ...(specs[0].spec.uses ?? []).map((u) => ({ at: u.at, use: u.part, ...(u.link ? { link: u.link } : {}) }))].sort((a, b) => a.at - b.at)
      testDuration = specs[0].spec.duration
    }
    const m = projectToScene(project)
    sceneParts = m.scene.parts.map((p) => ({ id: p.id, building: p.type === 'building' }))
    for (const id of partIds ?? []) if (!sceneParts.some((p) => p.id === id)) usage(`--parts: no part "${id}" (the scene's parts: ${sceneParts.map((p) => p.id).join(', ')})`)
    // the scene file's form: the layout with the definitions its parts use, and the program bound to it
    const scene = { ...m.scene, packages: project.packages ?? m.scene.packages }
    sceneText = serializeScene(scene, m.stProgram, m.stScanMs, { pretty: false }, m.controller, m.stDialect, m.simHz)
  } finally {
    await vite.close()
  }
}
const framed = partIds ?? (sceneParts.some((p) => !p.building) ? sceneParts.filter((p) => !p.building) : sceneParts).map((p) => p.id)
if (framed.length === 0 && !focus) usage('the scene has no parts to frame')

// ---- render (browser side) --------------------------------------------------------------------------------
const { startServer } = await import('../e2e/_server.mjs')
const { cleanShot } = await import('../e2e/_shot.mjs')
const { launchShots, waitForShot, boundsForShot, aimShot } = await import('./lib/shotFrames.mjs')
const { frames } = await import('../e2e/_viewport.mjs')

const errors = []
const benign = (s) => /Download the React DevTools|\[vite\]/.test(s)
const written = []
// the files this run writes over: a second run into the same folder replaces the first one's pictures
const replaced = new Set()
const replacing = (file) => {
  if (existsSync(file)) replaced.add(file)
  return file
}
const notes = []
const moments = [] // what each timed picture shows: the condition it answers and the --tags values there
let failed = false
/** the page navigated after the scene was loaded (a dev server's reload on a saved file) */
let reloaded = false
/** how many times this run was started again after such a reload (the child runs get it in OIP_SHOT_RELOADS) */
const reloads = Number(process.env.OIP_SHOT_RELOADS ?? 0)
const RELOAD_RETRIES = 2

const { url, vite } = await startServer({ quiet: true }).catch((e) => {
  console.error(`✗ the editor's dev server did not start (${e.message}).`)
  console.error('  Vite runs one dev server per checkout. If `npm run dev` or another script has one up, use it: set OIP_SHARED_PORT to its port.')
  process.exit(1)
})
let browser
if (clip) clip.dir = mkdtempSync(join(tmpdir(), 'oip-clip-'))
try {
  mkdirSync(outDir, { recursive: true })
  browser = await launchShots(headed)
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } })
  page.on('pageerror', (e) => !benign(String(e)) && errors.push(`pageerror: ${String(e)}`))
  page.on('console', (m) => m.type() === 'error' && !benign(m.text()) && errors.push(`console: ${m.text()}`))
  // the editor reports a simulation error or hang with alert(), which ends the run: keep its text, or a run that
  // stopped reads only as "could not be held"
  const dialogs = []
  page.on('dialog', (d) => {
    dialogs.push(d.message())
    errors.push(`the editor said: ${d.message()}`)
    d.dismiss().catch(() => {})
  })

  // a cold dev server reloads the page once, and a src/ save elsewhere fires HMR: boot again when that happens
  const boot = async () => {
    errors.length = 0
    await page.goto(url + (headed ? '?hook' : '?hook&nowebgpu'))
    await page.waitForFunction(() => !!(window.__oip?.store && window.__oip.view && window.__oip.controller && window.__oip.loadSceneText), null, { timeout: 60000 })
    await page.waitForFunction(() => window.__oip.store.getState().bundledPackages.length > 0, null, { timeout: 30000 }).catch(() => {})
    const loadError = await page.evaluate((text) => {
      const err = window.__oip.loadSceneText(text)
      window.__oip.store.setState({ selectedIds: [] })
      window.__shotScene = true
      return err
    }, sceneText)
    if (loadError) throw new Error(`the editor refused the scene: ${loadError}`)
    await waitForShot(page, framed, 120000)
  }
  for (let attempt = 1; ; attempt++) {
    try {
      await boot()
      break
    } catch (e) {
      if (attempt >= 4 || !/context was destroyed|navigation|Target closed/i.test(e.message)) throw e
      await page.waitForLoadState('load').catch(() => {})
    }
  }
  // From here a reload loses the run: the scene, the time it was stepped to and what was read. A dev server reloads
  // the page when a file under src/ is saved, which another session or an editor may do at any time.
  // `load` fires on a new document only, not on a change of the URL within the page.
  page.on('load', () => {
    reloaded = true
  })

  const measure = async () => (await page.evaluate(boundsForShot, framed)).box

  // the view the camera last stood at, so the frames of a clip aim it only after a still moved it
  let aimedAt = null
  const aim = async (box, name) => {
    const v = ALL_VIEWS[name]
    aimedAt = name
    await page.evaluate(aimShot, [box, v, focus ? null : framed])
  }
  const shoot = async (box, suffix) => {
    for (const name of viewNames) {
      await aim(box, name)
      await frames(page, 2)
      const file = replacing(join(outDir, `${name}${suffix}.png`))
      await cleanShot(page, file)
      written.push(file)
    }
  }

  // shoot() frames the sphere round a box's corners, so the cube whose corners lie on the radius-r sphere. A cube of
  // half-size r framed √3·r, and the camera stood back far enough to look through a building's roof trusses
  const half = focus ? focus[3] / Math.sqrt(3) : 0
  const focusBox = focus ? { min: [focus[0] - half, focus[1] - half, focus[2] - half], max: [focus[0] + half, focus[1] + half, focus[2] + half] } : null
  const box = focusBox ?? (await measure())
  if (!box) {
    failed = true
    errors.push('the framed parts rendered no meshes')
  } else {
    await shoot(box, '')
  }

  if (box && (times.length > 0 || conditions.length > 0 || clip)) {
    // Play and hold in one turn, so the run is held before its first step
    const started = await page.evaluate(() => {
      const { controller, store } = window.__oip
      controller.run()
      if (!store.getState().running) return 'the project did not start'
      controller.setPaused(true)
      return null
    })
    if (started) throw new Error(started)
    const stepTo = (t) => page.evaluate((until) => window.__oip.controller.stepBy({ until }).then((d) => d?.simTime ?? null), t)
    const held = await page.evaluate(() => window.__oip.controller.stepBy({ steps: 0 }).then((d) => d?.simTime ?? null))
    if (held === null) {
      const said = dialogs.at(-1)
      throw new Error(`the run stopped before it could be held${said ? ` (${said})` : ''}.`)
    }
    // the program's values as the held run has them, by the names a test uses
    const readTags = (names) =>
      page.evaluate((keys) => {
        const c = window.__oip.controller
        const watch = c.plcWatch
        return keys.map((k) => [k, watch ? watch[c.plcAliases.get(k) ?? k] : undefined])
      }, names)
    // One step at a time to sim time `until`, stopping at the first step any of `conds` holds: { simTime, held } with
    // the indices that hold, or null when the run ended. The program's values are read after each step, as held.
    const stepWatching = (conds, until) =>
      page.evaluate(
        async ([conds, until]) => {
          const c = window.__oip.controller
          const holds = (v, op, want) => {
            if (v === undefined) return false
            if (op === '=') return typeof want === 'number' ? Number(v) === want : typeof want === 'boolean' ? v === want : String(v) === want
            if (op === '!=') return typeof want === 'number' ? Number(v) !== want : typeof want === 'boolean' ? v !== want : String(v) !== want
            const n = Number(v)
            return op === '>=' ? n >= want : op === '<=' ? n <= want : op === '>' ? n > want : n < want
          }
          for (;;) {
            const d = await c.stepBy({ steps: 1 })
            if (!d) return null
            const watch = c.plcWatch
            const held = []
            conds.forEach((k, i) => {
              if (k.all.every((w) => holds(watch ? watch[c.plcAliases.get(w.tag) ?? w.tag] : undefined, w.op, w.value))) held.push(i)
            })
            if (held.length > 0 || d.simTime >= until - 1e-9) return { simTime: d.simTime, held }
          }
        },
        [conds, until],
      )
    const picture = async (simTime, why) => {
      await frames(page, 2)
      const t = Number(simTime.toFixed(3))
      await shoot(box, `-t${t}`)
      const values = tagNames ? (await readTags(tagNames)).map(([k, v]) => `${k}=${v === undefined ? '(no such tag)' : v}`).join(', ') : ''
      if (why || values) moments.push(`t=${t}s${why ? `: ${why}` : ''}${values ? `${why ? ', ' : ': '}${values}` : ''}`)
    }
    const limit = untilArg ?? Math.max(testDuration ?? (conditions.length > 0 ? 60 : 0), ...times, clip?.to ?? 0)
    if (clip && clip.to > limit + 1e-9) throw new Error(`--clip ends at t=${clip.to}s, past --until ${limit}s`)
    // what is still to come: the times to picture (a condition with +<s> adds one when it holds), and the conditions
    const targets = times.map((t) => ({ t, why: '' }))
    // a clip is a target a frame, so its frames fall between the stills and the inputs in time order
    for (let i = 0; clip && i < clip.frames; i++) targets.push({ t: clip.from + i / clip.fps, frame: i })
    const frame = async (i) => {
      if (aimedAt !== viewNames[0]) await aim(box, viewNames[0])
      await frames(page, 2)
      await cleanShot(page, join(clip.dir, `frame-${String(i).padStart(5, '0')}.png`), { deselect: false })
    }
    let pending = [...conditions]
    let next = 0
    let now = held
    while (targets.length > 0 || pending.length > 0) {
      targets.sort((a, b) => a.t - b.t)
      const stop = Math.min(targets[0]?.t ?? Infinity, inputs[next]?.at ?? Infinity, limit)
      if (pending.length > 0 && now < stop - 1e-9) {
        const r = await stepWatching(pending, stop)
        if (r === null) throw new Error(`the run ended before t=${stop}s`)
        now = r.simTime
        const fired = r.held.map((i) => pending[i])
        pending = pending.filter((k) => !fired.includes(k))
        const here = fired.filter((k) => k.after === 0)
        if (here.length > 0) await picture(now, `${here.map((k) => k.text).join(' and ')} first held`)
        for (const k of fired.filter((k) => k.after > 0)) targets.push({ t: now + k.after, why: `${k.after}s after ${k.text.replace(/\+[\d.]+$/, '')} first held at t=${Number(now.toFixed(3))}s` })
        if (fired.length > 0) continue
      } else if (now < stop - 1e-9) {
        const reached = await stepTo(stop)
        if (reached === null) throw new Error(`the run ended before t=${stop}s`)
        now = reached
      }
      for (; next < inputs.length && inputs[next].at <= now + 1e-9; next++) {
        const input = inputs[next]
        if (input.type) {
          await page.evaluate(a => {
            const sim = window.__oip.controller.sim
            switch (a.type) {
              case 'setForces': return sim.setForces(a.forces)
              case 'forceTag': return sim.forceTag(a.name, a.value)
              case 'writePlcVars': return sim.writePlcVars(a.values)
              case 'controlMachinePlc': return sim.controlMachinePlc(a.name, a.action)
              case 'moveBody': return sim.moveBody(a.partId, a.position, a.rotation)
              case 'holdBody': return sim.holdBody(a.partId, a.held)
              case 'freezeBody': return sim.freezeBody(a.partId, a.frozen)
              case 'setPilotBody': return sim.setPilotBody(a.position)
              case 'cameraResult': {
                const { at, type, partId, ...result } = a
                return sim.cameraResult(partId, result)
              }
              case 'setHoldTarget': return sim.setHoldTarget(a.partId, a.position, a.rotationY)
              default: throw Error('Unsupported project test action ' + a.type)
            }
          }, input)
          continue
        }
        if (input.use !== undefined) {
          await page.evaluate(([id, link]) => window.__oip.controller.sim.usePart(id, link), [input.use, input.link])
          continue
        }
        // An input stands until a later one for the same tag, as in test-project, so it is held and not written once:
        // a part wired to the tag (a push button at rest) would write over a single write on its next step.
        // a tag is held by its watch key: a program instance's variable answers to its bare name through the aliases
        // a text input is { text } in the spec (docs/project-tests.md)
        const shown = typeof input.value === 'object' && input.value !== null ? String(input.value.text) : String(input.value)
        const refused = await page.evaluate(([tag, value]) => {
          const c = window.__oip.controller
          const key = c.plcAliases.get(tag) ?? tag
          // a value a force refuses is still written once
          return c.forcePlcValue(key, value) && c.writePlcValue(key, value)
        }, [input.tag, shown])
        if (refused) notes.push(`input ${input.tag}=${shown} at ${input.at}s was not written: ${refused}`)
      }
      while (targets.length > 0 && targets[0].t <= now + 1e-9) {
        const target = targets.shift()
        if (target.frame !== undefined) await frame(target.frame)
        else await picture(target.why ? now : target.t, target.why)
      }
      if (now >= limit - 1e-9 && (pending.length > 0 || targets.length > 0)) {
        for (const k of pending) errors.push(`--when ${k.text}: never held by t=${limit}s${opt.test === null ? ' (a line that waits for Start needs --test, for its inputs)' : ''}. --until <t> runs longer; npm run test-project -- <folder> --trace ${k.all.map((w) => w.tag).join(',')} lists every change of ${k.all.length > 1 ? 'them' : 'it'}`)
        for (const target of targets) if (target.frame === undefined) errors.push(`t=${Number(target.t.toFixed(3))}s is past --until ${limit}s`)
        failed = true
        break
      }
    }
    await page.evaluate(() => {
      window.__oip.controller.releasePlcForces()
      window.__oip.controller.stop()
    })
    if (clip && !failed) {
      const name = `${viewNames[0]}-t${clip.from}-${clip.to}`
      const file = framesToMp4(clip.dir, clip.fps, replacing(join(outDir, `${name}.mp4`)))
      written.push(file)
      if (opt.beside !== null) written.push(besideMp4(resolve(opt.beside), file, replacing(join(outDir, `${basename(opt.beside, '.mp4')}-beside-${name}.mp4`))))
    }
  }
} catch (e) {
  failed = true
  // the first line: Playwright follows the message with the stack of the page function that threw
  errors.push(`script: ${String(e.message).split('\n')[0]}`)
} finally {
  await browser?.close().catch(() => {})
  vite.kill()
  if (clip) rmSync(clip.dir, { recursive: true, force: true })
}

// A reload after the scene loaded means the pictures and the values read may come from two pages. The run is
// deterministic, so the whole of it runs again from the start, in a fresh process.
if (reloaded) {
  if (reloads < RELOAD_RETRIES) {
    console.error(`! the editor page reloaded during the run, most likely because a file under src/ was saved; running it again (${reloads + 1} of ${RELOAD_RETRIES})`)
    const again = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: { ...process.env, OIP_SHOT_RELOADS: String(reloads + 1) } })
    process.exit(again.status ?? 1)
  }
  console.log(`✗ "${projectName}": the editor page reloaded during each of ${RELOAD_RETRIES + 1} runs, most likely because files under src/ are being saved. Run it again when they are not, or attach to a dev server that does not watch files (OIP_SHARED_PORT).`)
  process.exit(1)
}

for (const f of written) console.log(replaced.has(f) ? `${f} (replaced the one there before)` : f)
if (replaced.size) console.log(`  ${replaced.size} file(s) replaced an earlier run's; --out <dir> keeps each run's pictures apart`)
if (written.some((f) => f.endsWith('.mp4'))) console.log('  (the clip is clean shots of the editor page, in a browser with no window, joined by ffmpeg: nothing else on this machine is recorded)')
for (const m of moments) console.log(`  ${m}`)
for (const n of notes) console.log(`  ! ${n}`)
console.log(`${failed || errors.length ? '✗' : '✓'} "${projectName}": ${framed.length} part(s) framed, ${written.length} shot(s)${times.length ? `, at t=${times.join(', ')}s` : ''}${conditions.length ? `, when ${conditions.map((k) => k.text).join(', ')}` : ''}${clip ? `, a clip of t=${clip.from}-${clip.to}s at ${clip.fps} fps` : ''}${opt.test && (times.length || conditions.length || clip) ? ` with the inputs of ${opt.test}` : ''}, ${errors.length} error(s)`)
for (const e of errors.slice(0, 10)) console.log(`    ✗ ${e}`)
process.exit(failed || errors.length ? 1 : 0)
