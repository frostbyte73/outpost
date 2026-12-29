// One dialog for every file a tool row links to, opened by one delegated listener like the shot viewer.
import { escapeHtml } from '../../util.js';
import { renderMarkdown } from '../../markdown.js';
import { noteSheetClose, noteSheetOpen } from '../sheet-utils.js';
import { holdEntry } from '../mobile-shell/history.js';
import { filesApi, FIRST_WINDOW, MAX_WINDOW, TAIL_LINES } from '../../net/files.js';
import { binaryLabel, errorCopy, fileTitle, formatBytes, lineTarget, pageCut, pageLabel, pickRenderer, sizeGate, unrenderedReason } from '../../vm/file-viewer.js';
import { renderHtml, renderPdf } from './frame.js';

let dialog = null;
let seq = 0;
let blobUrl = null;
// The open file, Previous's offset stack, and the control to refocus once its window lands.
let view = null;
let hold = null;

// A tool row's path as a button the viewer opens; plain text when the row has no session to read through.
export function fileLinkHtml(ctx, rawPath, labelHtml, line) {
  if (!ctx?.sessionId || !rawPath) return labelHtml;
  const lineAttr = line > 0 ? ` data-file-line="${Number(line)}"` : '';
  return `<button type="button" class="file-link" data-file-session="${escapeHtml(ctx.sessionId)}" data-file-path="${escapeHtml(rawPath)}"${lineAttr} aria-label="Open ${escapeHtml(rawPath)}">${labelHtml}</button>`;
}

function build() {
  const el = document.createElement('dialog');
  el.className = 'file-viewer';
  el.setAttribute('aria-label', 'File');
  el.innerHTML = `
    <div class="file-viewer-head">
      <span class="file-viewer-title"><span class="file-viewer-name"></span><span class="file-viewer-dir"></span></span>
      <button type="button" class="o-btn o-btn--ghost sm" data-file-close aria-label="Close">✕</button>
    </div>
    <div class="file-viewer-body" tabindex="0"></div>`;
  el.querySelector('[data-file-close]').addEventListener('click', () => el.close());
  // Both press and release on the backdrop: a drag-select released past the panel's edge isn't a dismiss.
  let pressedBackdrop = false;
  el.addEventListener('pointerdown', (e) => { pressedBackdrop = e.target === el; });
  el.addEventListener('click', (e) => { if (e.target === el && pressedBackdrop) el.close(); });
  el.addEventListener('close', () => {
    seq++;
    // cockpit/keyboard.js yields to any [aria-modal="true"], so it must not outlive the open dialog.
    el.removeAttribute('aria-modal');
    dropBlob();
    hold?.release();
    hold = null;
    el.querySelector('.file-viewer-body').replaceChildren();
    noteSheetClose();
  });
  document.body.appendChild(el);
  return el;
}

function dropBlob() {
  if (blobUrl) URL.revokeObjectURL(blobUrl);
  blobUrl = null;
}

function open({ sessionId, path, line }) {
  dialog ??= build();
  const token = ++seq;
  const { name, dir } = fileTitle(path);
  view = { sessionId, path, line, name, pages: [], refocus: null };
  dialog.querySelector('.file-viewer-name').textContent = name;
  dialog.querySelector('.file-viewer-dir').textContent = dir;
  dialog.setAttribute('aria-label', name);
  dialog.querySelector('.file-viewer-body').setAttribute('aria-label', name);
  setBody(`<p class="file-viewer-note">Loading ${escapeHtml(name)}…</p>`, true);
  if (!dialog.open) {
    dialog.setAttribute('aria-modal', 'true');
    dialog.showModal();
    noteSheetOpen(() => dialog.close());
    // In the click itself: Chromium's back button skips an entry pushed without user activation
    hold = holdEntry(() => dialog.close());
  }
  // A frame's #link adds history only the hold can unwind
  view.fragments = hold !== null;
  // The daemon decides what's HTML from the realpath and ignores inline for anything else.
  load(token, { length: FIRST_WINDOW, inline: true, fragments: view.fragments });
}

async function load(token, req) {
  await show(token, req);
  if (token === seq && view.refocus !== null) restoreFocus();
}

