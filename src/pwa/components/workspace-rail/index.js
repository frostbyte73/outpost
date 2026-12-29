import { backends } from '../../state/backends.js';
import { workspace } from '../../state/workspace.js';
import { conn } from '../../state/conn.js';
import { approvals } from '../../state/approvals.js';
import { work } from '../../state/work.js';
import { actions } from '../../state/actions.js';
import { schedulesStore } from '../../state/schedules.js';
import { runs } from '../../state/runs.js';
import { keymap } from '../../state/keymap.js';
import { formatCombo } from '../../utils/hotkey.js';
import { setHtmlIfChanged } from '../../utils/keyed-rows.js';
import { isDesktop } from '../../layout/index.js';
import { isPaletteOpen } from '../palette/index.js';
import { escapeHtml } from '../../util.js';
import { noteSheetOpen, noteSheetClose, makeSheetDismissible } from '../sheet-utils.js';
import { workspaceItems, otherNeedsYou, badgeText, itemLabel, railLabel, barLabel } from '../../vm/workspaces.js';

// One workspace per backend: a rail beside the desktop sidebar, a switcher bar + sheet on mobile.

const COUNTED = [approvals, work, actions, schedulesStore, runs];

function snapshotFor(id) {
  return {
    notify: conn.forBackend(id)?.get().notify,
    pendingApprovals: approvals.forBackend(id)?.get().pending,
    jobs: work.forBackend(id)?.get().jobs,
    actionEdits: actions.forBackend(id)?.get().edits,
    autoApplied: actions.forBackend(id)?.get().autoApplied,
    scheduleDrafts: schedulesStore.forBackend(id)?.get().draftBySession,
    runs: runs.forBackend(id)?.get().runs,
  };
}

function currentItems() {
  const { list } = backends.get();
  const shortcuts = {};
  for (let n = 1; n <= 9; n++) {
    const combo = keymap.bindingFor(`shell.workspace.${n}`);
    shortcuts[n] = combo && liveKey(n) ? formatCombo(combo) : null;
  }
  return workspaceItems({
    list,
    activeId: workspace.get().activeId,
    perBackend: new Map(list.map((b) => [b.id, snapshotFor(b.id)])),
    shortcuts,
    now: Date.now(),
  });
}

// Each backend's own store instances, not the active-following wrappers, so background changes repaint too.
function watch(onChange) {
  let frame = 0;
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; onChange(); });
  };
  let perBackend = [];
  const bindBackends = () => {
    for (const unsub of perBackend) unsub();
    perBackend = backends.get().list.flatMap(({ id }) =>
      [conn, ...COUNTED].map((s) => s.forBackend(id)?.subscribe(schedule)).filter(Boolean));
  };
  bindBackends();
  const unsubs = [
    backends.subscribe(() => { bindBackends(); schedule(); }),
    workspace.subscribe(schedule),
    keymap.subscribe(schedule),
  ];
  return () => {
    if (frame) cancelAnimationFrame(frame);
    for (const unsub of [...perBackend, ...unsubs]) unsub();
  };
}

const dot = (it) => `<span class="o-ws-dot" data-conn="${it.connection}" aria-hidden="true"></span>`;
const badge = (n, cls = '') => (n > 0 ? `<span class="o-badge hot ${cls}" aria-hidden="true">${badgeText(n)}</span>` : '');

function railHtml(items) {
  return items.map((it) => `
    <div class="o-ws-item${it.active ? ' is-active' : ''}">
      <button type="button" class="o-ws-btn" data-ws="${escapeHtml(it.id)}" title="${escapeHtml(it.name)}"
        aria-label="${escapeHtml(railLabel(it))}"${it.active ? ' aria-current="true"' : ''}>
        <span class="o-ws-mono" aria-hidden="true">${escapeHtml(it.monogram)}</span>
        ${dot(it)}
        ${badge(it.needsYou, 'o-ws-badge')}
      </button>
      ${it.shortcut ? `<span class="o-ws-key" aria-hidden="true">${escapeHtml(it.shortcut)}</span>` : ''}
    </div>`).join('');
}

export function mountWorkspaceRail(el) {
  el.classList.add('o-ws-rail');
  el.innerHTML = '<nav class="o-ws-nav" aria-label="Workspaces"></nav>';
  const nav = el.querySelector('.o-ws-nav');
  const paint = () => {
    const items = currentItems();
    el.hidden = items.length < 2;
    setHtmlIfChanged(nav, el.hidden ? '' : railHtml(items));
  };
  const onClick = (e) => {
    const btn = e.target.closest('.o-ws-btn');
    if (btn) workspace.switchTo(btn.dataset.ws);
  };
  el.addEventListener('click', onClick);
  const unwatch = watch(paint);
  paint();
  return () => { unwatch(); el.removeEventListener('click', onClick); };
}

