// Per-mount session view — the shared transcript+composer core for BOTH
// layouts (D7 convergence). Desktop's sessions-surface mounts this into its
// single detail pane; the mobile shell mounts it into its singleton #root
// (app.js's mountMobileSessionView). Only one mount is ever live at a time in
// practice today, but the module is written class-selector-scoped (not
// id-based) so that isn't a hard assumption anywhere in here.
//
// Chrome that genuinely differs by layout (meter strip, the full-width
// Agents entry strip, approval-card countdown) is gated behind CSS or
// isDesktop() at the narrowest possible point — content markup (transcript
// rendering, tool tiles, ask cards) never forks.
//
// This module intentionally does NOT touch module-level globals in app.js.
// Its only external dependencies are the sessions store's per-slice API
// (`sessions.for(id)`, `sessions.subscribeSlice`, `sessions.mountView`,
// `sessions.unmountView`) and pure HTML helpers.

import { sessions, sessionBackendId } from '../../state/sessions.js';
import { approvals } from '../../state/approvals.js';
import { subagents } from '../../state/subagents.js';
import { conn } from '../../state/conn.js';
import { usage } from '../../state/usage.js';
import { daemonPrefs } from '../../state/daemon-prefs.js';
import { nav } from '../../state/nav.js';
import { keymap } from '../../state/keymap.js';
import { formatCombo } from '../../utils/hotkey.js';
import {
  forceReconnect,
  openAgentsForSession,
  openDiffForSession,
  promoteSessionToJob,
  showStatusToast,
} from '../../app-bridge.js';
import { escapeHtml } from './html.js';
import { reconcileKeyedRows, resetKeyedRows, setHtmlIfChanged } from '../../utils/keyed-rows.js';
import { minimalMsgHtml } from './message-html.js';
import { createScrollIntent, getIntent, scrollTranscriptTo } from './scroll-intent.js';
import { openSessionWs, closeSessionWs, sendUserMessage, reconnectAndSend, sendShellExec, reconnectAndRunShell, sendApprovalModeSet, sendInterrupt, sessionWsReadyState, sendWake, sessionReadOnly } from './session-ws.js';
import { createSeenReporter } from './seen.js';
import { sessionActivity } from '../../state/session-activity.js';
import { renderThinkingStrip, renderTodoPill, renderConnBanner } from './regions.js';
import { renderMeterStrip } from './meter.js';
import { bindAskCardHandlers } from '../ask-card.js';
import { submitAskAnswer } from '../ask-flow.js';
import { inlineApprovalCardHtml, bindApprovalCardHandlers } from './approval-card.js';
import { computeGitInfo, resolveSessionTitle, sessionRunMeta, archiveSession, deleteSession } from './session-actions.js';
import { startTitleEdit } from './title-edit.js';
import { loadRuntimeOptions, sessionsApi } from '../../net/sessions.js';
import { apiFetch, offlineMessage } from '../../net/backend.js';
import { getBackend } from '../../state/backends.js';
import { activeBackend } from '../../state/workspace.js';
import { agentsStripHtml, refreshAgentsSheet } from '../agents-sheet/index.js';
import { refreshTodosSheet } from '../todos-sheet.js';
import { deriveSkillLabel } from '../../vm/sessions.js';
import { engagement } from '../../state/engagement.js';
import { hasReadyAttachments, rememberSent, wireAttachments } from './attachments.js';
import { wireAttachment } from '../../utils/attachments.js';
import { isHeld } from '../mobile-shell/history.js';

const MAXIMIZE_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9"/></svg>';
const APPROVAL_MODES =['ask', 'plan', 'accept-edits', 'bypass'];
const APPROVAL_MODE_LABEL = { 'ask': 'Ask', 'plan': 'Plan', 'accept-edits': 'Accept edits', 'bypass': 'Bypass' };

