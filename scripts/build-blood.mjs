// Build a trusted, local Blood ui.web view into a single Jigsmith artifact.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const [view, output, ...extra] = process.argv.slice(2);
if (!process.env.BLOOD_SRC || !view?.endsWith('.blood') || !output?.endsWith('.html') || extra.length) {
  console.error('Usage: BLOOD_SRC=/path/to/blood node scripts/build-blood.mjs view.blood output.html');
  process.exit(2);
}

function build(stage) {
  const root = resolve(process.env.BLOOD_SRC);
  const compiler = process.env.BLOOD || 'blood';
  const version = execFileSync(compiler, ['--version'], { encoding: 'utf8' });
  if (!/^blood 0\.0\.29\b/.test(version)) throw Error('Expected Blood 0.0.29');
  const { buildSync } = createRequire(new URL('../web/editor/package.json', import.meta.url))('esbuild');
  // Upstream caches a mutable workspace per checkout. Serialize concurrent builds.
  execFileSync('flock', [root, 'bash', join(root, 'tools/ui-preview/build.sh'), resolve(view), stage],
    { stdio: 'inherit' });
  const wasm = readFileSync(join(stage, 'surface.wasm'));
  const module = new WebAssembly.Module(wasm);
  if (WebAssembly.Module.imports(module).length) throw Error('Expected a self-contained Blood module');
  const shader = readFileSync(join(stage, 'ui.wgsl'), 'utf8');
  const license = ['LICENSE', 'UNICODE-LICENSE.txt', 'THIRD-PARTY-NOTICES.md']
    .map(name => readFileSync(join(root, name), 'utf8')).join('\n');
  const title = basename(view, '.blood').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

  // Blood estimates glyph widths offline. Browser system fonts can be wider,
  // clipping the last digit of a score or price. Fit labels to their run box.
  const renderer = join(stage, 'render.js');
  const source = readFileSync(renderer, 'utf8');
  const draw = /ink\.fillText\(text, tx, (0|cy)\)/g;
  if (source.match(draw)?.length !== 2) throw Error('Expected Blood 0.0.29 label renderer');
  writeFileSync(renderer, source.replace(draw, 'ink.fillText(text, tx, $1, w)'));

  // Scope asset resolution to the bundled host. No network or global fetch patch.
  const { outputFiles } = buildSync({
    entryPoints: [join(stage, 'host.js')],
    bundle: true, write: false, format: 'iife', minify: true,
    define: { fetch: 'readAsset', 'import.meta.url': '"file:///"' },
  });
  const script = `
    (() => {
      async function readAsset(path) {
        if (path === 'surface.wasm') {
          const encoded = '${gzipSync(wasm).toString('base64')}';
          const data = Uint8Array.fromBase64
            ? Uint8Array.fromBase64(encoded)
            : Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
          return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip')));
        }
        if (String(path) === 'file:///ui.wgsl') return new Response(${JSON.stringify(shader)});
        throw Error('Unknown Blood UI asset ' + path);
      }
      ${outputFiles[0].text}
    })();`;
  writeFileSync(output, `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<!-- Blood ui.web
${license}-->
<style>
body { margin: 0; background: #1b1b1d; color: white; }
#surface { height: 100dvh; overflow: hidden; user-select: none; touch-action: pan-y; }
#error { position: fixed; inset: 0; background: #1b1b1d; }
</style></head><body>
<main id="surface">
  <canvas id="back" aria-hidden="true"></canvas>
  <canvas id="labels" aria-hidden="true"></canvas>
  <div id="access"></div>
</main>
<p id="error" role="alert" hidden></p>
<script>${script.replace(/<\/script/gi, '<\\/script')}</script>
</body></html>
`);
}

const stage = mkdtempSync(join(tmpdir(), 'jigsmith-blood-'));
try {
  build(stage);
} catch (error) {
  console.error(`Blood artifact build failed for ${view}: ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
