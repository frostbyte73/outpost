import { escapeHtml } from '../../util.js';
import { daemonPrefs } from '../../state/daemon-prefs.js';
import { workspace } from '../../state/workspace.js';
import { PRESETS, effective } from '../../vm/preapprovals.js';
import { detailShell, block, DAEMON_NOTE_HTML, paintDaemonGate } from './detail-shell.js';
import {
  WRITES, clearPreapprovalsScope, currentPresets, readPreapprovalsControl, renderPreapprovalsControl, wirePreapprovalsControl,
} from '../work/preapprovals-control.js';

const SCOPE = 'settings-preapprovals';
const PRESET_NAMES = { gated: 'Gated', routine: 'Routine', personal: 'Personal' };
const STATUS_TEXT = {
  idle: '',
  saving: '',
  saved: 'Saved — running jobs pick this up now',
  failed: 'Couldn’t save — the daemon didn’t accept it. Your changes are still here.',
};

const sameValue = (a, b) => JSON.stringify(effective(a)) === JSON.stringify(effective(b));

export function renderPreapprovalDefaults(mount) {
  const body = detailShell(
    mount,
    'Pre-approvals',
    'Writes every job may run without asking you first. A job, schedule or step that sets its own value overrides these, and changes reach jobs already running.',
  );
  const defaultsSection = block(body, 'Defaults', `<div data-role="form"></div>${DAEMON_NOTE_HTML}`);
  const paintPlans = plansBlock(block(body, 'Plans', ''));
  const paints = [
    paintPlans,
    editor(defaultsSection, {
      scope: `${SCOPE}\ndefaults`,
      current: () => daemonPrefs.get().preapprovalDefaults,
      save: (prefs, v) => prefs.set('preapprovalDefaults', v),
    }),
    ...Object.entries(PRESET_NAMES).map(([id, label]) => editor(
      block(body, `${label} preset`, '<div data-role="form"></div>'),
      {
        scope: `${SCOPE}\n${id}`,
        presetPicker: false,
        savedText: 'Saved — the preset applies wherever you pick it next',
        current: () => currentPresets()[id],
        save: (prefs, v) => prefs.set('preapprovalPresets', { ...prefs.get().preapprovalPresets, [id]: v }),
        reset: (prefs) => {
          const { [id]: _, ...rest } = prefs.get().preapprovalPresets;
          return prefs.set('preapprovalPresets', rest);
        },
        isBuiltIn: () => sameValue(currentPresets()[id], PRESETS[id]),
      },
    )),
  ];
  block(body, 'What each one covers', `
    <dl class="settings-preapprovals-legend">
      ${[...WRITES, ...PLAN_RULES].map(([, label, hint]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(hint)}</dd>`).join('')}
    </dl>
    <p class="settings-note">Picking a preset copies its values; editing a preset later doesn’t change defaults, jobs or schedules that already copied it.</p>
    <p class="settings-note">Anything outside these shapes — another branch, a compound command, a risky flag — still comes to you as a card.</p>
  `);

  const paintAll = () => {
    for (const paint of paints) paint();
    paintDaemonGate(defaultsSection, daemonPrefs.get(), []);
  };
  void daemonPrefs.ensureLoaded();
  paintAll();
  return daemonPrefs.subscribe(paintAll);
}

// One Save-able pre-approvals form; returns its repaint.
function editor(section, { scope, current, save, reset, isBuiltIn, presetPicker = true, savedText = STATUS_TEXT.saved }) {
  const form = section.querySelector('[data-role="form"]');
  let status = 'idle';
  let paintedFor = workspace.get().activeId;
  const fieldset = () => form.querySelector('fieldset.o-preapprovals');

  function sync() {
    const saveBtn = form.querySelector('[data-role="save"]');
    const resetBtn = form.querySelector('[data-role="reset"]');
    const statusEl = form.querySelector('[data-role="status"]');
    const { loaded } = daemonPrefs.get();
    const dirty = !sameValue(readPreapprovalsControl(fieldset()), current());
    saveBtn.disabled = !loaded || status === 'saving' || !dirty;
    saveBtn.textContent = status === 'saving' ? 'Saving…' : 'Save';
    if (resetBtn) resetBtn.disabled = !loaded || status === 'saving';
    statusEl.dataset.state = status;
    statusEl.textContent = status === 'saved' ? savedText : STATUS_TEXT[status];
  }

  async function run(action) {
    const backendId = workspace.get().activeId;
    status = 'saving';
    sync();
    const ok = await action(daemonPrefs.forBackend(backendId));
    if (ok) clearPreapprovalsScope(scope, backendId);
    if (workspace.get().activeId === backendId) status = ok ? 'saved' : 'failed';
    paint();
  }

  function paint() {
    const backendId = workspace.get().activeId;
    if (backendId !== paintedFor) {
      paintedFor = backendId;
      status = 'idle';
    }
    form.innerHTML = `
      ${renderPreapprovalsControl(current(), { name: 'form', presetPicker })}
      <div class="settings-save-row">
        <button type="button" class="o-btn o-btn--primary" data-role="save">Save</button>
        ${reset && !isBuiltIn() ? '<button type="button" class="o-btn" data-role="reset">Reset to built-in</button>' : ''}
        <span class="settings-save-status" data-role="status" role="status"></span>
      </div>`;
    wirePreapprovalsControl(form, scope);
    form.querySelector('[data-role="save"]').addEventListener('click', () => run((prefs) => save(prefs, readPreapprovalsControl(fieldset()))));
    form.querySelector('[data-role="reset"]')?.addEventListener('click', () => run(reset));
    sync();
  }

  form.addEventListener('change', () => {
    if (status !== 'saving') status = 'idle';
    sync();
  });

  return paint;
}

const PLAN_RULES = [
  ['singlePr', 'One-PR plans', 'A job’s first plan, when it is a single PR or PR-review step. The step still asks before every write not pre-approved above'],
  ['prSplit', 'PR splits', 'A replan that only cuts a PR step that is too big, or whose review stopped converging, into smaller PR steps, leaving every other step as it was'],
];

// Plan approvals the daemon may give itself; saved on each change, like the other toggles.
function plansBlock(section) {
  section.insertAdjacentHTML('beforeend', `
    <fieldset class="o-preapprovals">
      <div class="o-preapprovals-row"><span class="k">Don’t ask before</span>
        <div class="o-preapprovals-writes">
          ${PLAN_RULES.map(([k, label, hint]) => `<label title="${escapeHtml(hint)}"><input type="checkbox" data-plan="${k}"> ${escapeHtml(label)}</label>`).join('')}
        </div>
      </div>
    </fieldset>
    <p class="settings-note">A job set to “Pre-approved — run it” skips every plan click anyway.</p>
    ${DAEMON_NOTE_HTML}`);
  const boxes = [...section.querySelectorAll('input[data-plan]')];
  section.addEventListener('change', (e) => {
    if (!e.target.matches('input[data-plan]')) return;
    void daemonPrefs.set('planAutoApprove', Object.fromEntries(boxes.map((b) => [b.dataset.plan, b.checked])));
  });
  return () => {
    const p = daemonPrefs.get();
    paintDaemonGate(section, p, boxes);
    for (const b of boxes) b.checked = p.planAutoApprove?.[b.dataset.plan] === true;
  };
}
