#!/usr/bin/env node
// check.mjs <directory with html/ and blood/> [name...]   Writes checks.json there.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { checks } from './checks.mjs'
import { ArtifactDriver } from './driver.mjs'
import { serveArtifact } from './serve.mjs'

const [root, ...only] = process.argv.slice(2)
const browser = await chromium.launch()
const jobs = []
for (const [name, artifactChecks] of Object.entries(checks)) for (const kind of ['html', 'blood']) {
  const path = join(root, kind, `${name}.html`)
  if ((only.length && !only.includes(name)) || !existsSync(path)) continue
  for (const [title, run] of Object.entries(artifactChecks)) jobs.push({ name, kind, path, title, run })
}

// Tall enough that every small case fits without scrolling: Blood does not expose
// off-screen content, which the report covers as a limit of its own.
const viewport = { width: 900, height: 2400 }
const results = []
async function worker() {
  for (let job; (job = jobs.shift());) {
    const site = await serveArtifact(job.path)
    const context = await browser.newContext({ viewport })
    const page = await context.newPage()
    const failures = []
    page.on('pageerror', error => failures.push(`page error: ${error.message}`))
    try {
      const app = new ArtifactDriver(page, site.url)
      await app.open()
      await job.run(app, (label, passed) => { if (!passed) failures.push(label) })
    } catch (error) {
      failures.push(error.message.split('\n')[0])
    }
    await context.close()
    site.close()
    results.push({ name: job.name, kind: job.kind, title: job.title, passed: failures.length === 0, failures })
  }
}
await Promise.all([worker(), worker(), worker()])
await browser.close()

results.sort((a, b) => `${a.name}${a.kind}${a.title}`.localeCompare(`${b.name}${b.kind}${b.title}`))
for (const name of Object.keys(checks)) for (const kind of ['html', 'blood']) {
  const mine = results.filter(result => result.name === name && result.kind === kind)
  if (!mine.length) continue
  console.log(`${name} ${kind}: ${mine.filter(result => result.passed).length}/${mine.length}`)
  for (const { title, failures } of mine.filter(result => !result.passed)) console.log(`  ${title}: ${failures.join('; ')}`)
}
writeFileSync(join(root, 'checks.json'), JSON.stringify(results, null, 2))
