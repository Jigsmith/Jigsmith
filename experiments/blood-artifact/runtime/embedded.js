// Answers the host's file loads from bytes inlined in the page, because an
// artifact's CSP blocks every fetch, including `data:` URLs.
export async function embeddedFile(name) {
  const compressed = Uint8Array.from(atob(embeddedFiles[name]), character => character.charCodeAt(0))
  return new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip')))
}
