import { Controller } from '../stimulus/stimulus.js';
import { apiFetch } from './api-module.js';
import { modalFor } from './modal.js';
import { msg } from './messages.js';

const PATH = '/api/browser-sessions';

// Settings → Signed-in browsers. The server renders the list, and htmx fetches
// it again after each change.
export default class extends Controller {
  static targets = ['list', 'status', 'dialog'];

  report(message, failed = false) {
    this.statusTarget.textContent = message;
    this.statusTarget.classList.toggle('is-empty', !message);
    this.statusTarget.classList.toggle('is-error', failed);
  }

  async end({ currentTarget: button, params }) {
    button.disabled = true;
    await this.signOut(PATH + '/' + encodeURIComponent(params.handle), msg('browserSessions.ended'));
  }

  confirm({ currentTarget }) {
    this.report('');
    modalFor(this.dialogTarget).show(currentTarget);
  }

  async endOthers() {
    const modal = modalFor(this.dialogTarget);
    await modal.run(() => this.signOut(PATH, msg('browserSessions.othersEnded')));
    modal.close();
  }

  // A failed request may still have landed, so the list is fetched either way.
  async signOut(path, done) {
    try {
      const response = await apiFetch(path, { method: 'DELETE' });
      if (!response?.ok) throw new Error('sign-out failed');
      this.report(done);
    } catch {
      this.report(msg('browserSessions.endFailed'), true);
    }
    this.restoreFocus = true;
    document.body.dispatchEvent(new CustomEvent('jigsmith:browser-sessions-changed'));
  }

  checkRefresh(event) {
    // A signed-out answer reloads the page (HX-Refresh). Keep the list readable
    // for any other failure.
    if (event.detail.ctx.response.status < 400) return;
    event.preventDefault();
    this.refreshFailed();
  }

  // The pressed button is usually gone. Keep keyboard users in the section
  // unless they have already moved on.
  refreshed() {
    if (this.restoreFocus && document.activeElement === document.body) this.listTarget.focus({ preventScroll: true });
    this.restoreFocus = false;
  }

  refreshFailed() {
    this.report(msg('browserSessions.refreshFailed'), true);
    for (const button of this.listTarget.querySelectorAll('button')) button.disabled = false;
  }
}
