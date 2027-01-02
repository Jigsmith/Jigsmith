// The trusted viewer still owns its own consent dialogs, relay and saved
// data. Load only the controllers present in this version of the page.
import { Application } from '../stimulus/stimulus.js';
import ModalController from './modal-controller.js';
import AccessReviewController from './access-review-controller.js';

const app = Application.start();
app.register('modal', ModalController);
app.register('access-review', AccessReviewController);
if (document.querySelector('#access-review')) {
  import('./connections-controller.js').then(module => app.register('connections', module.default));
}
if (document.body.matches('[data-controller~="relay-host"]')) {
  import('./relay-host-controller.js').then(module => app.register('relay-host', module.default));
}
