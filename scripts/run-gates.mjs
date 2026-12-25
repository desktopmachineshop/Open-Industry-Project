// Run the e2e GATES - the scripts that must pass - as one command.
//
// e2e/ holds hundreds of scripts, many (e2e/probes/, local `_dbg-*` scratch) never meant to pass
// again, so the directory cannot say which must pass. This is the list.
//
//   npm run gates              curated gates (below), fails the build if any fails
//   npm run gates -- --all     Also run every other e2e/verify-*.mjs for triage.
//                              Only curated gate failures affect the exit status.
//   npm run gates -- --list    print the curated list and exit
//   npm run gates -- --only=webgpu,draw-budget   run just the matching gates (SUBSET - see below)
//   npm run gates -- --all --json=gate-triage.json   also dump results for tracking rot over time
//
// Adding a gate: put it in GATES with a one-line reason; `build: true` if it needs dist/ (skipped
// loudly when missing). The runner boots one dev server for the batch (adopting a running
// `npm run e2e:server`, never tearing that one down); a gate needing a fresh server says so with
// `startServer({ isolated: true })`. OIP_GATE_NO_SHARED=1 goes back to a vite per gate.
/* global process, console, URL, setTimeout, clearTimeout */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { cpus } from 'node:os'
// Every result carries the conditions it was taken under, and the whole batch queues for the box.
// See e2e/_load.mjs (stamp: works on anyone's processes, needs no adoption) and e2e/_lease.mjs
// (lease: serialises PARTICIPANTS only, which is why the stamp is the one that cannot be skipped).
import { begin as loadBegin, end as loadEnd, formatLoad, looksContended } from '../e2e/_load.mjs'
import { acquireLease } from '../e2e/_lease.mjs'
import { gateAttempt, gateResult } from './lib/gateResult.mjs'

const E2E = fileURLToPath(new URL('../e2e/', import.meta.url))
const DIST_APP = fileURLToPath(new URL('../dist/app/index.html', import.meta.url))

