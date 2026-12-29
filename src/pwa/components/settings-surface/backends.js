import { escapeHtml } from '../../util.js';
import { backends, servingId } from '../../state/backends.js';
import { conn } from '../../state/conn.js';
import { probeBackend } from '../../net/backend.js';
import { backendRows, parseBackendOrigin, peerOriginHint } from '../../vm/settings.js';
import { detailShell, block } from './detail-shell.js';

const LAST_SEEN_REFRESH_MS = 30_000;

function rowHtml(row, editing) {
  const name = editing
    ? `<input class="settings-row-input settings-backend-rename" type="text" value="${escapeHtml(row.name)}"
        aria-label="New name for ${escapeHtml(row.name)}" spellcheck="false" autocomplete="off" />`
    : escapeHtml(row.name);
  const actions = editing ? '' : `
    <div class="settings-backend-actions">
      <button type="button" class="o-btn o-btn--ghost sm" data-act="rename">Rename</button>
      ${row.removable ? '<button type="button" class="o-btn o-btn--danger sm" data-act="remove">Remove</button>' : ''}
    </div>`;
  return `
    <div class="settings-project-row settings-backend-row" data-id="${escapeHtml(row.id)}">
      <div class="settings-backend-main">
        <div class="settings-backend-name">${name}</div>
        <div class="settings-backend-origin">${escapeHtml(row.origin)}</div>
      </div>
      <div class="settings-backend-state">
        ${row.serving ? '<span class="o-pill">This daemon</span>' : ''}
        <span class="o-pill ${escapeHtml(row.tone)}">${escapeHtml(row.stateLabel)}</span>
        ${row.lastSeenLabel ? `<span class="settings-backend-seen">${escapeHtml(row.lastSeenLabel)}</span>` : ''}
      </div>
      ${actions}
    </div>`;
}

function hintHtml(origin) {
  const { envLine, restart } = peerOriginHint(servingId());
  return `
    <div class="settings-backend-hint">
      <p class="settings-note">Couldn’t reach ${escapeHtml(origin)} from here. Either it’s offline, or its daemon doesn’t allow this app’s origin yet. On that machine, add this line to <code>~/.outpost/.env</code> (append to the comma-separated list if the variable is already there):</p>
      <pre><code>${escapeHtml(envLine)}</code></pre>
      <p class="settings-note">Then restart its daemon:</p>
      <pre><code>${escapeHtml(restart)}</code></pre>
      <div class="settings-row settings-row--start">
        <button type="button" class="o-btn o-btn--default sm" data-role="backend-add-anyway">Add anyway</button>
        <button type="button" class="o-btn o-btn--ghost sm" data-role="backend-cancel">Cancel</button>
      </div>
    </div>`;
}