async function show(token, req) {
  let file;
  try {
    file = await filesApi.read(view.sessionId, view.path, req);
  } catch (e) {
    if (token === seq) setBody(`<p class="file-viewer-error" role="alert">${escapeHtml(errorCopy(e))}</p>`);
    return;
  }
  if (token !== seq) return;
  const kind = pickRenderer(file.mediaType, view.path);
  const { name } = view;
  if (kind === 'binary') return setBody(`<p class="file-viewer-note">${binaryLabel(file.size)}</p>`);
  // A cut image or PDF can't decode, so one larger than a whole window is reported, never offered.
  if ((kind === 'image' || kind === 'svg' || kind === 'pdf') && file.size > MAX_WINDOW) {
    return setBody(`<p class="file-viewer-note">${kind === 'pdf' ? 'PDF' : 'Image'} too large to show, ${formatBytes(file.size)}</p>`);
  }
  const first = req.length === FIRST_WINDOW && !req.offset && !req.tailLines;
  const gate = first ? sizeGate(file) : null;
  if (!gate) return render(token, file, kind, req);
  const textual = kind === 'source' || kind === 'markdown' || kind === 'html';
  setBody(
    `<div class="file-viewer-gate"><p class="file-viewer-note">${escapeHtml(name)} is ${formatBytes(gate.size)}.</p>` +
    `<div class="file-viewer-actions">${textual ? `<button type="button" class="o-btn o-btn--default sm" data-file-tail>Last ${TAIL_LINES.toLocaleString('en-US')} lines</button>` : ''}` +
    `<button type="button" class="o-btn o-btn--default sm" data-file-load>${gate.capped ? 'Load the first 10 MB' : 'Load it'}</button></div></div>`,
  );
  const whole = { length: Math.min(gate.size, MAX_WINDOW), inline: req.inline, fragments: req.fragments };
  wire('[data-file-tail]', () => load(token, { tailLines: TAIL_LINES }));
  wire('[data-file-load]', () => load(token, whole));
  dialog.querySelector('.file-viewer-gate .o-btn')?.focus();
}

// A button that swaps the body for another window: every action button disables, and the pressed one says so.
function wire(selector, next) {
  dialog.querySelector(selector)?.addEventListener('click', (e) => {
    const body = dialog.querySelector('.file-viewer-body');
    for (const b of body.querySelectorAll('button[data-file-tail], button[data-file-load], button[data-file-page]')) b.disabled = true;
    e.currentTarget.textContent = 'Loading…';
    body.setAttribute('aria-busy', 'true');
    view.refocus = selector;
    next();
  });
}

function restoreFocus() {
  const same = dialog.querySelector(`.file-viewer-body ${view.refocus}:not(:disabled)`);
  view.refocus = null;
  (same ?? dialog.querySelector('.file-viewer-body')).focus({ preventScroll: true });
}

function render(token, file, kind, req) {
  const { name } = view;
  if (kind === 'image' || kind === 'svg' || kind === 'pdf') {
    dropBlob();
    const type = kind === 'svg' ? 'image/svg+xml' : file.mediaType;
    blobUrl = URL.createObjectURL(new Blob([file.bytes], { type }));
    if (kind === 'pdf') {
      setBody('');
      const framed = renderPdf(dialog.querySelector('.file-viewer-body'), { name, url: blobUrl });
      dialog.classList.toggle('is-framed', framed);
      return;
    }
    setBody(`<img class="file-viewer-img" src="${blobUrl}" alt="${escapeHtml(name)}">`);
    dialog.querySelector('.file-viewer-img').addEventListener('error', () => {
      if (token === seq) setBody(`<p class="file-viewer-error" role="alert">Couldn't show ${escapeHtml(name)} as an image</p>`);
    });
    return;
  }
  if (req.tailLines) return renderTail(token, file);
  if (file.more || req.offset) return renderPage(token, file, kind, req);
  const text = new TextDecoder('utf-8').decode(file.bytes);
  if (kind === 'html' && req.inline) {
    const unrendered = unrenderedReason(file);
    if (unrendered) return showSource(`<p class="file-viewer-note">Not rendered: ${escapeHtml(unrendered)}</p>` + sourceHtml(text, view.line, false));
    setBody('', false, true);
    return renderHtml(dialog.querySelector('.file-viewer-body'), {
      name, text, file,
      fetchSource: () => readOriginal(token),
      renderSource: (t, more) => (more ? `<p class="file-viewer-note">Showing the first 10 MB</p>` : '') + sourceHtml(t, view.line, more),
    });
  }
  if (kind === 'markdown') {
    return setBody(`<div class="tool-write"><div class="write-md">${renderMarkdown(text)}</div></div>`);
  }
  showSource(sourceHtml(text, view.line, false));
}

// The inlined response replaced the file, so Source reads the bytes as they are on disk.
async function readOriginal(token) {
  const file = await filesApi.read(view.sessionId, view.path, { length: MAX_WINDOW });
  return token === seq ? { text: new TextDecoder('utf-8').decode(file.bytes), more: file.more } : null;
}