// Keep only checks for simulation & PLC accuracy, GPU/renderer integrity, security/data-loss
// compatibility, and performance/scale budgets. Routine UI checks stay on demand or in review.
const GATES = [
  // ─── Simulation & PLC accuracy (21) ──────────────────────────────────────────────────────────
  {
    script: 'verify-agv-rack-putaway.mjs',
    why: '2-delivery AGV putaway physics accuracy: fork blade clearance, full fork insertion, rack placement and stack stability',
  },
  {
    script: 'verify-friction-carry.mjs',
    why: 'belt carry velocity, conveyor seam crossing, 12 deg incline static hold and uphill carry physics',
  },
  {
    script: 'verify-turntable-square-exit.mjs',
    why: 'outfeed turntable angular carry accuracy (<= 0.5 deg skew across two turns) and parked plate never pins load',
  },
  {
    script: 'verify-swept-deck-carry.mjs',
    why: 'swept spiral and ramp conveyor transport physics in the browser Wasm worker',
  },
  {
    script: 'verify-swept-guard-holds.mjs',
    why: 'swept curved chute side-guard containment physics with two negative controls',
  },
  {
    script: 'verify-shape-part.mjs',
    why: 'staticHull collider accuracy: box, cylinder center vs AABB corner fall-through, ramp slide and solid:false pass-through',
  },
  {
    script: 'verify-urdf-robot-cell.mjs',
    why: 'imported URDF 6-axis arm, IK pose solving and PLC pick-and-place cell shipping boxes headlessly and live',
  },
  {
    script: 'verify-no-spawn-before-attach.mjs',
    why: 'worker boot ordering prevents frame-1 rogue spawns before the PLC attaches its driven tags',
  },
  {
    script: 'verify-wiring-binds-program-tags.mjs',
    why: 'plain-VAR tag direction inference and mid-run rebind stopping a box at the photo-eye',
  },
  {
    script: 'verify-plc-thread.mjs',
    why: 'dedicated PLC worker thread vs inline worker: shared memory, scan-accurate trace, forces, faults and restart',
  },
  {
    script: 'verify-plc-force.mjs',
    why: 'PLC forces hold against program writes across all surfaces, release on Stop and never mutate the saved project',
  },
  {
    script: 'verify-plc-reload.mjs',
    why: 'live PLC Reload swaps running code without Stop, rolls back compile errors to the last good program and refuses part scenes',
  },
  {
    script: 'verify-st-string.mjs',
    why: 'STRING values survive the sim-worker boundary into Watch and inline overlays with truncation intact',
  },
  {
    script: 'verify-inspector-live-setpoint.mjs',
    why: 'Inspector shows the live PLC-driven speed/state rather than stale authored parameter values',
  },
  {
    script: 'verify-ladder-live-freshness.mjs',
    why: 'demo ladder attaches and settled contacts and block readouts stay fresh against live plcWatch',
  },
  {
    script: 'verify-runlog.mjs',
    why: 'demo PLC edge timing, timers and case counts match across dedicated PLC worker, inline scans and linked Rust world',
  },
  {
    script: 'verify-linked-world.mjs',
    why: 'linked Rust Wasm world: large watch table, forces, bus and 90 s palletizer breakpoint/hot-reload handoff',
  },
  {
    script: 'verify-live-rewind.mjs',
    why: 'Resume from here has to repeat the uninterrupted run exactly, or work done after it rests on a wrong state',
  },
  {
    script: 'verify-oip-magazine.mjs',
    why: 'OIP Script magazine releases stock and advances its queue accurately in the linked Rust world',
  },
  {
    script: 'verify-vision-camera.mjs',
    why: 'a Vision Camera reads each passing label once and in order, and its box tags match the simulated boxes to a few millimetres',
  },
  {
    script: 'verify-reproduce.mjs',
    why: 'live browser demo run with mid-run inputs, forces and pauses reproduces identically in headless Node',
  },

  // ─── Renderer, GPU integrity & production assets (13) ────────────────────────────────────────
  {
    script: 'verify-first-load.mjs',
    build: true,
    why: 'first-load ordering: building complete at cover lift, catalog warm yields, renderer chunks parallel',
  },
  {
    script: 'verify-prod-draco-rigs.mjs',
    build: true,
    why: 'production Draco rigs match raw GLB geometry and link poses in the same viewport',
  },
  {
    script: 'verify-retired-model-sources.mjs',
    why: 'older projects naming retired /models/*.glb resolve from baked /part-assets/<sha256>.glb with no dead requests',
  },
  {
    script: 'verify-depth-precision.mjs',
    build: true,
    why: 'reverse-Z depth precision preserves decals, aisle lettering, pallet wrap and conveyor flanges',
  },
  {
    script: 'verify-floor-reflections.mjs',
    build: true,
    why: 'planar floor reflections track warehouse and moving equipment through pans, cutaways and door edits',
  },
  {
    script: 'verify-wall-baked-shadows.mjs',
    why: 'baked warehouse wall lightmaps survive UV2 export and world-facing rotation across WebGL and WebGPU',
  },
  {
    script: 'verify-webgpu-mobile-singlepass.mjs',
    why: 'WebGPU mobile single-pass tier, baked walls, zero wall shadow casters and reveal pipelines compiled behind cover',
  },
  {
    script: 'verify-webgpu-resize-no-gpu-errors.mjs',
    why: 'WebGPU resource lifetime: dragging a procedural part resize handle raises zero uncaptured GPU errors',
  },
  {
    script: 'verify-webgpu-spur-slide-no-gpu-errors.mjs',
    why: 'WebGPU resource lifetime: sliding a merged spur re-emits host geometry with zero GPU errors or black frames',
  },
  {
    script: 'verify-warm-load-no-gpu-errors.mjs',
    why: 'WebGPU warm-profile reload lifts cover with zero GPU errors and no black frames',
  },
  {
    script: 'verify-merge-coherence.mjs',
    why: 'Rust SceneTable row and sensor-beam coherence across select, visibility toggles, run+stop and duplicate+undo',
  },
  {
    script: 'verify-jointed-hardware-follows.mjs',
    why: 'jointed turntable hardware and rollers follow joint transforms and never freeze in static batches',
  },
  {
    script: 'verify-printed-codes.mjs',
    why: 'an independent decoder reads every printed code type, still and moving, from the picture a Vision Camera streams',
  },

  // ─── Security, trust & data-loss / compatibility (18) ────────────────────────────────────────
  {
    script: 'verify-repo-self-contained.mjs',
    why: 'static repo integrity: cited probes are tracked under e2e/probes/ and no tracked file imports an untracked module',
  },
  {
    script: 'verify-collab-code-trust.mjs',
    why: 'SES part sandbox stops malicious room code on main thread and worker, and refuses rooms when lockdown is absent',
  },
  {
    script: 'verify-collab-room-assets.mjs',
    why: 'embedded room part models travel by SHA-256 hash in the asset store with zero uploads from view-only peers',
  },
  {
    script: 'verify-shared-project.mjs',
    why: 'shared project writes back edits, revokes links on Stop sharing and restores the solo project intact',
  },
  {
    script: 'verify-project-format3.mjs',
    why: 'legacy format-2/3 projects migrate cleanly without freezing stale built-ins or losing multi-scene tabs',
  },
  {
    script: 'verify-oip-complete.mjs',
    why: 'exported .oip archives embed byte-identical hash-named GLBs with no external URL dependencies',
  },
  {
    script: 'verify-scene-program-roundtrip.mjs',
    why: 'saving from a live session preserves the PLC program and scan time so the reopened project runs',
  },
  {
    script: 'verify-browser-working-copy.mjs',
    why: 'IndexedDB working copy and hash asset store preserve >5 MB projects, refuse missing assets and migrate localStorage',
  },
  {
    script: 'verify-project-shelf.mjs',
    why: 'multi-project IndexedDB shelf isolates projects, imports non-destructively and quarantines corrupt records',
  },
  {
    script: 'verify-project-cross-tab.mjs',
    why: 'concurrent tabs sharing one working copy yield read-only instead of silently overwriting each other',
  },
  {
    script: 'verify-project-folder-link.mjs',
    why: 'linked project folder sync adopts in place, hot-reloads valid external edits and rolls back invalid writes',
  },
  {
    script: 'verify-run-cargo-not-edits.mjs',
    why: 'store edit gate keeps run-owned cargo out of the saved document, autosave and undo history',
  },
  {
    script: 'verify-walk-session.mjs',
    why: 'walk-mode interactions operate devices without mutating authored parameters or forking the demo',
  },
  {
    script: 'verify-demo-scene-copy.mjs',
    why: 'opening the ephemeral demo never overwrites a returning user project and forks only on a real edit',
  },
  {
    script: 'verify-crash-boundary.mjs',
    why: 'React render crash surfaces recovery dialog and downloads an intact .oip snapshot instead of a blank page',
  },
  {
    script: 'verify-sw-navigation.mjs',
    build: true,
    why: 'production service worker serves /app/ navigations only and lets static pages and 404s reach the network',
  },
  {
    script: 'verify-step-import.mjs',
    why: 'lazy OCCT Wasm STEP importer runs in a worker through the bundler and outputs a multi-colour GLB',
  },
  {
    script: 'verify-usd-import.mjs',
    why: 'lazy Rust USD Wasm importer honors payloads, references, variants, overrides and Z-up conversion in a worker',
  },

  // ─── Performance & scale budgets (6) ─────────────────────────────────────────────────────────
  {
    script: 'verify-draw-budget.mjs',
    why: 'demo draw ceiling, flat marginal draws for identical copies and bounded draws for resized copies',
  },
  {
    script: 'verify-texture-residency.mjs',
    build: true,
    why: 'production texture VRAM ceiling, duplicate mip-chain ceiling and flat marginal VRAM across copies',
  },
  {
    script: 'verify-interaction-budget.mjs',
    build: true,
    why: '1x vs 2x interaction CPU scaling, zero storage writes on select and zero first-selection pipeline compiles',
  },
  {
    script: 'verify-panel-dom-budget.mjs',
    why: 'virtualized scene-tree DOM ceiling stays flat when the scene doubles',
  },
  {
    script: 'verify-oip-inspector.mjs',
    why: 'Inspector tag paging, filtering and focus stay responsive on 10,000 array and 20,000 scalar OIP ports',
  },
  {
    script: 'verify-beam-probe-hold.mjs',
    why: 'running sensor beam probe hold avoids redundant probes while matching full beam audit over 15 s',
  },
]

