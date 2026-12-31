// Drives an artifact by what a person or screen reader finds, so one set of
// checks covers HTML and Blood versions.
export class ArtifactDriver {
  constructor(page, url) { Object.assign(this, { page, url }) }

  async open() {
    await this.page.goto(this.url)
    await this.page.waitForFunction(() => document.querySelector('button, input, [role=switch]'))
    // Blood artifacts draw text on a canvas and copy it to this element.
    this.drawsOnCanvas = await this.page.locator('#drawn-text').count() > 0
    await this.settle()
  }

  settle(ms = 180) { return this.page.waitForTimeout(ms) }

  control(name) {
    const { page } = this, options = { name, exact: true }
    return page.getByRole('button', options).or(page.getByRole('switch', options)).or(page.getByRole('checkbox', options)).first()
  }

  async click(name) {
    // A Blood control is a transparent overlay; the canvas takes the pointer.
    if (this.drawsOnCanvas) await this.clickMiddle(name)
    else await this.control(name).click({ timeout: 2000 })
    await this.settle()
  }

  // The mouse alone, with none of the page scripts Playwright's click() runs.
  async clickMiddle(name) {
    const box = await this.control(name).boundingBox({ timeout: 2000 })
    await this.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  }

  field(name) {
    const options = { name, exact: true }
    return this.page.getByRole('textbox', options).or(this.page.getByRole('spinbutton', options)).first()
  }

  // Types like a person. Playwright's fill() adds to a Blood field instead of
  // replacing its text, which no real way of editing does.
  async fill(name, text) {
    const { keyboard } = this.page
    await this.field(name).click({ timeout: 2000 })
    await keyboard.press('Control+A')
    await keyboard.press('Delete')
    await keyboard.type(text)
    await this.settle()
  }

  value(name) { return this.field(name).inputValue({ timeout: 2000 }) }

  async isOn(name) {
    const control = this.control(name)
    return control.evaluate(element => (element.ariaPressed ?? element.ariaChecked ?? String(element.checked)) === 'true', null, { timeout: 2000 })
  }

  exists(name) { return this.control(name).count().then(count => count > 0) }

  async text() {
    const text = await this.page.evaluate(() => (document.getElementById('drawn-text') ?? document.body).innerText)
    return text.replace(/\s+/g, ' ')
  }

  async shows(line) {
    const pattern = new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w%]|\\.\\d)')
    return pattern.test(await this.text())
  }

  async reload() { await this.settle(200); await this.open() }

  storage() { return this.page.evaluate(() => ({ ...localStorage })) }

  // What Jigsmith does when an agent or another device writes the state.
  async changeStorageFromOutside(entries) {
    await this.page.evaluate(entries => {
      localStorage.clear()
      for (const [key, value] of Object.entries(entries)) {
        localStorage.setItem(key, value)
        dispatchEvent(new StorageEvent('storage', { key, newValue: value }))
      }
    }, entries)
    await this.settle(300)
  }
}
