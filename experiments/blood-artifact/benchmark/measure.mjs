#!/usr/bin/env node
// measure.mjs <directory with html/ and blood/> [rounds]   Writes measures.json there.
//
// Alternates HTML and Blood, one fresh browser each, and waits for an idle moment
// before each. "Work" is CPU time of the page's main thread, so other programs
// add little to it; readyMs and generationsPerSecond are elapsed time.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { chromium } from 'playwright'
import { ArtifactDriver } from './driver.mjs'
import { serveArtifact } from './serve.mjs'

const [root, rounds = '5'] = process.argv.slice(2)
const TURNS = 10

// Each scenario prepares a page, then returns the presses of one interaction.
// A press names its control and says what must be true afterwards.
const toggle = name => {
  let on = false
  return { name, worked: async app => await app.isOn(name) === (on = !on) }
}
const scenarios = {
  tip: async () => turn => [{ name: turn % 2 ? '20%' : '25%', worked: app => app.isOn(turn % 2 ? '20%' : '25%') }],
  tasks: async app => {
    await app.click('Add 500 samples'); await app.click('Add 500 samples')
    const press = toggle('Sample 3')
    return () => [press]
  },
  habits: async () => {
    const press = toggle('Walk Wed')
    return () => [press]
  },
  spending: async app => {
    for (let group = 1; group <= 12; group++) {
      await app.fill('Label', `Group ${group}`); await app.fill('Amount', String(group)); await app.click('Add expense')
    }
    return () => [
      { name: 'Remove Group 5', worked: async app => !await app.exists('Remove Group 5') },
      { name: 'Undo', worked: app => app.exists('Remove Group 5') },
    ]
  },
  life: async app => {
    await app.click('Soup')
    return turn => [{ name: 'Step', worked: app => app.shows(`Generation: ${turn + 1}`) }]
  },
}

const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]

async function idleShare(ms) {
  const total = () => cpus().reduce(([idle, all], { times }) => [idle + times.idle, all + Object.values(times).reduce((a, b) => a + b)], [0, 0])
  const [idleBefore, allBefore] = total()
  await sleep(ms)
  const [idle, all] = total()
  return (idle - idleBefore) / (all - allBefore)
}

async function waitForIdleMachine() {
  for (const deadline = Date.now() + 60_000; Date.now() < deadline;) if (await idleShare(700) > 0.7) return true
  return false
}

async function rendererMemory(browser) {
  const session = await browser.newBrowserCDPSession()
  const { processInfo } = await session.send('SystemInfo.getProcessInfo')
  const megabytes = processInfo.filter(({ type }) => type === 'renderer').map(({ id }) =>
    Number(readFileSync(`/proc/${id}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+)/m)[1]) / 1024)
  return Math.max(...megabytes)
}

async function measure(name, path) {
  const idleBefore = await waitForIdleMachine()
  const site = await serveArtifact(path)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 1400 } })
    const metrics = await page.context().newCDPSession(page)
    await metrics.send('Performance.enable', { timeDomain: 'threadTicks' })
    const work = async () => (await metrics.send('Performance.getMetrics')).metrics.find(metric => metric.name === 'TaskDuration').value * 1000
    await page.addInitScript(() => {
      const watch = () => document.querySelector('button, input') ? requestAnimationFrame(() => { window.readyAt = performance.now() }) : requestAnimationFrame(watch)
      requestAnimationFrame(watch)
    })
    const app = new ArtifactDriver(page, site.url)
    await app.open()
    const result = { idleBefore: Number(idleBefore), readyMs: await page.evaluate(() => window.readyAt), startWorkMs: await work() }
    const interaction = await scenarios[name](app)
    // Finding the control and checking the result run scripts in the page, so
    // both stay outside the measured span.
    const interact = async turn => {
      let spent = 0
      for (const { name, worked } of interaction(turn)) {
        const point = await app.middle(name), before = await work()
        await page.mouse.click(...point)
        await app.settle()
        spent += await work() - before
        if (!await worked(app)) throw Error(`Pressing "${name}" did not work`)
      }
      return spent
    }
    await interact(0)
    result.interactionWorkMs = 0
    for (let turn = 1; turn <= TURNS; turn++) result.interactionWorkMs += await interact(turn) / TURNS
    result.memoryMb = await rendererMemory(browser)
    if (name === 'life') {
      const generation = async () => Number((await app.text()).match(/Generation: (\d+)/)[1])
      await app.click('Soup'); await app.click('Run')
      const first = await generation(), started = performance.now(), workBefore = await work()
      await app.settle(3000)
      const spent = await work() - workBefore, elapsed = performance.now() - started
      const generations = await generation() - first
      result.generationsPerSecond = generations / elapsed * 1000
      result.generationWorkMs = spent / generations
    }
    return result
  } finally {
    await browser.close()
    site.close()
  }
}

const samples = {}
for (let round = 0; round < Number(rounds); round++) for (const name of Object.keys(scenarios)) {
  for (const kind of round % 2 ? ['blood', 'html'] : ['html', 'blood']) {
    const path = join(root, kind, `${name}.html`)
    if (existsSync(path)) (samples[`${name} ${kind}`] ??= []).push(await measure(name, path).catch(error => ({ error: error.message.split('\n')[0] })))
  }
}

const summary = {}
for (const [key, runs] of Object.entries(samples)) {
  const [name, kind] = key.split(' '), path = join(root, kind, `${name}.html`)
  const good = runs.filter(run => !run.error)
  summary[key] = { runs: good.length, errors: runs.filter(run => run.error).map(run => run.error), bytes: statSync(path).size, gzipBytes: gzipSync(readFileSync(path)).length }
  for (const measure of Object.keys(good[0] ?? {})) summary[key][measure] = Number(median(good.map(run => run[measure])).toFixed(2))
}
const busy = Object.values(samples).flat().filter(run => !run.error && !run.idleBefore).length
console.log(`${busy} samples started on a busy machine`)
console.table(summary)
writeFileSync(join(root, 'measures.json'), JSON.stringify({ summary, samples }, null, 2))
