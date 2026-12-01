// Cockpit board view-model: every open job, every un-archived manual session, and the non-job
// attention items, as fixed-grammar rows ordered by when dc last touched them. Zero DOM.

import { isTerminalStep, draftAwaitsUser, planIsLive } from './work-predicates.js';
import { implementAwaitingPush, orchestratedRows, phaseLabelOf } from './tracked.js';
import { cockpitInbox } from './cockpit.js';
import { conversationalLabel, conversationWorking } from './author-draft.js';
import { shortName } from '../utils/formatting.js';
import { sessionState, sessionSignals } from './session-state.js';

export const OPENABLE = new Set(['plan-review', 'gate', 'draft', 'failed', 'wait', 'stall', 'driven', 'conversation']);

// Whether a row action is waiting on the user. A conversation Claude is still replying in stays an
// action (its body keeps its mount) but asks nothing until the turn ends.
export const asksUser = (a) => !a.working;

// A child job's summary opens on its root's row when anything it carries would open on its own.
export function isOpenable(a) {
  return OPENABLE.has(a.kind) || (a.kind === 'child' && (a.actions ?? []).some((c) => OPENABLE.has(c.kind)));
}

const OTHER_KINDS = new Set(['routine-failed', 'action-proposal', 'schedule-proposal']);
const OTHER_KIND_LABEL = { 'routine-failed': 'routine', 'action-proposal': 'skill', 'schedule-proposal': 'schedule' };
// Mirrors AUTH_STOP_ERRORS (src/work/job-liveness.ts): the stalls a sign-in resumes on its own.
const AUTH_STOP_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed']);
const STOP_LABEL = { rate_limit: 'rate limit', overloaded: 'API overloaded', billing_error: 'billing error' };
const NO_LIVE = { orchestrator: false, stepIds: [], sessionIds: [], interactiveSessionIds: [] };

function stepAction(s) {
  return s.type === 'action' ? s.action : (s.boundAction ?? s.controller);
}

function failureReason(f) {
  return typeof f === 'string' ? f : (f?.reason ?? 'failed');
}

function jobSessionIds(j) {
  const ids = [j.orchestratorSessionId];
  for (const s of j.steps ?? []) {
    ids.push(s.sessionId);
    for (const d of s.dispatches ?? []) ids.push(d.sessionId);
  }
  return ids.filter(Boolean);
}

function jobFeeds(j) {
  const live = new Set((j.live ?? NO_LIVE).sessionIds ?? []);
  const feeds = [];
  if (j.orchestratorSessionId && live.has(j.orchestratorSessionId)) {
    feeds.push({ sessionId: j.orchestratorSessionId, stepId: null, repo: null, action: 'meta.orchestrate' });
  }
  for (const s of j.steps ?? []) {
    if (s.cancelled) continue;
    const repo = s.workspace?.repoCwd ? shortName(s.workspace.repoCwd) : null;
    if (s.sessionId && live.has(s.sessionId)) feeds.push({ sessionId: s.sessionId, stepId: s.id, repo, action: stepAction(s) });
    for (const d of s.dispatches ?? []) {
      if (d.status === 'running' && d.sessionId && live.has(d.sessionId)) {
        feeds.push({ sessionId: d.sessionId, stepId: s.id, repo, action: d.action });
      }
    }
  }
  return feeds;
}