export function renderBackends(mount) {
  const body = detailShell(
    mount,
    'Backends',
    'The Outpost daemons this app connects to. Kept on this device only — each daemon doesn’t know about the others.',
  );
  const listSection = block(body, 'Daemons on this device', '<div class="settings-projects" data-role="backend-rows"></div>');
  const addSection = block(body, 'Add a backend', `
    <div class="settings-backend-add">
      <div class="settings-row">
        <label class="settings-row-label" for="settings-backend-name">Name</label>
        <input class="settings-row-input settings-row-input--wide settings-backend-name-input" id="settings-backend-name" type="text"
          spellcheck="false" autocomplete="off" placeholder="Work laptop" />
      </div>
      <div class="settings-row">
        <label class="settings-row-label" for="settings-backend-origin">Origin</label>
        <input class="settings-row-input settings-row-input--wide" id="settings-backend-origin" type="text" inputmode="url"
          spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="https://host:port" />
      </div>
      <p class="settings-note">The other laptop’s tailnet address and its daemon’s port, e.g. https://work-laptop.tail1234.ts.net:8443.</p>
      <div class="settings-row settings-backend-submit">
        <button type="button" class="o-btn o-btn--primary sm" data-role="backend-add" disabled>Add</button>
      </div>
      <div data-role="add-status"></div>
    </div>
  `);
  const rowsEl = listSection.querySelector('[data-role="backend-rows"]');
  const nameInput = addSection.querySelector('#settings-backend-name');
  const originInput = addSection.querySelector('#settings-backend-origin');
  const addBtn = addSection.querySelector('[data-role="backend-add"]');
  const statusEl = addSection.querySelector('[data-role="add-status"]');

  let editingId = null;
  let addState = { kind: 'idle' };
  let disposed = false;
  let rowsHtml = '';

  // Row buttons are rebuilt by every repaint, so focus is tracked by row id and action rather than by node.
  function rowAction(el) {
    const btn = el?.closest?.('button[data-act]');
    return btn && rowsEl.contains(btn) ? { id: btn.closest('[data-id]').dataset.id, act: btn.dataset.act } : null;
  }

  function focusRowAction({ id, act }) {
    const row = rowsEl.querySelector(`[data-id="${CSS.escape(id)}"]`);
    (row?.querySelector(`[data-act="${act}"]`) ?? row?.querySelector('[data-act="rename"]'))?.focus();
  }

  function paintRows(focus = rowAction(document.activeElement)) {
    // A rebuild would drop what's being typed into the rename field.
    if (editingId) return;
    const { list } = backends.get();
    const connById = Object.fromEntries(list.map((b) => [b.id, conn.forBackend(b.id)?.get() ?? {}]));
    const html = backendRows(list, connById).map((row) => rowHtml(row, false)).join('');
    if (html !== rowsHtml) {
      rowsEl.innerHTML = html;
      rowsHtml = html;
    }
    if (focus && !rowsEl.contains(document.activeElement)) focusRowAction(focus);
  }

  function startRename(id) {
    const backend = backends.get().list.find((b) => b.id === id);
    const el = rowsEl.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!backend || !el) return;
    el.outerHTML = rowHtml(backendRows([backend], { [id]: conn.forBackend(id)?.get() ?? {} })[0], true);
    rowsHtml = '';
    editingId = id;
    const input = rowsEl.querySelector('.settings-backend-rename');
    input.focus();
    input.select();
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); endRename(id, input.value, { id, act: 'rename' }); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endRename(id, null, { id, act: 'rename' }); }
    });
    // Tabbing to another row's button: that button is rebuilt by the repaint, so hand focus to its replacement.
    input.addEventListener('blur', (e) => endRename(id, input.value, rowAction(e.relatedTarget)));
  }

  function endRename(id, value, focus) {
    if (editingId !== id) return;
    editingId = null;
    if (value?.trim()) backends.rename(id, value);
    paintRows(focus);
  }

  function paintAdd() {
    const checking = addState.kind === 'checking';
    // readOnly, not disabled: a disabled input drops keyboard focus to <body>.
    nameInput.readOnly = checking;
    originInput.readOnly = checking;
    addBtn.disabled = checking || !originInput.value.trim();
    addBtn.textContent = checking ? 'Checking…' : addState.kind === 'hint' ? 'Check again' : 'Add';
    switch (addState.kind) {
      case 'checking':
        statusEl.innerHTML = `<p class="settings-note">Checking ${escapeHtml(addState.origin)}…</p>`;
        break;
      case 'hint':
        statusEl.innerHTML = hintHtml(addState.origin);
        break;
      case 'error':
        statusEl.innerHTML = `<p class="settings-note settings-backend-error">${escapeHtml(addState.text)}</p>`;
        break;
      case 'added':
        statusEl.innerHTML = `<p class="settings-note settings-backend-added">Added ${escapeHtml(addState.name)}.</p>`;
        break;
      default:
        statusEl.innerHTML = '';
    }
  }

  function setAdd(next) {
    addState = next;
    paintAdd();
  }

  function finishAdd(name, origin) {
    const result = backends.add({ name, origin });
    if (!result.ok) { setAdd({ kind: 'error', text: `Couldn’t add ${origin}: ${result.error}.` }); return; }
    nameInput.value = '';
    originInput.value = '';
    setAdd({ kind: 'added', name: backends.get().list.find((b) => b.id === result.id).name });
  }

  async function submitAdd() {
    if (addState.kind === 'checking') return;
    originInput.setCustomValidity('');
    const parsed = parseBackendOrigin(originInput.value);
    const existing = parsed.origin && backends.get().list.find((b) => b.id === parsed.origin);
    const problem = parsed.error ?? (existing ? `Already added as ${existing.name}.` : null);
    if (problem) {
      setAdd({ kind: 'error', text: problem });
      originInput.setCustomValidity(problem);
      originInput.reportValidity();
      return;
    }
    const name = nameInput.value;
    const hadFocus = addSection.contains(document.activeElement);
    setAdd({ kind: 'checking', origin: parsed.origin });
    const result = await probeBackend(parsed.origin);
    if (disposed) return;
    if (result.ok) finishAdd(name, parsed.origin);
    else if (result.kind === 'unreachable') setAdd({ kind: 'hint', origin: parsed.origin, name });
    else setAdd({ kind: 'error', text: `${parsed.origin} answered, but not as an Outpost daemon (HTTP ${result.status}).` });
    // The Add button disables while checking, which drops its focus; put it somewhere useful.
    const active = document.activeElement;
    if (hadFocus && (active === document.body || addSection.contains(active))) {
      const target = addState.kind === 'hint' ? statusEl.querySelector('[data-role="backend-add-anyway"]')
        : addState.kind === 'added' ? nameInput : originInput;
      target.focus();
    }
  }

  // Keeps the rename input from blurring, which would rebuild the rows and detach the pressed button before its click.
  rowsEl.addEventListener('mousedown', (e) => {
    if (editingId && e.target.closest('button[data-act]')) e.preventDefault();
  });

  rowsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    const id = btn?.closest('[data-id]')?.dataset.id;
    if (!id) return;
    if (editingId) endRename(editingId, rowsEl.querySelector('.settings-backend-rename')?.value ?? null, { id, act: btn.dataset.act });
    if (btn.dataset.act === 'rename') { startRename(id); return; }
    const { list } = backends.get();
    const index = list.findIndex((b) => b.id === id);
    if (index < 0 || !confirm(`Remove ${list[index].name}? Its workspace closes on this device; nothing changes on that daemon.`)) return;
    backends.remove(id);
    const rest = backends.get().list;
    focusRowAction({ id: rest[Math.min(index, rest.length - 1)].id, act: 'rename' });
  });

  addSection.addEventListener('click', (e) => {
    if (e.target.closest('[data-role="backend-add"]')) void submitAdd();
    else if (e.target.closest('[data-role="backend-add-anyway"]')) { finishAdd(addState.name, addState.origin); nameInput.focus(); }
    else if (e.target.closest('[data-role="backend-cancel"]')) { setAdd({ kind: 'idle' }); originInput.focus(); }
  });
  for (const input of [nameInput, originInput]) {
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) void submitAdd(); });
    input.addEventListener('input', () => {
      originInput.setCustomValidity('');
      if (addState.kind === 'idle') paintAdd();
      else setAdd({ kind: 'idle' });
    });
  }

  let connUnsubs = [];
  function wireConn() {
    for (const unsub of connUnsubs) unsub();
    connUnsubs = backends.get().list.map((b) => conn.forBackend(b.id)?.subscribe(paintRows)).filter(Boolean);
  }
  const unsubBackends = backends.subscribe(({ list }) => {
    if (editingId && !list.some((b) => b.id === editingId)) editingId = null;
    // "Added <name>." would go stale after a rename or remove.
    if (addState.kind === 'added') setAdd({ kind: 'idle' });
    wireConn();
    paintRows();
  });

  wireConn();
  paintRows();
  paintAdd();
  const ticker = setInterval(paintRows, LAST_SEEN_REFRESH_MS);
  return () => {
    disposed = true;
    clearInterval(ticker);
    unsubBackends();
    for (const unsub of connUnsubs) unsub();
  };
}
