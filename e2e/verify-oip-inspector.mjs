// Exercise the same 10,000 inputs and outputs as compact arrays and as
// separate scalar ports. Use the editor's agent tools to author each part.
import assert from 'node:assert/strict'
import { startServer } from './_server.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'

const { url, vite } = await startServer({ production: process.argv.includes('--production') })
const browser = await launchWebGpu()
try {
  const page = await browser.newPage({ viewport: { width: 1500, height: 920 } })
  page.setDefaultTimeout(60000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    localStorage.setItem('oip-web/tutorial-done', '1')
    const replies = new Map()
    let serial = 0
    window.oipAgent = {
      serve() {},
      onCall(send) {
        window.agent = (name, args) => new Promise((resolve, reject) => {
          const id = ++serial
          replies.set(id, r => r.ok ? resolve(JSON.parse(r.text)) : reject(Error(r.error)))
          send({ id, name, args })
        })
        return () => { delete window.agent }
      },
      reply(id, result) { replies.get(id)(result); replies.delete(id) },
    }
  })
  await page.goto(url + '?hook', { waitUntil: 'domcontentloaded', timeout: 120000 })
  await page.waitForFunction(() => window.agent && window.__oip?.controller && !window.__oip.assetsBusy())
  const machine = page.getByTestId('machine-dialog')
  const mappings = machine.getByTestId('machine-map')
  async function starter() {
    await page.keyboard.press('Control+Shift+P')
    await page.locator('.palette-input').fill('machine plc')
    await page.locator('.palette-label').filter({ hasText: 'Machine PLC' }).first().click()
    const code = await machine.getByTestId('machine-source').inputValue()
    assert.equal(await machine.getByTestId('machine-attach').isEnabled(), true, await machine.locator('.props-error').allTextContents())
    return code
  }
  async function closeMachine() {
    await page.keyboard.press('Escape')
    await machine.waitFor({ state: 'hidden' })
  }
  const trials = []
  page.on('worker', worker => {
    if (worker.url().includes('projectTests.worker')) trials.push(worker)
  })
  const draft = await page.evaluate(async () => {
    const { store, savedProject } = window.__oip
    store.loadScene({ version: store.getState().scene.version, parts: [] }, { persist: false })
    const { manifest, behavior, sequence } = await window.agent('get_part_sdk', { example: 'array-io' })
    const before = store.getState(), undo = store.undoStack.length, saved = await savedProject()
    const check = async checkpoints => {
      const reply = await window.agent('check_part', { manifest, behavior, sequence: checkpoints })
      const after = store.getState()
      if (after.scene !== before.scene || after.userPackages !== before.userPackages ||
          store.undoStack.length !== undo || await savedProject() !== saved) throw Error('Checking the draft edited the project')
      return reply
    }
    const pass = await check(sequence)
    const fail = await check([{ inputs: { 'Eye[9999]': true }, expect: { 'tags.Lamp[9999]': false } }])
    return { pass, fail }
  })
  assert.equal(draft.pass.ok, true, JSON.stringify(draft.pass))
  assert.equal(draft.pass.test.checks, 9)
  assert.deepEqual(draft.pass.test.failures, [])
  assert.equal(draft.fail.ok, false)
  assert.deepEqual(draft.fail.test.failures, ['Step 1 tags.Lamp[9999] expected false, got true'])
  assert.equal(trials.length, 2, 'Expected a new project test worker for each draft check')
  console.log('Verified isolated draft checks at index 9999 without editing or saving the project')
  const field = key => page.locator(`.inspector [data-param="${key}"] [data-testid="tag-field"]`)
  const count = () => page.locator('.inspector [data-testid="tag-field"]').count()
  await page.evaluate(async () => {
    const { store } = window.__oip
    const { name, manifest, behavior } = await window.agent('get_part_sdk', { example: 'array-io' })
    const pkg = await window.agent('save_part_definition', { name, manifest, behavior })
    const { results: [part] } = await window.agent('apply_edits', { edits: [{ op: 'add', package: pkg.id, position: [0, 0, 0] }] })
    store.setStProgram('VAR_INPUT Lamp : ARRAY[0..9999] OF BOOL; END_VAR VAR_OUTPUT Eye : ARRAY[0..9999] OF BOOL; END_VAR Eye[9999] := Lamp[9999];')
    store.select(part.id)
  })
  await field('eyes').waitFor()
  assert.equal(await count(), 3)
  await page.locator('.inspector [data-param="eyes"] [data-kind="driven"]').waitFor()
  await page.locator('.inspector [data-param="lamps"] [data-kind="read"]').waitFor()
  assert.equal(await field('eyes').inputValue(), 'Eye')
  await field('eyes').focus()
  await page.locator('.tag-suggest-name', { hasText: /^Eye$/ }).waitFor()
  await field('eyes').blur()
  const arrays = await starter()
  assert.match(arrays, /Eye : ARRAY\[0\.\.9999\] OF BOOL;/)
  assert.match(arrays, /Lamp : ARRAY\[0\.\.9999\] OF BOOL;/)
  assert.equal(await mappings.count(), 3)
  assert.equal(await machine.locator('.ctl-dim').filter({ hasText: 'BOOL[10000]' }).count(), 2)
  await closeMachine()
  console.log('Verified array ports, indexed PLC binding and machine array declarations')
  const { id, preview } = await page.evaluate(async () => {
    const { store } = window.__oip
    store.setStProgram('')
    const lines = f => Array.from({ length: 10000 }, (_, i) => f(i))
    const behavior = [
      'oip Banks {',
      ...lines(i => `input a${i}: dint = "Read${i}";`),
      ...lines(i => `output b${i}: dint = "Send${i}";`),
      ...lines(i => `write b${i} = a${i};`), '}',
    ].join('\n')
    const pkg = await window.agent('save_part_definition', { name: 'Banks', behavior })
    const { results: [part] } = await window.agent('apply_edits', { edits: [{ op: 'add', package: pkg.id, position: [1, 0, 0] }] })
    store.select(part.id)
    const [listed] = await window.agent('get_catalog', { query: pkg.id })
    const last = await window.agent('get_catalog', { id: pkg.id, offset: 19800 })
    const first = await window.agent('get_scene', { id: part.id })
    return {
      id: part.id,
      preview: {
        created: pkg.params.length, omitted: pkg.paramsOmitted, listed: listed.tags.length, tagsOmitted: listed.tagsOmitted,
        lastPage: Object.keys(last.params).length, end: last.params.b9999.default,
        placed: Object.keys(first.part.params).length, next: first.nextOffset,
      },
    }
  })
  assert.deepEqual(preview, {
    created: 200, omitted: 19800, listed: 32, tagsOmitted: 19968,
    lastPage: 200, end: 'Send9999', placed: 200, next: 200,
  })
  await field('a0').waitFor()
  console.log('Opened scalar ports')
  assert.equal(await count(), 100)
  await page.locator('.inspector-pages button').last().click()
  await field('a100').waitFor()
  await page.locator('.inspector-filter').fill('b9999')
  await field('b9999').waitFor()
  assert.equal(await count(), 1)
  await field('b9999').fill('LastCell')
  await field('b9999').press('Enter')
  await page.waitForFunction(id => window.__oip.store.getState().scene.parts.find(p => p.id === id)?.params.b9999 === 'LastCell', id)
  const selected = await page.evaluate(async id => {
    const result = await window.agent('get_scene', { id, names: ['a9999', 'b9999'] })
    return result.part.params
  }, id)
  assert.deepEqual(selected, { a9999: 'Read9999', b9999: 'LastCell' })
  console.log('Verified bounded agent previews and the last page of 20,000 ports')
  await page.evaluate(id => window.__oip.store.requestParamFocus(id, 'a9999'), id)
  await page.waitForFunction(() => document.activeElement?.closest('[data-param]')?.dataset.param === 'a9999')
  assert.equal(await field('a9999').inputValue(), 'Read9999')
  assert.equal(await count(), 100)
  await field('a9999').blur()
  const scalars = await starter()
  assert.match(scalars, /Read9999 : DINT;/)
  assert.match(scalars, /LastCell : DINT;/)
  assert.equal(await mappings.count(), 64)
  const first = await mappings.first().inputValue()
  await machine.locator('.inspector-pages button').last().click()
  assert.notEqual(await mappings.first().inputValue(), first)
  await machine.locator('input[type="search"]').fill('LastCell')
  assert.equal(await mappings.count(), 1)
  assert.equal(await mappings.inputValue(), 'LastCell')
  await mappings.fill('')
  assert.equal(await machine.locator('datalist option').count(), 64)
  await mappings.fill('LastCell')
  assert.equal(await machine.locator('datalist option').count(), 1)
  await mappings.blur()
  await closeMachine()
  console.log('Verified 20,000 machine signals with bounded mapping rows and suggestions')
  await page.waitForFunction(() => !window.__oip.assetsBusy())
  assert.equal(page.workers().some(w => trials.includes(w)), false, 'A draft check worker is still running')
  assert.deepEqual(errors, [])
  console.log('OIP Inspector passed array wiring, 20,000 scalar ports, paging, filtering, editing and focus')
} finally {
  await browser.close()
  vite.kill('SIGTERM')
}
