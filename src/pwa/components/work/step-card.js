import { work } from '../../state/work.js';
import { sessions } from '../../state/sessions.js';
import { renderOrchestratedCard, wireOrchestratedCard } from './orchestrated-card.js';
import { actionCategory, actionDisplayName } from './action-icon.js';
import { renderWriteDraft, wireWriteDraft } from './write-draft-card.js';
import { renderMarkdown } from '../../markdown.js';
import { stepLaunchBadge } from '../../vm/tracked.js';
import { launchPillClass } from './ticket-row.js';
import { isTerminalStep, hasUnapprovedDraft, draftAwaitsUser, startDelay } from '../../vm/work-predicates.js';
import { shortName } from '../../utils/formatting.js';
import { stepFeedHtml } from './wheel-toggle.js';
import { sessionsApi } from '../../net/sessions.js';
import { waitSessionLabel, openWaitStepSession, isSessionStep, isWaitStep, sessionDoneComposerHtml, markSessionDone } from './wait-session.js';
import { nav } from '../../state/nav.js';
import { authorDraftView, conversationWorking } from '../../vm/author-draft.js';
import { authorDraftPaneHtml, bindAuthorDraftPane } from './author-draft-pane.js';

function escapeHtml(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c])); }

function stateLabel(s) {
  if (s.failure) return 'failed';
  if (s.cancelled) return 'cancelled';
  // A step in its initial state with no session attached hasn't been started yet —
  // it's queued behind earlier steps. Label as "todo" to match the job-level vocabulary.
  if (!s.sessionId && !s.childJobId && s.state === 'running') return 'todo';
  if (s.state === 'gate_pending_approval') return 'needs approval';
  if (s.state === 'replan_requested') return 'replan requested';
  return s.state;
}
function stateTone(s) {
  if (s.failure) return 'danger';
  if (s.cancelled) return 'mute';
  // todo: queued, no session yet.
  if (!s.sessionId && !s.childJobId && s.state === 'running') return 'mute';
  // done.
  if (s.state === 'resolved') return 'ok';
  // Terminal but not a failure: the user vetoed this step's write draft. Neutral, same
  // family as cancelled/todo — not "active" (it isn't running) and not "danger" (it isn't
  // broken).
  if (s.type === 'action' && s.state === 'declined') return 'mute';
  // The hard hold, either kind: a human_gate action before an external write, or an
  // orchestrated step whose controller gated its own move.
  if (s.state === 'gate_pending_approval') return 'gate';
  // A meta.session waiting on the user to mark it done, or a meta.wait on the user to resume it. An orchestrated step's `waiting`
  // is on CI/review/dispatches, so it stays active, not a gate.
  if (s.type === 'action' && s.state === 'waiting') return 'gate';
  return 'active';
}

// Identity row for a step: which action it is, and the workspace it runs in.
// Sits directly under the description, mirroring `.tl-ident` in the orchestrated card
// (orchestrated-card.js) — the two step types used to disagree about where a step says what
// it is. An action step crammed its name onto the header line as an `--accent` chip reading
// `action.write.run-github-workflow` (uppercased and then lowercased straight back, with the
// `·` separator swapped for a dot that fabricated a namespace segment, on a prefix every
// action step carries) while its workspace sat on its own row near the bottom, below the
// session tail. The chip is now the same `type-mono[data-cat]` the plan index and the
// orchestrated card already use, so all three sites read from the one category taxonomy
// instead of the timeline re-mapping the color to accent locally (DESIGN §7.2).
//
// An orchestrated step renders its own richer version inside the card (metaRowHtml), so this
// one is only built for it when the step is foldable — folded, the card is hidden and this is
// the third of the three lines that survive. `folded` marks it so CSS can drop it again once
// the card comes back.
function identRowHtml(s, { folded = false, launch = '' } = {}) {
  const bits = [];
  const name = s.type === 'orchestrated' ? s.controller : s.action;
  if (name) {
    bits.push(`<span class="type-mono" data-cat="${escapeHtml(actionCategory(name))}">${escapeHtml(actionDisplayName(name))}</span>`);
  }
  if (s.workspace?.kind === 'writable' && s.workspace.branch) {
    bits.push(`<span class="o-pill code">${escapeHtml(s.workspace.branch)}</span>`);
  } else if (s.workspace?.kind === 'readonly') {
    // A read-only checkout is context, not something the step owns — it stays quiet text
    // rather than taking the ref chip the branch gets.
    bits.push(`<span class="tl-ident-repo">${escapeHtml(shortName(s.workspace.repoCwd))}</span>`);
  }
  if (launch) bits.push(launch);
  if (!bits.length) return '';
  return `<div class="tl-ident${folded ? ' tl-ident--folded' : ''}">${bits.join('')}</div>`;
}

