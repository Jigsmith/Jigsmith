// Shared account deletion connects to server-rendered markup on this page.
import './controllers.js';
import { forgetLoginPictures } from './gallery-picture-cache.js';

// A self-hosted provider may redirect straight to SSO without a login page.
// Wait for the redirect so another tab cannot reload on the old cookie.
document.querySelector('form[action="/auth/logout"]')?.addEventListener('submit', () => {
  window.addEventListener('pagehide', forgetLoginPictures, { once: true });
});