function jobActions(j, pendingApprovals, openingWaits) {
  const out = [];
  const live = j.live ?? NO_LIVE;
  const driven = new Set(live.interactiveSessionIds ?? []);
  const liveSteps = new Set(live.stepIds ?? []);
  if (j.state === 'plan_pending_review') out.push({ kind: 'plan-review' });
  const stall = (j.stalls ?? [])[0];
  if (stall) out.push({ kind: 'stall', auth: AUTH_STOP_ERRORS.has(stall.error), error: stall.error });
  for (const s of j.steps ?? []) {
    if (s.cancelled) continue;
    if (s.failure && !liveSteps.has(s.id)) out.push({ kind: 'failed', stepId: s.id, reason: failureReason(s.failure) });
    if (isTerminalStep(s)) continue;
    if (s.sessionId && driven.has(s.sessionId)) { out.push({ kind: 'driven', stepId: s.id, sessionId: s.sessionId }); continue; }
    if (s.type === 'orchestrated' && s.gate) out.push({ kind: 'gate', stepId: s.id, phase: s.phase ?? null, question: s.gate.question ?? '' });
    for (const d of s.drafts ?? []) if (draftAwaitsUser(s, d)) out.push({ kind: 'draft', stepId: s.id, draftId: d.id });
    // Not a `wait`: its Done would end a conversation only an approved draft may end. Kept while
    // Claude replies too — every message the user sends from this body flips the step to
    // `running`, and dropping the action then would tear the conversation out from under them.
    // `working` keeps that turn from counting as needing the user.
    if (s.type === 'action' && s.conversational && s.sessionId && (s.state === 'waiting' || s.state === 'running')) {
      const working = conversationWorking(s);
      out.push({
        kind: 'conversation', stepId: s.id, sessionId: s.sessionId, working,
        label: working ? 'Claude is replying' : conversationalLabel(s), version: s.authorDraft?.version ?? null,
      });
      continue;
    }
    if (s.type === 'action' && s.state === 'waiting' && s.resumeAt == null) {
      out.push({
        kind: 'wait', stepId: s.id, hold: s.action === 'meta.wait', reason: s.inputs?.reason ? String(s.inputs.reason) : '',
        session: s.manualSession ?? null, opening: openingWaits.has(`${j.id}:${s.id}`),
      });
    }
  }
  const push = implementAwaitingPush(j);
  if (push) out.push({ kind: 'push', stepId: push.id, sessionId: push.sessionId });
  if (j.state === 'failed' && !out.some((a) => a.kind === 'failed')) {
    out.push({ kind: 'failed', stepId: null, reason: j.failure?.reason ?? 'Job failed' });
  }
  const mine = new Set(jobSessionIds(j));
  for (const a of pendingApprovals) {
    if (mine.has(a.sessionId) && !a.agentId) {
      out.push({ kind: 'approval', sessionId: a.sessionId, approvalId: a.approvalId, toolName: a.toolName ?? 'tool' });
    }
  }
  return out;
}

const ACTION_TEXT = {
  'plan-review': (a, j) => `Plan review · ${(j.steps ?? []).length} steps`,
  gate: (a) => (a.phase === 'spec' ? 'Spec ready' : a.phase === 'plan' ? 'Plan ready' : (a.question || 'Approve move')),
  draft: () => '1 write to approve',
  failed: (a) => `Failed: ${a.reason}`,
  wait: (a) => {
    const label = a.hold ? 'On hold' : 'Your session';
    return a.reason ? `${label}: ${a.reason}` : label;
  },
  stall: (a) => (a.auth ? 'Sign in needed' : `Stopped: ${STOP_LABEL[a.error] ?? 'API error'}`),
  push: () => 'Review diff & push',
  approval: (a) => `Approve ${a.toolName}`,
  driven: () => 'You have the wheel',
  conversation: (a) => a.label,
  child: (a) => `${a.title}: ${a.text}`,
};

function actionsText(actions, j) {
  if (actions.length === 1) return ACTION_TEXT[actions[0].kind](actions[0], j);
  if (actions.every((a) => a.kind === 'draft')) return `${actions.length} writes to approve`;
  return `${actions.length} need you`;
}

function prNumber(url) {
  return /\/pull\/(\d+)/.exec(url ?? '')?.[1] ?? null;
}

function replanText(j) {
  if (j.state !== 'planning') return null;
  const asking = (j.steps ?? []).find((s) => !s.cancelled && !s.failure && s.state === 'replan_requested');
  return asking ? `Asked for a replan: ${asking.replanRequest?.reason ?? ''}` : null;
}

function idleText(j, feeds) {
  if (feeds.length) {
    const step = (j.steps ?? []).find((s) => !s.cancelled && feeds.some((f) => f.stepId === s.id));
    if (!step) return replanText(j) ?? 'Planning';
    return (step.type === 'orchestrated' && phaseLabelOf(step)) || step.title;
  }
  const replan = replanText(j);
  if (replan) return replan;
  if (!planIsLive(j)) return j.orchestratorSessionId ? 'Planning' : 'Not launched';
  const step = (j.steps ?? []).find((s) => !s.cancelled && !isTerminalStep(s));
  if (!step) return 'Waiting';
  if (step.type !== 'orchestrated') {
    if (step.action === 'meta.job' && step.childJobId) return step.title;
    if (step.state !== 'waiting') return 'Queued';
    if (step.action === 'meta.session') return 'Your session';
    return step.action === 'meta.wait' && step.resumeAt == null ? 'On hold' : 'Soaking';
  }
  const line = orchestratedRows(step).statusLine ?? 'Waiting';
  const pr = prNumber(step.pr?.prUrl);
  return pr ? `PR #${pr} · ${line}` : line;
}

