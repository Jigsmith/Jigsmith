#!/usr/bin/env node
// build.mjs [--check] <app directory> [output.html]
//
// Compiles <app directory>/app.blood and writes one HTML file that needs no
// network. --check type-checks and runs app_tests.blood without linking.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { installToolchain, TOOLCHAIN_ROOT } from './toolchain.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const stage = join(here, '.cache/stage')

// Blood's host has no extension points for these. Each edit must match exactly
// once, so a new Blood version that moves the code fails the build.
const HOST_EDITS = {
  'window.js': [['return {\n    get dead()', 'return {\n    wasm: e,\n    handle,\n    get dead()']],
  'host.js': [["matchMedia('(prefers-reduced-motion: reduce)').matches)", "matchMedia('(prefers-reduced-motion: reduce)').matches, () => send())"]],
  'render.js': [['const r = await fetch(path)', 'const r = await embeddedFile(path)'],
    ["new URL('ui.wgsl', import.meta.url)", "'ui.wgsl'"],
    // Blood lays text out from estimated widths. Squeeze a run whose real font
    // is wider than its box, which the host would otherwise cut off.
    ['ink.fillText(text, tx, 0)', 'ink.fillText(text, tx, 0, w)'],
    ['ink.fillText(text, tx, cy)', 'ink.fillText(text, tx, cy, w)']],
}

function editedHostScript(path) {
  let source = readFileSync(path, 'utf8')
  for (const [from, to] of HOST_EDITS[basename(path)] ?? []) {
    if (source.split(from).length !== 2) throw Error(`${basename(path)} changed upstream: expected one "${from}"`)
    source = source.replace(from, () => to)
  }
  return source
}

function compile(compiler, app, check) {
  mkdirSync(stage, { recursive: true })
  for (const file of ['package.blood', 'package.lock', 'frame.blood']) copyFileSync(join(here, 'wrapper', file), join(stage, file))
  for (const file of ['app.blood', 'app_tests.blood']) {
    if (existsSync(join(app, file))) copyFileSync(join(app, file), join(stage, file))
    else rmSync(join(stage, file), { force: true })
  }
  const blood = (...args) => execFileSync(compiler, args, {
    cwd: stage, stdio: ['ignore', 'inherit', 'inherit'],
    env: { BLOOD_CC: 'clang-19', BLOOD_CPU: 'generic', ...process.env },
  })
  if (check) {
    blood('check')
    if (existsSync(join(stage, 'app_tests.blood'))) blood('test', 'app_tests.blood')
    return null
  }
  blood('build', 'artifact', '--emit', 'cdylib', '--target', 'wasm32-unknown-unknown', '-o', 'surface.wasm')
  return readFileSync(join(stage, 'surface.wasm'))
}

async function bundleRuntime(hostScripts, files) {
  const { build } = await import('esbuild')
  const embedded = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, gzipSync(bytes, { level: 9 }).toString('base64')]))
  const result = await build({
    stdin: { contents: "import 'blood-ui-web/host.js'", resolveDir: here },
    bundle: true, minify: true, write: false, format: 'iife', target: 'es2022',
    banner: { js: `const embeddedFiles=${JSON.stringify(embedded)};` },
    inject: [join(here, 'runtime/embedded.js')],
    plugins: [{
      name: 'blood-host',
      setup(bundler) {
        bundler.onResolve({ filter: /^blood-ui-web\// }, ({ path }) => ({ path: join(hostScripts, basename(path)) }))
        bundler.onResolve({ filter: /^\.\/window\.js$/ }, () => ({ path: join(here, 'runtime/window.js') }))
        bundler.onLoad({ filter: /\.js$/ }, ({ path }) => dirname(path) === hostScripts ? { contents: editedHostScript(path) } : undefined)
      },
    }],
  })
  return result.outputFiles[0].text.replaceAll('</script', '<\\/script')
}

const args = process.argv.slice(2)
const check = args[0] === '--check'
if (check) args.shift()
if (!args[0]) throw Error('usage: build.mjs [--check] <app directory> [output.html]')
const app = resolve(args[0])

// Every checkout shares one toolchain, and a build can use over 1 GB of memory,
// so builds take turns across the whole machine.
if (!process.env.BLOOD_ARTIFACT_LOCKED) {
  mkdirSync(TOOLCHAIN_ROOT, { recursive: true })
  try {
    execFileSync('flock', [join(TOOLCHAIN_ROOT, 'lock'), process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
      { stdio: 'inherit', env: { ...process.env, BLOOD_ARTIFACT_LOCKED: '1' } })
  } catch (error) {
    process.exitCode = error.status ?? 1
  }
} else {
  try {
    const { compiler, hostScripts, shaders } = await installToolchain()
    const wasm = compile(compiler, app, check)
    if (wasm) {
      const source = readFileSync(join(app, 'app.blood'), 'utf8')
      const title = source.match(/^\/\/\/ title: (.+)$/m)?.[1] ?? basename(app)
      const escaped = title.replace(/[&<>"]/g, character => `&#${character.charCodeAt(0)};`)
      const script = await bundleRuntime(hostScripts, { 'surface.wasm': wasm, 'ui.wgsl': readFileSync(shaders) })
      const output = resolve(args[1] ?? join(here, 'dist', `${basename(app)}.html`))
      const parts = { title: escaped, script, license: readFileSync(join(here, 'wrapper/LICENSE'), 'utf8').trim() }
      const html = readFileSync(join(here, 'runtime/page.html'), 'utf8').replace(/{{(\w+)}}/g, (_, part) => parts[part])
      mkdirSync(dirname(output), { recursive: true })
      writeFileSync(output, html)
      console.log(`${output}: ${html.length} bytes (wasm ${wasm.length})`)
    }
  } catch (error) {
    if (error.status === undefined) console.error(error.message)
    process.exitCode = 1
  }
}
