// Load the AI controls separately so a missing picker cannot prevent
// imports or the ready-made templates from initializing.
import { enableBuild } from './new.js';
import { connectPromptBox } from './prompt-box.js';

const panel = document.getElementById('agent-panel');
const title = document.getElementById('agent-title');
const field = document.getElementById('agent-description');

const prompt = connectPromptBox({
  root: document,
  fields: [field],
  onCommand(command) {
    if (command === 'title') {
      title.focus();
      return;
    }
    const option = [...panel.querySelectorAll('[data-starter]')].find(button => button.dataset.starter === command);
    option?.click();
  }
});

// Accepting a title advances to the prompt, even when a template filled it in.
title.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  field.focus();
});

field.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  panel.requestSubmit();
});

enableBuild(prompt);
