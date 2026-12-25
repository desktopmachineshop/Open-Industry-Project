// Keep each sightline fixed while moving the orbit target. The editor
// changes its near plane for close work. A distant label must stay put.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import sharp from 'sharp'
import { startServer } from './_server.mjs'
import { cleanShot } from './_shot.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { depthReport, focusChange } from './probes/depth-report.mjs'
import { panError } from './probes/floor-metrics.mjs'
import { floorBuilds, look, observe, operate, place, pose, settle, watchFloorPage } from './probes/floor-scenes.mjs'

const software = process.argv.includes('--swiftshader')
const singleSample = process.argv.includes('--single-sample')
const turns = process.argv.includes('--motion')
const gl = software || process.argv.includes('--webgl')
const backend = gl ? 'WebGL' : 'WebGPU'
const driver = software ? 'SwiftShader' : backend
const root = join(process.env.OIP_VIEW_SHOTS ?? 'e2e/shots/depth', driver + (singleSample ? '-1x' : '') + (turns ? '-motion' : ''))
const width = 1120, height = 752
const views = {
  agv: [-3.1, 1.55, -7.3, -.7, 1.04, -5.24],
  arm: [1.4, 2.6, 2.7, 5.95, 1.62, -.91],
  loads: [-16, 1.65, -16, 15.7, 2.12, -6.7],
  shoulder: [4.58, 2.16, .28, 5.95, 1.62, -.91],
  rail: [-1.71, .86, 1.3, -.94, .8, .29],
  rack: [11.22, 2.05, -10.1, 15.7, 2.12, -6.7],
}

// A blank patch is stable too. Count the expected material on both images.
const yellow = (r, g, b) => r > 105 && g > 75 && g > .70 * r && b < .55 * r
const film = (r, g, b) => r > 118 && r > g + 3 && g > b && r - b < 34
const rail = (r, g, b) => b > 47 && b > g && g > r + 24
const ink = (r, g, b) => Math.max(r, g, b) < 95

// Subject, rectangle, minimum visible pixels and pixel test.
const patches = {
  agv: [['stripes', 414, 500, 137, 73, 500, yellow], ['vent label', 543, 269, 73, 49, 200, yellow]],
  arm: [
    ['shoulder', 568, 354, 43, 38, 30, yellow],
    ['upper arm', 652, 138, 39, 78, 80, yellow],
    ['elbow', 605, 49, 39, 45, 7, yellow],
    ['aisle lettering', 543, 25, 34, 12, 24, ink],
  ],
  loads: [['wrapped pallets', 665, 240, 89, 115, 700, film]],
  shoulder: [['warning plate', 595, 324, 100, 88, 350, yellow]],
  rail: [['flange under sensor', 296, 86, 170, 41, 1700, rail]],
  rack: [['stretch film', 492, 260, 288, 166, 10000, film]],
}

const orthoPatches = {
  agv: [['stripes', 451, 462, 114, 62, 250, yellow], ['vent label', 534, 279, 84, 54, 125, yellow]],
  arm: [['shoulder', 561, 358, 54, 46, 30, yellow]],
  loads: [['wrapped pallets', 685, 238, 90, 122, 700, film]],
}

const closeFocus = camera => camera.map((v, i) => i < 3 ? v : camera[i-3] + .00015 * (v - camera[i-3]))

async function read(file) {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height, info.channels], [width, height, 3], file)
  return data
}

function compare(a, b, [subject, left, top, w, h, min, visible]) {
  let first = 0, second = 0, changed = 0
  for (let y = top; y < top + h; y++) {
    for (let x = left; x < left + w; x++) {
      const i = (y * width + x) * 3
      if (visible(a[i], a[i+1], a[i+2])) first++
      if (visible(b[i], b[i+1], b[i+2])) second++
      for (let j = i; j < i+3; j++) if (Math.abs(a[j] - b[j]) > 5) changed++
    }
  }
  return { subject, signal: Math.min(first, second), min, percent: changed * 100 / (w * h * 3) }
}

// Rotation changes edge coverage. Compare the same pan at both
// near planes to distinguish that change from extra shimmer.
function motion(start, end, [, x, y, w, h]) {
  const region = [x / width, y / height, (x + w) / width, (y + h) / height]
  const image = data => ({ data, width, height })
  const rms = key => panError(image(start[key]), image(end[key]), start.pose, end.pose, region, w * h * 3).rms
  return { normalPan: rms('normal'), closePan: rms('close') }
}

