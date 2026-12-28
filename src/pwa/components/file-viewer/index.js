// One dialog for every file a tool row links to, opened by one delegated listener like the shot viewer.
import { escapeHtml } from '../../util.js';
import { renderMarkdown } from '../../markdown.js';
import { noteSheetClose, noteSheetOpen } from '../sheet-utils.js';
import { filesApi, FIRST_WINDOW, MAX_WINDOW } from '../../net/files.js';
import { binaryLabel, errorCopy, fileTitle, formatBytes, lineTarget, pickRenderer, sizeGate } from '../../vm/file-viewer.js';

let dialog = null;
let seq = 0;
let blobUrl = null;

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
  dialog.querySelector('.file-viewer-name').textContent = name;
  dialog.querySelector('.file-viewer-dir').textContent = dir;
  dialog.querySelector('.file-viewer-body').setAttribute('aria-label', name);
  setBody(`<p class="file-viewer-note">Loading ${escapeHtml(name)}…</p>`, true);
  if (!dialog.open) {
    dialog.setAttribute('aria-modal', 'true');
    dialog.showModal();
    noteSheetOpen(() => dialog.close());
  }
  load(token, sessionId, path, line, FIRST_WINDOW);
}

async function load(token, sessionId, path, line, length) {
  let file;
  try {
    file = await filesApi.read(sessionId, path, { length });
  } catch (e) {
    if (token === seq) setBody(`<p class="file-viewer-error" role="alert">${escapeHtml(errorCopy(e))}</p>`);
    return;
  }
  if (token !== seq) return;
  const kind = pickRenderer(file.mediaType, path);
  const { name } = fileTitle(path);
  if (kind === 'binary') return setBody(`<p class="file-viewer-note">${binaryLabel(file.mediaType, file.size)}</p>`);
  // A cut image can't decode, so one larger than a whole window is reported, never offered.
  if ((kind === 'image' || kind === 'svg') && file.size > MAX_WINDOW) {
    return setBody(`<p class="file-viewer-note">Image too large to show, ${formatBytes(file.size)}</p>`);
  }
  const gate = length === FIRST_WINDOW ? sizeGate(file) : null;
  if (!gate) return render(file, kind, name, line);
  setBody(
    `<div class="file-viewer-gate"><p class="file-viewer-note">${escapeHtml(name)} is ${formatBytes(gate.size)}.</p>` +
    `<button type="button" class="o-btn sm" data-file-load>${gate.capped ? 'Load the first 10 MB' : 'Load it'}</button></div>`,
  );
  dialog.querySelector('[data-file-load]').addEventListener('click', (e) => {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = 'Loading…';
    dialog.querySelector('.file-viewer-body').setAttribute('aria-busy', 'true');
    load(token, sessionId, path, line, Math.min(gate.size, MAX_WINDOW));
  });
}

function render(file, kind, name, line) {
  const footer = file.more
    ? `<p class="file-viewer-note">Showing the first ${formatBytes(file.length)} of ${formatBytes(file.size)}</p>`
    : '';
  if (kind === 'image' || kind === 'svg') {
    dropBlob();
    blobUrl = URL.createObjectURL(new Blob([file.bytes], { type: kind === 'svg' ? 'image/svg+xml' : file.mediaType }));
    setBody(`<img class="file-viewer-img" src="${blobUrl}" alt="${escapeHtml(name)}">`);
    const token = seq;
    dialog.querySelector('.file-viewer-img').addEventListener('error', () => {
      if (token === seq) setBody(`<p class="file-viewer-error" role="alert">Couldn't show ${escapeHtml(name)} as an image</p>`);
    });
    return;
  }
  const text = new TextDecoder('utf-8').decode(file.bytes);
  if (kind === 'markdown') {
    return setBody(`<div class="tool-write"><div class="write-md">${renderMarkdown(text)}</div></div>${footer}`);
  }
  setBody(sourceHtml(text, line, file.more) + footer);
  requestAnimationFrame(() => dialog.querySelector('.write-line.is-target')?.scrollIntoView({ block: 'center' }));
}

// Every line becomes a row, so a file near the 10 MB window renders slowly; virtualise if that bites.
function sourceHtml(text, line, more) {
  const lines = text.replace(/\n$/, '').split('\n');
  const target = lineTarget(line, lines.length);
  const rows = lines.map((t, i) => {
    const n = i + 1;
    const mark = target && !target.past && n === target.line ? ' is-target' : '';
    return `<div class="write-line${mark}"><span class="write-ln">${n}</span><span class="write-text">${escapeHtml(t || ' ')}</span></div>`;
  }).join('');
  const end = more ? "what's loaded" : `the file (${lines.length} lines)`;
  const past = target?.past ? `<p class="file-viewer-note">Line ${target.line} is past the end of ${end}.</p>` : '';
  return `${past}<div class="tool-write"><div class="write-body">${rows}</div></div>`;
}

function setBody(html, busy = false) {
  const body = dialog.querySelector('.file-viewer-body');
  body.innerHTML = html;
  body.setAttribute('aria-busy', String(busy));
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
