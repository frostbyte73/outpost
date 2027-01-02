// Settings surface (P2) — sections column + section detail, "macOS System
// Settings" style per the redesign spec. Named "settings-surface" (not
// "settings") to avoid colliding with the old settings-sheet.js, which this
// surface superseded on both layouts and which P4 deleted.
//
// Renders read-only where no real backend exists yet (session-scoped grant
// lifecycle, daemon uptime) rather than fabricating controls — see CLAUDE.md's
// "no fake controls" instruction for this surface.
//
// Permissions is the one section that isn't rendered here: it's a page in its own
// right (editable groups, pending classifications, grants) and lives in
// components/permissions/, mounted below like any other section renderer.

import { escapeHtml } from '../../util.js';
import { nav } from '../../state/nav.js';
import { isDesktop } from '../../layout/index.js';
import { refreshSessions } from '../../app-bridge.js';
import { openAddProjectSheet } from '../cwd-picker.js';
import { settings, DEFAULT_EDITOR_COMMAND } from '../../state/settings.js';
import { claudeModels } from '../../state/claude-models.js';
import { modelChoices } from '../../utils/model-choices.js';
import { sessions } from '../../state/sessions.js';
import { usage } from '../../state/usage.js';
import { grantsStore, mcpHasWarning, pendingHasWarning, claudeAuthHasWarning } from '../../state/grants.js';
import { settingsSections } from '../../vm/settings.js';
import { daemonPrefs } from '../../state/daemon-prefs.js';
import { renderMcp } from './mcp.js';
import { renderRuntimes } from './runtimes.js';
import { renderThemeGrid, renderModeToggle } from '../theme-picker.js';
import { mountPushSection } from '../push/index.js';
import { renderPermissions } from '../permissions/index.js';
import { emptyState } from '../shell/placeholder.js';
import { detailShell, block, DAEMON_NOTE_HTML, paintDaemonGate } from './detail-shell.js';
import { renderHotkeys } from './hotkeys.js';
import { renderPrReviews } from './pr-reviews.js';
import { renderPreapprovalDefaults } from './preapprovals.js';
import { renderImprover } from './improver.js';
import { renderUpdates } from './updates.js';
import { renderBackends } from './backends.js';
import { updateStore, updateAvailable } from '../../state/update.js';
import { apiFetch } from '../../net/backend.js';

// Shell launchers, not app names — each is what that editor installs on PATH for exactly
// this purpose. Presets only; the field takes any command, and flags survive it.
const EDITOR_PRESETS = [
  { label: 'VS Code', command: 'code' },
  { label: 'Cursor', command: 'cursor' },
  { label: 'Zed', command: 'zed' },
  { label: 'GoLand', command: 'goland' },
  { label: 'IntelliJ', command: 'idea' },
  { label: 'Sublime', command: 'subl' },
];
const APPROVAL_MODES = [
  { key: 'ask', label: 'Ask', desc: 'Tool calls outside the allowlist require explicit approval.' },
  { key: 'accept-edits', label: 'Accept edits', desc: 'Edit/Write/MultiEdit/NotebookEdit auto-approve; Bash and side-effect tools still require approval.' },
  { key: 'plan', label: 'Plan', desc: 'Read-only mode — only Read/Glob/Grep/Web*/Task/MCP read tools run.' },
  { key: 'bypass', label: 'Bypass', desc: 'All tool calls auto-approve. Equivalent to --dangerously-skip-permissions.' },
];

// ── List column ─────────────────────────────────────────────────────────