async function recordedShot(page, dir, subject, time, camera) {
  const file = join(dir, subject + '-playback.png')
  const key = 'capture' + subject
  await page.waitForFunction(t => window.__oip.controller.recording.history.end >= t - 1e-5, time)
  await operate(page, 't' + (time + .5))
  // Use the still capture so that opening the timeline doesn't resize the viewport.
  await page.exposeFunction(key, async () => {
    await settle(page)
    await look(page, camera)
    await cleanShot(page, file, { deselect: false })
  })
  await page.evaluate(({ key, time }) => window.__oip.controller.recording.capture(time, window[key]), { key, time })
  return read(file)
}

function replayPlates(machine, crops, live, recorded) {
  const plates = crops.map(patch => compare(recorded, live, patch))
  for (const { subject, signal, min, percent } of plates) {
    assert.ok(signal >= min, 'missing ' + subject + ' after seeking')
    assert.equal(percent, 0, machine + ' ' + subject + ' changed after seeking')
  }
  return plates
}

async function checkTruck(page, dir, end, crops) {
  const recorded = await recordedShot(page, dir, 'agv', 8, end.pose)
  const plates = replayPlates('AGV', crops, end.normal, recorded)
  return { plates, seek: focusChange('AGV recording', recorded, end.normal, width) }
}

// This patch stays clear of the cartons at 2.9 and 3 seconds. A frozen
// texture would also look identical across two delivery schedules.
async function checkBelt(page, dir, end, crops) {
  const patch = ['exposed fabric', 602, 712, 50, 36, 0, () => true]
  const previous = await read(join(dir, 'arm-turn-29.png'))
  const moving = compare(previous, end.normal, patch).percent
  await page.evaluate(() => window.__oip.controller.stop())
  await settle(page)
  // The first run skipped the entire ramp. Now publish a frame during it.
  await operate(page, 't0.1')
  await operate(page, 't3')
  await look(page, end.pose)
  const file = join(dir, 'arm-stepped.png')
  await cleanShot(page, file, { deselect: false })
  const stepped = await read(file)
  const drift = compare(stepped, end.normal, patch).percent
  const changes = focusChange('step schedule', stepped, end.normal, width)
  console.log('Belt movement %', moving, 'drift %', drift, 'full-frame pixels', changes.pixels)
  assert.ok(moving > .5, 'fabric did not move between 2.9 and 3 seconds')
  assert.equal(drift, 0, 'belt phase depends on delivered frames')

  await page.waitForFunction(() => window.__oip.controller.recording.history.end >= 3 - 1e-5)
  const error = await page.evaluate(() => {
    const { lastFrame, recording } = window.__oip.controller
    const live = lastFrame.joints.unit_4
    const recorded = recording.history.sample(3).frame.joints.unit_4
    return Math.max(...Object.keys(live).map(k => Math.abs(live[k] - recorded[k])))
  })
  assert.ok(error <= 5.1e-8, 'robot joint drift on replay ' + error)
  const recorded = await recordedShot(page, dir, 'arm', 3, end.pose)
  const plates = replayPlates('Robot', crops, end.normal, recorded)
  const replay = compare(recorded, end.normal, patch).percent
  assert.equal(replay, 0, 'belt phase changed when seeking back to 3 seconds')
  return { moving, drift, replay, plates, jointError: error, steps: changes, seek: focusChange('recording', recorded, end.normal, width) }
}

// A narrow field of view keeps the robot large enough to count at the
// far plane. Inspecting nearby equipment should not move that plane.
async function robotAtLimit() {
  const { table, viewer, navigation } = window.__oip.view.session
  const Camera = navigation.camera.constructor
  const robot = [...table.visible()].filter(s => s.owner.partId === 'unit_4')
  if (!robot.length) throw Error('Missing robot')
  const rows = Uint32Array.from(robot, s => s.batch.first + s.index).sort()
  const rect = { left: 0, top: 0, width: 96, height: 96 }
  const counts = []
  for (const degrees of [0, 36, 74, 142]) {
    const a = degrees * Math.PI / 180, c = Math.cos(a), s = Math.sin(a)
    for (const distance of [1995, 2005]) {
      const px = 1.24 - distance*c, pz = -1.85 - distance*s
      const pose = { px, py: 1, pz, tx: px + .01*c, ty: 1, tz: pz + .01*s }
      const camera = new Camera(pose, 'perspective', rect, .14)
      const pixels = await viewer.preview(camera.matrix, rect.width, rect.height, rows)
      let covered = 0
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) covered++
      counts.push({ degrees, distance, covered })
    }
  }
  return counts
}

