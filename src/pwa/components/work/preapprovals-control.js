import { escapeHtml } from '../../util.js';
import { daemonPrefs } from '../../state/daemon-prefs.js';
import { workspace } from '../../state/workspace.js';
import { effective, presetOf, resolvePresets, summaryLabel } from '../../vm/preapprovals.js';

const PRESET_LABELS = { gated: 'Gated', routine: 'Routine', personal: 'Personal', custom: 'Custom' };
const SPEC_LABELS = { gate: 'Ask me to approve it', auto: 'Write it, don’t ask', skip: 'Skip spec and plan' };
const LANDING_LABELS = { merged: 'PR merged', approved: 'PR approved + green', direct: 'Pushed to base, no PR' };
export const WRITES = [
  ['push', 'Commit + push', 'Any commit and push to the step’s own branch'],
  ['openPr', 'Open the PR', 'Opening the PR from the step’s branch onto its base'],
  ['replies', 'Reply to comments', 'Replies on the step’s own PR'],
  ['merge', 'Merge', 'Merging the PR once review clears, it’s green and at the same head'],
  ['syncBase', 'Merge base in', 'Committing and pushing a merge of origin/<base> — conflict fixes included'],
  ['rerunCi', 'Re-run CI', 'Re-running a failed CI run on the step’s branch, once per run'],
  ['approvePr', 'Approve a reviewed PR', 'A bare approve on a PR you’re reviewing, once every comment is resolved and its head hasn’t moved since'],
];

function options(labels, selected) {
  return Object.entries(labels)
    .map(([v, l]) => `<option value="${v}"${v === selected ? ' selected' : ''}>${escapeHtml(l)}</option>`)
    .join('');
}

export function currentPresets() {
  return resolvePresets(daemonPrefs.get().preapprovalPresets);
}

export function preapprovalsLabel(value) {
  return summaryLabel(value, currentPresets());
}

// `name` keys the fieldset so a caller holding several (one per plan step) can read each back.
export function renderPreapprovalsControl(value, { name, loosened = [], presetPicker = true } = {}) {
  const e = effective(value);
  const flag = (k) => (loosened.includes(k) ? ' data-loosened="true" title="The planner proposed this past the job’s settings"' : '');
  // Not editable until this daemon's prefs are in, so no edit or draft sits on fallback values.
  const gate = daemonPrefs.get().loaded ? '' : ' disabled title="Loading from this daemon…"';
  return `
    <fieldset class="o-preapprovals" data-name="${escapeHtml(name ?? '')}"${gate}>
      ${presetPicker ? `<label class="o-preapprovals-row"><span class="k">Pre-approvals</span>
        <select data-pre="preset">${options(PRESET_LABELS, presetOf(value, currentPresets()))}</select>
      </label>` : ''}
      <label class="o-preapprovals-row"${flag('spec')}><span class="k">Spec</span>
        <select data-pre="spec">${options(SPEC_LABELS, e.spec)}</select>
      </label>
      <div class="o-preapprovals-row"><span class="k">Don’t ask before</span>
        <div class="o-preapprovals-writes">
          ${WRITES.map(([k, l, hint]) => `<label${flag(k)} title="${escapeHtml(hint)}"><input type="checkbox" data-pre="${k}"${e[k] ? ' checked' : ''}> ${escapeHtml(l)}</label>`).join('')}
        </div>
      </div>
      <div class="o-preapprovals-row"><span class="k">Review</span>
        <div class="o-preapprovals-writes">
          <label${flag('requireApproval')} title="Off: a repo that asks for no review can merge once green"><input type="checkbox" data-pre="requireApproval"${e.requireApproval ? ' checked' : ''}> Require PR approval</label>
        </div>
      </div>
      <label class="o-preapprovals-row"${flag('landing')}><span class="k">Done when</span>
        <select data-pre="landing">${options(LANDING_LABELS, e.landing)}</select>
      </label>
    </fieldset>`;
}

export function readPreapprovalsControl(fieldset) {
  const get = (k) => fieldset.querySelector(`[data-pre="${k}"]`);
  return {
    spec: get('spec').value,
    push: get('push').checked,
    openPr: get('openPr').checked,
    replies: get('replies').checked,
    merge: get('merge').checked,
    syncBase: get('syncBase').checked,
    rerunCi: get('rerunCi').checked,
    approvePr: get('approvePr').checked,
    requireApproval: get('requireApproval').checked,
    landing: get('landing').value,
  };
}

function apply(fieldset, value) {
  for (const [k, v] of Object.entries(value)) {
    const el = fieldset.querySelector(`[data-pre="${k}"]`);
    if (el.type === 'checkbox') el.checked = v; else el.value = v;
  }
}

// Unsaved edits, keyed by backend because job, step and schedule ids mean nothing on another daemon.
const pending = new Map();
// A caller that clears after an await would otherwise clear under whichever backend is active by then.
const wiredOn = new Map();

export function clearPreapprovalsScope(scope, backendId = wiredOn.get(scope) ?? workspace.get().activeId) {
  const prefix = `${backendId}\n${scope}\n`;
  for (const key of [...pending.keys()]) if (key.startsWith(prefix)) pending.delete(key);
}

// For surfaces that don't repaint on prefs (palette, schedule card), whose values don't come from them.
function enableOnLoad(fieldset, backendId) {
  const prefs = daemonPrefs.forBackend(backendId);
  if (!prefs) return;
  const unsub = prefs.subscribe((p) => {
    if (!fieldset.isConnected) { unsub(); return; }
    if (!p.loaded) return;
    unsub();
    fieldset.disabled = false;
    fieldset.removeAttribute('title');
    const preset = fieldset.querySelector('[data-pre="preset"]');
    if (preset) preset.value = presetOf(readPreapprovalsControl(fieldset), resolvePresets(p.preapprovalPresets));
  });
  // Once a load has failed the store retries on its own backoff; don't start another per repaint.
  if (!prefs.get().err) void prefs.ensureLoaded();
}

export function wirePreapprovalsControl(root, scope) {
  const backendId = workspace.get().activeId;
  if (scope) wiredOn.set(scope, backendId);
  for (const fieldset of root.querySelectorAll('fieldset.o-preapprovals')) {
    if (fieldset.disabled) enableOnLoad(fieldset, backendId);
    const preset = fieldset.querySelector('[data-pre="preset"]');
    const key = scope ? `${backendId}\n${scope}\n${fieldset.dataset.name}` : undefined;
    if (key && pending.has(key)) {
      apply(fieldset, pending.get(key));
      if (preset) preset.value = presetOf(pending.get(key), currentPresets());
    }
    fieldset.addEventListener('change', (ev) => {
      if (!daemonPrefs.forBackend(backendId)?.get().loaded) return;
      const presets = currentPresets();
      if (preset && ev.target === preset) {
        if (presets[preset.value]) apply(fieldset, presets[preset.value]);
      } else if (preset) {
        preset.value = presetOf(readPreapprovalsControl(fieldset), presets);
      }
      if (key) pending.set(key, readPreapprovalsControl(fieldset));
    });
  }
}
