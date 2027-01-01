// What the runtime adds to Blood's browser host. Needs dist/counter.html and
// dist/tasks.html, which `npm test` builds first.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright'
import { ArtifactDriver } from './benchmark/driver.mjs'
import { serveArtifact } from './benchmark/serve.mjs'

let browser
before(async () => { browser = await chromium.launch() })
after(() => browser.close())

async function open(t, name, contextOptions = {}) {
  const site = await serveArtifact(join(import.meta.dirname, 'dist', `${name}.html`))
  const context = await browser.newContext({ viewport: { width: 390, height: 700 }, ...contextOptions })
  t.after(async () => { await context.close(); site.close() })
  const page = await context.newPage()
  const app = new ArtifactDriver(page, site.url)
  await app.open()
  return { app, page, context }
}

test('keeps state over a reload and follows outside changes', async t => {
  const { app } = await open(t, 'counter')
  await app.click('Add one')
  await app.fill('Name', 'Ada')
  assert.ok(await app.shows('Ada clicked 1 times'))
  await app.reload()
  assert.ok(await app.shows('Ada clicked 1 times'))
  await app.changeStorageFromOutside({ state: '{"count":41,"name":"Remote"}' })
  assert.ok(await app.shows('Remote clicked 41 times'))
})

const press = page => page.evaluate(() => {
  // One browser task, so nothing the page scheduled can run in between.
  const { x, y, width, height } = document.querySelector('[aria-label="Add one"]').getBoundingClientRect()
  const at = { clientX: x + width / 2, clientY: y + height / 2, pointerId: 1, isPrimary: true, bubbles: true, cancelable: true, view: window }
  const surface = document.getElementById('surface')
  surface.dispatchEvent(new PointerEvent('pointerdown', { ...at, buttons: 1 }))
  surface.dispatchEvent(new PointerEvent('pointerup', at))
  return localStorage.getItem('state')
})

test('saves an edit before anything else can happen', async t => {
  const { page } = await open(t, 'counter')
  assert.equal(JSON.parse(await press(page)).count, 1)
  assert.equal(JSON.parse(await press(page)).count, 2)
})

test('keeps an edit made just before the page closes', async t => {
  const { app, page } = await open(t, 'counter')
  await app.clickMiddle('Add one')
  await page.reload()
  await app.open()
  assert.ok(await app.shows('clicked 1 times'))
})

test('reports a failed save and tries again', async t => {
  const { app, page } = await open(t, 'counter')
  await page.evaluate(() => {
    const { setItem } = Storage.prototype
    Storage.prototype.setItem = () => { throw Error('Storage is full') }
    window.repairStorage = () => { Storage.prototype.setItem = setItem }
  })
  await app.click('Add one')
  assert.ok(await page.getByRole('alert').getByText('Storage is full').isVisible())
  await page.evaluate(() => { window.repairStorage(); dispatchEvent(new Event('pagehide')) })
  assert.ok(await page.locator('#error').isHidden())
  assert.equal(JSON.parse((await app.storage()).state).count, 1)
})

test('starts fresh from damaged state', async t => {
  const { app } = await open(t, 'counter')
  await app.changeStorageFromOutside({ state: '{"count":' })
  assert.ok(await app.shows('clicked 0 times'))
})

test('follows the color scheme', async t => {
  const { app, page } = await open(t, 'counter', { colorScheme: 'light' })
  const corner = () => page.screenshot({ clip: { x: 2, y: 600, width: 1, height: 1 } }).then(png => png.toString('base64'))
  const light = await corner()
  await page.emulateMedia({ colorScheme: 'dark' })
  await app.settle()
  assert.notEqual(await corner(), light)
})

test('scrolls with a swipe and does not press what the swipe starts on', async t => {
  const { app, page, context } = await open(t, 'tasks', { hasTouch: true, isMobile: true })
  await app.click('Add 500 samples')
  const box = await app.control('Sample 5').boundingBox()
  const x = box.x + box.width / 2, start = box.y + box.height / 2
  const touch = await context.newCDPSession(page)
  const send = (type, y) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x, y }] })
  await send('touchStart', start)
  for (let y = start; y > start - 200; y -= 10) await send('touchMove', y)
  await send('touchEnd')
  await app.settle()
  const moved = await app.control('Sample 5').boundingBox()
  assert.ok(moved.y < box.y - 100, `moved from ${box.y} to ${moved.y}`)
  assert.equal(await app.isOn('Sample 5'), false)
  await page.touchscreen.tap(x, moved.y + moved.height / 2)
  await app.settle()
  assert.equal(await app.isOn('Sample 5'), true)
})
