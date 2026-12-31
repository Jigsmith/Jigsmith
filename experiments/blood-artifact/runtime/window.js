// Stands in for `ui.web`'s window.js inside the bundle. Blood's host opens one
// window; this adds what a Jigsmith artifact also needs: state kept in
// localStorage, the system color scheme, and drawn text exposed to the DOM.
import { openWindow as openBloodWindow } from 'blood-ui-web/window.js'
import { scrollByTouch } from './touch-scroll.js'

const STATE_KEY = 'state'
const SETTLE_MS = 100
const POINTER_MOVE = 3
const FIELD_ROLE = 8

export async function openWindow(bytes, width, height, reduced, redraw) {
  const window_ = await openBloodWindow(bytes, width, height, reduced)
  const { wasm, handle } = window_
  const darkScheme = matchMedia('(prefers-color-scheme: dark)')
  const drawnText = document.getElementById('drawn-text')
  let savedState = readState()
  let latestFrameText = ''
  let settleTimer = 0

  function withBytes(length, use) {
    if (length === 0) return use(0)
    const pointer = wasm.blood_alloc(length, 16) >>> 0
    if (!pointer) throw Error('The artifact ran out of memory')
    try {
      return use(pointer)
    } finally {
      wasm.blood_free(pointer, length)
    }
  }

  function readState() {
    const length = wasm.state_len(handle) >>> 0
    return withBytes(length, pointer => {
      const written = length && wasm.read_state(handle, pointer, length) >>> 0
      return new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, pointer, written))
    })
  }

  function loadState(text) {
    const encoded = new TextEncoder().encode(text)
    withBytes(encoded.length, pointer => {
      new Uint8Array(wasm.memory.buffer, pointer, encoded.length).set(encoded)
      wasm.load_state(handle, pointer, encoded.length)
    })
    savedState = readState()
  }

  function settle() {
    clearTimeout(settleTimer)
    settleTimer = 0
    if (window_.dead) return
    const state = readState()
    if (state !== savedState) {
      savedState = state
      localStorage.setItem(STATE_KEY, state)
    }
    if (drawnText.textContent !== latestFrameText) drawnText.textContent = latestFrameText
  }

  function applyScheme() {
    wasm.set_dark(handle, darkScheme.matches ? 1 : 0)
  }

  const initialState = localStorage.getItem(STATE_KEY)
  if (initialState !== null) loadState(initialState)
  applyScheme()
  scrollByTouch(document.getElementById('surface'))

  darkScheme.addEventListener('change', () => {
    applyScheme()
    redraw()
  })
  addEventListener('storage', event => {
    if (event.key !== null && event.key !== STATE_KEY) return
    // Null means the state was cleared, which `restore` sees as empty text.
    loadState(localStorage.getItem(STATE_KEY) ?? '')
    redraw()
  })
  addEventListener('pagehide', settle, { capture: true })

  return {
    get dead() { return window_.dead },
    edit: window_.edit,
    close: window_.close,
    step(now, kind, ...event) {
      const frame = window_.step(now, kind, ...event)
      latestFrameText = textOutsideControls(frame)
      if (kind !== POINTER_MOVE && !settleTimer) settleTimer = setTimeout(settle, SETTLE_MS)
      return frame
    },
  }
}

// Controls already have named DOM elements, so repeating their text would make
// a screen reader say it twice.
function textOutsideControls(frame) {
  const insideControl = run => frame.controls.some(({ role, rect: [x, y, w, h] }) => {
    const middleX = run.x + run.w / 2, middleY = run.y + run.h / 2
    return (role === FIELD_ROLE || w * h > 0) && middleX >= x && middleX <= x + w && middleY >= y && middleY <= y + h
  })
  return frame.runs.filter(run => !insideControl(run)).map(run => run.text).join('\n')
}