const args = process.argv.slice(2)
const all = args.includes('--all')
const list = args.includes('--list')

// `--only=<substr>[,<substr>]` - run only the gates whose FILENAME contains one of these. For the
// A parallel batch can retry failures serially for diagnostics. Both attempts remain in the report.
//
// A subset run still FAILS on a red gate; what it must never do is REPORT like a full one. So every
// banner below says SUBSET and names how many gates did not run - same rule as SKIP: a green run
// that quietly covered less is how a gate list stops being believed. Use it while iterating, never
// as the run before a commit.
const only = args
  .filter((a) => a.startsWith('--only='))
  .flatMap((a) => a.slice('--only='.length).split(','))
  .map((s) => s.trim())
  .filter(Boolean)
const matchesOnly = (script) => only.length === 0 || only.some((s) => script.includes(s))
// Anything else is refused, not ignored. `npm run gates -- e2e/verify-x.mjs` reads like a subset run. Ignoring the
// argument would start the whole 20+ minute curated list, which an agent's time-limited shell then kills half way.
const stray = args.filter((a) => a !== '--all' && a !== '--list' && !a.startsWith('--only=') && !a.startsWith('--json='))
if (stray.length > 0) {
  const names = stray.map((a) => a.replace(/^.*[\\/]/, '').replace(/^verify-/, '').replace(/\.mjs$/, ''))
  console.error(`run-gates: unknown argument(s): ${stray.join(' ')}`)
  console.error('  flags: --all, --list, --only=<substr>[,<substr>], --json=<path>')
  if (stray.every((a) => !a.startsWith('-'))) console.error(`  to run those gates: npm run gates -- --only=${names.join(',')}`)
  process.exit(2)
}
// Sized by the GPU, not the CPU. These are headless Chromium pages doing real WebGL/WebGPU work,
// and a machine has one GPU however many cores it has, so cpus() measures the wrong resource.
// At 4 concurrent, a 150-script sweep produced 41 "harness" + 7 "hung" results that all passed when
// re-run alone (measured): the pages starve each other until the scripts' waitForFunction
// budgets expire, causing failures that look exactly like fleet rot. Two is the realistic ceiling
// on a single-GPU box; OIP_GATE_CONCURRENCY overrides where there is more GPU to go around.
const CONCURRENCY = Math.max(1, Number(process.env.OIP_GATE_CONCURRENCY ?? Math.min(2, cpus().length - 2)))

