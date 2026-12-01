// Tracked-list view-model: buckets jobs by attention priority, and derives the
// single "what should the user do next" focus action for a job's right rail.

import { needsYou, stepNeedsYou, hasUnapprovedDraft, isTerminalStep, isTerminalJob, draftAwaitsUser } from './work-predicates.js';
import { conversationalLabel } from './author-draft.js';

const NO_LIVE = { orchestrator: false, stepIds: [] };

function liveOf(j) { return j.live ?? NO_LIVE; }
function liveStepIds(j) { return new Set(liveOf(j).stepIds); }

function isBacklog(j) {
  return j.state === 'planning' && !j.orchestratorSessionId && (j.steps ?? []).length === 0;
}

function hasLiveSession(j) {
  const l = liveOf(j);
  return l.orchestrator || l.stepIds.length > 0;
}

// An orchestrated step in its implement phase whose session has finished (its id is
// absent from live.stepIds) but no PR exists yet — the uncommitted diff is waiting for
// the user to review and push. This is the one "needs you" case state alone can't tell
// from "still coding", so it lives here (where job.live is available), not in
// the pure stepNeedsYou.
export function implementAwaitingPush(j) {
  const liveIds = liveStepIds(j);
  return (j.steps ?? []).find((s) =>
    !s.cancelled && s.type === 'orchestrated' && s.phase === 'implement'
    && !s.pr?.prUrl && s.sessionId && !liveIds.has(s.id));
}

// One status per job — what the tracked row's icon shows, and what trackedGroups buckets on.
// `queued` is a `waiting` job the token queue is holding back from launching; the groups fold
// it into Waiting, the row icon keeps it apart.
export function jobStatus(j) {
  if (j.state === 'done' || j.state === 'abandoned') return 'done';
  // A failed job is terminal but actionable (Retry) — the ball is in the user's court.
  if (j.state === 'failed') return 'failed';
  if (isBacklog(j)) return 'backlog';
  // Running wins over needs-you: a job leaves Running only once its sessions complete.
  if (hasLiveSession(j)) return 'running';
  if (needsYou(j) || implementAwaitingPush(j)) return 'needs-you';
  if (jobLaunchBadge(j)?.kind === 'queued') return 'queued';
  return 'waiting';
}

export function trackedGroups(jobs = []) {
  const g = { running: [], needsYou: [], waiting: [], backlog: [], done: [] };
  const bucket = { done: 'done', failed: 'needsYou', backlog: 'backlog', running: 'running', 'needs-you': 'needsYou', queued: 'waiting', waiting: 'waiting' };
  for (const j of jobs) if (!j.parentRef) g[bucket[jobStatus(j)]].push(j);
  return g;
}

// The tracked column's own ordering: one flat list of everything still live, most
// recently active first, with Done kept as its own group. Bucketing the live jobs by
// attention (Running / Needs you / Waiting / Backlog) sank the job the user was actually
// working on to the bottom of the column the moment it parked on CI or a dispatch, since
// "Waiting" sits under both groups above it. The groups were also the only thing telling
// running from parked from queued, so the row icon now carries that instead (jobStatus).
export function trackedRows(jobs = []) {
  const active = [], done = [];
  for (const j of jobs) {
    if (j.parentRef) continue;
    if (j.state === 'done' || j.state === 'abandoned') done.push(j);
    else active.push(j);
  }
  active.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return { active, done };
}

function waitingStep(job) {
  const driven = new Set(job.live?.interactiveSessionIds ?? []);
  return (job.steps ?? []).find((s) => !s.cancelled && stepNeedsYou(s, driven));
}

function liveStep(job) {
  const liveIds = liveStepIds(job);
  return (job.steps ?? []).find((s) => !s.cancelled && liveIds.has(s.id));
}

function failedStep(job) {
  return (job.steps ?? []).find((s) => !s.cancelled && s.failure);
}

function replanRequestedStep(job) {
  return (job.steps ?? []).find((s) => !s.cancelled && !s.failure && s.state === 'replan_requested');
}