// Build the mount's DOM skeleton. All selectors are class-based so multiple
// session-views can coexist in the same document.
function buildSkeleton(mount) {
  mount.classList.add('sv-host');
  const modeOptions = APPROVAL_MODES.map((m) =>
    `<option value="${m}">${escapeHtml(APPROVAL_MODE_LABEL[m])}</option>`
  ).join('');
  mount.innerHTML = `
    <div class="sv-header">
      <span class="sv-header-skill"></span>
      <button type="button" class="sv-header-name" title="Rename"></button>
      <span class="sv-header-meta">
        <span class="sv-header-live" aria-hidden="true" hidden></span>
        <span class="sv-header-meta-text"></span>
      </span>
      <div class="sv-header-actions">
        <button class="sv-header-promote" type="button">Promote to tracked <span class="o-kbd"></span></button>
        <button class="sv-header-archive" type="button" hidden>Archive <span class="o-kbd"></span></button>
        <div class="sv-header-menu-wrap">
          <button class="sv-header-menu-btn" type="button" aria-haspopup="true" aria-expanded="false" aria-label="More actions">⋯</button>
          <div class="sv-header-menu" hidden role="menu"></div>
        </div>
        <button class="sv-header-rail-toggle" type="button" aria-label="Toggle right rail"></button>
      </div>
    </div>
    <div class="sv-toolbar">
      <div class="sv-runtime" hidden>
        <label class="o-field"><span>Runtime</span><select class="o-select" aria-label="Switch runtime" disabled></select></label>
        <span class="sv-runtime-status" role="status"></span>
      </div>
      <label class="sv-mode-chip">
        <span class="sv-mode-chip-label">Mode</span>
        <select class="sv-mode-select" aria-label="Permission mode for this session">${modeOptions}</select>
      </label>
    </div>
    <div class="sv-transcript">
      <div class="sv-transcript-inner" role="log" aria-live="polite"></div>
      <div class="sv-jump-wrap" hidden>
        <button class="sv-jump-latest" type="button" aria-label="Jump to latest message">↓ <span class="sv-jump-count">Latest</span></button>
      </div>
    </div>
    <div class="sv-thinking-region"></div>
    <div class="sv-agents-strip-region"></div>
    <div class="sv-todos-region"></div>
    <div class="sv-banner-region"></div>
    <div class="sv-composer-wrap">
      <div class="sv-meter-region"></div>
      <div class="sv-slash-palette" hidden></div>
      <div class="sv-attachments" hidden></div>
      <div class="sv-composer-row">
        <button class="sv-attach" type="button" aria-label="Attach photos or files">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.4 11.1l-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8l8.5-8.5a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6l7.8-7.8"/></svg>
        </button>
        <input class="sv-attach-input" type="file" multiple hidden>
        <div class="sv-composer" contenteditable="true" role="textbox" aria-multiline="true"
             aria-label="Message" autocapitalize="sentences" data-placeholder="Type a message…"></div>
        <button class="sv-send" type="button" aria-label="Send">↵</button>
        <button class="sv-stop" type="button" aria-label="Stop" hidden></button>
      </div>
    </div>
  `;
  return {
    root:      mount,
    inner:     mount.querySelector('.sv-transcript-inner'),
    transcript:mount.querySelector('.sv-transcript'),
    composerWrap: mount.querySelector('.sv-composer-wrap'),
    agentsStrip: mount.querySelector('.sv-agents-strip-region'),
    thinking:  mount.querySelector('.sv-thinking-region'),
    todos:     mount.querySelector('.sv-todos-region'),
    banner:    mount.querySelector('.sv-banner-region'),
    meter:     mount.querySelector('.sv-meter-region'),
    palette:   mount.querySelector('.sv-slash-palette'),
    composer:  mount.querySelector('.sv-composer'),
    send:      mount.querySelector('.sv-send'),
    stop:      mount.querySelector('.sv-stop'),
    attach:    mount.querySelector('.sv-attach'),
    attachInput: mount.querySelector('.sv-attach-input'),
    attachments: mount.querySelector('.sv-attachments'),
    toolbar:   mount.querySelector('.sv-toolbar'),
    modeChip:  mount.querySelector('.sv-mode-chip'),
    modeSelect:mount.querySelector('.sv-mode-select'),
    jumpWrap:  mount.querySelector('.sv-jump-wrap'),
    jumpBtn:   mount.querySelector('.sv-jump-latest'),
    jumpCount: mount.querySelector('.sv-jump-count'),
    header:      mount.querySelector('.sv-header'),
    headerSkill: mount.querySelector('.sv-header-skill'),
    headerName:  mount.querySelector('.sv-header-name'),
    headerLive:  mount.querySelector('.sv-header-live'),
    headerMetaText: mount.querySelector('.sv-header-meta-text'),
    headerPromote: mount.querySelector('.sv-header-promote'),
    headerArchive: mount.querySelector('.sv-header-archive'),
    headerPromoteKbd: mount.querySelector('.sv-header-promote .o-kbd'),
    headerArchiveKbd: mount.querySelector('.sv-header-archive .o-kbd'),
    headerMenuBtn: mount.querySelector('.sv-header-menu-btn'),
    headerMenu:    mount.querySelector('.sv-header-menu'),
    headerRailToggle: mount.querySelector('.sv-header-rail-toggle'),
  };
}

// Full-width "Agents" strip — mobile's entry point into the agents sheet
// (mobile has no persistent rail to show subagents in). Desktop hides this
// region via CSS; its equivalent affordance is the persistent right rail
// (sessions-surface/rail.js). agentsStripHtml reads subagents.focused(), which
// app.js's openSession() keeps pointed at whichever session is current — true
// for the mobile singleton flow this region is built for.
function renderAgentsStrip(dom, sessionId) {
  if (!dom.agentsStrip) return;
  // Guarded: this runs on every subagent tick, and the strip's "N pending" dot
  // carries an infinite CSS pulse that restarts whenever the element is
  // re-created (see renderTodoPill / renderThinkingStrip for the same rule).
  if (!setHtmlIfChanged(dom.agentsStrip, agentsStripHtml())) return;
  const btn = dom.agentsStrip.querySelector('.agents-strip');
  if (btn) btn.onclick = () => openAgentsForSession(sessionId);
}

// ─────────────────────── Slash-command palette ────────────────────────────
// Ported from the legacy mobile-session-view.js singleton; enabled on both
// layouts (the daemon accepts slash commands in any session, so desktop gets
// the same fuzzy autocomplete). Arrow/Enter/Escape capture only happens while
// the palette is open — i.e. the composer text starts with "/" — so ordinary
// multi-line editing is never hijacked.
function filteredSlashCommands(filter) {
  const f = filter.toLowerCase();
  if (!f) return usage.get().slashCommands.slice(0, 50);
  const scored = [];
  for (const c of usage.get().slashCommands) {
    const name = c.name.slice(1).toLowerCase();
    if (name.startsWith(f)) { scored.push({ c, rank: 0, pos: 0 }); continue; }
    let i = 0, pos = -1;
    for (let j = 0; j < name.length && i < f.length; j++) {
      if (name[j] === f[i]) { if (pos < 0) pos = j; i++; }
    }
    if (i === f.length) scored.push({ c, rank: 1, pos });
  }
  scored.sort((a, b) => a.rank - b.rank || a.pos - b.pos || a.c.name.localeCompare(b.c.name));
  return scored.slice(0, 50).map((s) => s.c);
}

function renderSlashPalette(dom, paletteState, onPick) {
  const region = dom.palette;
  if (!region) return;
  if (!paletteState.open) {
    region.hidden = true;
    region.innerHTML = '';
    return;
  }
  const items = filteredSlashCommands(paletteState.filter);
  if (items.length === 0) {
    region.hidden = false;
    region.innerHTML = `<div class="slash-empty">No matches</div>`;
    return;
  }
  const high = Math.min(paletteState.highlight, items.length - 1);
  paletteState.highlight = high;
  region.hidden = false;
  region.innerHTML = `
    <ul class="slash-list" role="listbox" aria-label="Slash commands">
      ${items.map((c, i) => `
        <li role="option" class="slash-item${i === high ? ' slash-item-highlight' : ''}" data-cmd="${escapeHtml(c.name)}" aria-selected="${i === high ? 'true' : 'false'}">
          <span class="slash-name">${escapeHtml(c.name)}</span>
          ${c.description ? `<span class="slash-desc">${escapeHtml(c.description)}</span>` : ''}
        </li>
      `).join('')}
    </ul>
  `;
  for (const li of region.querySelectorAll('.slash-item')) {
    li.addEventListener('click', (e) => {
      e.preventDefault();
      onPick(li.dataset.cmd);
    });
  }
}