export function renderList(mount) {
  mount.classList.add('settings-nav-col');

  function paint() {
    const sel = nav.get().selectionBySurface.settings ?? null;
    const warnFlags = {
      mcp: mcpHasWarning(grantsStore.get()),
      permissions: pendingHasWarning(grantsStore.get()),
      runtimes: claudeAuthHasWarning(grantsStore.get()),
      updates: updateAvailable(updateStore.get().status),
    };
    const groups = settingsSections(warnFlags, isDesktop());
    mount.innerHTML = groups.map((g) => `
      <div class="settings-nav-group">
        <div class="settings-nav-group-label">${escapeHtml(g.label)}</div>
        <div class="settings-nav-list">
          ${g.items.map((item) => `
            <button type="button" class="settings-nav-item${item.key === sel ? ' active' : ''}" data-key="${item.key}">
              <span class="settings-nav-icon">${item.icon}</span>
              <span class="settings-nav-label">${escapeHtml(item.label)}</span>
              ${item.warn ? '<span class="settings-warn-dot" title="Needs attention"></span>' : ''}
            </button>
          `).join('')}
        </div>
      </div>
    `).join('');
  }

  mount.addEventListener('click', (e) => {
    const btn = e.target.closest('.settings-nav-item');
    if (btn?.dataset.key) nav.setSelection(btn.dataset.key);
  });

  paint();
  const unsubNav = nav.subscribe(paint);
  const unsubGrants = grantsStore.subscribe(paint);
  const unsubUpdate = updateStore.subscribe(paint);
  // Kick off the lazy loads whose results feed the MCP, Permissions and Runtimes
  // warn-dots as soon as the surface opens, not only once the user drills into one of them.
  void grantsStore.ensureMcpLoaded();
  void grantsStore.loadPending();
  void grantsStore.loadClaudeAuth();

  // Deferred to its own microtask: renderList runs synchronously inside the
  // shell frame's paint(), and nav.setSelection() notifies subscribers
  // (including that same paint()) synchronously — calling it inline here
  // would re-enter paint() mid-call and clobber its closed-over `sel`/
  // `lastSelection` locals, leaving the detail pane blank. Deferring lets the
  // outer paint() call finish first, so the notification lands as a clean
  // top-level re-paint.
  //
  // Desktop-only: the always-visible detail pane needs a default section, but
  // on mobile a non-null selection makes screens.js skip the section list and
  // land straight on Permissions with a back chevron.
  if (isDesktop() && !nav.get().selectionBySurface.settings) {
    queueMicrotask(() => {
      if (!nav.get().selectionBySurface.settings) nav.setSelection('permissions');
    });
  }

  return () => { unsubNav(); unsubGrants(); unsubUpdate(); };
}

// ── Detail pane ────────────────────────────────────────────────────────

export function renderDetail(mount, deps) {
  const key = deps?.selection;
  if (!key) {
    emptyState(mount, 'Select a section to view its detail.');
    return undefined;
  }
  const renderer = SECTION_RENDERERS[key];
  if (!renderer) {
    emptyState(mount, 'Unknown section.');
    return undefined;
  }
  return renderer(mount);
}

// ── Theme ──────────────────────────────────────────────────────────────

function renderTheme(mount) {
  const body = detailShell(mount, 'Theme', 'The palette is this workspace’s own, so each daemon is easy to tell apart. Mode applies to every workspace.');
  const themeSection = block(body, 'Palette', '<div class="theme-grid-mount"></div>');
  const modeSection = block(body, 'Mode', '<div class="mode-toggle-mount"></div>');
  const unmountGrid = renderThemeGrid(themeSection.querySelector('.theme-grid-mount'));
  const unmountMode = renderModeToggle(modeSection.querySelector('.mode-toggle-mount'));
  return () => { unmountGrid(); unmountMode(); };
}

// ── Density ────────────────────────────────────────────────────────────

const DENSITIES = [
  { key: 'compact', label: 'Compact' },
  { key: 'default', label: 'Default' },
  { key: 'roomy', label: 'Roomy' },
];

function renderDensity(mount) {
  const body = detailShell(mount, 'Density', 'Row height and spacing across lists and tables.');
  const section = block(body, 'Row density', `
    <div class="settings-segmented" data-role="density">
      ${DENSITIES.map((d) => `<button type="button" data-value="${d.key}">${escapeHtml(d.label)}</button>`).join('')}
    </div>
  `);
  function paint() {
    const current = nav.get().density;
    for (const btn of section.querySelectorAll('button[data-value]')) {
      btn.classList.toggle('active', btn.dataset.value === current);
    }
  }
  section.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-value]');
    if (btn?.dataset.value) nav.setDensity(btn.dataset.value);
  });
  paint();
  const unsub = nav.subscribe(paint);
  return unsub;
}

