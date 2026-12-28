// A cockpit row's expanded body. The action body holds only what the row is waiting on; the caret
// body is the row's full story. Both mount the same renderers Tracked and Sessions use.

import { work } from '../../state/work.js';
import { nav, peekSessionHint } from '../../state/nav.js';
import { orchestratedRows } from '../../vm/tracked.js';
import { isTerminalStep } from '../../vm/work-predicates.js';
import { OPENABLE } from '../../vm/cockpit-board.js';
import {
  controllerGateHtml, controllerGateActionsHtml, wireArtifactTrail, wireControllerControls,
} from '../work/controller-controls.js';
import { renderPlanSection, wirePlanActions, wirePlanPreapprovals } from '../work/plan-section.js';
import { renderWriteDraft, wireWriteDraft } from '../work/write-draft-card.js';
import { renderTimelineStep, wireTimelineStep, computeGroupPositions } from '../work/step-card.js';
import { createInlineMounts } from '../tracked/session-mounts.js';
import { snapshotUi, restoreUi } from '../work/repaint-ui.js';
import { prPatches } from '../../state/pr-patches.js';
import { worktreeChanges } from '../../state/worktree-changes.js';
import { daemonPrefs, preapprovalPrefsKey } from '../../state/daemon-prefs.js';
import { stepDotState } from '../work/ticket-row.js';
import { actionCategory, actionDisplayName } from '../work/action-icon.js';
import { openAddStepDialog } from '../work/add-step-dialog.js';
import { waitSessionLabel, openWaitStepSession, sessionDoneComposerHtml, markSessionDone } from '../work/wait-session.js';
import { mountSessionView } from '../session-view/index.js';
import { authorDraftView, conversationWorking } from '../../vm/author-draft.js';
import { authorDraftPaneHtml, bindAuthorDraftPane } from '../work/author-draft-pane.js';
import { sessionsApi } from '../../net/sessions.js';
import { sessions } from '../../state/sessions.js';
import { openSession } from '../../app-bridge.js';
import { wireAutogrow } from '../../utils/autogrow.js';
import { relPast } from '../../utils/formatting.js';
import { escapeHtml } from '../../util.js';

function stepOf(job, id) { return (job?.steps ?? []).find((s) => s.id === id) ?? null; }

function openFullHtml(label = 'Open in Tracked ↗') {
  return `<div class="ckb-body-actions"><button type="button" class="o-btn o-btn--ghost sm" data-ckb-body="open-full">${label}</button></div>`;
}

const ACTION_HTML = {
  gate(job, a) {
    const vm = orchestratedRows(stepOf(job, a.stepId));
    return `<div data-ckb-step="${escapeHtml(a.stepId)}">${controllerGateHtml(vm)}${controllerGateActionsHtml(vm)}</div>`;
  },
  'plan-review'(job) { return `<div data-ckb-plan>${renderPlanSection(job, {})}</div>`; },
  draft(job, a) {
    const draft = (stepOf(job, a.stepId)?.drafts ?? []).find((d) => d.id === a.draftId);
    return draft ? `<div data-ckb-draft="${escapeHtml(a.draftId)}">${renderWriteDraft(draft)}</div>` : '';
  },
  failed(job, a) {
    return `<div class="ckb-failure">${escapeHtml(a.reason)}</div>
      <div class="ckb-body-actions">
        <button type="button" class="o-btn o-btn--primary" data-ckb-body="retry" data-step-id="${escapeHtml(a.stepId ?? '')}">Retry</button>
        ${a.stepId ? `<button type="button" class="o-btn o-btn--default" data-ckb-body="edit-step" data-step-id="${escapeHtml(a.stepId)}">Edit step</button>` : ''}
      </div>`;
  },
  wait(job, a) {
    const step = stepOf(job, a.stepId);
    const sessionLabel = waitSessionLabel(job, step);
    const fallback = a.hold ? 'Holding until you resume.' : 'Your session — mark it done when you are.';
    return `<div class="ckb-tl-sub">${escapeHtml(a.reason || fallback)}</div>
      ${sessionDoneComposerHtml(step ?? { id: a.stepId }, `data-ckb-body="resume-wait" data-step-id="${escapeHtml(a.stepId)}"`)}
      <div class="ckb-body-actions">
        ${sessionLabel ? `<button type="button" class="o-btn o-btn--default" data-ckb-body="wait-session" data-step-id="${escapeHtml(a.stepId)}">${escapeHtml(sessionLabel)}</button>` : ''}
        <button type="button" class="o-btn o-btn--danger" data-ckb-body="abandon">Abandon job</button>
      </div>
      ${a.session ? `<div class="ckb-session" data-ckb-session="${escapeHtml(a.session.id)}" data-ckb-session-cwd="${escapeHtml(a.session.cwd)}"></div>` : ''}
      ${a.opening ? '<div class="ckb-session"><div class="sv-empty">Connecting…</div></div>' : ''}`;
  },
  stall(job, a) {
    return `<div class="ckb-body-actions"><button type="button" class="o-btn o-btn--primary" data-ckb-body="${a.auth ? 'sign-in' : 'resume-stalled'}">${a.auth ? 'Sign in' : 'Resume'}</button></div>`;
  },
  conversation(job, a) {
    const step = stepOf(job, a.stepId);
    const working = conversationWorking(step, a.sessionId && sessions.getSlice(a.sessionId));
    const view = authorDraftView(step, { working });
    return `<div class="ad-split">
        ${authorDraftPaneHtml(view, { jobId: job.id, stepId: a.stepId })}
        ${a.sessionId ? `<div class="ad-convo"><div class="ckb-session" data-ckb-session="${escapeHtml(a.sessionId)}"></div></div>` : ''}
      </div>`;
  },
  driven(job, a) {
    return `<div class="ckb-body-actions"><button type="button" class="o-btn o-btn--default sm" data-ckb-body="hand-back" data-session-id="${escapeHtml(a.sessionId)}">Hand back</button></div>
      <div class="ckb-session" data-ckb-session="${escapeHtml(a.sessionId)}"></div>`;
  },
};