function evaluatePaletteState(dom, paletteState, onChange) {
  const text = dom.composer.innerText || '';
  const trimmed = text.trimStart();
  // Open only while the command token itself is being typed — once whitespace
  // follows it the user is writing arguments, and Enter must send rather than
  // re-insert the highlighted command over their text.
  const open = trimmed.startsWith('/') && !/\s/.test(trimmed);
  if (!open) {
    if (paletteState.open) {
      paletteState.open = false;
      paletteState.filter = '';
      paletteState.highlight = 0;
      onChange();
    }
    return;
  }
  const filter = trimmed.slice(1).split(/\s/)[0] ?? '';
  const wasOpen = paletteState.open;
  const prevFilter = paletteState.filter;
  paletteState.open = true;
  paletteState.filter = filter;
  if (!wasOpen || prevFilter !== filter) paletteState.highlight = 0;
  onChange();
}

function placeCursorAtEnd(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  if (!sel) return;
  sel.removeAllRanges();
  sel.addRange(range);
}

// ─────────────────────── Session header (D2/P2 sessions contract) ─────────
// Skill badge + name + live-pulse duration + Promote/⋯/rail-toggle actions.
// Hidden entirely on mobile via CSS (mirrors .sv-toolbar's existing pattern —
// mobile has its own #header chrome, see mobile-header.js), so this always
// computes but is only visible on desktop. The identity helpers
// (resolveSessionTitle, sessionRunMeta, computeGitInfo) live in
// ./session-actions.js, shared with the mobile header.

function headerMenuItemsHtml(sessionId) {
  const { diffable } = computeGitInfo(sessionId);
  // Archive is a top-level header button (see .sv-header-archive), not a menu
  // item — the ⋯ menu keeps only diff + the destructive delete.
  const items = [];
  items.push(`<button type="button" class="sv-header-menu-item" data-action="rename">Rename</button>`);
  if (diffable) items.push(`<button type="button" class="sv-header-menu-item" data-action="open-diff">Open diff</button>`);
  items.push(`<button type="button" class="sv-header-menu-item sv-header-menu-item-danger" data-action="delete">Delete</button>`);
  return items.join('');
}

function renderHeader(dom, slice, sessionId, meta) {
  if (!dom.header) return;
  const skill = deriveSkillLabel(slice?.transcript);
  dom.headerSkill.textContent = skill || 'session';
  dom.headerSkill.classList.toggle('free', !skill);
  dom.headerName.textContent = resolveSessionTitle(sessionId, meta);
  const { live, text } = sessionRunMeta(slice, sessionId);
  // The live dot pulses forever, and `text` is a running duration that changes
  // every second — so the dot is a persistent element whose visibility toggles,
  // never markup rebuilt alongside the ticking text. Rebuilding it restarted the
  // pulse on every header tick (1s while running, plus every store repaint).
  dom.headerLive.hidden = !live;
  if (dom.headerMetaText.textContent !== text) dom.headerMetaText.textContent = text;
  // Rebuilding per paint (every streamed token) drops a tap on an open menu item
  setHtmlIfChanged(dom.headerMenu, headerMenuItemsHtml(sessionId));
  if (dom.headerArchive) dom.headerArchive.hidden = computeGitInfo(sessionId).archived;
  if (dom.headerPromoteKbd) dom.headerPromoteKbd.textContent = formatCombo(keymap.bindingFor('session.promoteToJob'));
  if (dom.headerArchiveKbd) dom.headerArchiveKbd.textContent = formatCombo(keymap.bindingFor('session.archive'));
  if (meta.onMaximize) return;
  const collapsed = !!nav.get().contextCollapsed;
  dom.headerRailToggle.textContent = collapsed ? '«' : '»';
  dom.headerRailToggle.setAttribute('aria-label', collapsed ? 'Show right rail' : 'Hide right rail');
}

function closeHeaderMenu(dom) {
  dom.headerMenu.hidden = true;
  dom.headerMenuBtn.setAttribute('aria-expanded', 'false');
}

// Returns an unwire function — the document-level outside-click listener must
// be torn down on unmount, or every session-view mount/unmount cycle (tab
// switches) leaks one more of these onto the document.
function wireHeader(dom, sessionId, meta) {
  dom.headerPromote?.addEventListener('click', () => promoteSessionToJob(sessionId));
  // Archive stays on the (now-archived) session view — the button hides itself
  // on the next renderHeader once computeGitInfo reports archived. No nav here;
  // mobile's menu-archive is the one that returns to the list.
  dom.headerArchive?.addEventListener('click', () => archiveSession(sessionId));
  dom.headerName?.addEventListener('click', () => startTitleEdit(dom.headerName, sessionId));
  if (meta.onMaximize) {
    dom.headerRailToggle.innerHTML = MAXIMIZE_ICON;
    dom.headerRailToggle.title = 'Open full view';
    dom.headerRailToggle.setAttribute('aria-label', 'Open full view');
    dom.headerRailToggle.addEventListener('click', (e) => { e.stopPropagation(); meta.onMaximize(); });
  } else {
    dom.headerRailToggle.addEventListener('click', () => nav.toggleContextCollapsed());
  }
  dom.headerMenuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = dom.headerMenu.hidden;
    dom.headerMenu.hidden = !open;
    dom.headerMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  dom.headerMenu?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    closeHeaderMenu(dom);
    const action = btn.dataset.action;
    if (action === 'rename') startTitleEdit(dom.headerName, sessionId);
    else if (action === 'open-diff') openDiffForSession(sessionId);
    else if (action === 'delete') deleteSession(sessionId).then((ok) => { if (ok) nav.select('sessions', null); });
  });
  const onOutsideClick = (e) => {
    if (dom.headerMenu.hidden) return;
    if (e.target.closest('.sv-header-menu-wrap')) return;
    closeHeaderMenu(dom);
  };
  document.addEventListener('click', onOutsideClick);
  return () => document.removeEventListener('click', onOutsideClick);
}

// Reflect the slice's approvalMode into the <select> + chip data-mode attribute
// (which drives per-mode styling). No-ops if the user is mid-interaction on the
// select — we compare against .value to skip needless writes.
function renderModeChip(dom, slice) {
  if (!dom.modeChip || !dom.modeSelect) return;
  const mode = slice?.approvalMode ?? 'ask';
  if (dom.modeSelect.value !== mode) dom.modeSelect.value = mode;
  dom.modeChip.setAttribute('data-mode', mode);
}

// In-memory composer draft keyed by sessionId. Survives unmount/remount so
// backgrounding a tab (or switching to another tab in the same pane) doesn't
// wipe what the user was typing. Cleared on send. Not persisted to disk —
// drafts don't need to survive a page reload, just tab churn.
const composerDraft = new Map();