// ── Model defaults ─────────────────────────────────────────────────────

function renderModelDefaults(mount) {
  const body = detailShell(mount, 'Model defaults', 'Applied to new sessions started from here on — a specific session can still be overridden from its header badge.');
  const modelSection = block(body, 'Default model for new sessions', `
    <div class="settings-row">
      <label class="settings-row-label" for="settings-default-model">Model</label>
      <select class="o-select" id="settings-default-model"></select>
      <button type="button" class="o-btn o-btn--default sm" data-role="model-refresh">Refresh</button>
    </div>
    <p class="settings-note">Seeds the ⌘K palette's model picker — change it there (⌘M cycles) to override a single launch. "Latest" entries move to each new version on their own; a pinned version stays put until you change it.</p>
    <p class="settings-note" data-role="model-status" hidden></p>
  `);
  const approvalSection = block(body, 'Default approval mode', `
    <div class="settings-segmented" data-role="approval">
      ${APPROVAL_MODES.map((m) => `<button type="button" data-value="${m.key}">${escapeHtml(m.label)}</button>`).join('')}
    </div>
    <p class="settings-note" data-role="approval-desc"></p>
  `);
  const concurrencySection = block(body, 'Autonomous launch concurrency', `
    <div class="settings-row">
      <label class="settings-row-label" for="settings-launch-concurrency">Max jobs launched at once</label>
      <input class="settings-row-input" id="settings-launch-concurrency" type="number" min="1" step="1" inputmode="numeric" />
    </div>
    <p class="settings-note">The most jobs run at once while usage is light. Past half of the 5h or 7d limit, slots taper down to 1 at the limit.</p>
    ${DAEMON_NOTE_HTML}
  `);

  const modelSelect = modelSection.querySelector('#settings-default-model');
  const refreshBtn = modelSection.querySelector('[data-role="model-refresh"]');
  const modelStatus = modelSection.querySelector('[data-role="model-status"]');
  function paintModel() {
    const current = settings.get().defaultModel;
    const { models, loaded, loading, error } = claudeModels.get();
    const { latest, pinned } = modelChoices(models, current, { loaded });
    const opt = (c) => `<option value="${escapeHtml(c.id)}"${c.id === current ? ' selected' : ''}>${escapeHtml(c.label)}</option>`;
    modelSelect.innerHTML = `<option value="default"${current === 'default' ? ' selected' : ''}>Default</option>`
      + `<optgroup label="Latest">${latest.map(opt).join('')}</optgroup>`
      + (pinned.length ? `<optgroup label="Pinned versions">${pinned.map(opt).join('')}</optgroup>` : '');
    refreshBtn.disabled = loading;
    refreshBtn.textContent = loading ? 'Refreshing…' : 'Refresh';
    modelStatus.hidden = !error;
    modelStatus.textContent = !error ? ''
      : loaded ? `Couldn't refresh this account's models, showing the last loaded list: ${error}`
      : `Couldn't load this account's models, showing the built-in list: ${error}`;
  }
  function paintApproval() {
    const current = settings.get().defaultApprovalMode ?? 'ask';
    for (const btn of approvalSection.querySelectorAll('button[data-value]')) {
      btn.classList.toggle('active', btn.dataset.value === current);
    }
    const desc = APPROVAL_MODES.find((m) => m.key === current)?.desc ?? '';
    approvalSection.querySelector('[data-role="approval-desc"]').textContent = desc;
  }
  const concurrencyInput = concurrencySection.querySelector('#settings-launch-concurrency');
  function paintConcurrency() {
    const p = daemonPrefs.get();
    paintDaemonGate(concurrencySection, p, [concurrencyInput]);
    // Skip while the field has focus so a live broadcast from another device
    // doesn't clobber keystrokes mid-edit here.
    if (document.activeElement === concurrencyInput) return;
    concurrencyInput.value = String(p.launchConcurrency);
  }

  modelSelect.addEventListener('change', () => settings.setDefaultModel(modelSelect.value));
  refreshBtn.addEventListener('click', () => { void claudeModels.refresh(); });
  approvalSection.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-value]');
    if (btn?.dataset.value) settings.setDefaultApprovalMode(btn.dataset.value);
  });
  concurrencyInput.addEventListener('change', () => {
    const n = Number(concurrencyInput.value);
    if (Number.isInteger(n) && n >= 1) daemonPrefs.set('launchConcurrency', n);
    else concurrencyInput.value = String(daemonPrefs.get().launchConcurrency);
  });

  concurrencyInput.addEventListener('blur', paintConcurrency);

  void daemonPrefs.ensureLoaded();
  void claudeModels.load();
  paintModel();
  paintApproval();
  paintConcurrency();
  const unsubSettings = settings.subscribe(() => { paintModel(); paintApproval(); });
  const unsubPrefs = daemonPrefs.subscribe(paintConcurrency);
  const unsubModels = claudeModels.subscribe(paintModel);
  return () => { unsubSettings(); unsubPrefs(); unsubModels(); };
}