// A child job's actions render under its title, each wired against the child it belongs to.
function openableEntries(job, actions) {
  return actions.flatMap((a) => {
    if (a.kind !== 'child') return OPENABLE.has(a.kind) ? [{ job, a }] : [];
    const child = work.get().byId.get(a.jobId);
    return child ? openableEntries(child, a.actions ?? []) : [];
  });
}

function actionBodyHtml(root, entries) {
  let owner = root.id;
  const parts = entries.map(({ job, a }, i) => {
    const head = job.id !== owner && job.id !== root.id
      ? `<div class="ckb-child-title type-mono">${escapeHtml(job.title ?? '(untitled job)')}</div>` : '';
    owner = job.id;
    return `${head}<div data-ckb-act="${i}">${ACTION_HTML[a.kind]?.(job, a) ?? ''}</div>`;
  });
  return `${parts.join('')}<div data-ckb-foot>${openFullHtml()}</div>`;
}

// The step the job is on — its first unfinished or failed step, with any parallel siblings still in
// play — renders in full; the rest stay one line each.
function currentStepIds(steps) {
  const inPlay = (s) => !!s.failure || !isTerminalStep(s);
  const i = steps.findIndex(inPlay);
  if (i < 0) return new Set();
  const group = steps[i].parallelGroup;
  return new Set(steps
    .filter((s, k) => (k === i || (group != null && s.parallelGroup === group)) && inPlay(s))
    .map((s) => s.id));
}

function childJobOf(s) {
  return s.type === 'action' && s.action === 'meta.job' && s.childJobId ? work.get().byId.get(s.childJobId) ?? null : null;
}

function stepLineHtml(job, s, now) {
  const action = s.type === 'action' ? s.action : s.controller;
  return `
    <span class="step-dot" data-state="${stepDotState(s)}"></span>
    <span>${escapeHtml(s.title ?? '')}</span>
    <span class="type-mono" data-cat="${escapeHtml(actionCategory(action))}">${escapeHtml(actionDisplayName(action))}</span>
    <span class="ckb-tl-age">${escapeHtml(relPast(s.updatedAt ?? job.updatedAt, now) ?? '')}</span>`;
}

// A long plan would otherwise spend most of the body on finished and not-yet-started steps, so
// each run of them folds to a count. data-details-key lets restoreUi keep a fold open across repaints.
function foldHtml(job, kind, label, lines) {
  if (lines.length < 2) return lines.join('');
  const n = lines.length;
  return `<details class="ckb-tl-fold" data-details-key="ckb-tl-${kind}:${escapeHtml(job.id)}">
    <summary><span class="ckb-tl-fold-caret" aria-hidden="true"></span>${n} ${label} steps</summary>
    <div class="ckb-tl-rows">${lines.join('')}</div>
  </details>`;
}

