import { escapeHtml } from '../../util.js';
import { daemonPrefs } from '../../state/daemon-prefs.js';
import { actionsApi } from '../../net/actions.js';
import { improverAgreementRows } from '../../vm/settings.js';
import { detailShell, block, DAEMON_NOTE_HTML, paintDaemonGate } from './detail-shell.js';

export function renderImprover(mount) {
  const body = detailShell(
    mount,
    'Improver',
    'Every revision meta.improve-actions proposes is replayed against the runs it cites and graded blind before it reaches you.',
  );
  const toggle = block(body, 'Auto-apply', `
    <div class="settings-segmented" data-role="auto-apply">
      <button type="button" data-value="off">Off</button>
      <button type="button" data-value="on">On</button>
    </div>
    <p class="settings-note">On: a passing eval installs the revision without asking, and a failing one is dropped. Either way it shows in the skill's History, where an auto-applied revision can be undone. The orchestrators and the improver itself always wait for you.</p>
    ${DAEMON_NOTE_HTML}
  `);
  const tally = block(body, 'Shadow agreement', '<div class="settings-loading">Loading…</div>');

  function paint() {
    const p = daemonPrefs.get();
    const buttons = toggle.querySelectorAll('button[data-value]');
    paintDaemonGate(toggle, p, buttons);
    for (const btn of buttons) {
      btn.classList.toggle('active', btn.dataset.value === (p.improverAutoApply ? 'on' : 'off'));
    }
  }

  toggle.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-value]');
    if (btn) daemonPrefs.set('improverAutoApply', btn.dataset.value === 'on');
  });

  actionsApi.evalAgreement().then((a) => {
    const rows = improverAgreementRows(a)
      .map(([label, value]) => `<div class="settings-kv"><span class="settings-kv-label">${escapeHtml(label)}</span><span class="settings-kv-value">${escapeHtml(value)}</span></div>`)
      .join('');
    tally.innerHTML = `<h3 class="o-microhead">Shadow agreement</h3>${rows}
      <p class="settings-note">How often the eval's verdict matched yours on the same proposal. A pass you rejected is what auto-apply would have shipped.</p>`;
  }).catch((err) => {
    tally.innerHTML = `<h3 class="o-microhead">Shadow agreement</h3><p class="settings-note">${escapeHtml(err.message)}</p>`;
  });

  void daemonPrefs.ensureLoaded();
  paint();
  return daemonPrefs.subscribe(paint);
}