// Floating "jump to latest" pill — visible whenever the user has scrolled away
// from the bottom, with an unread count once new entries land behind them.
// Unread state is mount-scoped (dom.__unread / dom.__lastTotal), reset by
// renderTranscript when the user is pinned to the bottom.
function updateJumpPill(dom, sessionId) {
  if (!dom.jumpWrap) return;
  const intent = getIntent(sessionId);
  const show = !intent.stickyBottom;
  dom.jumpWrap.hidden = !show;
  if (!show) return;
  const unread = dom.__unread ?? 0;
  dom.jumpCount.textContent = unread > 0 ? `${unread} new` : 'Latest';
}

// This mount's own socket state — NOT the aggregate across all session
// sockets that conn.session carries. 'failed' still defers to the aggregate
// so the retry banner matches session-ws's backoff threshold.
function sessionConnState(sessionId) {
  if (sessionWsReadyState(sessionId) === WebSocket.OPEN) return 'connected';
  // An exited session whose socket is down has nothing to reconnect to until the user sends.
  if (sessions.getSlice(sessionId)?.runState === 'inactive') return 'idle';
  return conn.get().session === 'failed' ? 'failed' : 'reconnecting';
}

// Renders the current transcript into `dom.inner`, then appends inline
// approval cards for THIS session's pending approvals. AskUserQuestion rides
// the same rail. Subagent approvals (with an agentId) also surface here so the
// user can act on them without opening the agents sheet — the card carries a
// `via <agentType>` chip so it's visually distinct from the parent's own
// approvals. Scroll position is driven by `scrollIntent`: stickyBottom → snap
// to bottom, otherwise restore the saved offset.
function renderTranscript(dom, slice, sessionId) {
  if (!slice) {
    resetKeyedRows(dom.inner);
    dom.inner.innerHTML = '<div class="sv-empty">Loading session…</div>';
    return;
  }
  const ctx = { cwd: slice.cwd ?? null, worktreePath: slice.spawnCwd ?? null, sessionId };
  const t = dom.transcript;
  const wasNearBottom = (t.scrollHeight - t.scrollTop - t.clientHeight) < 40;

  // A textarea inside an approval/ask card can have focus while a WS tick
  // repaints the whole feed — capture which one and its caret so the rewrite
  // below doesn't kick the user out mid-sentence (the draft text itself is
  // persisted store-side; this restores focus/caret on top of it).
  const active = document.activeElement;
  let refocus = null;
  if (active instanceof HTMLTextAreaElement && dom.inner.contains(active)) {
    const card = active.closest('[data-approval-id]');
    if (card?.dataset.approvalId) {
      refocus = {
        id: card.dataset.approvalId,
        selector: active.classList.contains('ask-reply-field') ? '.ask-reply-field' : '.approval-reject-reason',
        start: active.selectionStart,
        end: active.selectionEnd,
      };
    }
  }

  const cards = approvals.get().pending.filter((a) => a.sessionId === sessionId);
  const subSlice = subagents.forSession(sessionId);
  // Hide the pending tool_use / pending ask transcript entries whose approval
  // is still open — the card below already shows the call, and doubling up
  // reads as a duplicate. Subagent approvals never appear as transcript entries
  // in the parent, so pendingIds only affects the parent's own approvals.
  const pendingIds = new Set(cards.map((a) => a.toolUseId).filter(Boolean));
  const visible = slice.transcript.filter((m) => {
    if (m.role === 'tool_use' && m.toolUseId && pendingIds.has(m.toolUseId)) return false;
    if (m.role === 'ask' && m.answer == null && m.toolUseId && pendingIds.has(m.toolUseId)) return false;
    return true;
  });

  if (visible.length === 0 && cards.length === 0) {
    resetKeyedRows(dom.inner);
    dom.inner.innerHTML = '<div class="sv-empty">No messages yet — say something.</div>';
    dom.__lastTotal = 0;
    dom.__unread = 0;
    updateJumpPill(dom, sessionId);
    return;
  }
  // Keyed rows, not one innerHTML assignment: a repaint re-parses only the rows
  // whose markup actually changed, so its cost tracks the delta rather than the
  // whole transcript. See utils/keyed-rows.js for why that matters.
  const rows = [];
  visible.forEach((m, i) => {
    // __key is stamped by the store on entry; the positional fallback only
    // covers an entry that reached the slice some other way.
    rows.push({ key: `m:${m.__key ?? `i${i}`}`, html: minimalMsgHtml(m, slice.expandedTools, ctx) });
  });
  for (const a of cards) {
    const agentType = a.agentId ? subSlice.byId.get(a.agentId)?.agentType ?? null : null;
    rows.push({ key: `a:${a.approvalId}`, html: inlineApprovalCardHtml(a, { agentType }) });
  }
  reconcileKeyedRows(dom.inner, rows);

  if (refocus) {
    const card = dom.inner.querySelector(`[data-approval-id="${CSS.escape(refocus.id)}"]`);
    const ta = card?.querySelector(refocus.selector);
    if (ta instanceof HTMLTextAreaElement) {
      ta.focus();
      try { ta.setSelectionRange(refocus.start, refocus.end); } catch { /* detached mid-frame */ }
    }
  }

  const intent = getIntent(sessionId);
  // Live-append case: user has been reading at the bottom and a new message
  // arrived. We keep them pinned even if they haven't scrolled yet. The
  // `wasNearBottom` check catches this before the DOM rewrite.
  if (wasNearBottom) intent.stickyBottom = true;

  // Unread accounting for the jump-to-latest pill: only counts up while the
  // user has scrolled away from the bottom.
  const total = visible.length + cards.length;
  const prevTotal = dom.__lastTotal ?? total;
  if (!intent.stickyBottom && total > prevTotal) dom.__unread = (dom.__unread ?? 0) + (total - prevTotal);
  if (intent.stickyBottom) dom.__unread = 0;
  dom.__lastTotal = total;
  updateJumpPill(dom, sessionId);

  // rAF so scrollHeight reflects layout of the newly-written HTML — otherwise
  // on first mount the transcript can still measure at 0 and scrollTop=0.
  requestAnimationFrame(() => {
    if (intent.stickyBottom) scrollTranscriptTo(t, t.scrollHeight);
    else scrollTranscriptTo(t, Math.min(intent.savedScrollTop, Math.max(0, t.scrollHeight - t.clientHeight)));
  });
}

