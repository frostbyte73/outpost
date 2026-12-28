// The file viewer's framed renderers: an HTML page in a locked-down frame with a Rendered/Source toggle, and a PDF.
import { escapeHtml } from '../../util.js';
import { blockedNote, errorCopy, frameDoc } from '../../vm/file-viewer.js';

// fetchSource resolves { text, more } for the bytes on disk, or null once the viewer has moved on.
export function renderHtml(body, { name, text, file, fetchSource, renderSource }) {
  body.innerHTML = `
    <div class="file-viewer-bar">
      <div class="file-viewer-toggle" role="group" aria-label="View">
        <button type="button" class="o-btn o-btn--ghost sm" data-view="rendered" aria-pressed="true">Rendered</button>
        <button type="button" class="o-btn o-btn--ghost sm" data-view="source" aria-pressed="false">Source</button>
      </div>
      ${noteHtml(blockedNote(file))}
    </div>
    <iframe class="file-viewer-frame" sandbox title="${escapeHtml(name)}, rendered"></iframe>
    <div class="file-viewer-source" tabindex="0" hidden></div>`;
  const frame = body.querySelector('.file-viewer-frame');
  const pane = body.querySelector('.file-viewer-source');
  const [rendered, source] = body.querySelectorAll('[data-view]');
  frame.srcdoc = frameDoc(text);
  let loaded = false;
  let scrolled = false;
  // Once, on the first time the loaded source is on screen, so a hidden pane doesn't use it up
  const scrollToLine = () => {
    if (scrolled || !loaded || pane.hidden) return;
    scrolled = true;
    requestAnimationFrame(() => pane.querySelector('.write-line.is-target')?.scrollIntoView({ block: 'center' }));
  };
  const show = (src) => {
    rendered.setAttribute('aria-pressed', String(!src));
    source.setAttribute('aria-pressed', String(src));
    frame.hidden = src;
    pane.hidden = !src;
    scrollToLine();
  };
  rendered.addEventListener('click', () => show(false));
  source.addEventListener('click', async () => {
    show(true);
    if (loaded || source.disabled) return;
    source.disabled = true;
    source.textContent = 'Loading…';
    pane.setAttribute('aria-busy', 'true');
    try {
      const original = await fetchSource();
      if (original === null) return;
      pane.innerHTML = renderSource(original.text, original.more);
      loaded = true;
      scrollToLine();
    } catch (e) {
      pane.innerHTML = `<p class="file-viewer-error" role="alert">${escapeHtml(errorCopy(e))}</p>`;
    } finally {
      source.disabled = false;
      source.textContent = 'Source';
      pane.setAttribute('aria-busy', 'false');
      // Disabling it dropped focus to the body; give it back unless the user has moved on
      const lost = !document.activeElement || document.activeElement === document.body;
      if (lost && !pane.hidden) source.focus({ preventScroll: true });
    }
  });
}

function noteHtml(note) {
  if (!note) return '';
  if (note.failed) {
    const text = note.why ? `Rendered without its styles, images and fonts: ${note.why}` : 'Rendered without its linked files';
    return `<p class="file-viewer-bar-note">${escapeHtml(text)}</p>`;
  }
  const summary = note.count === 1 ? "1 reference wasn't loaded" : `${note.count} references weren't loaded`;
  const items = note.refs.map((r) => `<li>${escapeHtml(r)}</li>`).join('');
  const more = note.more > 0 ? `<p>and ${note.more} more</p>` : '';
  return `<details class="file-viewer-blocked"><summary>${summary}</summary><ul>${items}</ul>${more}</details>`;
}

// True when it drew a frame; Open covers iOS showing page one only and Android Chrome showing none.
export function renderPdf(body, { name, url }) {
  const open = (cls, label) => `<a class="${cls}" href="${url}" target="_blank" rel="noopener">${label}</a>`;
  if (navigator.pdfViewerEnabled === false) {
    body.innerHTML = `<div class="file-viewer-gate"><p class="file-viewer-note">This browser can't show PDFs inline.</p>${open('o-btn o-btn--default sm', `Open ${escapeHtml(name)}`)}</div>`;
    return false;
  }
  body.innerHTML = `<div class="file-viewer-bar">${open('o-btn o-btn--ghost sm', 'Open')}</div>` +
    `<iframe class="file-viewer-frame" src="${url}" title="${escapeHtml(name)}"></iframe>`;
  return true;
}