async function capture(browser, label, url, errors) {
  const dir = join(root, label)
  mkdirSync(dir, { recursive: true })
  const page = await browser.newPage({ viewport: { width: 1712, height: 1006 }, deviceScaleFactor: 1, serviceWorkers: 'block' })
  // Software rasterization can take several seconds per frame on a busy host.
  if (software) page.setDefaultTimeout(90_000)
  watchFloorPage(page, errors)
  const metrics = [], focus = []
  try {
    await page.addInitScript(observe, gl)
    const quality = singleSample ? '&msaa=0&nooverlaypass' : ''
    await page.goto(url + '?scene=demo&hook' + quality, { waitUntil: 'domcontentloaded' })
    await settle(page)
    // The pallet checks count film over cardboard, and the demo's Christmas paper hides those colours.
    // An older build passed for comparison has no presents to turn off.
    await page.evaluate(() => window.__oip.view.setPresents?.(false))
    await settle(page)
    assert.equal(await page.evaluate(() => window.__oip.view.getStats().backend), backend)
    if (singleSample) assert.equal(await page.evaluate(() => window.__oip.view.session.table.samples), 1)
    if (software) {
      const renderer = await page.evaluate(() => {
        const gl = window.__oip.view.session.canvas.getContext('webgl2')
        const info = gl.getExtension('WEBGL_debug_renderer_info')
        return info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
      })
      assert.match(renderer, /SwiftShader/i)
    }
    async function pair(view, first, second, mode, crops, start) {
      const shot = async (p, suffix) => {
        await look(page, p, mode)
        const file = join(dir, view + suffix + '.png')
        await cleanShot(page, file, { deselect: false })
        return read(file)
      }
      const a = await shot(first, ''), b = await shot(second, mode === 'perspective' ? '-near' : '-shift')
      // Orthographic shifts can clip different foreground objects.
      if (mode === 'perspective') focus.push(focusChange(view, a, b, width))
      const end = { normal: a, close: b, pose: first }
      for (const patch of crops) {
        metrics.push({ view, ...compare(a, b, patch), ...(start && motion(start, end, patch)) })
      }
      return end
    }
    // Freeze the machine at each tenth of a second. Only the focus changes
    // between exposures, even when a label turns nearly edge-on.
    async function turn(subject, camera, start, stop) {
      if (!turns) return
      const headings = new Set()
      for (let tick = start; tick < stop; tick++) {
        const time = tick / 10
        await operate(page, 't' + time)
        const angle = await page.evaluate(subject => {
          const { store, controller } = window.__oip
          if (subject === 'arm') return controller.lastFrame.joints.unit_4.j1
          const truck = store.getState().scene.parts.find(p => p.packageId === 'oip.agv' && p.params.commandTag === 'SupplyCmd')
          return controller.lastFrame.basePoses?.[truck.id]?.yaw ?? truck.rotationY
        }, subject)
        assert.ok(Number.isFinite(angle), subject + ' heading at ' + time)
        headings.add(Math.round(angle * 180 / Math.PI))
        await pair(subject + '-turn-' + tick, pose(camera), pose(closeFocus(camera)), 'perspective', [])
        Object.assign(focus.at(-1), { time, angle })
      }
      assert.ok(headings.size >= 5, subject + ' only showed ' + headings.size + ' distinct headings')
    }
    for (const [name, camera] of Object.entries(views)) {
      const close = closeFocus(camera)
      let start
      for (const [i, pan] of [0, .0012, -.0025].entries()) {
        const end = await pair(name + '-' + i, pose(camera, pan, -pan / 2), pose(close, pan, -pan / 2), 'perspective', patches[name], start)
        start ??= end
      }
    }
    // Orthographic zoom follows the orbit distance. Slide the eye and
    // target together to change depth while preserving the image.
    for (const [name, crops] of Object.entries(orthoPatches)) {
      const camera = views[name]
      const axis = camera.slice(0, 3).map((v, i) => v - camera[i+3])
      const scale = .1073 / Math.hypot(...axis)
      const shift = camera.map((v, i) => v + axis[i % 3] * scale)
      await pair(name + '-ortho', pose(camera), pose(shift), 'orthographic', crops)
    }
    // The AGV has turned by eight seconds. Check the far side stripes,
    // the front plate and the small label above the vents in their new locations.
    await look(page, pose(views.agv))
    await turn('agv', views.agv, 70, 80)
    await operate(page, 't8')
    const plates = [
      ['side stripes', 330, 493, 72, 77, 125, yellow],
      ['front plate', 476, 360, 87, 56, 225, yellow],
      ['vent label', 289, 264, 39, 50, 55, yellow],
    ]
    const truck = await pair('agv-turned', pose(views.agv), pose(closeFocus(views.agv)), 'perspective', plates)
    const agv = label === 'rust' ? await checkTruck(page, dir, truck, plates) : undefined
    await page.evaluate(() => window.__oip.controller.stop())
    // The PLC turns the robot through 110 degrees. The base plate and
    // elbow cap face the camera together at the end of this move.
    await place(page, 'moving')
    const turned = [-2.5, 2.45, 1.85, 1.24, 1.52, -1.85]
    await turn('arm', turned, 18, 30)
    if (!turns && label === 'rust') {
      await operate(page, 't2.9')
      await look(page, pose(turned))
      await cleanShot(page, join(dir, 'arm-turn-29.png'), { deselect: false })
    }
    await operate(page, 't3')
    const angle = await page.evaluate(() => window.__oip.controller.lastFrame.joints.unit_4.j1)
    assert.ok(Math.abs(angle - 110 * Math.PI / 180) < .001, 'robot joint angle ' + angle)
    const markings = [
      ['shoulder', 545, 508, 37, 31, 22, yellow],
      ['upper arm', 589, 381, 36, 54, 80, yellow],
      ['elbow', 583, 318, 29, 31, 7, yellow],
    ]
    const end = await pair('arm-turned', pose(turned), pose(closeFocus(turned)), 'perspective', markings)
    const belt = label === 'rust' ? await checkBelt(page, dir, end, markings) : undefined
    const limit = label === 'rust' ? await page.evaluate(robotAtLimit) : []
    await page.evaluate(() => window.__oip.controller.stop())
    writeFileSync(join(dir, 'depth.json'), JSON.stringify(metrics, null, 2)+'\n')
    writeFileSync(join(dir, 'focus.json'), JSON.stringify(focus, null, 2)+'\n')
    console.table(metrics)
    if (belt) writeFileSync(join(dir, 'belt.json'), JSON.stringify(belt, null, 2)+'\n')
    if (agv) writeFileSync(join(dir, 'agv.json'), JSON.stringify(agv, null, 2)+'\n')
    return { metrics, focus, limit, belt, agv }
  } finally {
    await page.close()
  }
}