// Mirrors AUTH_STOP_ERRORS (src/work/job-liveness.ts): the stalls a sign-in resumes on its own.
const AUTH_STOP_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed']);
const STOP_ERROR_LABEL = { rate_limit: 'a rate limit', overloaded: 'an overloaded API', billing_error: 'a billing error' };

// One line for the places that have no room for stalledFocus's card: the cockpit row and the
// step feed's parked chip.
export function stallText(st) {
  return AUTH_STOP_ERRORS.has(st.error)
    ? 'Claude needs re-authorizing'
    : `Stopped on an API error (${String(st.error).replace(/_/g, ' ')})`;
}

function stalledFocus(job, st) {
  const step = st.stepId ? (job.steps ?? []).find((s) => s.id === st.stepId) : null;
  const who = !st.stepId ? 'The planner' : st.dispatchId ? `A session dispatched by ${step?.title ?? 'a step'}` : (step?.title ?? 'A step');
  if (AUTH_STOP_ERRORS.has(st.error)) {
    return {
      title: 'Claude needs re-authorizing',
      description: `${who} stopped because Claude's sign-in lapsed. It picks up where it left off once you sign in again.`,
      cta: { label: 'Sign in', action: 'claude-auth' },
    };
  }
  const label = STOP_ERROR_LABEL[st.error] ?? `an API error (${String(st.error).replace(/_/g, ' ')})`;
  return {
    title: 'Stopped on an API error',
    description: `${who} stopped on ${label}. Resuming continues the same session where it left off.`,
    cta: { label: 'Resume', action: 'resume-stalled' },
  };
}

export function focusAction(job) {
  // First: nothing else on the job moves until this session does, and the job otherwise reads
  // as merely idle.
  const stall = job.stalls?.[0];
  if (stall && !isTerminalJob(job)) return stalledFocus(job, stall);
  if (job.state === 'plan_pending_review') {
    return {
      title: 'Review the plan',
      description: `${(job.steps ?? []).length || 'The'} steps are proposed and waiting for your approval.`,
      cta: { label: 'Review plan', action: 'review-plan' },
    };
  }
  const asking = replanRequestedStep(job);
  if (asking && job.state === 'planning') {
    return {
      title: 'Replanning',
      description: `${asking.title} asked for a replan: ${asking.replanRequest?.reason ?? 'no reason given'}`,
      cta: { label: 'View', action: 'none' },
    };
  }

  const step = waitingStep(job);
  if (step) {
    // A dispatch-raised draft never sets the PARENT step's `state` to
    // `gate_pending_approval` (only the dispatch's own `status` flips to
    // `awaiting_approval`) — `hasUnapprovedDraft` is what catches that case; the
    // state check alone would fall through to the meta.session branch below and offer
    // "Done", which only a meta.session can take.
    if (step.state === 'gate_pending_approval' || hasUnapprovedDraft(step)) {
      return {
        title: 'Approval required',
        description: step.type === 'orchestrated'
          ? (step.gate?.question || `${step.title} is holding a move that needs your OK.`)
          : `${step.title} is an external write that needs your OK before it runs.`,
        cta: { label: 'Review', action: 'review-gate', stepId: step.id },
      };
    }
    if (step.conversational) {
      return {
        title: conversationalLabel(step),
        description: step.authorDraft
          ? `${step.title} — read the draft and approve it, or reply to change it.`
          : `${step.title} — Claude is waiting on your reply.`,
        cta: { label: step.authorDraft ? 'Review draft' : 'Reply', action: 'review-draft', stepId: step.id },
      };
    }
    if (step.action === 'meta.session') {
      return {
        title: 'Your session',
        description: step.inputs?.reason ? String(step.inputs.reason) : `${step.title} — mark it done when you're finished.`,
        cta: { label: 'Done', action: 'resume-wait', stepId: step.id },
      };
    }
    if (step.action === 'meta.wait') {
      return {
        title: 'On hold',
        description: step.inputs?.reason ? String(step.inputs.reason) : `${step.title} is holding until you resume.`,
        cta: { label: 'Resume', action: 'resume-wait', stepId: step.id },
      };
    }
    // The rest is a session the user took the wheel on: theirs to drive, nothing to click here.
    return {
      title: 'Your turn',
      description: `You took the wheel on ${step.title}.`,
      cta: { label: 'View', action: 'none' },
    };
  }

  const awaiting = implementAwaitingPush(job);
  if (awaiting) {
    return {
      title: 'Review the diff',
      description: `${awaiting.title} finished — review the changes and push.`,
      cta: { label: 'Review diff', action: 'review-diff', stepId: awaiting.id },
    };
  }

  const failed = failedStep(job);
  if (job.state === 'failed' || failed) {
    return {
      title: 'Job failed',
      description: failed?.failure?.reason ?? job.description ?? 'Something went wrong.',
      cta: { label: 'Retry', action: 'retry', stepId: failed?.id },
    };
  }

  const running = liveStep(job);
  if (running) {
    return {
      title: 'In progress',
      description: `${running.title} is running.`,
      cta: { label: 'Watch', action: 'watch', stepId: running.id, sessionId: running.sessionId },
    };
  }

  if (job.state === 'done') {
    return { title: 'Done', description: 'All steps resolved.', cta: { label: 'View', action: 'none' } };
  }

  if (job.state === 'abandoned') {
    return { title: 'Abandoned', description: 'This job was abandoned.', cta: { label: 'View', action: 'none' } };
  }

  return { title: 'Waiting', description: 'Waiting on CI, review, or the orchestrator.', cta: { label: 'View', action: 'none' } };
}

