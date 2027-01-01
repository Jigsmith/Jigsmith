// Fetches the pinned Blood release once and verifies every file by SHA-256.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const VERSION = '0.0.29'
export const TOOLCHAIN_ROOT = join(homedir(), '.cache/jigsmith/blood')
const CACHE = join(TOOLCHAIN_ROOT, VERSION)

const COMPILER_SHA256 = {
  arm64: '7d89c373b932ae318c022644e7101fa9a2cd792ff293e76012c19abcc5b51025',
  x64: '9b79537d6096747979ea1d63d92a14aacd4a041ab8e1b4c6e8e74329ab421083',
}

const HOST_SHA256 = {
  'pkg/ui/web/js/abi.js': 'fe09dba4d08e9e22e303f25ca3af3ee6c626aa64086076e1f89bf0c4738d5f83',
  'pkg/ui/web/js/editor.js': '4d91aab651ea47ae55c2888cb21154d05db535785e6ea256674937c2bc4b0cd3',
  'pkg/ui/web/js/host.js': '860f07db5897b352caf47b8e1ea56776effde688615cb924f0cf52e31eacbe49',
  'pkg/ui/web/js/render.js': '5a2db62bf8aa4b379ae2436360dc5759ec880f1f38a16055b788adf0aef699c1',
  'pkg/ui/web/js/trap.js': 'b15b8615350ac233ab4683d7dc1cffe09e19bb938b9bd2dbac726eed774de260',
  'pkg/ui/web/js/window.js': 'd8ceab26aa784ffce44fa2df7cdb8811f7628ef48cda073204a3cfb433a1f61e',
  'pkg/ui/linux/shaders.wgsl.inc': '8cfd20dd00f7b4085f0bbbf25aabb75e41e9e46623e1c8a57548c5e063fee27b',
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function download(url, target, expected) {
  if (existsSync(target) && sha256(readFileSync(target)) === expected) return
  const response = await fetch(url)
  if (!response.ok) throw Error(`${url}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (sha256(bytes) !== expected) throw Error(`${url} does not match its pinned SHA-256`)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, bytes)
}

// The caller holds the lock in TOOLCHAIN_ROOT.
export async function installToolchain() {
  const installed = join(CACHE, 'compiler')
  if (!existsSync(installed)) {
    const expected = process.platform === 'linux' && COMPILER_SHA256[process.arch]
    if (!expected) throw Error(`No pinned Blood compiler for ${process.platform}-${process.arch}`)
    const name = `blood-${VERSION}-linux-${process.arch === 'arm64' ? 'arm64' : 'x86_64'}.tar.gz`
    const archive = join(CACHE, name)
    await download(`https://github.com/anomalyco/blood/releases/download/v${VERSION}/${name}`, archive, expected)
    // Renaming last means `compiler` is always a whole installation.
    const partial = `${installed}.partial`
    rmSync(partial, { recursive: true, force: true })
    mkdirSync(partial)
    execFileSync('tar', ['-xzf', archive, '-C', partial])
    renameSync(partial, installed)
  }
  const host = join(CACHE, 'host')
  await Promise.all(Object.entries(HOST_SHA256).map(([path, expected]) =>
    download(`https://raw.githubusercontent.com/anomalyco/blood/v${VERSION}/${path}`, join(host, path), expected)))
  return { compiler: join(installed, 'blood'), hostScripts: join(host, 'pkg/ui/web/js'), shaders: join(host, 'pkg/ui/linux/shaders.wgsl.inc') }
}