// A meta.job step: the brief (or the linked id) until the child exists, then the child itself.
function childJobHtml(s) {
  if (s.type !== 'action' || s.action !== 'meta.job') return '';
  const inputs = s.inputs ?? {};
  if (!s.childJobId) {
    if (inputs.job_id) return `<div class="tl-summary">Links job <code>${escapeHtml(inputs.job_id)}</code> when it starts</div>`;
    if (!inputs.brief) return '';
    return `<details class="plan-findings tl-findings"><summary class="tl-findings-sum"><span class="plan-findings-label o-microhead">Brief</span><span class="tl-findings-caret" aria-hidden="true">▾</span></summary><div class="step-findings md-body">${renderMarkdown(String(inputs.brief))}</div></details>`;
  }
  const child = work.get().byId.get(s.childJobId);
  const current = child?.steps?.find((x) => !x.cancelled && !isTerminalStep(x));
  return `
    <div class="tl-summary"><span class="o-microhead">Job</span> ${escapeHtml(child?.title ?? s.childJobId)}</div>
    <div class="tl-summary">${escapeHtml(child?.state ?? 'loading')}${current ? ` · ${escapeHtml(current.title)}` : ''}</div>
    <div class="step-actions"><button class="o-btn o-btn--ghost sm" data-step-action="open-child" data-child-id="${escapeHtml(s.childJobId)}">Open job</button></div>`;
}

function descriptionFor(s) {
  const text = s.description?.trim() || s.goal?.trim() || '';
  return text;
}

// A failed step's Retry is a note box, not a bare button. A retry never resumes — it clears
// `sessionId` and cold-spawns against a freshly built envelope (onStepRetry in work/engine.ts),
// so the next attempt has no transcript and no memory of the one you're correcting. What you
// type here, and the failure it replaces, are the only things that cross that boundary. The
// button stays live with the box empty: a bare retry is still one click. Resume, offered only
// when the session host lost the session, continues that same session from its transcript.
// Mirrors resumeLostSteps (work/restart-reconcile.ts), which refuses the rest with a 400.
function canResume(job, s) {
  const lost = (x) => !x.cancelled && x.failure?.resumable && x.sessionId;
  return lost(s) && job.state !== 'abandoned' && job.state !== 'done'
    && !job.steps.some((x) => !x.cancelled && x.failure && !lost(x));
}

function retryComposerHtml(job, s) {
  return `
    <div class="thread-composer retry-compose" data-composer="step-retry">
      <textarea class="thread-compose-input" rows="1" data-autogrow
        placeholder="What went wrong? The retry reads this (optional)."></textarea>
      <div class="thread-composer-row">
        ${canResume(job, s) ? '<button class="o-btn" data-step-action="resume-step">Resume</button>' : ''}
        <button class="o-btn o-btn--danger" data-step-action="retry">Retry</button>
      </div>
    </div>`;
}

// Every earlier attempt, so you write this correction with the last one in view — the failure
// text alone doesn't say whether you already told it this once.
function attemptsHtml(s) {
  const attempts = s.attempts ?? [];
  if (!attempts.length) return '';
  const rows = attempts.map((a, i) => `
    <div class="tl-attempt">
      <div class="tl-attempt-hd"><span class="o-microhead">Attempt ${i + 1}</span><span class="tl-attempt-time">${escapeHtml(timeAgo(a.at))}</span></div>
      <div class="tl-attempt-fail">${escapeHtml(a.failure)}</div>
      ${a.note ? `<div class="tl-attempt-note">${escapeHtml(a.note)}</div>` : ''}
    </div>`).join('');
  const label = attempts.length === 1 ? '1 earlier attempt' : `${attempts.length} earlier attempts`;
  return `<details class="tl-attempts"><summary class="tl-attempts-sum">${label}</summary>${rows}</details>`;
}