// A child job (a meta.job step) has no row of its own, so whatever it needs, at any depth, shows on its root's.
function childActions(children, childrenOf, pendingApprovals, openingWaits) {
  const out = [];
  for (const c of children) {
    if (c.state === 'done' || c.state === 'abandoned') continue;
    const own = jobActions(c, pendingApprovals, openingWaits);
    if (own.length) out.push({ kind: 'child', jobId: c.id, title: c.title ?? '(untitled job)', text: actionsText(own, c), actions: own });
    out.push(...childActions(childrenOf.get(c.id) ?? [], childrenOf, pendingApprovals, openingWaits));
  }
  return out;
}

function descendantFeeds(children, childrenOf) {
  return children.flatMap((c) => (c.state === 'done' || c.state === 'abandoned'
    ? []
    : [...jobFeeds(c).map((f) => ({ ...f, jobId: c.id })), ...descendantFeeds(childrenOf.get(c.id) ?? [], childrenOf)]));
}

function jobRow(j, pendingApprovals, openingWaits, childrenOf = new Map()) {
  const children = childrenOf.get(j.id) ?? [];
  const actions = [...jobActions(j, pendingApprovals, openingWaits), ...childActions(children, childrenOf, pendingApprovals, openingWaits)];
  const feeds = jobFeeds(j);
  const childFeeds = descendantFeeds(children, childrenOf);
  const childLive = childFeeds.length > 0;
  const asks = actions.filter(asksUser);
  const onlyFailed = asks.length > 0 && asks.every((a) => a.kind === 'failed');
  const finished = j.state === 'done' || j.state === 'failed';
  let tone;
  if (j.state === 'failed') tone = 'failed';
  else if (feeds.length || childLive) tone = 'live';
  else if (onlyFailed) tone = 'failed';
  else if (asks.length) tone = 'you';
  else tone = planIsLive(j) ? 'parked' : 'idle';
  if (j.state === 'done') tone = 'done';
  let status;
  if (j.state === 'done') status = { text: 'Done', tone: 'mute' };
  else if (asks.length) status = { text: actionsText(asks, j), tone: onlyFailed ? 'failed' : 'you' };
  else status = { text: idleText(j, feeds), tone: feeds.length || childLive ? 'live' : 'mute' };
  return {
    key: `job:${j.id}`, kind: 'job', id: j.id,
    ref: j.externalRef?.issueIdentifier ?? null, refMono: true, kindLabel: null,
    title: j.title ?? '(untitled job)', tone, status, time: j.updatedAt ?? 0,
    actions, actionLabel: null, feeds: [...feeds, ...childFeeds],
    dismissable: finished,
    // A finished job is never touched again, so its last write is when it finished.
    engagedAt: Math.max(j.lastEngagedAt ?? j.createdAt ?? 0, finished ? (j.updatedAt ?? 0) : 0),
    createdAt: j.createdAt ?? 0, cwd: null, inboxItem: null,
  };
}


function sessionRow(s, cwd, slice, pendingApprovals, localEngaged, activity) {
  const signals = sessionSignals(s, slice, activity);
  const pending = pendingApprovals.filter((a) => a.sessionId === s.id && !a.agentId);
  const actions = pending.map((a) => ({ kind: 'approval', sessionId: s.id, approvalId: a.approvalId, toolName: a.toolName ?? 'tool' }));
  const state = sessionState({ hasApproval: pending.length > 0, ...signals });
  const tone = state === 'thinking' ? 'live' : state === 'idle' ? 'idle' : 'you';
  let status;
  if (state === 'approval') status = { text: actionsText(actions, null), tone: 'you' };
  else if (state === 'unread') status = { text: 'Unread', tone: 'you' };
  else if (state === 'thinking') status = { text: 'Working', tone: 'live' };
  else status = { text: 'Idle', tone: 'mute' };
  return {
    key: `session:${s.id}`, kind: 'session', id: s.id,
    ref: shortName(cwd), refMono: true, kindLabel: null,
    title: s.title ?? 'Untitled session', tone, status, time: s.lastModified ?? 0,
    actions, actionLabel: actions.length ? 'Review' : null,
    feeds: signals.working || pending.length ? [{ sessionId: s.id, stepId: null, repo: null, action: null }] : [],
    engagedAt: Math.max(s.lastEngagedAt ?? s.lastModified ?? 0, localEngaged.get(s.id) ?? 0),
    createdAt: s.lastModified ?? 0, cwd, inboxItem: null,
  };
}

