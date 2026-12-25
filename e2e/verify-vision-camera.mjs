// A Vision Camera reads the printed label of each box that passes and says where the box is. The simulation knows
// both, so the tags are held against the boxes themselves: each box is read once and in order, two boxes with one
// code are two reads, and the place that the tags give, moved on by the belt speed times the age, is where the box is.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'
import { cleanShot } from './_shot.mjs'
import { rendered } from './_viewport.mjs'

const SPEED = 0.4
const TOP = 0.8
const SECONDS = 18
const LABELS = ['A-1', 'A-1', '20417', 'B-2']
const BOX = { length: 0.5, width: 0.35, height: 0.3 }

const { url, vite } = await startServer({ production: process.argv.includes('--production') })
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => m.type() === 'warning' && /label|vision/i.test(m.text()) && errors.push(m.text()))
  page.setDefaultTimeout(60000)
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(url + '?hook', { waitUntil: 'domcontentloaded', timeout: 120000 })
  await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy())
  await page.evaluate(({ SPEED, TOP, LABELS, BOX }) => {
    const { store, getPackage } = window.__oip
    const packages = ['oip.vision-camera', 'oip.box', 'oip.box-spawner', 'oip.belt-conveyor'].map((id) => getPackage(id))
    const part = (id, packageId, position, params) => ({ id, type: 'part', packageId, position, rotationY: 0, params })
    const tags = Object.fromEntries(['read', 'label', 'code', 'count', 'box', 'boxCount', 'boxLabel', 'boxX', 'boxY', 'boxAngle', 'boxLength', 'boxWidth', 'boxHeight', 'age', 'picture'].map((k) => [`${k}Tag`, `Cam_${k}`]))
    store.loadScene({ version: store.getState().scene.version, packages, parts: [
      part('belt', 'oip.belt-conveyor', [-3, TOP, 0], { segments: [[7, 0]], width: 0.8, speed: SPEED, fpmUnits: false }),
      part('feed', 'oip.box-spawner', [-2.6, TOP + 0.25, 0], { ...BOX, boxesPerMinute: 24, mixAttribute: 'code', mixValues: LABELS.join(', '), turnSpread: 20 }),
      part('cam', 'oip.vision-camera', [0, 0, -0.6], { mountHeight: 2.2, surfaceHeight: TOP, ...tags }),
    ] })
    store.setStProgram('')
    // A software renderer takes a picture every second or two. Two boxes with one code can be told apart only while they
    // move less than half their spacing between pictures.
    store.setTimeScale(0.5)
  }, { SPEED, TOP, LABELS, BOX })
  await rendered(page)
  // The camera window opens by itself, before Play too, and View > Show Camera Views brings it back after it was closed.
  const picture = page.locator('[data-testid=camera-window-picture]:not([hidden])')
  await picture.waitFor()
  await page.click('[data-testid=camera-window-close]')
  await picture.waitFor({ state: 'detached' })
  await page.evaluate(() => window.__oip.store.toggleShowCameras())
  await picture.waitFor()
  const { rows, log } = await page.evaluate(async (until) => {
    const { controller, sim } = window.__oip
    const rows = []
    let pictures = 0
    controller.run()
    for (let time = 0; time < until;) {
      await new Promise(requestAnimationFrame)
      const f = controller.lastFrame
      const tags = f?.tags?.cam
      time = f?.simTime ?? 0
      if (!tags || tags.Cam_picture === pictures) continue
      pictures = tags.Cam_picture
      rows.push({ time, tags: { ...tags }, boxes: Array.from({ length: f.count }, (_, i) => ({
        label: f.labels?.[i] ?? '', at: Array.from(f.positions.subarray(i * 3, i * 3 + 3)), turn: Array.from(f.quats.subarray(i * 4, i * 4 + 4)),
      })) })
    }
    return { rows, log: await sim.readRun() }
  }, SECONDS)
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/ui.png` })
  if (process.env.SHOT) await cleanShot(page, `${process.env.SHOT}/scene.png`)

  // The lens is over the world origin. The picture's right is the world's -X and its top is +Z.
  const worst = { place: 0, angle: 0, length: 0, width: 0, height: 0 }
  let compared = 0
  for (const { tags, boxes } of rows) {
    if (!tags.Cam_box) continue
    const x = -tags.Cam_boxX + SPEED * tags.Cam_age, z = tags.Cam_boxY
    const box = boxes.reduce((a, b) => (Math.hypot(a.at[0] - x, a.at[2] - z) < Math.hypot(b.at[0] - x, b.at[2] - z) ? a : b))
    // a box still settling onto the belt is not at rest on it
    if (Math.abs(box.at[1] - TOP - BOX.height / 2) > 0.01) continue
    const [, y, , w] = box.turn
    const turn = 2 * Math.atan2(y, w) * 180 / Math.PI
    // seen from above, a turn about +Y takes the picture's X (world -X) toward its Y (world +Z)
    const off = (a, b) => Math.abs((((a - b + 90) % 180) + 180) % 180 - 90)
    worst.place = Math.max(worst.place, Math.hypot(box.at[0] - x, box.at[2] - z))
    worst.angle = Math.max(worst.angle, off(tags.Cam_boxAngle, turn))
    for (const k of ['length', 'width', 'height']) worst[k] = Math.max(worst[k], Math.abs(tags[`Cam_box${k[0].toUpperCase()}${k.slice(1)}`] - BOX[k]))
    if (tags.Cam_boxLabel) assert.equal(tags.Cam_boxLabel, box.label, 'the label is the one on that box')
    compared++
  }
  const reads = log.inputs.flatMap(({ input }) => (input.type === 'cameraResult' ? input.reads ?? [] : []))
  const made = rows.at(-1).boxes.length
  const past = rows.at(-1).boxes.filter((b) => b.at[0] > 0).length
  console.log(`${rows.length} pictures, ${compared} boxes compared, ${reads.length} reads of ${past} boxes past the camera. Largest errors:`,
    Object.entries(worst).map(([k, v]) => `${k} ${k === 'angle' ? `${v.toFixed(2)} deg` : `${(v * 1000).toFixed(1)} mm`}`).join(', '))
  if (process.env.DUMP) (await import('node:fs')).writeFileSync(process.env.DUMP, JSON.stringify({ rows, reads }))
  assert.deepEqual(errors, [])
  assert.ok(past >= 4, 'enough boxes went past the camera')
  assert.deepEqual(reads, Array.from({ length: reads.length }, (_, i) => LABELS[i % LABELS.length]), 'each box is read once, in the order they come')
  assert.ok(reads.length >= past && reads.length <= made, 'every box past the camera was read, and none that is not there')
  assert.ok(compared >= 4, 'boxes were found in the picture')
  // A pixel is about 3 mm on top of these boxes.
  assert.ok(worst.place < 0.006, 'the place is where the box is')
  assert.ok(worst.angle < 0.5, 'the angle is how the box is turned')
  assert.ok(Math.max(worst.length, worst.width, worst.height) < 0.006, 'the size is that of the box')
} finally {
  await browser.close()
  vite.kill()
}