function timelineHtml(job, now) {
  const steps = (job.steps ?? []).filter((s) => !s.cancelled);
  if (!steps.length) return '';
  const current = currentStepIds(steps);
  const positions = computeGroupPositions(steps);
  const first = steps.findIndex((s) => current.has(s.id));
  const last = first < 0 ? steps.length - 1 : steps.findLastIndex((s) => current.has(s.id));
  const before = [];
  const middle = [];
  const after = [];
  steps.forEach((s, i) => {
    if (current.has(s.id)) {
      const child = childJobOf(s);
      const nested = child ? `<div class="ckb-tl-child">${childHtml(child, now)}</div>` : '';
      middle.push(`<div class="ckb-tl-current">${renderTimelineStep(job, s, i, positions[i])}${nested}</div>`);
    } else if (first < 0 || i < first) before.push(stepLineHtml(job, s, now));
    else if (i > last) after.push(stepLineHtml(job, s, now));
    else middle.push(stepLineHtml(job, s, now));
  });
  const rows = foldHtml(job, 'done', 'completed', before) + middle.join('') + foldHtml(job, 'next', 'upcoming', after);
  return `<div class="ckb-tl" data-tl-job="${escapeHtml(job.id)}">${rows}</div>`;
}

// A child still being planned shows its plan card, so its plan can be approved from here.
function childHtml(child, now) {
  if (!isPlanView(child)) return timelineHtml(child, now);
  return `<div data-tl-job="${escapeHtml(child.id)}" data-ckb-plan-job="${escapeHtml(child.id)}">${renderPlanSection(child, {})}</div>`;
}

// The job and every child job its meta.job steps reach, at any depth.
function jobTree(job) {
  const out = [job];
  for (const s of job.steps ?? []) {
    const child = childJobOf(s);
    if (child) out.push(...jobTree(child));
  }
  return out;
}

function fieldKey(f, i) {
  return f.closest('[data-composer]')?.getAttribute('data-composer') ?? (f.id || `${f.tagName}#${i}`);
}

// Typed text, checkbox state and focus must survive a body rebuild on a live job.
// Pre-approval drafts are kept per backend by preapprovals-control, not restored by position.
const KEPT_FIELDS = ':is(textarea, input):not(fieldset.o-preapprovals *)';

function rerender(el, html, wire) {
  const saved = new Map();
  let focusKey = null;
  let selection = null;
  el.querySelectorAll(KEPT_FIELDS).forEach((f, i) => {
    const key = fieldKey(f, i);
    saved.set(key, f.type === 'checkbox' ? { checked: f.checked } : { value: f.value });
    if (f === document.activeElement) {
      focusKey = key;
      selection = [f.selectionStart, f.selectionEnd];
    }
  });
  el.innerHTML = html;
  wire();
  el.querySelectorAll(KEPT_FIELDS).forEach((f, i) => {
    const key = fieldKey(f, i);
    const prev = saved.get(key);
    if (prev) {
      if ('checked' in prev) f.checked = prev.checked;
      else if (prev.value) {
        f.value = prev.value;
        f.dispatchEvent(new Event('input', { bubbles: true }));
        f.closest('[data-composer]')?.removeAttribute('hidden');
      }
    }
    if (key === focusKey) {
      f.focus();
      try { f.setSelectionRange(selection[0], selection[1]); } catch { /* not a text field */ }
    }
  });
}

function wireBodyButtons(el, job) {
  el.querySelectorAll('[data-ckb-body]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const kind = btn.getAttribute('data-ckb-body');
      const stepId = btn.getAttribute('data-step-id') || null;
      if (kind === 'open-full') nav.select('tracked', job.id);
      else if (kind === 'retry') void (stepId ? work.retryStep(job.id, stepId) : work.rerunLatest(job.id));
      else if (kind === 'edit-step') { const s = stepOf(job, stepId); if (s) openAddStepDialog(job.id, { editStep: s }); }
      else if (kind === 'resume-wait') void markSessionDone(job.id, stepId, el);
      else if (kind === 'wait-session') { const s = stepOf(job, stepId); if (s) openWaitStepSession(job, s); }
      else if (kind === 'abandon') { if (confirm('Abandon this job? Active sessions will be closed and worktrees archived.')) void work.abandon(job.id); }
      else if (kind === 'resume-stalled') void work.resumeStalled(job.id);
      else if (kind === 'sign-in') nav.select('settings', 'runtimes');
      else if (kind === 'hand-back') void sessionsApi.setInteractive(btn.getAttribute('data-session-id'), false);
    });
  });
}

