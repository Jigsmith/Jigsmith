// The Trash section of Settings. htmx owns the list, which is re-rendered
// after every change; this module makes the changes.
import { apiFetch } from './api-module.js';
import { recoverFocus } from './focus-reveal.js';
import { modalFor } from './modal.js';
import { msg } from './messages.js';

function initializeTrash() {
  const section = document.getElementById('trash');
  if (!section) return;
  const status = document.getElementById('trash-status');
  const dialog = document.getElementById('trash-delete-modal');
  const confirmButton = document.getElementById('trash-delete-confirm');
  let condemned = null; // the artifact the open dialog is about
  let starter = null; // the control whose row the last change removed

  function say(message, error = false) {
    status.textContent = message;
    status.classList.toggle('is-empty', !message);
    status.classList.toggle('is-error', error);
  }

  // A 404 means another tab restored or deleted it first, or it expired. The
  // refreshed list then shows that, so it is not reported as a failure.
  async function change(button, method, path, done, failed) {
    button.disabled = true;
    say('');
    const response = await apiFetch('/api/trash/' + path, { method }).catch(() => null);
    button.disabled = false;
    if (!response?.ok && response?.status !== 404) {
      say(failed, true);
      return;
    }
    say(response.ok ? done : msg('trash.gone'));
    starter = button;
    document.body.dispatchEvent(new CustomEvent('jigsmith:trash-changed'));
  }

  section.addEventListener('click', event => {
    const restore = event.target.closest('[data-trash-restore]');
    if (restore) {
      const { trashRestore: id, title } = restore.dataset;
      return change(restore, 'POST', encodeURIComponent(id) + '/restore',
        msg('trash.restored', { title }), msg('trash.restoreFailed', { title }));
    }
    const remove = event.target.closest('[data-trash-delete]');
    if (!remove) return;
    condemned = remove;
    document.getElementById('trash-delete-body').textContent = msg('trash.deleteWarning', { title: remove.dataset.title });
    modalFor(dialog).show(remove);
  });

  confirmButton.addEventListener('click', async () => {
    const button = condemned;
    const { trashDelete: id, title } = button.dataset;
    await modalFor(dialog).run(() => change(button, 'DELETE', encodeURIComponent(id),
      msg('trash.deleted', { title }), msg('trash.deleteFailed', { title })));
    modalFor(dialog).close();
  });

  section.addEventListener('htmx:after:swap', () => {
    recoverFocus(document.getElementById('trash-heading'), null, starter);
  });
  section.addEventListener('htmx:error', () => say(msg('trash.refreshFailed'), true));
}

initializeTrash();