// ── External editor ────────────────────────────────────────────────────

function renderEditor(mount) {
  const body = detailShell(
    mount,
    'External editor',
    'What the git view\'s "Open in editor" runs. It runs on the daemon host — the machine holding the worktrees — so this is a command there, not on the device you\'re reading this from.',
  );
  const section = block(body, 'Open command', `
    <div class="settings-segmented" data-role="editor-presets">
      ${EDITOR_PRESETS.map((p) => `<button type="button" data-value="${escapeHtml(p.command)}">${escapeHtml(p.label)}</button>`).join('')}
    </div>
    <div class="settings-row">
      <label class="settings-row-label" for="settings-editor-command">Command</label>
      <input class="settings-row-input settings-row-input--wide" id="settings-editor-command" type="text"
        spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="${escapeHtml(DEFAULT_EDITOR_COMMAND)}" />
    </div>
    <p class="settings-note">The checkout path is appended as the last argument, so flags belong here (<code>code --new-window</code>). Run without a shell — no pipes, no substitution. If the launcher isn't on the daemon's PATH, give an absolute path.</p>
    ${DAEMON_NOTE_HTML}
  `);

  const input = section.querySelector('#settings-editor-command');
  function paint() {
    const p = daemonPrefs.get();
    paintDaemonGate(section, p, [input, ...section.querySelectorAll('[data-role="editor-presets"] button')]);
    // Same reason as the concurrency field: never overwrite what's being typed here.
    if (document.activeElement === input) return;
    input.value = p.editorCommand;
    const current = input.value.trim();
    for (const btn of section.querySelectorAll('[data-role="editor-presets"] button')) {
      btn.classList.toggle('active', btn.dataset.value === current);
    }
  }

  section.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-role="editor-presets"] button');
    if (btn?.dataset.value) daemonPrefs.set('editorCommand', btn.dataset.value);
  });
  input.addEventListener('change', () => { daemonPrefs.set('editorCommand', input.value.trim() || DEFAULT_EDITOR_COMMAND); });
  input.addEventListener('blur', paint);

  void daemonPrefs.ensureLoaded();
  paint();
  return daemonPrefs.subscribe(paint);
}

// ── Projects ───────────────────────────────────────────────────────────