function wireStepControls(el, job) {
  el.querySelectorAll('[data-ckb-step]').forEach((wrap) => {
    const step = stepOf(job, wrap.getAttribute('data-ckb-step'));
    if (!step) return;
    wireArtifactTrail(wrap);
    wireControllerControls(wrap, job, step);
  });
}

function wireAction(wrap, job, a, sessionMounts, kept) {
  wireStepControls(wrap, job);
  if (a.kind === 'plan-review') {
    wirePlanActions(wrap, job);
    wirePlanPreapprovals(wrap, `plan:${job.id}`);
  }
  if (a.kind === 'conversation') bindAuthorDraftPane(wrap, job.id, a.stepId);
  if (a.kind === 'draft') {
    const draft = (stepOf(job, a.stepId)?.drafts ?? []).find((d) => d.id === a.draftId);
    if (draft) wireWriteDraft(wrap, { jobId: job.id, stepId: a.stepId, draft });
  }
  wrap.querySelectorAll('[data-ckb-session]').forEach((m) => {
    const id = m.getAttribute('data-ckb-session');
    // The same session's live view from the previous paint moves into the new body whole, so a
    // conversation keeps its transcript and socket across the running/waiting flip each turn.
    const prior = kept.get(id);
    if (prior) {
      kept.delete(id);
      m.replaceWith(prior.el);
      sessionMounts.set(id, prior);
      return;
    }
    const cwd = m.getAttribute('data-ckb-session-cwd') ?? undefined;
    const handle = mountSessionView(m, id, {
      jobId: job.id, cwd, scopedHotkeys: true, onMaximize: () => openSession({ id, cwd, fromTicketId: job.id }),
      bare: a.kind === 'conversation',
    });
    sessionMounts.set(id, { el: m, unmount: () => handle.unmount() });
  });
  wireBodyButtons(wrap, job);
}

function wireActionBody(el, root, entries, sessionMounts, kept) {
  el.querySelectorAll('[data-ckb-act]').forEach((wrap) => {
    const entry = entries[Number(wrap.getAttribute('data-ckb-act'))];
    if (entry) wireAction(wrap, entry.job, entry.a, sessionMounts, kept);
  });
  wireBodyButtons(el.querySelector('[data-ckb-foot]'), root);
  wireAutogrow(el);
}

// Rebuilt only when what it renders changes — an approval elsewhere on the job isn't in it.
function mountActionBody(el, model) {
  const sessionMounts = new Map();
  let sig = null;
  let current = model;
  const paint = (m) => {
    current = m;
    const job = work.get().byId.get(m.id);
    if (!job) return;
    const entries = openableEntries(job, m.actions);
    const next = entries.map(({ job: j, a }) => `${j.id}:${JSON.stringify(a)}:${(stepOf(j, a.stepId)?.gate?.draft ?? '').length}${a.kind === 'plan-review' ? `:${preapprovalPrefsKey()}` : ''}`).join('|');
    if (next === sig) return;
    sig = next;
    const kept = new Map(sessionMounts);
    sessionMounts.clear();
    rerender(el, actionBodyHtml(job, entries), () => wireActionBody(el, job, entries, sessionMounts, kept));
    for (const h of kept.values()) h.unmount();
  };
  paint(model);
  const unsubPrefs = daemonPrefs.subscribe(() => paint(current));
  return {
    update: paint,
    unmount() { unsubPrefs(); for (const h of sessionMounts.values()) h.unmount(); el.textContent = ''; },
  };
}

function isPlanView(job) {
  return !job.steps?.length || job.state === 'plan_pending_review';
}

// Repaints only when something the step card reads has moved, so live feeds keep their mounts
// and typing survives everything else.
function stepsPaintKey(job) {
  const tree = jobTree(job).map((j) => `${j.id}@${j.updatedAt}${JSON.stringify(j.live ?? null)}`).join('|');
  return [tree, prPatches.get().version, worktreeChanges.get().version, [...work.get().openingWaits].join(','), preapprovalPrefsKey()].join(':');
}

