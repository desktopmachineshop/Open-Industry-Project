// The codes printed on boxes are real codes (docs/cargo-bodies.md, "Printed codes"): a decoder that shares nothing with
// the encoder reads each one from the picture a Vision Camera gives its clients.
//
//   1. every type reads straight on, at 3 pixels per module for a square code and 2 for a linear one
//   2. it reads through a camera tilted 30 degrees, on a side of the box, turned on its face and close up
//   3. boxes from a Spawner with Unique ID on read as its serial numbers, in order, while a conveyor moves them
//   4. a box with a code has no other bar code on it, and a text that cannot be encoded leaves the box plain
//
//   node e2e/verify-printed-codes.mjs [--shot <dir>] [--moving] [--measure <type>,<type>]
//
// --moving runs the third check alone.
// --measure prints how small a code of each type can be and still read, over several positions in the picture, in
// place of the checks.
/* global window, localStorage, console, process, requestAnimationFrame, btoa, Buffer */
import { readFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import sharp from 'sharp'
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'
import { createServer as createVite } from '../scripts/lib/cliVite.mjs'
import { startServer } from './_server.mjs'

const shotDir = process.argv.includes('--shot') ? process.argv[process.argv.indexOf('--shot') + 1] : null
const measure = process.argv.includes('--measure') ? process.argv[process.argv.indexOf('--measure') + 1].split(',') : null
if (shotDir) mkdirSync(shotDir, { recursive: true })
let failures = 0
const check = (n, ok, info = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${info ? `  (${info})` : ''}`)
}

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const wasm = readFileSync(createRequire(import.meta.url).resolve('zxing-wasm/reader/zxing_reader.wasm'))
await prepareZXingModule({ overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.length) }, fireImmediately: true })
const vite = await createVite({ configFile: false, root: repo, logLevel: 'error', appType: 'custom', optimizeDeps: { noDiscovery: true } })
const { codeSymbol } = await vite.ssrLoadModule('/src/core/codes/symbol.ts')
await vite.close()

const TEXT = 'BOX-000123'
const TYPES = {
  qr: { format: 'QRCode', reads: TEXT, square: true },
  dataMatrix: { format: 'DataMatrix', reads: TEXT, square: true },
  code128: { format: 'Code128', reads: TEXT, square: false },
  gs1128: { format: 'Code128', reads: '(91)' + TEXT, square: false },
}
const modules = type => codeSymbol(type, TEXT).width

const { port, vite: server } = await startServer()
const browser = await chromium.launch({ headless: true })
const page = await browser.newPage({ viewport: { width: 900, height: 600 } })

const settled = async () => {
  await page.waitForFunction(() => window.__oip.assetsBusy() === false, null, { timeout: 60000 })
  await page.evaluate(async () => {
    for (let i = 0; i < 3; i++) await new Promise(r => requestAnimationFrame(() => r()))
  })
}

/** Commits these parts as the whole scene, with the parts' own packages. */
const place = parts => page.evaluate(list => {
  const { store, getPackage } = window.__oip
  const { scene } = store.getState()
  const packages = [...new Set(list.map(p => p.packageId))].map(id => getPackage(id))
  const other = (scene.packages ?? []).filter(p => !packages.some(q => q.id === p.id))
  store.commit('Place codes', { ...scene, packages: [...other, ...packages],
    parts: list.map(p => ({ type: 'part', name: p.id, rotationY: 0, params: {}, ...p })) })
}, parts)

/** Where the lens is, which way it looks and how high its picture is. */
const lens = () => page.evaluate(() => {
  const { view } = window.__oip
  const { partId, link, height } = view.cameraFeeds.list()[0]
  const m = view.session.factory.machines.get(partId).world(link)
  return { height, eye: [m[12], m[13], m[14]], along: [m[8], m[9], m[10]] }
})

async function picture() {
  const { width, height, data } = await page.evaluate(async () => {
    const { cameraFeeds } = window.__oip.view
    const { camera, rgba } = await cameraFeeds.capture(cameraFeeds.list()[0].id)
    let text = ''
    for (let i = 0; i < rgba.length; i += 0x8000) text += String.fromCharCode(...rgba.subarray(i, i + 0x8000))
    return { width: camera.width, height: camera.height, data: btoa(text) }
  })
  return { width, height, data: new Uint8ClampedArray(Buffer.from(data, 'base64')), colorSpace: 'srgb' }
}

const save = async (name, { width, height, data }) => {
  if (shotDir) await sharp(Buffer.from(data.buffer), { raw: { width, height, channels: 4 } }).png().toFile(join(shotDir, name + '.png'))
}

const read = image => readBarcodes(image, { tryHarder: true, tryRotate: true, tryInvert: false, maxNumberOfSymbols: 8 })
const matches = (found, type) => found.length === 1 && found[0].text === TYPES[type].reads && found[0].format === TYPES[type].format && !found[0].isMirrored
const seen = found => found.length ? found.map(f => f.format + ' ' + f.text).join(', ') : 'nothing'

const HALF = [0.3, 0.2, 0.2]
const lenses = new Map()
const camera = params => ({ id: 'cam', packageId: 'oip.vision-camera', position: [0, 0, 0], params })

/** A camera, and a box with its code in the middle of the picture at `pixels` pixels to the module. The label is
 *  `label` metres wide and the field of view follows from it. */
async function scene(type, pixels, { label = TYPES[type].square ? 0.25 : 0.5, side = false, at = [0, 0], cam = {}, params = {} } = {}) {
  const key = JSON.stringify(cam)
  if (!lenses.has(key)) {
    await place([camera(cam)])
    await settled()
    lenses.set(key, await lens())
  }
  const { eye, along, height } = lenses.get(key)
  // The camera's axis meets the middle of the top, or of the side that faces it.
  const distance = (eye[1] - (side ? HALF[1] : 2 * HALF[1])) / -along[1]
  const spot = eye.map((v, i) => v + along[i] * distance)
  const scale = pixels * modules(type) * distance / label
  const fovDeg = 2 * Math.atan(height / 2 / scale) * 180 / Math.PI
  const facing = along[2] < 0 ? 1 : -1
  await place([camera({ ...cam, fovDeg }), {
    id: 'box', packageId: 'oip.box', position: [spot[0] + at[0], HALF[1], spot[2] + at[1] - (side ? facing * HALF[2] : 0)],
    params: { length: 2 * HALF[0], height: 2 * HALF[1], width: 2 * HALF[2], codeType: type, codeText: TEXT, codeWidth: label, codeHeight: 0.05,
      codeFace: side ? (facing > 0 ? 'front' : 'back') : 'top', ...params },
  }])
  await settled()
  return picture()
}

async function shows(name, type, pixels, options) {
  const image = await scene(type, pixels, options)
  const found = await read(image)
  await save(name.replaceAll(/[^a-z0-9]+/gi, '-'), image)
  check(name, matches(found, type), seen(found))
}

async function verify() {
  for (const [type, { square }] of Object.entries(TYPES)) {
    const small = square ? 3 : 2
    await shows(`${type} at ${small} pixels per module`, type, small)
    await shows(`${type} through a camera tilted 30 degrees`, type, small + 1, { cam: { tiltDeg: -30 } })
    await shows(`${type} on a side of the box`, type, small + 1, { side: true, cam: { tiltDeg: -60 } })
    // A straight line has to cross a bar code from end to end, so a turned one needs tall bars.
    await shows(`${type} turned 20 degrees`, type, small + 1, { params: { codeTurn: 20, codeHeight: 0.2 } })
    // Close up, the edges stay sharp and the lights do not wash the label out.
    await shows(`${type} close up`, type, square ? 20 : 6, { cam: { resX: 1280, resY: 960 } })
  }
  const plain = await scene('code128', 3, { params: { codeText: 'größer' } })
  await save('no-code', plain)
  const found = await read(plain)
  const drawn = await page.evaluate(() => [...window.__oip.view.session.factory.cargo.bodies.values()].map(b => b.slots.length))
  check('a text the code cannot hold leaves the box plain', found.length === 0 && drawn.join() === '1', `${seen(found)}, ${drawn} drawn`)
}

/** Boxes from a spawner, read as they pass under a camera. */
async function moving(type) {
  const cam = { mountHeight: 3, fovDeg: 50, resX: 1280, resY: 960 }
  await place([camera(cam)])
  await settled()
  const { eye: [x, , z] } = await lens()
  await place([
    camera(cam),
    { id: 'belt', packageId: 'oip.belt-conveyor', position: [x - 3.5, 1, z], params: { segments: [[7, 0]], width: 0.8, fpmUnits: false, speed: 0.3 } },
    { id: 'feed', packageId: 'oip.box-spawner', position: [x - 3, 1.5, z], params: {
      uniqueId: true, idPrefix: 'M-', idStart: 98, idDigits: 3, boxesPerMinute: 18,
      productSettings: JSON.stringify({ codeType: type, codeWidth: TYPES[type].square ? 0.25 : 0.5, codeHeight: 0.1 }),
    } },
  ])
  await settled()
  await page.evaluate(() => window.__oip.controller.run())
  const order = [], first = new Map()
  let travel = 0
  for (const until = Date.now() + 60000; order.length < 3 && Date.now() < until;) {
    const image = await picture()
    for (const { text, format, position } of await read(image)) {
      if (format !== TYPES[type].format || order.includes(text)) {
        travel = Math.max(travel, Math.abs(position.topLeft.x - (first.get(text) ?? position.topLeft.x)))
        continue
      }
      order.push(text)
      first.set(text, position.topLeft.x)
      await save(`moving-${type}-${order.length}`, image)
    }
  }
  if (!order.length) await save(`moving-${type}-none`, await picture())
  await page.evaluate(() => window.__oip.controller.stop())
  check(`${type} on boxes that a conveyor moves gives their serial numbers in order`,
    order.slice(0, 3).join() === ['M-098', 'M-099', 'M-100'].map(id => type === 'gs1128' ? '(91)' + id : id).join() && travel > 20,
    `${order.join(', ')}, moved ${Math.round(travel)} pixels in the picture`)
}

async function smallest(type) {
  const rows = []
  for (const pixels of [1, 1.25, 1.5, 1.75, 2, 2.5]) {
    let good = 0
    const tries = 8
    // Each try puts the modules at another place on the pixels, and turns the label a little.
    for (let i = 0; i < tries; i++) {
      const image = await scene(type, pixels, { at: [i * 0.00171, i * 0.00113], params: { codeTurn: i % 4, codeHeight: 0.1 } })
      if (matches(await read(image), type)) good++
    }
    rows.push(`${pixels.toFixed(2)}: ${good}/${tries}`)
  }
  console.log(`${type}  ${rows.join('  ')}`)
}

try {
  await page.goto(`http://localhost:${port}/app/?hook`)
  await page.evaluate(() => {
    localStorage.clear()
    localStorage.setItem('oip-web/tutorial-done', '1')
  })
  await page.reload()
  await page.waitForFunction(() => window.__oip?.controller && window.__oip.getPackage, null, { timeout: 120000 })
  await settled()

  if (measure) for (const type of measure) await smallest(type)
  else {
    if (!process.argv.includes('--moving')) await verify()
    for (const type of ['qr', 'code128']) await moving(type)
  }
} finally {
  await browser.close()
  server.kill()
}
console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)
