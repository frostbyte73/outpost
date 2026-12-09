// Desktop click-to-rename for the session header's title

import { resolveSessionTitle, saveSessionTitle } from './session-actions.js';

const MAX_TITLE_CHARS = 120;

export function startTitleEdit(nameBtn, sessionId) {
  if (nameBtn.hidden) return;
  const current = resolveSessionTitle(sessionId, null);
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'sv-header-name-input';
  input.maxLength = MAX_TITLE_CHARS;
  input.value = current;
  input.placeholder = 'Automatic title';
  input.setAttribute('aria-label', 'Session name');
  const status = document.createElement('span');
  status.className = 'sv-header-name-status';
  status.setAttribute('role', 'status');
  status.hidden = true;
  nameBtn.hidden = true;
  nameBtn.after(input, status);

  let saving = false;
  let done = false;
  // A blur save resolves after the user has moved on, so only the keyboard paths take focus back
  const close = (refocus) => {
    done = true;
    input.remove();
    status.remove();
    nameBtn.hidden = false;
    if (refocus) nameBtn.focus();
  };
  const commit = async (refocus) => {
    if (done || saving) return;
    if (input.value.trim() === current) { close(refocus); return; }
    saving = true;
    input.disabled = true;
    status.hidden = false;
    status.dataset.tone = '';
    status.textContent = 'Saving…';
    try {
      nameBtn.textContent = await saveSessionTitle(sessionId, input.value);
      close(refocus);
    } catch (e) {
      // Keep what they typed so they can fix it and retry.
      saving = false;
      input.disabled = false;
      status.dataset.tone = 'danger';
      status.textContent = `Rename failed: ${e.message}`;
      if (refocus) input.focus();
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); commit(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!saving) close(true); }
  });
  input.addEventListener('blur', () => { if (status.dataset.tone !== 'danger') commit(false); });
  input.focus();
  input.select();
}