if (list) {
  const shown = GATES.filter((g) => matchesOnly(g.script))
  console.log(only.length ? `\ncurated gates matching --only=${only.join(',')}:` : '\ncurated gates:')
  for (const g of shown) console.log(`  ${g.script.padEnd(32)} ${g.why}`)
  if (only.length) console.log(`\n(${shown.length} of ${GATES.length} curated gates match)`)
  console.log('\n(--all also runs every other e2e/verify-*.mjs, as triage)')
  process.exit(0)
}

// Per-script wall-clock cap. Without it, one script that never settles holds the whole run
// forever: `pool()` awaits every worker, so a single hang blocks the report for all the others
// (observed: one hung script left a 129-script triage with no output for 2.5 h). A timeout turns
// that into one FAIL line plus 128 usable results, which is what triage mode is for.
const SCRIPT_TIMEOUT_MS = Number(process.env.OIP_GATE_TIMEOUT_MS ?? 8 * 60_000)

function run(script) {
  return new Promise((resolve) => {
    const started = Date.now()
    // Sampled across exactly this script's lifetime, so a slow row says whether it was slow or the
    // box was busy. Costs one tasklist/ps at each end; nothing here can fail the run.
    const load = loadBegin()
    const child = spawn(process.execPath, [join(E2E, script)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let timedOut = false
    let launchError
    child.once('error', (error) => { launchError = error.message })
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const timer = setTimeout(() => {
      timedOut = true
      // tree-kill: these scripts spawn vite + browsers, and killing only the node parent orphans
      // them (the ~90-orphan pile-up AGENTS.md warns about)
      if (process.platform === 'win32') spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
      else child.kill('SIGKILL')
    }, SCRIPT_TIMEOUT_MS)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) out += `\n\n*** TIMED OUT after ${(SCRIPT_TIMEOUT_MS / 1000).toFixed(0)}s - killed by run-gates (raise OIP_GATE_TIMEOUT_MS if this script is legitimately slow) ***`
      resolve(gateAttempt({ script, code: timedOut ? 124 : code, signal, launchError, ms: Date.now() - started, out, timedOut, load: loadEnd(load) }))
    })
  })
}

/** run `items` through `fn`, at most `limit` at a time */
async function pool(items, limit, fn) {
  const results = []
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return results
}

const hasDist = existsSync(DIST_APP)
const curated = GATES.filter((g) => {
  // --only is applied BEFORE the dist check so an excluded prod gate doesn't print a SKIP line for a
  // build it was never going to need
  if (!matchesOnly(g.script)) return false
  if (g.build && !hasDist) {
    console.log(`SKIP  ${g.script} - needs a prod build (run \`npm run build\`)`)
    return false
  }
  return true
})