// One reconciler per job in the tree, so a child's sessions are matched against the child's steps.
function syncTreeMounts(root, mounts) {
  const seen = new Set();
  root.querySelectorAll('[data-tl-job]').forEach((el) => {
    const job = work.get().byId.get(el.getAttribute('data-tl-job'));
    if (!job) return;
    seen.add(job.id);
    if (!mounts.has(job.id)) mounts.set(job.id, createInlineMounts());
    mounts.get(job.id).sync(el, job);
  });
  for (const [id, m] of mounts) {
    if (!seen.has(id)) { m.teardown(); mounts.delete(id); }
  }
}

function teardownTreeMounts(mounts) {
  for (const m of mounts.values()) m.teardown();
  mounts.clear();
}

function mountCaretBody(el, model) {
  let layout = null;
  let paintKey = null;
  let regions = null;
  let current = model;
  const mounts = new Map();

  const build = (job) => {
    layout = isPlanView(job) ? 'plan' : 'tl';
    teardownTreeMounts(mounts);
    el.innerHTML = `<div data-ckb-region="${layout}"></div>${openFullHtml()}`;
    regions = { plan: el.querySelector('[data-ckb-region="plan"]'), tl: el.querySelector('[data-ckb-region="tl"]') };
    paintKey = null;
    wireBodyButtons(el, job);
  };

  const paintSteps = (job) => {
    const key = stepsPaintKey(job);
    if (key === paintKey) return;
    paintKey = key;
    const snap = regions.tl.firstChild ? snapshotUi(regions.tl) : null;
    regions.tl.innerHTML = timelineHtml(job, Date.now());
    syncTreeMounts(regions.tl, mounts);
    regions.tl.querySelectorAll('.tl-step').forEach((stepEl) => {
      const owner = work.get().byId.get(stepEl.closest('[data-tl-job]')?.getAttribute('data-tl-job'));
      const step = stepOf(owner, stepEl.getAttribute('data-step-id'));
      if (step) wireTimelineStep(stepEl, owner, step);
    });
    regions.tl.querySelectorAll('[data-ckb-plan-job]').forEach((planEl) => {
      const child = work.get().byId.get(planEl.getAttribute('data-ckb-plan-job'));
      if (!child) return;
      wirePlanActions(planEl, child);
      wirePlanPreapprovals(planEl, `plan:${child.id}`);
    });
    wireAutogrow(regions.tl);
    if (snap) restoreUi(regions.tl, snap);
  };

  const paint = (m) => {
    current = m;
    const job = work.get().byId.get(m.id);
    if (!job) return;
    if (layout !== (isPlanView(job) ? 'plan' : 'tl')) build(job);
    if (layout === 'tl') { paintSteps(job); return; }
    const html = `<div data-ckb-plan>${renderPlanSection(job, {})}</div>`;
    if (html === paintKey) return;
    paintKey = html;
    rerender(regions.plan, html, () => {
      wirePlanActions(regions.plan, job);
      wirePlanPreapprovals(regions.plan, `plan:${job.id}`);
      wireAutogrow(regions.plan);
    });
  };
  paint(model);
  // PR file diffs, the worktree change count and the daemon's prefs land outside the job record, like in Tracked.
  const unsubs = [prPatches, worktreeChanges, daemonPrefs].map((store) => store.subscribe(() => paint(current)));
  return {
    update: paint,
    unmount() { for (const u of unsubs) u(); teardownTreeMounts(mounts); el.textContent = ''; },
  };
}

function mountSessionBody(el, model) {
  el.innerHTML = '<div class="ckb-session"></div>';
  const ctx = peekSessionHint(model.id) ?? { cwd: model.cwd };
  const view = mountSessionView(el.querySelector('.ckb-session'), model.id, {
    ...ctx, scopedHotkeys: true, cockpit: true, onMaximize: () => nav.select('sessions', model.id),
  });
  return { update() {}, unmount() { view.unmount(); el.textContent = ''; } };
}

export function mountBody(el, model, mode) {
  if (model.kind === 'session') return mountSessionBody(el, model);
  if (model.kind === 'job') return mode === 'action' ? mountActionBody(el, model) : mountCaretBody(el, model);
  el.textContent = '';
  return { update() {}, unmount() {} };
}
