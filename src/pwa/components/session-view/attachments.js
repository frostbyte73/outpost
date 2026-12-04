// The composer's pending photos and files, per session like composerDraft so tab churn keeps them.
// The new-session palette keeps its own under PALETTE_DRAFT, since its session has no id yet.
import { escapeHtml } from '../../util.js';
import { MAX_ATTACHMENTS, MAX_MESSAGE_ATTACHMENT_BYTES, attachmentBytes, prepareAttachment } from '../../utils/attachments.js';

const pendingBySession = new Map();
const errorBySession = new Map();
// The last few sends per session, so one the daemon refuses can go back in the composer
const sentBySession = new Map();
// Each mounted tray's hooks, per session. A photo still downscaling when its tray remounts
// reports here, so it lands in the tray on screen rather than the one torn down.
const mounts = new Map();
let nextId = 0;

export const PALETTE_DRAFT = 'palette';

const listOf = (key) => pendingBySession.get(key) ?? [];

const mountsOf = (key) => mounts.get(key) ?? [];

function repaint(key) {
  for (const m of mountsOf(key)) { m.render(); m.onChange(); }
}

function setList(key, next) {
  if (next.length) pendingBySession.set(key, next);
  else pendingBySession.delete(key);
  repaint(key);
}

function setError(key, message) {
  if (message) errorBySession.set(key, message);
  else errorBySession.delete(key);
  for (const m of mountsOf(key)) m.render();
}

export function discardAttachments(key) {
  pendingBySession.delete(key);
  errorBySession.delete(key);
}

// Something ready to send — what turns Send on with an empty composer.
export function hasReadyAttachments(sessionId) {
  const list = listOf(sessionId);
  return list.length > 0 && !list.some((a) => a.preparing);
}

export function rememberSent(sessionId, clientId, text, items) {
  sentBySession.set(sessionId, [...(sentBySession.get(sessionId) ?? []), { clientId, text, items }].slice(-5));
}

// A refused message's attachments go back in the tray and its text into an empty composer.
// Returns false for a clientId this tab didn't send.
export function restoreRefused(sessionId, clientId) {
  const recent = sentBySession.get(sessionId) ?? [];
  const sent = recent.find((s) => s.clientId === clientId);
  if (!sent) return false;
  sentBySession.set(sessionId, recent.filter((s) => s !== sent));
  if (sent.items.length) {
    pendingBySession.set(sessionId, [...sent.items, ...listOf(sessionId)].slice(0, MAX_ATTACHMENTS));
  }
  errorBySession.delete(sessionId);
  for (const m of mountsOf(sessionId)) { m.render(); m.onRestoreText(sent.text); m.onChange(); }
  return true;
}

function trayHtml(list, error) {
  const items = list.map((a) => {
    const body = a.preparing
      ? `<span class="sv-attachment-busy" aria-label="Preparing ${escapeHtml(a.name)}">…</span>`
      : a.kind === 'image'
        ? `<img src="${escapeHtml(a.preview)}" alt="${escapeHtml(a.name)}">`
        : `<span class="sv-attachment-file">📄 ${escapeHtml(a.name)}</span>`;
    return `<span class="sv-attachment">${body}` +
      `<button type="button" class="sv-attachment-remove" data-remove="${a.id}" aria-label="Remove ${escapeHtml(a.name)}">×</button></span>`;
  });
  const err = error ? `<span class="sv-attachment-error" role="alert">${escapeHtml(error)}</span>` : '';
  return items.join('') + err;
}

// Checked once prepared: a 12 MB HEIC photo is a fraction of that after downscaling
function fitsMessage(key, id, ready) {
  const others = listOf(key).reduce((n, a) => (a.id === id || a.preparing ? n : n + attachmentBytes(a)), 0);
  return others + attachmentBytes(ready) <= MAX_MESSAGE_ATTACHMENT_BYTES;
}

function addFiles(key, files) {
  const room = MAX_ATTACHMENTS - listOf(key).length;
  setError(key, files.length > room ? `Up to ${MAX_ATTACHMENTS} attachments per message.` : '');
  for (const file of files.slice(0, Math.max(0, room))) {
    const id = String(++nextId);
    setList(key, [...listOf(key), { id, name: file.name || 'file', preparing: true }]);
    prepareAttachment(file).then(
      (ready) => {
        // Removed (or sent) while it was still preparing
        if (!listOf(key).some((a) => a.id === id)) return;
        if (fitsMessage(key, id, ready)) return setList(key, listOf(key).map((a) => (a.id === id ? { id, ...ready } : a)));
        errorBySession.set(key, `Attachments are limited to ${MAX_MESSAGE_ATTACHMENT_BYTES / 1024 / 1024} MB per message.`);
        setList(key, listOf(key).filter((a) => a.id !== id));
      },
      (e) => {
        errorBySession.set(key, e.message);
        setList(key, listOf(key).filter((a) => a.id !== id));
      },
    );
  }
}

// `onChange` repaints Send/Stop when the list changes; `onRestoreText` puts a refused message's
// text back. Every listener sits on mount-owned DOM, so it goes away with the mount.
// `dom.composer` may be a contenteditable or a textarea.
export function wireAttachments(dom, sessionId, onChange, onRestoreText) {
  const render = () => {
    const list = listOf(sessionId);
    const error = errorBySession.get(sessionId) ?? '';
    dom.attachments.innerHTML = trayHtml(list, error);
    dom.attachments.hidden = list.length === 0 && !error;
  };
  // No unmount call to hang cleanup on, so trays already gone from the document drop out here.
  // Pruning only now, not per repaint: a cockpit drag detaches a live body for a moment.
  const kept = mountsOf(sessionId).filter((m) => m.el.isConnected);
  mounts.set(sessionId, [...kept, { el: dom.attachments, render, onChange, onRestoreText }]);

  const onPick = () => {
    addFiles(sessionId, [...dom.attachInput.files]);
    dom.attachInput.value = ''; // so picking the same photo again still fires `change`
  };
  const onAttachClick = () => dom.attachInput.click();
  const onTrayClick = (e) => {
    const id = e.target.closest('[data-remove]')?.dataset.remove;
    if (!id) return;
    errorBySession.delete(sessionId);
    setList(sessionId, listOf(sessionId).filter((a) => a.id !== id));
  };
  // Left alone, a pasted image lands in the contenteditable composer as an <img> that send()
  // drops. A copy that also carries text (spreadsheet cells, Keynote) pastes as the text.
  const onPaste = (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length || [...(e.clipboardData?.types ?? [])].includes('text/plain')) return;
    e.preventDefault();
    addFiles(sessionId, files);
  };
  const onDragOver = (e) => {
    if ([...(e.dataTransfer?.types ?? [])].includes('Files')) e.preventDefault();
  };
  const onDrop = (e) => {
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    addFiles(sessionId, files);
  };

  dom.attach.addEventListener('click', onAttachClick);
  dom.attachInput.addEventListener('change', onPick);
  dom.attachments.addEventListener('click', onTrayClick);
  dom.composer.addEventListener('paste', onPaste);
  dom.composerWrap.addEventListener('dragover', onDragOver);
  dom.composerWrap.addEventListener('drop', onDrop);
  render();

  return {
    // Still decoding/downscaling — sending now would drop it.
    busy: () => listOf(sessionId).some((a) => a.preparing),
    // Says why a send can't take the tray as it is; cleared by the next add or remove.
    refuse: (message) => setError(sessionId, message),
    take: () => {
      const taken = listOf(sessionId);
      errorBySession.delete(sessionId);
      setList(sessionId, []);
      return taken;
    },
  };
}
