import { escapeHtml } from '../../util.js';
import { settings } from '../../state/settings.js';
import { PRESETS, effective } from '../../vm/preapprovals.js';
import { detailShell, block } from './detail-shell.js';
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
  const paints = [
    editor(block(body, 'Defaults', '<div data-role="form"></div>'), {
      scope: `${SCOPE}\ndefaults`,
      current: () => settings.get().preapprovalDefaults,
      save: (v) => settings.setPreapprovalDefaults(v),
    }),
    ...Object.entries(PRESET_NAMES).map(([id, label]) => editor(
      block(body, `${label} preset`, '<div data-role="form"></div>'),
      {
        scope: `${SCOPE}\n${id}`,
        presetPicker: false,
        savedText: 'Saved — the preset applies wherever you pick it next',
        current: () => currentPresets()[id],
        save: (v) => settings.setPreapprovalPresets({ ...settings.get().preapprovalPresets, [id]: v }),
        reset: () => {
          const { [id]: _, ...rest } = settings.get().preapprovalPresets;
          return settings.setPreapprovalPresets(rest);
        },
        isBuiltIn: () => sameValue(currentPresets()[id], PRESETS[id]),
      },
    )),
  ];
  block(body, 'What each one covers', `
    <dl class="settings-preapprovals-legend">
      ${WRITES.map(([, label, hint]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(hint)}</dd>`).join('')}
    </dl>
    <p class="settings-note">Picking a preset copies its values; editing a preset later doesn’t change defaults, jobs or schedules that already copied it.</p>
    <p class="settings-note">Anything outside these shapes — another branch, a compound command, a risky flag — still comes to you as a card.</p>
  `);

  for (const paint of paints) paint();
  return settings.subscribe(() => { for (const paint of paints) paint(); });
}

// One Save-able pre-approvals form; returns its repaint.
function editor(section, { scope, current, save, reset, isBuiltIn, presetPicker = true, savedText = STATUS_TEXT.saved }) {
  const form = section.querySelector('[data-role="form"]');
  let status = 'idle';
  const fieldset = () => form.querySelector('fieldset.o-preapprovals');

  function sync() {
    const saveBtn = form.querySelector('[data-role="save"]');
    const statusEl = form.querySelector('[data-role="status"]');
    const dirty = !sameValue(readPreapprovalsControl(fieldset()), current());
    saveBtn.disabled = status === 'saving' || !dirty;
    saveBtn.textContent = status === 'saving' ? 'Saving…' : 'Save';
    statusEl.dataset.state = status;
    statusEl.textContent = status === 'saved' ? savedText : STATUS_TEXT[status];
  }

  async function run(action) {
    status = 'saving';
    sync();
    const ok = await action();
    if (ok) clearPreapprovalsScope(scope);
    status = ok ? 'saved' : 'failed';
    paint();
  }

  function paint() {
    form.innerHTML = `
      ${renderPreapprovalsControl(current(), { name: 'form', presetPicker })}
      <div class="settings-save-row">
        <button type="button" class="o-btn o-btn--primary" data-role="save">Save</button>
        ${reset && !isBuiltIn() ? '<button type="button" class="o-btn" data-role="reset">Reset to built-in</button>' : ''}
        <span class="settings-save-status" data-role="status" role="status"></span>
      </div>`;
    wirePreapprovalsControl(form, scope);
    form.querySelector('[data-role="save"]').addEventListener('click', () => run(() => save(readPreapprovalsControl(fieldset()))));
    form.querySelector('[data-role="reset"]')?.addEventListener('click', () => run(reset));
    sync();
  }

  form.addEventListener('change', () => {
    if (status !== 'saving') status = 'idle';
    sync();
  });

  return paint;
}
