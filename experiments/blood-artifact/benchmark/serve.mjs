// Serves one artifact the way Jigsmith renders it: alone on its origin, with
// the network blocked by the same Content-Security-Policy.
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const POLICY = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; worker-src blob: data:; "
  + "style-src 'unsafe-inline'; img-src data:; font-src data:; media-src blob:; connect-src 'none'; form-action 'self'"

export async function serveArtifact(path) {
  const server = createServer((request, response) => {
    if (request.url !== '/') return response.writeHead(404).end()
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': POLICY })
    response.end(readFileSync(path))
  })
  await new Promise(listening => server.listen(0, '127.0.0.1', listening))
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() }
}