function sheetHtml(items) {
  const rows = items.map((it) => `
    <button type="button" class="m-ws-row" data-ws="${escapeHtml(it.id)}" aria-label="${escapeHtml(itemLabel(it))}"${it.active ? ' aria-current="true"' : ''}>
      ${dot(it)}
      <span class="m-ws-row-name">${escapeHtml(it.name)}</span>
      <span class="m-ws-row-conn">${it.connection}</span>
      <span>${badge(it.needsYou)}</span>
      <span class="m-ws-row-check" aria-hidden="true">${it.active ? '✓' : ''}</span>
    </button>`).join('');
  return `
    <div class="grabber"></div>
    <div class="header-row">
      <span class="sheet-title">Workspaces</span>
      <button type="button" class="sheet-close" aria-label="Close workspaces">✕</button>
    </div>
    <div class="m-ws-list">${rows}</div>`;
}

export function mountWorkspaceSwitcher(el) {
  let sheet = null;
  let backdrop = null;

  const paintSheet = (items) => {
    if (!sheet || !setHtmlIfChanged(sheet, sheetHtml(items))) return;
    sheet.querySelector('.sheet-close').onclick = closeSheet;
    makeSheetDismissible(sheet, closeSheet);
  };
  const paint = () => {
    const items = currentItems();
    el.hidden = items.length < 2;
    if (el.hidden) { closeSheet(); setHtmlIfChanged(el, ''); return; }
    const active = items.find((it) => it.active) ?? items[0];
    const waiting = otherNeedsYou(items);
    setHtmlIfChanged(el, `
      <button type="button" class="m-ws-bar" aria-haspopup="dialog" aria-label="${escapeHtml(barLabel(active, waiting))}">
        ${dot(active)}
        <span class="m-ws-name">${escapeHtml(active.name)}</span>
        <span class="m-ws-chevron" aria-hidden="true">▾</span>
        ${badge(waiting)}
      </button>`);
    paintSheet(items);
  };

  function closeSheet() {
    if (!sheet) return;
    const [s, b] = [sheet, backdrop];
    sheet = null; backdrop = null;
    s.classList.remove('open');
    b.classList.remove('open');
    noteSheetClose();
    setTimeout(() => { s.remove(); b.remove(); }, 380);
  }
  function openSheet() {
    if (sheet) return;
    backdrop = document.createElement('div');
    backdrop.className = 'sheet-backdrop';
    backdrop.onclick = closeSheet;
    sheet = document.createElement('aside');
    sheet.className = 'sheet m-ws-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', 'Workspaces');
    sheet.addEventListener('click', (e) => {
      const row = e.target.closest('.m-ws-row');
      if (!row) return;
      workspace.switchTo(row.dataset.ws);
      closeSheet();
    });
    document.body.append(backdrop, sheet);
    paintSheet(currentItems());
    const [s, b] = [sheet, backdrop];
    requestAnimationFrame(() => {
      if (sheet !== s) return;
      s.classList.add('open');
      b.classList.add('open');
    });
    noteSheetOpen(closeSheet);
  }

  const onClick = (e) => { if (e.target.closest('.m-ws-bar')) openSheet(); };
  el.addEventListener('click', onClick);
  const unwatch = watch(paint);
  paint();
  return () => { unwatch(); el.removeEventListener('click', onClick); closeSheet(); };
}

let keysInstalled = false;

// A switch mid-gesture would land it in the other workspace's layout; under a modal it would retarget the action.
function keysPaused() {
  return isPaletteOpen() || document.body.classList.contains('sheet-open')
    || !!document.querySelector('[aria-modal="true"], .is-dragging, .is-resizing');
}

// Settings › Keyboard exposes no recording state; its row button reads "Cancel" only mid-recording.
const recordingShortcut = () => [...document.querySelectorAll('.hk-record')].some((b) => b.textContent.trim() === 'Cancel');

const liveKey = (n) => !keymap.conflictFor(keymap.bindingFor(`shell.workspace.${n}`), `shell.workspace.${n}`);

// Capture phase, so it runs before shell/keyboard.js, whose surface jumps also sit on mod+1..7.
export function installWorkspaceKeys() {
  if (keysInstalled) return;
  keysInstalled = true;
  document.addEventListener('keydown', (e) => {
    if (!isDesktop() || recordingShortcut()) return;
    const { list } = backends.get();
    if (list.length < 2) return;
    for (let n = 1; n <= Math.min(9, list.length); n++) {
      if (!keymap.matches(e, `shell.workspace.${n}`) || !liveKey(n)) continue;
      // Swallowed even while paused, so the surface jump on the same key can't fire in its place.
      e.preventDefault();
      e.stopPropagation();
      if (!keysPaused()) workspace.switchTo(list[n - 1].id);
      return;
    }
  }, { capture: true });
}
