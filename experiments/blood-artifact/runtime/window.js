// Stands in for `ui.web`'s window.js inside the bundle. Blood's host opens one
// window; this adds what a Jigsmith artifact also needs: state kept in
// localStorage, the system color scheme, and drawn text exposed to the DOM.
import { openWindow as openBloodWindow } from 'blood-ui-web/window.js'
import { scrollByTouch } from './touch-scroll.js'

const STATE_KEY = 'state'
const DRAWN_TEXT_MS = 100
const POINTER_MOVE = 3
const FIELD_ROLE = 8

export async function openWindow(bytes, width, height, reduced, redraw) {
  const window_ = await openBloodWindow(bytes, width, height, reduced)
  const { wasm, handle } = window_
  const darkScheme = matchMedia('(prefers-color-scheme: dark)')
  const drawnText = document.getElementById('drawn-text')
  const errorNote = document.getElementById('error')
  let savedState = readState()
  let savedMessages = 0
  let latestFrameText = ''
  let drawnTextTimer = 0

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

  // Saves before control returns to the browser, so an outside change can never
  // arrive between an edit and its save. A failed save is tried again after the
  // next message and when the page closes.
  function saveChanges() {
    if (window_.dead) return
    const messages = wasm.handled_messages(handle)
    if (messages === savedMessages) return
    const state = readState()
    if (state !== savedState) {
      try {
        localStorage.setItem(STATE_KEY, state)
      } catch (error) {
        showSaveError(`Your last change is not saved: ${error.message}`)
        return
      }
      savedState = state
    }
    savedMessages = messages
    showSaveError('')
  }

  function showSaveError(message) {
    errorNote.textContent = message
    errorNote.hidden = !message
  }

  function exposeDrawnText() {
    drawnTextTimer = 0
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
  addEventListener('pagehide', saveChanges, { capture: true })

  return {
    get dead() { return window_.dead },
    edit(...change) {
      const accepted = window_.edit(...change)
      saveChanges()
      return accepted
    },
    close: window_.close,
    step(now, kind, ...event) {
      const frame = window_.step(now, kind, ...event)
      saveChanges()
      latestFrameText = textOutsideControls(frame)
      if (kind !== POINTER_MOVE && !drawnTextTimer) drawnTextTimer = setTimeout(exposeDrawnText, DRAWN_TEXT_MS)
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