// ── Orchestrated steps ───────────────────────────────────────────────────
// Everything components/work/orchestrated-card.js needs to draw one controller-owned
// step, derived from the raw step snapshot alone. No DOM, no store reads.

// The controller's own phase vocabulary (actions/code/orchestrate-pr/SKILL.md is the
// authority for what a live controller reports; storage/jobs-migrate.ts only for what a
// migrated open-pr step landed on). An unrecognized phase is still shown — a controller
// may coin its own — just without a curated label.
// code.orchestrate-review's own phase ladder (actions/code/orchestrate-review/SKILL.md §3):
// triage, lenses, synthesis, review_pending, resolutions_checked, resolutions_pending,
// verdict_submitted, verdict_pending, watching. Merged into the same map as code.orchestrate-pr's
// — the two controllers never share a step, so there's no collision risk.
const PHASE_LABEL = {
  spec: 'Spec',
  plan: 'Plan',
  implement: 'Implement',
  review: 'Review',
  pr_open: 'PR open',
  pr_comments: 'PR comments',
  conflict: 'Conflict',
  merged: 'Merged',
  failed: 'Failed',
  triage: 'Triage',
  lenses: 'Review lenses',
  synthesis: 'Synthesis',
  review_pending: 'Review pending',
  resolutions_checked: 'Resolutions checked',
  resolutions_pending: 'Resolutions pending',
  verdict_submitted: 'Verdict submitted',
  verdict_pending: 'Verdict pending',
  watching: 'Watching',
};

// code.orchestrate-review's own artifact keys (SKILL.md §3's `artifacts` row): `lenses` and
// `review` are the controller's own working notes; `postedReview`/`resolutions`/`verdict` are
// written by the bound rounds it dispatches into. "Review" alone reads as ambiguous inside a
// card whose whole subject is reviewing a PR — "Draft review" vs "Posted review" disambiguates
// the synthesized-but-unposted comment set from what actually landed on GitHub.
// `implPlan` is "Plan", not "Implementation plan": the labels render as chips sitting side
// by side on one strip, where "Implementation plan" and "Implementation" differ by a single
// trailing word and read as the same chip at a glance. The step's own status line already
// says Plan/Implement, so the short form loses nothing.
const ARTIFACT_LABEL = {
  memo: 'Memo',
  spec: 'Spec',
  implPlan: 'Plan',
  implementation: 'Implementation',
  lenses: 'Review lenses',
  review: 'Draft review',
  postedReview: 'Posted review',
  resolutions: 'Resolution check',
  verdict: 'Verdict',
};

