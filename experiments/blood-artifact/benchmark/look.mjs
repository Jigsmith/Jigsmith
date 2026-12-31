#!/usr/bin/env node
// look.mjs <artifact.html> [--dark] [--width N] [--shot file.png] [step...]
// Opens an artifact, performs steps and prints what a person or screen reader
// finds. Steps: click=<control name>, fill=<field name>=<text>, wait=<ms>, reload
import { chromium } from 'playwright'
import { serveArtifact } from './serve.mjs'

const [path, ...options] = process.argv.slice(2)
const take = name => { const at = options.indexOf(name); return at < 0 ? undefined : options.splice(at, 2)[1] }
const width = Number(take('--width') ?? 900), shot = take('--shot')
const dark = options.includes('--dark')
const site = await serveArtifact(path)
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: dark ? 'dark' : 'light' })
page.on('pageerror', error => console.log('page error:', error.message))
page.on('console', message => { if (message.type() === 'error') console.log('console error:', message.text()) })
page.setDefaultTimeout(3000)
try {
  await page.goto(site.url)
  await page.waitForTimeout(600)
  for (const step of options.filter(option => option !== '--dark')) {
    const [action, name, text] = step.split('=')
    if (action === 'reload') await page.reload()
    else if (action === 'wait') await page.waitForTimeout(Number(name))
    else if (action === 'fill') await page.getByRole('textbox', { name, exact: true }).fill(text ?? '')
    else if (action === 'click') await page.locator('button, [role=switch], [role=checkbox], input[type=checkbox]').and(page.getByLabel(name, { exact: true }).or(page.getByText(name, { exact: true }))).first().click({ force: true })
    await page.waitForTimeout(300)
  }
  console.log(await page.locator('body').ariaSnapshot())
  if (shot) await page.screenshot({ path: shot })
} finally {
  await browser.close()
  site.close()
}
