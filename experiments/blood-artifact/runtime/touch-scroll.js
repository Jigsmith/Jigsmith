// Blood's host scrolls for a mouse wheel but not for a finger. This turns a
// mostly vertical touch drag into wheel events and cancels the press it began
// as, so a swipe that starts on a button does not press it.
const DRAG_THRESHOLD = 10

export function scrollByTouch(surface) {
  let touch = null

  addEventListener('pointerdown', event => {
    if (event.pointerType === 'touch' && event.isPrimary && surface.contains(event.target)) {
      touch = { id: event.pointerId, x: event.clientX, y: event.clientY, scrolling: false }
    }
  }, { capture: true })

  addEventListener('pointermove', event => {
    if (event.pointerId !== touch?.id) return
    const across = event.clientX - touch.x, down = event.clientY - touch.y
    if (!touch.scrolling) {
      if (Math.abs(down) < DRAG_THRESHOLD || Math.abs(down) <= Math.abs(across)) return
      touch.scrolling = true
      surface.dispatchEvent(new PointerEvent('pointercancel', { pointerId: touch.id, isPrimary: true, pointerType: 'touch' }))
    }
    event.stopImmediatePropagation()
    surface.dispatchEvent(new WheelEvent('wheel', { deltaY: -down, clientX: event.clientX, clientY: event.clientY, cancelable: true }))
    touch.y = event.clientY
  }, { capture: true })

  for (const type of ['pointerup', 'pointercancel']) addEventListener(type, event => {
    if (event.isTrusted && event.pointerId === touch?.id) touch = null
  }, { capture: true })
}
