// Load the AI controls separately so a missing picker cannot prevent
// imports or the ready-made templates from initializing.
import { enableBuild } from './new.js';
import { connectPromptBox } from './prompt-box.js';

const panel = document.getElementById('agent-panel');
const field = document.getElementById('agent-description');

const prompt = connectPromptBox({
  root: document,
  fields: [field],
  onCommand(command) {
    if (command === 'title') {
      document.getElementById('agent-title').focus();
      return;
    }
    const option = [...panel.querySelectorAll('[data-starter]')].find(button => button.dataset.starter === command);
    option?.click();
  }
});

field.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  panel.requestSubmit();
});

enableBuild(prompt);