// 'awaiting_approval' is a dispatch that raised its own write draft and is parked for the
// user — same "your move" semantics as a gate, so it gets the warn tone rather than sitting
// untoned next to running/done/failed.
const DISPATCH_TONE = { running: 'investigate', done: 'ok', failed: 'danger', awaiting_approval: 'warn' };

function humanizeKey(k) {
  const spaced = String(k).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

// An artifact key is whatever string the controller passed to submit_step_progress —
// arbitrary, not a CSS identifier. Derive a safe class token from it so the renderer never
// has to sanitize (or, worse, trust) a key it interpolates into `class="..."`. Collisions
// have to be broken too: tracked/detail.js keys each <details>'s open/closed state off its
// className, so two keys normalising to the same slug would share one disclosure and toggle
// each other.
function slugOf(k, taken) {
  const base = String(k).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'artifact';
  if (!taken) return base;
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  taken.add(slug);
  return slug;
}

export function phaseLabelOf(s) {
  if (!s.phase) return '';
  return PHASE_LABEL[s.phase] ?? humanizeKey(s.phase);
}

// "Mark resolved" is one button doing three different jobs, so it reads as an undifferentiated
// "give up" action unless the label/hint names which job applies here:
//  - a FAILED step: correcting it in place is now the first move — Edit and Cancel both accept
//    a failed step (engine.ts's stepAcceptsEdits), and an edit re-runs it automatically. Mark
//    resolved is what's left for a step whose failure isn't in its inputs at all, or whose
//    workspace is pinned to a worktree that already provisioned: it force-clears `.failure`
//    (engine.ts's markStepResolved) and unblocks the group so a replacement can be inserted.
//  - code.orchestrate-review's `until: "closed"` vigil (phase `watching`, SKILL.md row 12):
//    ending it here is the sanctioned way to close out a review the user is satisfied with,
//    not an emergency measure — same button, different meaning.
//  - anything else: the generic rescue for a step whose session died mid-run.
function markResolvedInfo(s) {
  if (s.state === 'failed') {
    return {
      label: 'Mark resolved — skip this step',
      hint: 'Retrying reuses the same inputs — edit the step instead if the inputs were wrong, and it re-runs on its own. Marking it resolved unblocks the plan so you can add a corrected step below.',
    };
  }
  if (s.phase === 'watching') {
    return {
      label: 'Mark resolved — end review',
      hint: 'Ending the watch here is expected once you\'re satisfied with the outcome, not an emergency action.',
    };
  }
  return { label: 'Mark resolved', hint: '' };
}

// The one sentence saying what the controller is doing right now: what it's parked on, what
// the dispatch it's currently running is off doing, or — with nothing more specific to say —
// the phase it's in. Null when there's nothing to report.
//
// Where the step's own facts answer that (a stall, a pending approval, what the PR watcher
// recorded), they pick the label, glyph and tone, and the controller's `waitingOn.reason` drops
// to `detail`. Prose free-text can't carry a glyph — "PR #2029 is ready to merge." reads as
// ready only to a human — so it labels a step only when nothing structured describes it.
//
// This is what the inline feed shows in place of a transcript tail once the controller's own
// session goes quiet, in the same slot a finished action step shows "✓ Finished in 10m37s"
// (components/work/session-terminal-chip.js). It had its own row above the feed, which meant
// a parked controller stated its status twice — once as prose, once as two lines of stale
// transcript that were the last thing it said before parking.
//
// The phase is LAST on purpose. It used to be a pill on the identity row, restating what the
// PR block says a row below — "PR open" above a block whose whole existence says the PR is
// open. Down here it loses to anything more specific and survives only for the cases nothing
// else covers: the pre-PR spec/plan phases, and code.orchestrate-review's own ladder
// (triage → lenses → synthesis → watching), which the PR block says nothing about.
//
// `kind` splits the two reasons a controller has nothing streaming, which read identically
// as prose but must not render identically: 'parked' has stopped and is waiting on something
// with no work in flight; 'starting' has been handed work and is on its way back.
function statusOf(s) {
  // An API error ended the turn: the step still reads `running`, which would otherwise paint
  // "Picking up a PR update" with animated dots over a session that will never move on its own.
  // `stall` is attached per session by tracked/session-mounts.js from the job's live stalls.
  if (s.stall) return parked('!', 'warn', stallText(s.stall));
  if (s.state === 'gate_pending_approval' || hasUnapprovedDraft(s)) {
    return parked('?', 'warn', 'Needs your approval', s.gate?.question);
  }
  const reason = s.waitingOn?.reason;
  if (s.state === 'waiting') {
    // Outranks the PR's own state: "Ready to merge" over unpushed review fixes is the controller waiting on you
    if (s.pr?.hasUnpushedWork && !s.waitingOn?.untilAllDispatchesDone) return parked('↑', null, 'Waiting for push', reason);
    const pr = prStatusOf(s);
    if (pr) return { ...pr, kind: 'parked', detail: reason ?? null };
    // Row 8: implemented, no PR, parked until the branch lands on origin.
    if (!s.pr?.prUrl && s.waitingOn?.events?.includes('head-moved')) return parked('↑', null, 'Waiting for push', reason);
    return parked('⏸', null, reason ?? 'Waiting');
  }
  const running = (s.dispatches ?? []).find((d) => d.status === 'running');
  if (running?.brief) return parked('»', null, running.brief);
  // A `running` step with nothing streaming is mid-resume, NOT parked. Delivering an inbox
  // item sets `state: 'running'` and clears `waitingOn` (drainForDelivery) the instant it
  // lands, while resumeControllerRound still has a worktree to provision and the launch
  // governor to clear — seconds to minutes later. Falling through to the phase label here is
  // what made review comments sent from the git view read as "nothing happened": the feed
  // painted "⏸ Implement", which is character-for-character what a step parked for an hour
  // shows. Say what actually just happened instead.
  if (s.state === 'running') return { kind: 'starting', text: resumingTextOf(s), glyph: null, tone: null, detail: null };
  const pr = prStatusOf(s);
  if (pr) return { ...pr, kind: 'parked', detail: null };
  const phase = phaseLabelOf(s);
  return phase ? parked('⏸', null, phase) : null;
}

// The job-list row's version of statusOf: one step speaks for the job. A step that needs the
// user (stalled, or holding an approval) wins, else the first open controller. Action steps
// carry no PR facts and no controller sentence, so they have nothing to add here. Only the
// `parked` kind: a step that is mid-resume reads as Running on the row already.
export function jobStepStatus(job) {
  const stallFor = (s) => job.stalls?.find((st) => st.sessionId === s.sessionId);
  const open = (job.steps ?? []).filter((s) => s.type === 'orchestrated' && !s.cancelled && !isTerminalStep(s) && s.sessionId);
  const step = open.find((s) => stallFor(s) || s.state === 'gate_pending_approval' || hasUnapprovedDraft(s)) ?? open[0];
  if (!step) return null;
  const st = statusOf({ ...step, stall: stallFor(step) });
  return st?.kind === 'parked' ? st : null;
}

function parked(glyph, tone, text, detail = null) {
  return { kind: 'parked', glyph, tone, text, detail: detail && detail !== text ? detail : null };
}

// What the PR itself says, read off the watcher's facts rather than the controller's prose, in
// the order code.orchestrate-pr's ladder (SKILL.md §3) acts on them: a conflict blocks CI, a red
// check blocks review, and only green + approved is ready. `mergeable: 'unknown'` is common and
// flaps on an idle PR, so readiness asks only that it isn't conflicting. Not covered: unanswered
// comments, which need the daemon's own GitHub identity to tell yours from theirs and the step
// doesn't carry it.
function prStatusOf(s) {
  const pr = s.pr;
  if (!pr?.prUrl) return null;
  if (pr.prState === 'merged') return { glyph: '✓', tone: 'ok', text: 'Merged' };
  if (pr.prState === 'closed') return { glyph: '⊘', tone: null, text: 'PR closed' };
  // code.orchestrate-review watches somebody else's PR: its road to merge isn't this step's
  // status, its own review phases are.
  if (s.workspace?.kind === 'readonly') return null;
  if (pr.mergeable === 'conflicting') return { glyph: '≠', tone: 'warn', text: 'Merge conflicts' };
  if (pr.ciState === 'failure') return { glyph: '✗', tone: 'warn', text: 'CI failing' };
  if (pr.reviewState === 'changes_requested') return { glyph: '✎', tone: 'warn', text: 'Changes requested' };
  // No CI at all leaves ciState unset; an approval is then all a merge waits on.
  if (pr.reviewState === 'approved' && (pr.ciState ?? 'success') === 'success') return { glyph: '→', tone: 'ok', text: 'Ready to merge' };
  if (pr.ciState === 'pending') return { glyph: '◌', tone: null, text: 'CI running' };
  if (pr.reviewState === 'review_required') return { glyph: '⏸', tone: null, text: 'Awaiting review' };
  return { glyph: '⏸', tone: null, text: 'PR open' };
}

// `lastDelivered` is what drainForDelivery handed this round (persisted on the step so a cold
// resume still shows what woke it), so it can name the trigger rather than saying a bare
// "Resuming" — the one thing the user actually wants confirmed is that their message landed.
function resumingTextOf(s) {
  const delivered = s.lastDelivered ?? [];
  if (delivered.some((i) => i.kind === 'user-message')) return 'Picking up your message';
  if (delivered.some((i) => i.kind === 'dispatch-done')) return 'Picking up a finished dispatch';
  if (delivered.some((i) => i.kind === 'external')) return 'Picking up a PR update';
  return 'Resuming';
}

export function orchestratedRows(step) {
  const s = step ?? {};
  const artifacts = s.artifacts ?? {};
  const takenSlugs = new Set();
  const artifactRows = [
    ...(s.memo ? [{ key: 'memo', slug: slugOf('memo', takenSlugs), label: ARTIFACT_LABEL.memo, body: s.memo }] : []),
    ...Object.entries(artifacts)
      // `commitMessage` is a form pre-fill for the diff overlay's commit box, not a document to
      // browse — and being written last, a chip for it would also steal the `latest` mark below
      // from `implementation`, which is the one that says what the round actually did.
      .filter(([key, body]) => key !== 'commitMessage' && typeof body === 'string' && body.trim())
      .map(([key, body]) => ({ key, slug: slugOf(key, takenSlugs), label: ARTIFACT_LABEL[key] ?? humanizeKey(key), body })),
  ].map((a) => ({ ...a, latest: false }));
  // The artifacts render as one strip of chips, in the order the controller produced them,
  // and the last one is what it just wrote — worth a mark while the step is still moving.
  // On a settled step "most recent" is only trivia, so the mark comes off.
  const settled = !!s.cancelled || s.state === 'resolved' || s.state === 'failed';
  if (!settled && artifactRows.length) artifactRows[artifactRows.length - 1].latest = true;

  const drafts = s.drafts ?? [];
  // isTerminalStep guard is defense-in-depth, not the primary line: settleOrchestratedStep
  // (engine.ts) already drops an orchestrated step's non-approved drafts on every settle
  // path (failed/resolved/cancelled), unlike an ActionStep's own drafts, which nothing
  // prunes (see step-card.js's draftsHtml, which needs this same guard for real). Kept here
  // anyway so this file doesn't silently start relying on that backend invariant holding
  // forever, and so it doesn't look like an asymmetric oversight next to draftsHtml's guard.
  //
  // `draftAwaitsUser` is the other half, and it is not optional — a draft the user has already
  // sent back is still `!approvedAt`, and rendering it would put the decision card back up
  // unchanged after the click. See that predicate for the full account.
  const draftFor = (raisedByKind, dispatchId) => (isTerminalStep(s) ? null : drafts.find((d) =>
    draftAwaitsUser(s, d) && d.raisedBy?.kind === raisedByKind
    && (raisedByKind !== 'dispatch' || d.raisedBy.dispatchId === dispatchId)) ?? null);

  const status = statusOf(s);
  return {
    statusLine: status?.text ?? null,
    statusKind: status?.kind ?? null,
    statusGlyph: status?.glyph ?? null,
    statusTone: status?.tone ?? null,
    statusDetail: status?.detail ?? null,
    dispatchRows: (s.dispatches ?? []).map((d) => ({
      id: d.id,
      action: d.action,
      brief: d.brief ?? '',
      status: d.status,
      tone: DISPATCH_TONE[d.status] ?? '',
      sessionId: d.sessionId ?? null,
      failure: d.failure ?? null,
      // A dispatch parked at `awaiting_approval` raised this itself — rendered inside the
      // dispatch's own row (orchestrated-card.js), never hoisted to the controller's gate.
      draft: draftFor('dispatch', d.id),
    })),
    artifactRows,
    // `s.gate` is the controller's OWN voluntary ask (a `gate` NextMove) — a distinct,
    // still-current mechanism from a write draft, and the two can share `state:
    // 'gate_pending_approval'` (submitDraft sets the same state for a `controller`-raised
    // draft). Gating this purely on `s.gate` being set, not on `state`, is what keeps a
    // controller-raised draft from rendering as a hollow, empty "gate" card here — its real
    // content (calls/summary/evidence) is `controllerDraft` below instead.
    gate: s.gate
      ? {
        draft: s.gate.draft ?? '',
        question: s.gate.question ?? '',
        ...(Array.isArray(s.gate.choices) ? { choices: s.gate.choices } : {}),
        feedback: s.gateFeedback ?? [],
      }
      : null,
    // The controller's own pending write draft (raisedBy: {kind:'controller'}) — distinct
    // from a dispatch's (folded into dispatchRows above) and from the voluntary `gate` above.
    controllerDraft: draftFor('controller'),
    // The manual fallback for a controller whose session died mid-step — and, since engine.ts's
    // markStepResolved explicitly clears `.failure` on the way to 'resolved', also the escape
    // for a FAILED step that Edit/Cancel can't reach once a session ever ran (see
    // markResolvedInfo above). Never offered once the step has already settled — resolving a
    // resolved step is a no-op that reads as a bug.
    canMarkResolved: !s.cancelled && s.state !== 'resolved',
    markResolved: markResolvedInfo(s),
  };
}

// ── Token-launch queue status ────────────────────────────────────────────
// Pure derivation from a job's server-attached `launchStatus` (routes/jobs.ts's
// serializeJob → engine.launchStatusFor). No DOM, no fetch — callers pass the
// raw job/step LaunchState in.

export function launchBadge(status) {
  if (!status || status.state === 'idle') return null;
  if (status.state === 'running') return { label: 'Running', kind: 'running' };
  return { label: `Queued — ${status.reason}`, kind: 'queued' };
}

export function jobLaunchBadge(job) {
  return launchBadge(job.launchStatus?.job);
}

export function stepLaunchBadge(job, stepId) {
  return launchBadge(job.launchStatus?.steps?.[stepId]);
}

export function isHighPriority(job) {
  return !!job.highPriority;
}

// "Sessions on this job" for the focus rail — every session id the job has ever
// spawned (orchestrator, per-step, per-thread edit), deduped, most-recent-looking
// first. Purely derived from job state; no fetch.
export function sessionsOnJob(job) {
  const out = [];
  const seen = new Set();
  const push = (sessionId, label, running) => {
    if (!sessionId || seen.has(sessionId)) return;
    seen.add(sessionId);
    out.push({ sessionId, label, running });
  };
  for (const s of job.steps ?? []) {
    if (s.cancelled) continue;
    for (const d of s.dispatches ?? []) {
      push(d.sessionId, d.action, d.status === 'running');
    }
    const label = s.type === 'orchestrated' ? s.controller : (s.action ?? s.type);
    const running = !!s.sessionId && !s.failure && s.state !== 'resolved' && s.state !== 'failed';
    push(s.sessionId, label, running);
  }
  // A step-review runs the orchestrator while the job stays `executing`, so the
  // review gate counts as running too.
  if (job.orchestratorSessionId) {
    push(job.orchestratorSessionId, 'orchestrator', job.state === 'planning' || !!job.reviewingStepId);
  }
  return out.reverse();
}
