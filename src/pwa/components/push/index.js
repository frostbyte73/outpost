// Push-notification UI (on/off toggle, one row per backend with its own Test, iOS/standalone
// detection), painted from pushSync's snapshot.
//
// mountPushSection(mount) builds a standalone copy of the push UI with no static markup
// dependency — used by the Settings surface on both layouts.

import { escapeHtml } from '../../util.js';
import { pushSync, enablePush, disablePush, testBackend } from './sync.js';
import { pushRows, keyMismatchHint } from '../../vm/push.js';

export { initPushSync } from './sync.js';

function isiOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
}

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches
    || (navigator.standalone === true); // iOS Safari legacy
}

const TEST_TEXT = { sending: () => 'Sending…', sent: () => 'Test push sent', error: (t) => `Test failed: ${t.error}` };

function rowHtml(row) {
  const note = row.detail ?? (row.test ? TEST_TEXT[row.test.state](row.test) : '');
  return `
    <div class="settings-project-row settings-backend-row push-backend-row" data-id="${escapeHtml(row.id)}">
      <div class="settings-backend-main">
        <div class="settings-backend-name">${escapeHtml(row.name)}</div>
        ${note ? `<div class="settings-backend-origin">${escapeHtml(note)}</div>` : ''}
      </div>
      <div class="settings-backend-state">
        ${row.serving ? '<span class="o-pill">This daemon</span>' : ''}
        <span class="o-pill ${escapeHtml(row.tone)}">${escapeHtml(row.label)}</span>
        ${row.lastSeenLabel ? `<span class="settings-backend-seen">${escapeHtml(row.lastSeenLabel)}</span>` : ''}
      </div>
      <div class="settings-backend-actions">
        <button type="button" class="o-btn o-btn--ghost sm push-backend-test" data-act="test" ${row.canTest ? '' : 'disabled'}>Test</button>
      </div>
    </div>`;
}

function hintHtml(hint) {
  if (!hint) return '';
  const serving = escapeHtml(hint.servingName);
  return `
    <div class="settings-backend-hint">
      <p class="settings-note">${escapeHtml(hint.names.join(', '))} ${hint.names.length > 1 ? 'sign' : 'signs'} pushes with a different key from ${serving}. This device can only receive pushes signed with one key, so pushes from ${hint.names.length > 1 ? 'them' : 'it'} won’t arrive until every daemon shares one.</p>
      <p class="settings-note">If ${serving} already has these two lines in its <code>~/.outpost/.env</code>, copy them. Otherwise generate a pair once with:</p>
      <pre><code>${escapeHtml(hint.generate)}</code></pre>
      <p class="settings-note">Put the same two lines in every daemon’s <code>~/.outpost/.env</code>:</p>
      <pre><code>${escapeHtml(hint.envLines)}</code></pre>
      <p class="settings-note">Then restart each daemon:</p>
      <pre><code>${escapeHtml(hint.restart)}</code></pre>
      <p class="settings-note">This device re-subscribes on its own once ${serving}’s key changes.</p>
    </div>`;
}

export function mountPushSection(mount) {
  mount.innerHTML = `
    <div class="push-section">
      <div class="push-ios-banner" hidden>
        On iOS, push notifications require installing this app to your Home Screen first.
        Tap the Share button in Safari, then "Add to Home Screen", then reopen Outpost from the icon.
      </div>
      <button class="push-toggle" type="button" aria-pressed="false">
        <span class="push-toggle-label">Enable push notifications</span>
        <span class="push-toggle-state">Off</span>
      </button>
      <div class="push-status" aria-live="polite"></div>
      <div class="settings-projects push-backends" data-role="push-rows"></div>
      <div data-role="push-hint"></div>
    </div>
  `;
  const banner = mount.querySelector('.push-ios-banner');
  const toggle = mount.querySelector('.push-toggle');
  const toggleState = mount.querySelector('.push-toggle-state');
  const status = mount.querySelector('.push-status');
  const rowsEl = mount.querySelector('[data-role="push-rows"]');
  const hintEl = mount.querySelector('[data-role="push-hint"]');
  let lastRows = null;
  let lastHint = null;

  const paint = (snap) => {
    const noNotifications = typeof Notification === 'undefined';
    const needIos = isiOS() && !isStandalone() && (noNotifications || Notification.permission !== 'granted');
    banner.hidden = !needIos;
    toggle.setAttribute('aria-pressed', snap.subscribed ? 'true' : 'false');
    toggleState.textContent = snap.subscribed ? 'On' : 'Off';
    toggle.disabled = needIos || noNotifications || !snap.supported || snap.busy;
    status.textContent = snap.status;
    const rows = pushRows(snap);
    const servingName = snap.backends.find((b) => b.serving)?.name ?? 'this daemon';
    // Every usage broadcast repaints; rebuilding unchanged rows would drop focus and swallow clicks.
    const rowsHtml = rows.map(rowHtml).join('');
    if (rowsHtml !== lastRows) rowsEl.innerHTML = lastRows = rowsHtml;
    const hint = hintHtml(keyMismatchHint(rows, servingName));
    if (hint !== lastHint) hintEl.innerHTML = lastHint = hint;
  };

  toggle.addEventListener('click', () => (pushSync.get().subscribed ? disablePush() : enablePush()));
  rowsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act="test"]');
    if (btn) void testBackend(btn.closest('[data-id]').dataset.id);
  });
  const unsub = pushSync.subscribe(paint);
  paint(pushSync.get());
  return unsub;
}