// Delegated click handler on the transcript inner element. Covers four
// interactions: Reopen action (error tile with a dead subprocess), inline
// approval Approve/Reject buttons, tap-to-expand for tool_use tiles, and the
// AskUserQuestion inline card's option / reply / send handlers (bound via the
// shared bindAskCardHandlers).
function bindTranscriptHandlers(dom, sessionId) {
  const S = sessions.for(sessionId);
  bindAskCardHandlers(dom.inner, {
    submitAnswer: (approval, picks, replyText) => submitAskAnswer(approval, picks, replyText, sessionId),
  });
  bindApprovalCardHandlers(dom.inner);
  dom.inner.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    // Tap-to-toggle for tool_use-expandable tiles. Selection heuristic: if the
    // user is selecting text inside the tile, don't collapse — they're copying.
    const el = target.closest('.msg.tool_use-expandable');
    if (!el) return;
    if (target.closest('.approval-reject-form')) return;
    const sel = window.getSelection();
    if (sel && sel.toString().length > 0 && el.contains(sel.anchorNode)) return;
    const id = el.dataset.toolId;
    if (!id) return;
    const open = el.classList.toggle('tool_use-expanded');
    S.markToolExpanded(id, open);
    if (open) {
      requestAnimationFrame(() => {
        const rect = el.getBoundingClientRect();
        const tRect = dom.transcript.getBoundingClientRect();
        if (rect.bottom > tRect.bottom) el.scrollIntoView({ block: 'end', behavior: 'smooth' });
      });
    }
  });
}

// Send stays live mid-turn: claude folds a queued message into the running turn, it doesn't interrupt
function paintComposerButtons(dom, sessionId, thinking) {
  // textContent, not innerText: this runs per streamed token, and innerText forces a layout
  const hasContent = dom.composer.textContent.trim().length > 0 || hasReadyAttachments(sessionId);
  dom.send.classList.toggle('armed', hasContent);
  dom.send.hidden = thinking && !hasContent;
  dom.stop.hidden = !thinking;
}

// `paletteState` is non-null only for mobile mounts (see mountSessionView) —
// it carries the slash-command palette's open/filter/highlight state, scoped
// to this one mount since (unlike composerDraft/scrollIntent) it doesn't need
// to survive unmount/remount.
function wireComposer(dom, sessionId, paletteState) {
  const saved = composerDraft.get(sessionId);
  if (saved) dom.composer.textContent = saved;
  const armed = () => paintComposerButtons(dom, sessionId, !!sessions.getSlice(sessionId)?.thinking);
  // A refused message's text, back in the composer unless the user has started another
  const restoreText = (text) => {
    if (!text || dom.composer.textContent.trim()) return;
    dom.composer.innerText = text;
    composerDraft.set(sessionId, text);
    placeCursorAtEnd(dom.composer);
  };
  const attachments = wireAttachments(dom, sessionId, armed, restoreText);
  const repaintPalette = () => renderSlashPalette(dom, paletteState, insertSlashCommand);
  const insertSlashCommand = (cmd) => {
    dom.composer.textContent = `${cmd} `;
    paletteState.open = false;
    paletteState.filter = '';
    paletteState.highlight = 0;
    placeCursorAtEnd(dom.composer);
    dom.composer.focus();
    armed();
    repaintPalette();
  };
  dom.composer.addEventListener('input', () => {
    sendWake(sessionId);
    composerDraft.set(sessionId, dom.composer.innerText);
    armed();
    if (paletteState) evaluatePaletteState(dom, paletteState, repaintPalette);
  });
  armed();
  const clearComposer = () => {
    dom.composer.textContent = '';
    composerDraft.delete(sessionId);
    armed();
  };
  // `!cmd` runs in the session's cwd as the user, not the model — no allowlist, no
  // approval card. Output lands in a tile now and rides into the next message the user
  // sends (see src/session/shell-exec.ts), so running commands costs no turn.
  const runShell = (command) => {
    if (!command) return;
    const execId = `sh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    sessions.for(sessionId).appendTranscript({ role: 'shell', execId, text: command, running: true });
    if (!sendShellExec(sessionId, execId, command)) {
      reconnectAndRunShell(sessionId, execId, command);
      if (sessions.getSlice(sessionId)?.runState === 'inactive') {
        sessions.setRunState(sessionId, 'foreground');
      }
      renderConnBanner(dom.banner, sessionConnState(sessionId), forceReconnect);
    }
    clearComposer();
  };
  const send = () => {
    // innerText, not textContent: a typed newline is a <div>/<br>, which textContent drops
    const text = dom.composer.innerText.trim();
    // A photo still being downscaled would be dropped; Send isn't armed for it yet anyway.
    if (attachments.busy()) return;
    if (!text && !hasReadyAttachments(sessionId)) return;
    // Left in the composer, so it can be sent once the backend is back.
    if (sessionReadOnly(sessionId)) {
      showStatusToast(offlineMessage(getBackend(sessionBackendId(sessionId) ?? activeBackend()?.id)));
      return;
    }
    // Only special while the preference is on — otherwise a message that happens to open
    // with "!" is a message, not a swallowed command. The daemon refuses either way.
    if (text.startsWith('!') && !daemonPrefs.get().loaded) {
      void daemonPrefs.ensureLoaded();
      const { err } = daemonPrefs.get();
      showStatusToast(err
        ? `Not sent: couldn't check whether this daemon allows ! commands (${err})`
        : 'Not sent: still checking whether this daemon allows ! commands — try again in a moment');
      return;
    }
    if (text.startsWith('!') && daemonPrefs.get().shellCommands) { runShell(text.slice(1).trim()); return; }
    const attached = attachments.take();
    const wire = attached.map(wireAttachment);
    const clientId = crypto.randomUUID();
    rememberSent(sessionId, clientId, text, attached);
    // Happy path: the socket is open, send immediately. If it isn't, the session
    // was interrupted or its subprocess exited — typing a message is an explicit
    // intent to resume, so reconnect (which respawns the subprocess daemon-side)
    // and queue the message to flush on open, rather than leaving the composer
    // wedged behind a dead socket until the user reloads the session.
    if (!sendUserMessage(sessionId, text, wire, clientId)) {
      reconnectAndSend(sessionId, text, wire, clientId);
      // runState went 'inactive' on the interrupt/exit; the view is still
      // mounted, so restore it now that we're bringing the session back — this
      // clears the 'idle' conn state so the banner/button reflect reconnecting.
      if (sessions.getSlice(sessionId)?.runState === 'inactive') {
        sessions.setRunState(sessionId, 'foreground');
      }
      renderConnBanner(dom.banner, sessionConnState(sessionId), forceReconnect);
    }
    // Marked __pending so future stages can render it dimmed until
    // server-echoed.
    engagement.markSession(sessionId);
    sessions.for(sessionId).appendTranscript({
      role: 'user',
      text,
      // Thumbnails and names only — the full bytes have no business living in the store.
      ...(attached.length ? { attachments: attached.map(({ kind, name, preview }) => ({ kind, name, preview })) } : {}),
      clientId,
      __pending: true,
    });
    clearComposer();
  };
  dom.send.addEventListener('click', send);
  dom.stop.addEventListener('click', () => {
    sessions.for(sessionId).expectInterrupt();
    sendInterrupt(sessionId);
  });
  dom.composer.addEventListener('keydown', (e) => {
    if (paletteState?.open) {
      const items = filteredSlashCommands(paletteState.filter);
      if (e.key === 'ArrowDown' && items.length > 0) {
        e.preventDefault();
        paletteState.highlight = (paletteState.highlight + 1) % items.length;
        repaintPalette();
        return;
      }
      if (e.key === 'ArrowUp' && items.length > 0) {
        e.preventDefault();
        paletteState.highlight = (paletteState.highlight - 1 + items.length) % items.length;
        repaintPalette();
        return;
      }
      if (e.key === 'Enter' && items.length > 0 && !window.matchMedia('(hover: none)').matches) {
        e.preventDefault();
        insertSlashCommand(items[paletteState.highlight].name);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        paletteState.open = false;
        repaintPalette();
        return;
      }
    }
    // Touch devices: Enter always inserts a newline — users send via the
    // on-screen button, so an on-screen keyboard's Return key shouldn't fire
    // off a half-typed message. Matches the legacy mobile composer.
    if (window.matchMedia('(hover: none)').matches) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });

  if (!paletteState) return attachments.unwire;
  // Outside-tap closes the palette. Scoped + torn down per mount (unlike the
  // legacy singleton's document-level listener installed once for the app's
  // whole lifetime) since a fresh one gets wired on every mount.
  const onOutsideClick = (e) => {
    if (!paletteState.open) return;
    const target = e.target;
    if (!(target instanceof Node)) return;
    if (dom.palette.contains(target)) return;
    if (dom.composer.contains(target)) return;
    paletteState.open = false;
    repaintPalette();
  };
  document.addEventListener('pointerdown', onOutsideClick, true);
  return () => {
    document.removeEventListener('pointerdown', onOutsideClick, true);
    attachments.unwire();
  };
}