let scripts = curated.map((g) => g.script)
let banner = `running ${scripts.length} curated gate(s), ${CONCURRENCY} at a time\n`
if (all) {
  const extra = readdirSync(E2E)
    .filter((f) => f.startsWith('verify-') && f.endsWith('.mjs') && !scripts.includes(f) && matchesOnly(f))
    .sort()
  scripts = [...scripts, ...extra]
  banner = `triage mode: ${scripts.length} scripts (${curated.length} curated + ${extra.length} others)\n`
}

// A typo'd --only must not look like a clean run: exit non-zero BEFORE any "running 0 gates" banner.
if (!scripts.length) {
  console.log(`\n✖ --only=${only.join(',')} matched no ${all ? 'e2e/verify-*.mjs script' : 'curated gate'} - nothing ran (\`--list\` prints the names)`)
  process.exit(1)
}
console.log(banner)

// One lease for the whole batch, not one per gate: children inherit OIP_E2E_LEASE through their
// env, so CONCURRENCY stays whatever it is set to instead of deadlocking itself down to 1. Other
// e2e runs on this machine queue behind us; anything that never calls startServer (a dev server, a
// vitest run, another toolchain) cannot be made to, which is what the per-result stamp is for.
await acquireLease({ label: `run-gates (${scripts.length} gates)` })

/**
 * One dev server for the whole batch.
 *
 * A vite per gate costs 9-16 s each, 7-12 minutes of a 90-gate run.
 *
 * Published through the SENTINEL rather than OIP_SHARED_PORT: the sentinel is the
 * auto-attach channel that `startServer({ isolated: true })` correctly refuses, while OIP_SHARED_PORT
 * is the "explicit, trust it" channel that some scripts test to decide whether to isolate at all
 * (verify-collab-code-trust: `isolated: !process.env.OIP_SHARED_PORT`). Setting the env would flip
 * that gate onto a server booted without its VITE_COLLAB_URL, i.e. at the PRODUCTION collab server.
 *
 * Safe only because of the lease above: with one e2e run on the box at a time, nothing else is
 * attached to this server when we tear it down. OIP_GATE_NO_SHARED=1 goes back to a vite per gate.
 */
let sentinelOwned = false
if (!process.env.OIP_GATE_NO_SHARED) {
  const { startServer, SHARED_SENTINEL } = await import('../e2e/_server.mjs')
  const { writeFileSync, rmSync } = await import('node:fs')
  const shared = await startServer({ lease: false, quiet: true })
  if (shared.vite.pid) {
    // we cold-started it, so we publish it and we own its teardown
    writeFileSync(SHARED_SENTINEL, JSON.stringify({ port: shared.port, pid: process.pid }) + '\n')
    sentinelOwned = true
    process.on('exit', () => {
      if (!sentinelOwned) return
      sentinelOwned = false
      try { rmSync(SHARED_SENTINEL) } catch { /* already gone */ }
      shared.vite.kill()
    })
    console.log(`one shared dev server for this batch: ${shared.url}\n`)
  } else {
    // someone already has `npm run e2e:server` up - use it, never tear it down
    console.log(`attached to the shared dev server already on :${shared.port}\n`)
  }
}

// Print each result immediately so an interrupted batch still records its completed gates.
let finished = 0
const results = await pool(scripts, CONCURRENCY, async (script) => {
  const r = await run(script)
  console.log(`  [${++finished}/${scripts.length}] ${r.verdict.cls.padEnd(7)} ${script}  ${(r.ms / 1000).toFixed(0)}s`)
  return gateResult(r)
})

if (CONCURRENCY > 1 && scripts.length > 1) {
  for (const [i, result] of results.entries()) {
    if (!result.failed) continue
    console.log('diagnostic serial retry: ' + result.script)
    results[i] = gateResult(result.attempts[0], await run(result.script))
  }
}

