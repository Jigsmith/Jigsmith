// Answers the host's file loads from bytes inlined in the page, so a page
// needs no network and no particular connect-src in its CSP.
export async function embeddedFile(name) {
  const compressed = Uint8Array.from(atob(embeddedFiles[name]), character => character.charCodeAt(0))
  return new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip')))
}