// Reached from the gate, so the file is always past the first window and Load is always offered.
function renderTail(token, file) {
  const text = new TextDecoder('utf-8').decode(file.bytes);
  const lines = text.replace(/\n$/, '').split('\n').length.toLocaleString('en-US');
  const what = file.offset > 0 ? `Last ${lines} lines of ${formatBytes(file.size)}` : `All ${lines} lines, ${formatBytes(file.size)}`;
  const label = file.size > MAX_WINDOW ? 'Load the first 10 MB' : 'Load it';
  const head = `<div class="file-viewer-tail-head"><p class="file-viewer-bar-note">${what}</p>` +
    `<button type="button" class="o-btn o-btn--default sm" data-file-load>${label}</button></div>`;
  setBody(head + sourceHtml(text, 0, false, { numbered: false }));
  wire('[data-file-load]', () => load(token, { length: Math.min(file.size, MAX_WINDOW), inline: true, fragments: view.fragments }));
  scrollToEnd();
}

// One window of a file too large to show whole, cut on a line so the next page starts on one.
function renderPage(token, file, kind, req) {
  const bytes = new Uint8Array(file.bytes);
  const cut = pageCut(bytes, file.more);
  const text = new TextDecoder('utf-8').decode(bytes.subarray(0, cut));
  const numbered = !req.offset;
  const end = file.offset + cut;
  const note = kind === 'html' ? `<p class="file-viewer-note">Too large to render; showing source</p>` : '';
  const prev = `<button type="button" class="o-btn o-btn--default sm" data-file-page="prev"${view.pages.length ? '' : ' disabled'}>Previous</button>`;
  const next = end < file.size ? `<button type="button" class="o-btn o-btn--default sm" data-file-page="next">Next 10 MB</button>` : '';
  const pager = `<div class="file-viewer-pager"><span class="file-viewer-pager-label">${pageLabel(file.offset, cut, file.size)}</span>${prev}${next}</div>`;
  showSource(note + sourceHtml(text, numbered ? view.line : 0, end < file.size, { numbered }) + pager);
  wire('[data-file-page="prev"]', () => load(token, { length: MAX_WINDOW, offset: view.pages.pop() }));
  wire('[data-file-page="next"]', () => {
    view.pages.push(file.offset);
    load(token, { length: MAX_WINDOW, offset: end });
  });
}

function showSource(html) {
  setBody(html);
  requestAnimationFrame(() => dialog.querySelector('.write-line.is-target')?.scrollIntoView({ block: 'center' }));
}

function scrollToEnd() {
  const body = dialog.querySelector('.file-viewer-body');
  requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
}

// Every line becomes a row, so a file near the 10 MB window renders slowly; virtualise if that bites.
function sourceHtml(text, line, more, { numbered = true } = {}) {
  const lines = text.replace(/\n$/, '').split('\n');
  const target = numbered ? lineTarget(line, lines.length) : null;
  const rows = lines.map((t, i) => {
    const n = i + 1;
    const mark = target && !target.past && n === target.line ? ' is-target' : '';
    const ln = numbered ? `<span class="write-ln">${n}</span>` : '';
    return `<div class="write-line${mark}">${ln}<span class="write-text">${escapeHtml(t || ' ')}</span></div>`;
  }).join('');
  const end = more ? "what's loaded" : `the file (${lines.length} lines)`;
  const past = target?.past ? `<p class="file-viewer-note">Line ${target.line} is past the end of ${end}.</p>` : '';
  return `${past}<div class="tool-write"><div class="write-body${numbered ? '' : ' is-plain'}">${rows}</div></div>`;
}

// `framed`: the body holds a frame that fills the dialog, so the dialog keeps its full height on wide screens.
function setBody(html, busy = false, framed = false) {
  const body = dialog.querySelector('.file-viewer-body');
  body.innerHTML = html;
  body.setAttribute('aria-busy', String(busy));
  body.scrollTop = 0;
  dialog.classList.toggle('is-framed', framed);
}

// A mouse drag across the path selects it to copy; that click isn't a request to open. Keys always open.
function selectingWithin(e, b) {
  const sel = window.getSelection();
  return e.detail > 0 && !!sel && !sel.isCollapsed && sel.containsNode(b, true);
}

export function installFileViewer() {
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('button.file-link[data-file-path]');
    if (!b || selectingWithin(e, b)) return;
    e.preventDefault();
    // Capture phase, so the Edit/Write head's expand toggle never sees this click.
    e.stopPropagation();
    open({ sessionId: b.dataset.fileSession, path: b.dataset.filePath, line: Number(b.dataset.fileLine) || 0 });
  }, true);
}