// The cockpit mounts several session views at once; a document-level ⌘⇧E must hit one of them.
export function headerHotkeyInScope(mount, scoped) {
  return !scoped || mount.contains(document.activeElement);
}

// Public API: mount a session view for `sessionId` into `mount`. Returns an
// object with an `unmount()` that unsubscribes and downgrades the session's
// runState to background (unless another view still shows it, in which case it
// stays foreground).
export function mountSessionView(mount, sessionId, meta = {}) {
  if (!sessionId) {
    mount.innerHTML = `<div class="sv-empty">${escapeHtml('Missing session id.')}</div>`;
    return { unmount() {} };
  }
  sessions.ensureSlice(sessionId, meta);
  sessions.mountView(sessionId);
  // Spawn hints (cwd, spawnMode, baseBranch, model) are only meaningful on the FIRST
  // WS attach — the daemon ignores them once the session is running. For
  // brand-new sessions opened via the sidebar's "New session" button, the tab
  // payload carries these so the WS URL query string can carry them to the
  // daemon on first connect.
  const spawn = (meta.cwd || meta.spawnMode || meta.baseBranch || meta.model || meta.approvalMode)
    ? { cwd: meta.cwd, spawnMode: meta.spawnMode, baseBranch: meta.baseBranch, model: meta.model, runtime: meta.runtime, approvalMode: meta.approvalMode }
    : null;
  // NB: do NOT arm pendingDefaultPush here off `spawn`. Both mount paths supply
  // meta.cwd for EXISTING sessions too (resolveSessionContext / mobile mount), so
  // keying off spawn-hint presence re-armed the flag on every re-entry and let the
  // next WS reconnect clobber the session's persisted mode with the client default.
  // openSession() is the single arming authority — it knows isNew and sets the flag
  // before this mount runs.
  openSessionWs(sessionId, spawn);

  const dom = buildSkeleton(mount);
  // A cockpit session row already names the session and carries its ⋯ menu, so this
  // mount keeps only the controls that belong to the transcript: mode row plus expand.
  if (meta.cockpit) {
    mount.classList.add('sv-cockpit');
    const expand = document.createElement('button');
    expand.type = 'button';
    expand.className = 'sv-expand';
    expand.innerHTML = MAXIMIZE_ICON;
    expand.title = 'Open full view';
    expand.setAttribute('aria-label', 'Open full view');
    expand.addEventListener('click', (e) => { e.stopPropagation(); meta.onMaximize?.(); });
    dom.toolbar.append(expand);
  }
  // A session whose surrounding card already names it, and that takes neither a runtime switch
  // nor a permission mode (an action-bound conversation), keeps just its transcript and composer.
  if (meta.bare) mount.classList.add('sv-bare');
  // When the composer-wrap grows (multi-line message, slash palette popping
  // open, meter breakdown expanding), nudge the transcript's scrollTop by the
  // same delta so already-visible content doesn't jump as the transcript's
  // flex-basis shrinks to make room. Ported from the legacy mobile composer;
  // applies on both layouts since desktop's composer can grow too.
  let resizeObserver = null;
  if (dom.composerWrap && dom.transcript && typeof ResizeObserver === 'function') {
    let lastH = dom.composerWrap.getBoundingClientRect().height;
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const newH = entry.contentRect.height;
        const delta = newH - lastH;
        lastH = newH;
        if (delta <= 0) continue;
        // A body the cockpit builds off-DOM measures its composer at 0, so insertion reads
        // as growth; a raw scrollTop write there looked like the user scrolling up.
        const t = dom.transcript;
        scrollTranscriptTo(t, getIntent(sessionId).stickyBottom ? t.scrollHeight : t.scrollTop + delta);
      }
    });
    resizeObserver.observe(dom.composerWrap);
  }
  // Slash palette runs on BOTH layouts — desktop types slash commands into
  // the same composer, and the keydown capture is already gated on the
  // palette being open (text starts with '/'), so it can't hijack cursor
  // movement in ordinary multi-line messages.
  const paletteState = { open: false, filter: '', highlight: 0 };
  const unwireComposer = wireComposer(dom, sessionId, paletteState);
  bindTranscriptHandlers(dom, sessionId);
  const unwireHeader = wireHeader(dom, sessionId, meta);
  const runtimeControl = mount.querySelector('.sv-runtime');
  const runtimeSelect = runtimeControl.querySelector('select');
  const statusEl = runtimeControl.querySelector('[role="status"]');
  // The mode row is tight: the status ellipsizes, so the full text rides along as a tooltip.
  const setRuntimeStatus = (text) => { statusEl.textContent = text; statusEl.title = text; };
  let runtimeVersion;
  let selectedRuntime;
  let switchingRuntime = false;
  const paintRuntime = () => {
    const metadata = sessions.get().projects.flatMap((p) => p.sessions).find((s) => s.id === sessionId);
    runtimeControl.hidden = !metadata?.runtime || (!metadata.canSwitchRuntime && metadata.runtimeAvailable);
    if (!metadata?.runtime || switchingRuntime || runtimeVersion === metadata.runtimeVersion) return;
    runtimeVersion = metadata.runtimeVersion;
    selectedRuntime = metadata.runtime;
    runtimeSelect.disabled = true;
    void loadRuntimeOptions(runtimeSelect, selectedRuntime).catch((e) => { setRuntimeStatus(e.message); });
  };
  runtimeSelect.addEventListener('change', async () => {
    const target = runtimeSelect.value;
    if (sessions.getSlice(sessionId)?.thinking && !window.confirm('Stop and switch runtime? The current response may end early.')) {
      runtimeSelect.value = selectedRuntime;
      return;
    }
    switchingRuntime = true;
    runtimeSelect.disabled = true;
    setRuntimeStatus('Switching runtime…');
    try {
      const result = await sessionsApi.switchRuntime(sessionId, target, runtimeVersion);
      runtimeVersion = result.version;
      selectedRuntime = result.runtime;
      setRuntimeStatus('');
    } catch (error) {
      runtimeSelect.value = selectedRuntime;
      setRuntimeStatus(error.message);
    } finally {
      switchingRuntime = false;
      runtimeSelect.disabled = false;
    }
  });
  const unsubRuntime = sessions.subscribe(paintRuntime);
  paintRuntime();
  dom.modeSelect?.addEventListener('change', () => {
    const mode = dom.modeSelect.value;
    if (!APPROVAL_MODES.includes(mode)) return;
    // An explicit pick is authoritative: cancel any pending auto-default-push so
    // it can't clobber this choice (dispatch.js:approval_mode), and update the
    // slice optimistically so paint() doesn't snap the <select> back to the
    // stale value before the daemon echo lands. The echo reconciles either way.
    sessions.for(sessionId).setPendingDefaultPush(false);
    sessions.for(sessionId).setApprovalMode(mode);
    sendApprovalModeSet(sessionId, mode);
  });
  // ⌘⇧P (mockup's header shortcut) — scoped to this mount rather than the
  // global shell keymap (shell/keyboard.js is out of this surface's ownership,
  // and a document listener per mount is the same self-contained pattern the
  // mode-popover/palette overlays already use). Archive is ⌘⇧E, not the more
  // obvious ⌘⇧A, because Chrome reserves ⌘⇧A for "Search tabs" at the
  // accelerator level — it never reaches the page for us to preventDefault.
  const onHeaderKeydown = (e) => {
    if (!headerHotkeyInScope(mount, !!meta.scopedHotkeys) || isHeld()) return;
    if (keymap.matches(e, 'session.promoteToJob')) {
      e.preventDefault();
      promoteSessionToJob(sessionId);
    } else if (keymap.matches(e, 'session.archive')) {
      // Skip when already archived — archiveSession would 404 the second time
      // and the visible button is hidden in that state anyway.
      if (computeGitInfo(sessionId).archived) return;
      e.preventDefault();
      // Keyboard shortcut is an explicit, deliberate action — skip the
      // worktree confirm the header button still gets.
      archiveSession(sessionId, async () => true);
    }
  };
  document.addEventListener('keydown', onHeaderKeydown);

  // Scroll listener drives sticky-bottom intent. Manual scroll away from the
  // bottom flips into "restore-offset" mode; scrolling back within 40px
  // returns to "pin-to-bottom" mode. Our own writes are recognised by value
  // (see scroll-intent.js) rather than ignored for a time window.
  const scroller = createScrollIntent(sessionId);
  dom.transcript.__ovScroll = scroller;
  const onScroll = () => {
    const t = dom.transcript;
    if (!scroller.handleScroll(t)) return;
    if (scroller.intent.stickyBottom) dom.__unread = 0;
    updateJumpPill(dom, sessionId);
  };
  dom.transcript.addEventListener('scroll', onScroll, { passive: true });
  dom.jumpBtn?.addEventListener('click', () => {
    const intent = getIntent(sessionId);
    intent.stickyBottom = true;
    dom.__unread = 0;
    scrollTranscriptTo(dom.transcript, dom.transcript.scrollHeight);
    updateJumpPill(dom, sessionId);
  });

  // Composite re-render: transcript + thinking + todo pill are all driven by
  // the session's slice (thinking* fields live there now, per-session). The
  // conn banner + send muting follow this mount's own socket state (see
  // sessionConnState); approvals subscription repaints the inline approval
  // cards.
  let metaTicker = null;
  const stopMetaTicker = () => {
    if (metaTicker) { clearInterval(metaTicker); metaTicker = null; }
  };
  let headerTicker = null;
  const stopHeaderTicker = () => {
    if (headerTicker) { clearInterval(headerTicker); headerTicker = null; }
  };
  // Ticks the meter strip once a minute so its 5H/7D "resets in…" labels stay
  // current between statusline/account-usage pushes (which fire on activity,
  // not the clock). Runs on desktop too (cheap, CSS-hidden there) rather than
  // branching on layout, matching this file's "always compute, CSS hides"
  // convention for the other mobile-only regions.
  const meterTicker = setInterval(() => renderMeterStrip(dom, sessionId), 60_000);
  // Per-mount connection chrome: quiet reconnecting/failed banner plus a
  // muted send button while THIS session's socket is down — an armed accent
  // send whose tap silently no-ops would misrepresent the state.
  const paintConn = () => {
    const st = sessionConnState(sessionId);
    renderConnBanner(dom.banner, st, forceReconnect);
    // Mute the send button only during genuine connectivity trouble. An 'idle'
    // session (interrupted / exited) is resumable — its next send reconnects and
    // delivers the message — so keep its send button live and inviting.
    dom.send.classList.toggle('sv-send-disconnected', st === 'reconnecting' || st === 'failed');
  };
  const paint = () => {
    const slice = sessions.getSlice(sessionId);
    renderModeChip(dom, slice);
    renderHeader(dom, slice, sessionId, meta);
    renderTranscript(dom, slice, sessionId);
    renderThinkingStrip(dom.thinking, slice);
    renderTodoPill(dom.todos, slice, sessionId);
    renderMeterStrip(dom, sessionId);
    paintConn();
    // Mobile-only sheets (todos-sheet.js) no-op when not open; cheap to call
    // unconditionally so a background WS event doesn't leave an OPEN sheet
    // showing stale data (see D7 write-up — this was silently dropped when
    // the mobile shell switched to mounting this module).
    refreshTodosSheet();
    const running = Boolean(slice?.thinking);
    if (running && !headerTicker) {
      headerTicker = setInterval(() => renderHeader(dom, sessions.getSlice(sessionId), sessionId, meta), 1000);
    } else if (!running && headerTicker) {
      stopHeaderTicker();
    }
    paintComposerButtons(dom, sessionId, !!slice?.thinking);
    // The strip's elapsed-time meta needs to tick between slice updates. Run a
    // 200ms interval only while this session is thinking; it repaints just the
    // strip so surrounding DOM (transcript, composer selection) isn't touched.
    if (slice?.thinking && !metaTicker) {
      metaTicker = setInterval(() => {
        const s = sessions.getSlice(sessionId);
        if (!s?.thinking) { stopMetaTicker(); return; }
        renderThinkingStrip(dom.thinking, s);
      }, 200);
    } else if (!slice?.thinking && metaTicker) {
      stopMetaTicker();
    }
  };
  // Coalesce repaints to one per animation frame. The store fans out
  // synchronously with no batching (state/create-store.js), so the full-history
  // replay a fresh session WS streams on reload — one frame per parent event,
  // times each subagent entry — would otherwise drive a full transcript
  // innerHTML rebuild (renderTranscript re-parses markdown for every prior
  // message) per event: O(N²) work that freezes the main thread for seconds
  // once a handful of subagents are in the feed. Deferring makes each onmessage
  // cheap, so the frame queue drains and rAF collapses the burst into a single
  // paint against the latest slice.
  let paintRaf = 0;
  let agentsRaf = 0;
  const schedulePaint = () => {
    if (paintRaf) return;
    paintRaf = requestAnimationFrame(() => { paintRaf = 0; paint(); });
  };
  const unsubSlice = sessions.subscribeSlice(sessionId, schedulePaint);
  const unsubApprovals = approvals.subscribe(schedulePaint);
  // Scope subagent + sessions subscribers to the agents strip so a subagent
  // tick doesn't force the whole transcript rewrite that paint() does — the
  // renderer only touches its own region.
  const paintAgents = () => {
    renderAgentsStrip(dom, sessionId);
    // Mobile-only sheet; no-ops when not open (see refreshTodosSheet's call
    // in paint() above for the same reasoning).
    refreshAgentsSheet();
  };
  const scheduleAgents = () => {
    if (agentsRaf) return;
    agentsRaf = requestAnimationFrame(() => { agentsRaf = 0; paintAgents(); });
  };
  const unsubSubagents = subagents.subscribe(scheduleAgents);
  const unsubSessions = sessions.subscribe(scheduleAgents);
  // A rename made elsewhere reaches this session only through the projects list
  const unsubSessionsHeader = sessions.subscribe(() => renderHeader(dom, sessions.getSlice(sessionId), sessionId, meta));
  // Cheap: only the conn banner + send-muting react to conn changes.
  const unsubConn = conn.subscribe(paintConn);
  // Header's rail-toggle glyph and menu (diffable/archived) depend on nav —
  // repaint just the header rather than the whole paint() pipeline.
  const unsubNavHeader = nav.subscribe(() => renderHeader(dom, sessions.getSlice(sessionId), sessionId, meta));
  const unsubUsage = usage.subscribe(() => {
    renderMeterStrip(dom, sessionId);
  });
  // Its own subscriber rather than a line in paint(): the only settings change this view
  // cares about is one attribute, and paint() rewrites the whole transcript.
  const paintPlaceholder = () => {
    dom.composer.dataset.placeholder = daemonPrefs.get().shellCommands
      ? 'Type a message, or ! to run a command…'
      : 'Type a message…';
  };
  const unsubSettings = daemonPrefs.subscribe(paintPlaceholder);
  paintPlaceholder();
  paint();
  paintAgents();

  const seen = createSeenReporter({
    sessionId,
    isVisible: () => document.visibilityState === 'visible',
    activityFor: (id) => sessionActivity.get().get(id),
    postSeen: async (id) => {
      const r = await apiFetch(`/api/sessions/${encodeURIComponent(id)}/seen`, { method: 'POST' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()).seenAt;
    },
    applySeen: (id, seenAt) => sessionActivity.apply({ sessionId: id, seenAt }),
  });
  const onVisibility = () => seen.onVisible();
  document.addEventListener('visibilitychange', onVisibility);
  const unsubActivity = sessionActivity.subscribe(seen.onActivity);
  seen.onVisible();

  return {
    unmount() {
      unsubRuntime();
      document.removeEventListener('visibilitychange', onVisibility);
      unsubActivity();
      unsubSlice();
      unsubApprovals();
      unsubSubagents();
      unsubSessions();
      unsubSessionsHeader();
      unsubConn();
      unsubNavHeader();
      unsubUsage();
      unsubSettings();
      unwireHeader();
      document.removeEventListener('keydown', onHeaderKeydown);
      unwireComposer();
      resizeObserver?.disconnect();
      if (paintRaf) cancelAnimationFrame(paintRaf);
      if (agentsRaf) cancelAnimationFrame(agentsRaf);
      stopMetaTicker();
      stopHeaderTicker();
      clearInterval(meterTicker);
      sessions.unmountView(sessionId);
      closeSessionWs(sessionId);
      mount.textContent = '';
      mount.classList.remove('sv-host', 'sv-bare');
    },
  };
}