function actionFor(job, s) {
  if (s.failure) return retryComposerHtml(job, s);
  if (s.cancelled) return waitSessionButton(job, s);
  // An orchestrated step's affordances (gate, message, mark-resolved) all live in its
  // own card, which owns the wiring too.
  if (s.type === 'orchestrated') return '';
  // Only the draft pane's Approve resolves a conversational step.
  if (s.conversational) return '';
  if ((isSessionStep(s) || isWaitStep(s)) && s.state === 'waiting') {
    return sessionDoneComposerHtml(s, 'data-step-action="resume"') + waitSessionButton(job, s);
  }
  if (isSessionStep(s) || isWaitStep(s)) return waitSessionButton(job, s);
  // human_gate: the drafted write itself renders via renderWriteDraft (draftsHtml below),
  // which carries its own Accept/Propose changes/Deny buttons — nothing to add here.
  // Resolve is a manual fallback for action steps whose session subprocess
  // exited without POSTing output. It must never appear while the session is
  // still running (it's mid-investigation) nor before its slice has loaded —
  // resolving prematurely marks unfinished work done and unblocks the next
  // step. Only 'inactive' means the subprocess actually exited; absent /
  // foreground / background all mean "not ended", so keep it hidden. `declined` is
  // already terminal (isResolved() in steps/action.ts treats it the same as `resolved`) —
  // offering Resolve on top of it would read as a stray, meaningless affordance.
  if (s.type === 'action' && !isTerminalStep(s) && s.sessionId) {
    const slice = sessions.get().sessionsById.get(s.sessionId);
    if (slice?.runState !== 'inactive') return '';
    return `<button class="o-btn o-btn--primary" data-step-action="resolve">Resolve</button>`;
  }
  return '';
}

// A conversational step: the newest draft across the top, its conversation under it. Settled, the approved draft stands in for the Findings its output would otherwise be.
function conversationHtml(job, s) {
  const settled = isTerminalStep(s);
  const working = conversationWorking(s, s.sessionId && sessions.getSlice(s.sessionId));
  const view = authorDraftView(s, { working });
  // isTerminalStep also covers failed, cancelled and replan_requested; only `resolved` was approved.
  const approved = s.state === 'resolved' && !s.failure && !s.cancelled;
  const pane = authorDraftPaneHtml(view, { jobId: job.id, stepId: s.id, settled, approved });
  if (settled) return stepFeedHtml(job, s) + (s.authorDraft ? pane : '');
  return `<div class="ad-split">${pane}<div class="ad-convo">${stepFeedHtml(job, s)}</div></div>`;
}

// ── Timeline rendering (Tracked drill-in) ───────────────────────────────
// The Tracked surface's per-step renderer (both layouts, since D1 retired the
// desktop-only pane/tab system) — maps stateTone()/stateLabel() onto a
// connected-rule-and-dot shape.

function dotTone(s) {
  if (s.cancelled) return 'mute';
  if (s.failure) return 'danger';
  if (s.state === 'resolved') return 'done';
  // Terminal but not a failure — its own neutral tone, distinct from both "done" (✓) and
  // "failed" (✗).
  if (s.type === 'action' && s.state === 'declined') return 'declined';
  if (s.state === 'replan_requested') return 'replan';
  // stateTone's 'gate' only sees the step's own `state`, which a dispatch-raised draft
  // never flips (only the dispatch's own status does) — the same gap Critical 2 named in
  // focusAction/stepWaitPill, here in the timeline's own dot. Without hasUnapprovedDraft, an
  // orchestrated step parked on a dispatch's draft would draw the neutral hollow "pending"
  // ring below instead of the hot "your move" fill, on DESIGN's own "most refined thing we
  // build" (§7.7).
  if (stateTone(s) === 'gate' || hasUnapprovedDraft(s)) return 'hot';
  if (!s.sessionId && !s.childJobId && s.state === 'running') return 'pending';
  // An orchestrated step parked on CI or a dispatch can sit for hours; the busy dot
  // pulses, and DESIGN §10 says don't pulse anything that isn't live.
  if (s.type === 'orchestrated' && s.state === 'waiting') return 'pending';
  return 'busy';
}