function renderProjects(mount) {
  const body = detailShell(mount, 'Projects', 'Repos registered with Outpost — the cwds ⌘K offers for new sessions and jobs.');
  const section = block(body, 'Registered projects', `
    <div class="settings-projects"></div>
    <button type="button" class="o-btn o-btn--default settings-add-project">+ Add project…</button>
  `);
  const rowsEl = section.querySelector('.settings-projects');

  function paint() {
    const projects = (sessions.get().projects ?? [])
      .filter((p) => !p.internal)
      .sort((a, b) => a.cwd.localeCompare(b.cwd));
    rowsEl.innerHTML = projects.length
      ? projects.map((p) => `
        <div class="settings-project-row">
          <span class="settings-project-cwd">${escapeHtml(p.cwd)}</span>
          ${p.isGitRepo ? '' : '<span class="o-pill">not a git repo</span>'}
          <button type="button" class="o-btn o-btn--default sm settings-project-remove" data-cwd="${escapeHtml(p.cwd)}">Remove</button>
        </div>
      `).join('')
      : '<p class="settings-note">No projects registered yet.</p>';
  }

  rowsEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('.settings-project-remove');
    if (!btn) return;
    const cwd = btn.dataset.cwd;
    if (!confirm(`Remove ${cwd} from Outpost? Sessions and worktrees on disk are untouched.`)) return;
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/projects', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd }) });
      if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 200)}`);
      refreshSessions();
    } catch (err) {
      window.alert(`Remove failed: ${err.message}`);
      btn.disabled = false;
    }
  });
  section.querySelector('.settings-add-project').addEventListener('click', () => openAddProjectSheet());

  paint();
  return sessions.subscribe(paint);
}

// ── Notifications ──────────────────────────────────────────────────────

function renderNotifications(mount) {
  const body = detailShell(mount, 'Notifications', 'Push notifications for approvals and job completions while this tab isn’t focused.');
  const section = block(body, 'Push', '<div class="push-mount"></div>');
  return mountPushSection(section.querySelector('.push-mount'));
}

// ── Daemon: Tailscale ──────────────────────────────────────────────────

function kv(label, value) {
  return `<div class="settings-kv"><span class="settings-kv-label">${escapeHtml(label)}</span><span class="settings-kv-value">${escapeHtml(value)}</span></div>`;
}

function renderTailscale(mount) {
  const body = detailShell(mount, 'Tailscale', 'This page is already being served over the tailnet — the host below is how you reached it.');
  block(body, 'Connection', `
    ${kv('Reached via', typeof location !== 'undefined' ? location.host : '—')}
    ${kv('Protocol', typeof location !== 'undefined' ? location.protocol.replace(':', '') : '—')}
  `);
  return undefined;
}

// ── Daemon: Health & logs ──────────────────────────────────────────────

function renderHealth(mount) {
  const body = detailShell(mount, 'Health & logs', 'Read-only daemon status.');
  const section = block(body, 'Daemon', '');
  function paint() {
    const info = usage.get().daemonInfo;
    section.innerHTML = `<h3>Daemon</h3>${
      info
        ? `${kv('Version', info.version ?? '—')}${kv('Allowlist rules', String(info.allowlistRuleCount ?? 0))}${kv('Approval timeout', `${Math.round((info.approvalTimeoutMs ?? 0) / 1000)}s`)}`
        : '<div class="settings-loading">Loading…</div>'
    }`;
  }
  paint();
  return usage.subscribe(paint);
}

// ── Daemon: Advanced ───────────────────────────────────────────────────

function renderAdvanced(mount) {
  const body = detailShell(mount, 'Advanced', '');
  const section = block(body, 'Transcript retention', `
    <div class="settings-row">
      <label class="settings-row-label" for="settings-max-transcript">Messages kept per session</label>
      <input class="settings-row-input" id="settings-max-transcript" type="number" min="50" max="10000" step="50" inputmode="numeric" />
    </div>
    <p class="settings-note">Applies to every session — oldest messages fall off first.</p>
  `);
  const input = section.querySelector('#settings-max-transcript');
  input.value = String(sessions.get().maxTranscriptLines);
  input.addEventListener('change', () => {
    const n = Number(input.value);
    if (!Number.isFinite(n)) { input.value = String(sessions.get().maxTranscriptLines); return; }
    sessions.setMaxTranscriptLines(n);
    input.value = String(sessions.get().maxTranscriptLines);
  });
  return undefined;
}

const SECTION_RENDERERS = {
  theme: renderTheme,
  density: renderDensity,
  'model-defaults': renderModelDefaults,
  editor: renderEditor,
  permissions: renderPermissions,
  'pre-approvals': renderPreapprovalDefaults,
  projects: renderProjects,
  'pr-reviews': renderPrReviews,
  improver: renderImprover,
  mcp: renderMcp,
  runtimes: renderRuntimes,
  // Push notifications sent before the rename still deep-link here.
  'claude-account': renderRuntimes,
  notifications: renderNotifications,
  backends: renderBackends,
  tailscale: renderTailscale,
  updates: renderUpdates,
  health: renderHealth,
  advanced: renderAdvanced,
  hotkeys: renderHotkeys,
};