const width = Math.max(...results.map((r) => r.script.length))
// Grouped by class, worst first: the point of the table is that the ACTIONABLE rows sit together
// instead of being scattered through 150 lines nobody reads to the end of.
const ORDER = ['FAILED', 'HUNG', 'HARNESS', 'FLAKY', 'SKIP', 'PASS']
console.log('')
for (const cls of ORDER) {
  const rows = results.filter((r) => r.verdict.cls === cls)
  if (!rows.length) continue
  for (const r of rows) {
    const load = formatLoad(r.load)
    const mark = looksContended(r.load) ? '  ⚠ ' : '  '
    console.log(
      `  ${cls.padEnd(7)} ${r.script.padEnd(width)}  ${(r.ms / 1000).toFixed(0)}s` +
        `${load ? `${mark}[${load}]` : ''}${r.verdict.hint ? `  · ${r.verdict.hint}` : ''}`,
    )
  }
  console.log('')
}

const count = (cls) => results.filter((r) => r.verdict.cls === cls).length
const failed = results.filter((r) => r.failed)
for (const result of failed) {
  for (const [i, attempt] of result.attempts.entries()) {
    console.log(`\n--- ${result.script} attempt ${i + 1}: ${attempt.verdict.cls} ---`)
    console.log(attempt.out.split('\n').slice(-25).join('\n'))
  }
}

// Machine-readable dump so fleet rot can be TRACKED rather than rediscovered each time.
const jsonArg = args.find((a) => a.startsWith('--json='))
if (jsonArg) {
  const { writeFileSync } = await import('node:fs')
  const path = jsonArg.slice('--json='.length)
  writeFileSync(
    path,
    JSON.stringify(
      {
        scripts: results.length,
        ...Object.fromEntries(ORDER.map((c) => [c.toLowerCase(), count(c)])),
        results: results.map((r, index) => ({
          script: r.script, ...r.verdict, ms: r.ms, load: r.load,
          contended: looksContended(r.load),
          curated: index < curated.length,
          failed: r.failed,
          attempts: r.attempts.map(({ verdict, code, signal, ms, load }) => ({ ...verdict, code, signal, ms, load })),
        })),
      },
      null,
      2,
    ),
  )
  console.log(`\nwrote ${path}`)
}

// Loud, above BOTH summaries, and for the same reason as the SUBSET banner below: a run whose
// numbers cannot be trusted must not be REMEMBERED as one whose numbers were fine. A verdict taken
// on a contended box is still a verdict (including a failure on just one attempt), but the TIMINGS are
// noise - measured: the same probe disagreed with itself 7x on one phase, and three
// conclusions were drawn off the first set before anyone looked at the process table.
const contended = results.filter((r) => looksContended(r.load))
if (contended.length) {
  const worst = contended.reduce((a, b) => ((b.load?.cpuPct ?? 0) > (a.load?.cpuPct ?? 0) ? b : a))
  console.log(
    `
⚠ CONTENDED RUN - ${contended.length} of ${results.length} gate(s) ran while this machine was busy ` +
      `(worst: ${formatLoad(worst.load)}). Treat the SECONDS as noise, not measurements. ` +
      `
  Other e2e runs queue behind this one automatically (e2e/_lease.mjs); a dev server, a vitest run or ` +
      `another toolchain does not - close those and re-run before trusting a timing.`,
  )
}

// Loud, above BOTH summaries: the one failure mode of --only is a green subset being remembered as a
// green gate run.
if (only.length) {
  console.log(
    `\n⚠ SUBSET RUN - --only=${only.join(',')} selected ${curated.length} of ${GATES.length} curated gates; ` +
      `the other ${GATES.length - curated.length} did not run. Run \`npm run gates\` unfiltered before committing.`,
  )
}

if (all) {
  const curatedFailed = results.slice(0, curated.length).some((r) => r.failed)
  console.log(
    `\n${results.length} scripts: ${count('PASS')} pass · ${count('FAILED')} failed · ` +
      `${count('HARNESS')} launch failures · ${count('HUNG')} hung · ${count('FLAKY')} failed then passed · ${count('SKIP')} skipped`,
  )
  console.log('Only curated gate failures affect the exit status, including failures that passed on retry.')
  process.exit(curatedFailed ? 1 : 0)
}

const skipped = count('SKIP')
const passed = count('PASS')
if (skipped) console.log(`\n${skipped} gate(s) skipped without testing`)
if (failed.length) console.log(`\n${failed.length} gate(s) failed, including ${count('FLAKY')} that passed on retry`)
else if (only.length || passed !== GATES.length) console.log(`\n${passed} of ${GATES.length} gates passed (SUBSET)`)
else console.log(`\nAll ${passed} gates passed`)
process.exit(failed.length ? 1 : 0)