function dotGlyph(tone) {
  if (tone === 'done') return '✓';
  if (tone === 'hot') return '!';
  if (tone === 'danger') return '✗';
  if (tone === 'declined') return '⊘';
  if (tone === 'replan') return '↻';
  if (tone === 'pending') return '◯';
  return ''; // busy — pulsing fill carries the state
}

function timeAgo(epochMs) {
  if (!epochMs) return '';
  const s = Math.max(0, Math.floor((Date.now() - epochMs) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function durationLabel(s) {
  if (!s.createdAt || !s.updatedAt || s.updatedAt <= s.createdAt) return '';
  const mins = Math.round((s.updatedAt - s.createdAt) / 60000);
  if (mins < 1) return '';
  if (mins < 60) return ` · ${mins}m`;
  return ` · ${Math.round(mins / 60)}h`;
}

function humanizeMs(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function waitSessionButton(job, s) {
  const label = waitSessionLabel(job, s);
  if (!label) return '';
  const variant = s.state === 'waiting' ? 'o-btn--default' : 'o-btn--ghost';
  return `<button class="o-btn ${variant}" data-step-action="wait-session">${escapeHtml(label)}</button>`;
}

// A parked meta.wait: its timer, or that it waits for the user, and why. The countdown is a
// per-render snapshot — it refreshes whenever the timeline repaints.
function waitBlockHtml(s) {
  if (!isWaitStep(s) || s.state !== 'waiting' || s.cancelled || s.failure) return '';
  let timer = 'Waiting for you to resume';
  if (typeof s.resumeAt === 'number') {
    const ms = s.resumeAt - Date.now();
    timer = ms > 0 ? `Continues in ~${humanizeMs(ms)}` : 'Continuing…';
  }
  const reason = typeof s.inputs?.reason === 'string' ? s.inputs.reason : '';
  return `
    <div class="tl-wait">
      <div class="tl-wait-timer">⏸ ${escapeHtml(timer)}</div>
      ${reason ? `<div class="tl-wait-reason">${escapeHtml(reason)}</div>` : ''}
    </div>`;
}

// The countdown is a per-render snapshot — it refreshes whenever the timeline repaints.
function startDelayHtml(job, s) {
  const d = startDelay(job, s, Date.now());
  if (!d) return '';
  const when = d.startAt == null
    ? `Starts ${humanizeMs(s.delaySec * 1000)} after the previous step`
    : `Starts in ${humanizeMs(d.startAt - Date.now())}`;
  return `<span class="o-pill ${launchPillClass('queued')}">${escapeHtml(when)}</span>`
    + '<button type="button" class="o-btn o-btn--ghost sm" data-step-action="start-now">Start now</button>';
}

// An ActionStep's own write drafts awaiting a decision — the exact calls it will run
// verbatim once accepted (see write-draft-card.js), editable per field. Approved drafts
// (kept in `s.drafts` forever, for inspection) are never rendered here — only what's still
// pending. In practice an ActionStep carries at most one unapproved draft at a time
// (raisedBy is always `{kind:'step'}` for this step type), but this renders every entry
// that qualifies rather than assuming that invariant holds forever.
// `isTerminalStep` guard: an ActionStep's `.failure` doesn't reset `state` (see that
// function's own doc comment), so a draft raised before a later provisioning failure can
// stay pending forever on a step that's actually dead — rendering a live Accept/Propose/
// Deny card whose every button would 409 against the server's own terminal-step guard.
function draftsHtml(s) {
  return pendingDrafts(s).map((d) => renderWriteDraft(d)).join('');
}

// The drafts this step is currently asking the user to decide — `draftAwaitsUser`, not merely
// `!approvedAt`, or the card survives its own "Propose changes" unchanged (see that predicate).
function pendingDrafts(s) {
  if (s.type !== 'action' || isTerminalStep(s)) return [];
  return (s.drafts ?? []).filter((d) => draftAwaitsUser(s, d));
}

// Token-launch-queue status for this step, on the identity row beside the action chip.
function launchBadgeHtml(job, s) {
  const badge = stepLaunchBadge(job, s.id);
  if (!badge) return '';
  return `<span class="o-pill ${launchPillClass(badge.kind)}">${escapeHtml(badge.label)}</span>`
    + (badge.kind === 'queued' ? `<button type="button" class="o-btn o-btn--primary" data-step-action="launch-now">Launch</button>` : '');
}

// ── Finished-step fold ──────────────────────────────────────────────────
// A step that is over is history, and history is the bulk of a long job: its transcript
// chip, findings, PR block and paper trail push the live step — and the planner's feed
// above it — off screen, so reading a running plan means scrolling past everything that
// already ran. A finished step therefore keeps only the three lines that identify it
// (name, description, action) until you open it. A FAILED step is excluded: its reason
// and retry composer are the whole point of the card.
//
// Which steps the user has opened is UI mode, not job state, so it lives here and survives
// the store-driven repaints of tracked/detail.js. The fold itself is an attribute flip on
// the rendered element, not a repaint — the body stays in the DOM, so toggling never churns
// the step's inline session mount (syncInlineMounts keys on the mount element's identity).
const expandedSteps = new Set();

export function stepIsFoldable(s) {
  return isTerminalStep(s) && !s.failure;
}

function setFolded(el, stepId, folded) {
  el.setAttribute('data-collapsed', folded ? 'true' : 'false');
  el.querySelector('[data-step-action="toggle-fold"]')?.setAttribute('aria-expanded', folded ? 'false' : 'true');
  if (folded) expandedSteps.delete(stepId); else expandedSteps.add(stepId);
}

function headerHtml(s, { title, foldable, folded }) {
  const inner = `
          <span class="tl-name">${escapeHtml(title)}</span>
          <span class="tl-time">${escapeHtml(timeAgo(s.updatedAt))}${escapeHtml(durationLabel(s))}</span>
          ${foldable ? '<span class="tl-fold-caret" aria-hidden="true">▾</span>' : ''}`;
  // The caret rides at the END of the row rather than in front of the name: a disclosure
  // triangle on the left would indent every finished step's title out of line with the
  // running ones.
  return foldable
    ? `<button type="button" class="tl-hdr tl-hdr--fold" data-step-action="toggle-fold" aria-expanded="${!folded}">${inner}</button>`
    : `<div class="tl-hdr">${inner}</div>`;
}

export function renderTimelineStep(job, s, index, groupPos, opts = {}) {
  const tone = dotTone(s);
  const title = s.title || s.type;
  const desc = descriptionFor(s);
  const convo = s.type === 'action' && !!s.conversational;
  const output = (s.type === 'action' && s.output && !convo) ? renderMarkdown(s.output) : '';
  // Findings are the long tail of a step — collapse them once the step is done so
  // the timeline reads as a compact list of names/descriptions, expandable on demand.
  // Live/failed steps stay open (you're actively reading the result). Native
  // <details>; open state survives repaints via repaint-ui.js's snapshotUi.
  const findingsOpen = s.state !== 'resolved';
  const groupAttr = groupPos ? ` data-group-pos="${groupPos}"` : '';
  // An orchestrated step's session mount is rendered by the card itself, so its composer can
  // sit directly under the transcript tail — see orchestrated-card.js's own header comment.
  const orchestrated = s.type === 'orchestrated';
  const action = actionFor(job, s);
  const foldable = stepIsFoldable(s);
  const folded = foldable && !expandedSteps.has(s.id);
  const launch = launchBadgeHtml(job, s) + startDelayHtml(job, s);
  return `
    <div class="tl-step" data-step-id="${escapeHtml(s.id)}" data-cancelled="${!!s.cancelled}" data-collapsed="${folded}"${groupAttr}>
      <div class="tl-dot" data-tone="${tone}">${dotGlyph(tone)}</div>
      <div class="tl-content">
        ${headerHtml(s, { title, foldable, folded })}
        ${desc ? `<div class="tl-summary">${escapeHtml(desc)}</div>` : ''}
        ${orchestrated ? (foldable ? identRowHtml(s, { folded: true }) : '') : identRowHtml(s, { launch })}
        <div class="tl-body">
          ${s.failure ? `<div class="tl-failure">${escapeHtml(s.failure.reason ?? 'Step failed')}</div>` : ''}
          ${s.state === 'replan_requested' ? `<div class="tl-replan">Asked for a replan: ${escapeHtml(s.replanRequest?.reason ?? '')}</div>` : ''}
          ${attemptsHtml(s)}
          ${waitBlockHtml(s)}
          ${childJobHtml(s)}
          ${draftsHtml(s)}
          ${orchestrated ? '' : convo ? conversationHtml(job, s) : stepFeedHtml(job, s)}
          ${orchestrated ? renderOrchestratedCard(s, { job, launch }) : ''}
          ${output ? `<details class="plan-findings tl-findings"${findingsOpen ? ' open' : ''}><summary class="tl-findings-sum"><span class="plan-findings-label o-microhead">Findings</span><span class="tl-findings-caret" aria-hidden="true">▾</span></summary><div class="step-findings md-body">${output}</div></details>` : ''}
          ${action ? `<div class="step-actions">${action}</div>` : ''}
        </div>
      </div>
      ${opts.editTools ?? ''}
    </div>
  `;
}

export function wireTimelineStep(el, job, s) {
  el.querySelectorAll('[data-step-action]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const kind = btn.getAttribute('data-step-action');
      if (kind === 'toggle-fold') setFolded(el, s.id, el.getAttribute('data-collapsed') !== 'true');
      else if (kind === 'resolve') void work.resolveStep(job.id, s.id);
      else if (kind === 'launch-now') void work.launchStep(job.id, s.id).catch((err) => alert(`Launch failed: ${err?.message ?? err}`));
      else if (kind === 'resume') void markSessionDone(job.id, s.id, el);
      else if (kind === 'start-now') void work.startStepNow(job.id, s.id).catch((err) => alert(`Start failed: ${err?.message ?? err}`));
      else if (kind === 'wait-session') openWaitStepSession(job, s);
      else if (kind === 'open-child') nav.select('tracked', btn.getAttribute('data-child-id'));
      else if (kind === 'retry') {
        const ta = el.querySelector('[data-composer="step-retry"] textarea');
        void work.retryStep(job.id, s.id, (ta?.value ?? '').trim() || undefined)
          .catch((err) => alert(`Retry failed: ${err?.message ?? err}`));
      }
      else if (kind === 'resume-step') {
        void work.resumeStep(job.id, s.id)
          .catch((err) => alert(`Resume failed: ${err?.message ?? err}`));
      }
      else if (kind === 'take-wheel' || kind === 'hand-back') {
        const sessionId = btn.getAttribute('data-wheel-session');
        if (!sessionId) return;
        const taking = kind === 'take-wheel';
        // The re-enable matters only on failure: a successful call broadcasts
        // work_job_changed, which repaints the card and discards this element.
        btn.disabled = true;
        void sessionsApi.setInteractive(sessionId, taking)
          .catch((err) => alert(`${taking ? 'Drive' : 'Hand back'} failed: ${err?.message ?? err}`))
          .finally(() => { btn.disabled = false; });
      }
    });
  });
  pendingDrafts(s).forEach((d) => wireWriteDraft(el, { jobId: job.id, stepId: s.id, draft: d }));
  if (s.type === 'orchestrated') wireOrchestratedCard(el, s, { job });
  if (s.type === 'action' && s.conversational) bindAuthorDraftPane(el, job.id, s.id);
}

export function computeGroupPositions(steps) {
  const positions = [];
  let i = 0;
  while (i < steps.length) {
    const key = steps[i].parallelGroup ?? `__solo_${i}`;
    let j = i;
    while (j < steps.length && (steps[j].parallelGroup ?? `__solo_${j}`) === key) j++;
    const count = j - i;
    for (let k = i; k < j; k++) {
      if (count === 1) positions[k] = undefined;
      else if (k === i) positions[k] = 'open';
      else if (k === j - 1) positions[k] = 'close';
      else positions[k] = 'mid';
    }
    i = j;
  }
  return positions;
}
