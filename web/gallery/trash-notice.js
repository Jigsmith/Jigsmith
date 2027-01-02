// After a delete the edit page sends its owner to the gallery, which says once
// where the artifact went. sessionStorage carries the title between the two, so
// reloading or sharing the gallery's address never repeats the notice.
import { msgFragment, msg } from './messages.js';

const KEY = 'jigsmith:trashed';

export function rememberTrashed(title) {
  try { sessionStorage.setItem(KEY, title); } catch { /* the notice is optional */ }
}

export function showTrashNotice() {
  const notice = document.querySelector('[data-trash-notice]');
  if (!notice) return;
  let title = null;
  try {
    title = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
  } catch { /* the notice is optional */ }
  if (title === null) return;
  const settings = document.createElement('a');
  settings.href = '/settings#trash';
  settings.textContent = msg('gallery.trashLink');
  notice.append(msgFragment('gallery.movedToTrash', { title, trash: settings }));
  notice.hidden = false;
}
