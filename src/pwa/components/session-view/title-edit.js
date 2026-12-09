// Desktop click-to-rename for the session header's title: the title button
// swaps for an input in place (same shape as the cockpit's pinned-section
// rename). Enter or blur saves, Escape cancels, an empty value resets to the
// automatic title. Kept out of index.js, which is already past its size budget.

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
  const close = () => {
    done = true;
    input.remove();
    status.remove();
    nameBtn.hidden = false;
    nameBtn.focus();
  };
  const commit = async () => {
    if (done || saving) return;
    if (input.value.trim() === current) { close(); return; }
    saving = true;
    input.disabled = true;
    status.hidden = false;
    status.dataset.tone = '';
    status.textContent = 'Saving…';
    try {
      nameBtn.textContent = await saveSessionTitle(sessionId, input.value);
      close();
    } catch (e) {
      // Keep what they typed so they can fix it and retry.
      saving = false;
      input.disabled = false;
      status.dataset.tone = 'danger';
      status.textContent = `Rename failed: ${e.message}`;
      input.focus();
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!saving) close(); }
  });
  input.addEventListener('blur', () => { if (status.dataset.tone !== 'danger') commit(); });
  input.focus();
  input.select();
}