const { url, vite } = await startServer({ production: true, distDir: process.env.OIP_AFTER_DIST })
const servers = [], errors = []
let browser
try {
  // Exercise the GL clip conversion on a second driver independently of the host GPU.
  browser = software
    ? await chromium.launch({ channel: 'chromium', args: ['--use-angle=swiftshader'] })
    : await launchWebGpu()
  const captures = {}
  for (const [label, origin] of await floorBuilds(url, servers)) {
    if (label === 'rust' || label === 'before') captures[label] = await capture(browser, label, origin, errors)
  }
  const { metrics, focus, limit, belt, agv } = captures.rust
  depthReport(root, singleSample ? driver + ' without MSAA' : driver, width, captures)
  assert.deepEqual(errors, [])
  const comparisons = [...focus, belt.steps, belt.seek, agv.seek]
  for (const { view, pixels, largest, percent } of comparisons) {
    assert.ok(percent < .05, view+' changed '+pixels+' pixels across the frame ('+percent.toFixed(3)+'%)')
    assert.ok(largest < 16, view+' changed a connected patch of '+largest+' pixels')
  }
  for (const result of limit) {
    const { distance, covered } = result
    assert.ok(distance < 2000 ? covered > 40 : covered === 0, 'robot at far plane ' + JSON.stringify(result))
  }
  for (const { view, subject, signal, min, percent, normalPan, closePan } of metrics) {
    assert.ok(signal >= min, view+' '+subject+' visible pixels '+signal+' < '+min)
    if (normalPan != null) {
      assert.ok(closePan <= normalPan + 1.5, view+' '+subject+' pan RMS '+normalPan+' vs '+closePan)
    }
    assert.ok(percent < .5, view+' '+subject+' depth instability '+percent.toFixed(3)+'%')
  }
  console.log('PASS', driver, metrics.length, 'surface checks,', focus.length, 'full frames and', limit.length, 'far plane checks in', root)
} finally {
  await browser?.close()
  vite.kill()
  for (const server of servers) server.close()
}