function otherRow(item) {
  const isSkill = item.kind === 'action-proposal';
  const failed = item.tone === 'warn';
  return {
    key: `other:${item.key}`, kind: 'other', id: item.key,
    ref: isSkill ? item.title : null, refMono: isSkill, kindLabel: OTHER_KIND_LABEL[item.kind],
    title: isSkill ? (item.detail ?? '') : (item.title ?? ''),
    tone: failed ? 'failed' : 'you',
    status: failed ? { text: item.detail ?? 'Failed', tone: 'failed' } : { text: 'Review', tone: 'you' },
    time: item.time ?? 0, actions: [], actionLabel: null, feeds: [],
    engagedAt: item.time ?? 0, createdAt: item.time ?? 0, cwd: null, inboxItem: item,
  };
}

const byEngaged = (a, b) => b.engagedAt - a.engagedAt;
const byTime = (a, b) => b.time - a.time;

export function cockpitBoard({
  jobs = [], projects = [], slices = new Map(), pendingApprovals = [], localEngaged = new Map(), activity = new Map(),
  actionEdits = [], scheduleDrafts = new Map(), runs = [], autoApplied = [], openingWaits = new Set(),
  launched = new Set(), now = Date.now(),
} = {}) {
  const started = [], notStarted = [];
  const childrenOf = new Map();
  for (const j of jobs) {
    if (!j.parentRef) continue;
    if (!childrenOf.has(j.parentRef.jobId)) childrenOf.set(j.parentRef.jobId, []);
    childrenOf.get(j.parentRef.jobId).push(j);
  }
  for (const j of jobs) {
    if (j.parentRef || j.state === 'abandoned' || j.dismissedAt != null) continue;
    const row = jobRow(j, pendingApprovals, openingWaits, childrenOf);
    if (planIsLive(j)) started.push(row);
    else notStarted.push(row);
  }
  const sessions = [];
  for (const p of projects) {
    for (const s of p.sessions ?? []) {
      if (s.archived || s.sessionClass === 'action' || (s.kind && s.kind !== 'normal')) continue;
      sessions.push(sessionRow(s, p.cwd, slices.get(s.id), pendingApprovals, localEngaged, activity));
    }
  }
  for (const id of launched) {
    if (sessions.some((r) => r.id === id)) continue;
    const slice = slices.get(id);
    sessions.push(sessionRow({ id, title: slice?.title, lastModified: now }, slice?.cwd, slice, pendingApprovals, localEngaged, activity));
  }
  const inbox = cockpitInbox({ actionEdits, scheduleDrafts, runs, autoApplied, now });
  const other = [...inbox.decide, ...inbox.broken].filter((i) => OTHER_KINDS.has(i.kind)).map(otherRow);

  started.sort(byEngaged);
  notStarted.sort(byEngaged);
  sessions.sort(byEngaged);
  other.sort(byTime);

  const all = [...started, ...notStarted, ...sessions, ...other];
  return {
    tally: {
      working: all.filter((r) => r.tone === 'live').length,
      needYou: all.filter((r) => r.actions.some(asksUser) || (r.kind === 'other' && r.tone === 'you')).length,
      parked: all.filter((r) => r.tone === 'parked').length,
      failed: all.filter((r) => r.tone === 'failed').length,
    },
    started, notStarted, sessions, other,
    empty: all.length === 0,
  };
}

// A pinned row (hovered or expanded) holds its prior slot; everything else takes the desired order.
export function stabilizeOrder(prevKeys, keys, pinned) {
  if (!prevKeys || !pinned.size) return keys;
  const present = new Set(keys);
  // Slots count only surviving rows, so a removal above a held row shifts it up instead of backfilling
  const held = prevKeys
    .filter((k) => present.has(k))
    .map((k, i) => [k, i])
    .filter(([k]) => pinned.has(k));
  const heldKeys = new Set(held.map(([k]) => k));
  const out = keys.filter((k) => !heldKeys.has(k));
  for (const [k, i] of held) out.splice(Math.min(i, out.length), 0, k);
  return out;
}

export function sessionsShownInBody(row, mode) {
  if (!mode) return [];
  if (row.kind === 'session') return [row.id];
  if (row.kind === 'job' && mode === 'action') {
    return row.actions.filter((a) => a.kind === 'driven' || a.kind === 'conversation').map((a) => a.sessionId);
  }
  // The caret body's step card carries the step's own feeds, and a child job's planner sits in the
  // child's plan card under its meta.job step; only the root's planner stays on the row.
  if (row.kind === 'job') return row.feeds.filter((f) => f.stepId || f.jobId).map((f) => f.sessionId);
  return [];
}
