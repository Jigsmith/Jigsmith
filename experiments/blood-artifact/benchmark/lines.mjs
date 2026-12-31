#!/usr/bin/env node
// lines.mjs   Counts the source lines someone maintains: not blank, not only a comment.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const artifacts = join(import.meta.dirname, 'artifacts')

function count(path) {
  const source = readFileSync(path, 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*\/\*[\s\S]*?\*\/\s*$/gm, '')
  const lines = source.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('//'))
  return { lines: lines.length, characters: lines.join('').length, style: styleLines(lines) }
}

function styleLines(lines) {
  const start = lines.indexOf('<style>'), end = lines.indexOf('</style>')
  return start < 0 ? 0 : end - start - 1
}

const rows = Object.fromEntries(['tip', 'tasks', 'habits', 'spending', 'life'].map(name => {
  const html = count(join(artifacts, 'html', `${name}.html`)), blood = count(join(artifacts, 'blood', name, 'app.blood'))
  return [name, { html: html.lines, 'html without CSS': html.lines - html.style, blood: blood.lines, 'html characters': html.characters, 'blood characters': blood.characters }]
}))
rows.total = Object.values(rows).reduce((sum, row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, (sum[key] ?? 0) + value])), {})
console.table(rows)
