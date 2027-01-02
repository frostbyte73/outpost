import { validateNext, type ActionInfo } from '../steps/orchestrated-policy.js';
import { VISUAL_REVIEW } from '../steps/visual-loop.js';
import {
  coalesceExternal, deliverImmediate, drainForDelivery, externalHoldUntil, shouldDeliver,
} from '../steps/orchestrated-inbox.js';
import type { Dispatch, InboxItem, NextMove, OrchestratedStep, WatchedEvent } from './work-types.js';
import type { EffectivePreapprovals } from './preapprovals.js';
import type { Size } from '../steps/plan-size.js';
import { gateRefs, sentDecisions, TRIAGE_ACTION, type DecisionIntake } from '../decisions/intake.js';
import { threadResolver } from '../decisions/refs.js';
import { parseDraftedReplies, triageThreads } from '../decisions/triage.js';
import type { DraftKey } from '../decisions/store.js';
import { draftKey, releaseChangesAsked } from './write-draft-runner.js';
import { dropControllerRevising } from './draft-revise.js';

type UpdateRound = (step: OrchestratedStep) => OrchestratedStep;

export interface OrchestratedHost {
  getStep(jobId: string, stepId: string): OrchestratedStep | undefined;
  mutateStep(jobId: string, stepId: string, fn: (s: OrchestratedStep) => OrchestratedStep): void;
  sessionWorking(sessionId: string): boolean;
  // Resume the controller's own session. `action` rebinds its allowlist for a work turn;
  // undefined means it keeps the controller's own grant.
  resumeController(jobId: string, stepId: string, action: string | undefined, note: string | undefined, selected?: string): void;
  spawnDispatch(jobId: string, stepId: string, dispatch: Dispatch): void;
  resolveStep(jobId: string, stepId: string, output: string, update?: UpdateRound): void;
  failStep(jobId: string, stepId: string, reason: string, update?: UpdateRound): void;
  requestReplan(jobId: string, stepId: string, req: { reason: string; evidence?: string; suggestion?: string }, update?: UpdateRound): void;
  // Re-run delivery for this step at `at` (epoch ms). The only thing that ever un-holds a batch
  // parked by the external quiet period: nothing else is guaranteed to come along, since the
  // watcher pushes only when a signal moves and a quiet PR moves nothing. Idempotent per step —
  // a later call replaces an earlier one.
  scheduleDelivery(jobId: string, stepId: string, at: number): void;
  actionInfo: ActionInfo;
  runtimeRefusal?(jobId: string, stepId: string, action: string, via: 'self-round' | 'dispatch'): string | undefined;
  preapprovalsFor(jobId: string, stepId: string): EffectivePreapprovals;
  newId(): string;
  now(): number;
  decisions?: DecisionIntake;
  // An approved triage gate's replies are mid-accept; in memory only, since it guards one in-process await
  postingReplies?(stepId: string): boolean;
  appendStepEvent?(jobId: string, stepId: string, body: string): void;
}

export const gateKey = (jobId: string, stepId: string): DraftKey => ({ jobId, stepId, draftKind: 'gate', draftRef: 'gate' });

// Throws a gate's refusal and stores nothing, so a caller with its own side effects can check first
export function takeGate(
  host: OrchestratedHost, jobId: string, stepId: string, move: Extract<NextMove, { kind: 'gate' }>, artifacts?: Record<string, string>,
) {
  const s = host.getStep(jobId, stepId)!;
  const action = s.boundAction ?? s.controller;
  // Approval checks and posts each decision's one thread, so a triage gate without them would post nothing
  if (action === TRIAGE_ACTION) {
    if (sentDecisions(move.decisions) === undefined) throw new Error('A triage gate sends one decision per drafted reply: refs: ["thread:<commentId>"].');
    if (Array.isArray(move.decisions)
      && move.decisions.some((d) => !Array.isArray((d as { refs?: unknown })?.refs) || (d as { refs: unknown[] }).refs.length !== 1)) {
      throw new Error('Each triage decision names exactly one thread: refs: ["thread:<commentId>"].');
    }
  }
  return host.decisions?.take({
    action, key: gateKey(jobId, stepId),
    args: { decisions: move.decisions, changed: move.changed, reworded: move.reworded },
    refs: () => (action === TRIAGE_ACTION ? triageRefs(s, artifacts) : gateRefs(move.draft)),
  });
}

// A round that resumes the controller itself takes the supersede notices held for it
const heldNotices = (s: OrchestratedStep, action: string) => (action === s.controller ? s.supersededNotices ?? [] : []);

// Thread refs only, built from this submit's draftedReplies before recordProgress stores them
function triageRefs(s: OrchestratedStep, artifacts?: Record<string, string>) {
  const drafts = parseDraftedReplies(artifacts?.draftedReplies ?? s.artifacts?.draftedReplies);
  if ('error' in drafts) throw new Error(drafts.error);
  return { resolve: threadResolver(triageThreads(s.pr?.comments ?? [], drafts)) };
}

export interface ProgressPayload {
  memo?: string;
  artifacts?: Record<string, string>;
  phase?: string;
  next: NextMove;
}

// An inbox item before the daemon stamps id/at onto it.
export type NewItem =
  | { kind: 'user-message'; body: string }
  | { kind: 'dispatch-done'; dispatchId: string }
  | { kind: 'external'; source: 'pr-watcher'; summary: string; events: WatchedEvent[] }
  | { kind: 'gate-resolved'; approved: boolean; feedback?: string; choice?: string }
  | { kind: 'timer' }
  | { kind: 'policy-rejection'; reason: string };

function stamp(host: OrchestratedHost, item: NewItem): InboxItem {
  return { id: host.newId(), at: host.now(), ...item } as InboxItem;
}

function recordProgress(s: OrchestratedStep, p: ProgressPayload): OrchestratedStep {
  const specChanged = p.artifacts?.spec !== undefined && p.artifacts.spec !== s.artifacts?.spec;
  // `visualScores` renders the daemon's ledger (settleDispatch); a submitted one would misreport it.
  const { visualScores: _ignored, ...submitted } = p.artifacts ?? {};
  // Merge, don't replace: one round must not clobber an earlier round's artifact.
  const artifacts = p.artifacts ? { ...(s.artifacts ?? {}), ...submitted } : s.artifacts;
  // A plan written against the old spec would skip the new spec's gate and plan round
  if (specChanged && artifacts && p.artifacts?.implPlan === undefined) delete artifacts.implPlan;
  return {
    ...s,
    ...(p.memo !== undefined ? { memo: p.memo } : {}),
    ...(p.phase !== undefined ? { phase: p.phase } : {}),
    ...(p.artifacts ? { artifacts } : {}),
    ...(specChanged ? { specApprovedAt: undefined } : {}),
  };
}

// Did this round have anything to show for itself? Must be answered against the step as it
// stood BEFORE recordProgress folded the payload in — afterwards the payload's phase and
// artifacts are already stored and every round looks unchanged.
// Content, not keys: redrafting `artifacts.spec` to address a declined gate reuses the key and
// is plainly real work. Only a byte-identical resubmit says the round produced nothing.
function isProductive(before: OrchestratedStep, p: ProgressPayload): boolean {
  if (p.phase !== undefined && p.phase !== before.phase) return true;
  const had = before.artifacts ?? {};
  return Object.entries(p.artifacts ?? {}).some(([k, v]) => had[k] !== v);
}

// `diffSize` is the worktree's hand-written uncommitted size, measured by the caller before a
// move that starts a review pass (git is async, and this runs synchronously).
export function applyMove(
  host: OrchestratedHost, jobId: string, stepId: string, p: ProgressPayload, diffSize?: Size,
): string[] | undefined {
  const step = host.getStep(jobId, stepId);
  // A controller's turn can outlive the step: mark-resolved (or any other force-settle) can
  // land while a round is in flight, and its submit_step_progress call arrives after. Without
  // this guard, the reject branch below runs deliverImmediate — which sets state back to
  // 'running' — and resumes the controller, resurrecting a step the user just closed out.
  // `.failure` is checked too, not just `state === 'failed'` — some failure paths land
  // `.failure` without (yet) updating `state`, and this must hold even then.
  if (!step || step.state === 'resolved' || step.state === 'failed' || step.state === 'replan_requested' || step.failure) return;
  // A step parked at a gate is the user's turn. Running a second move here would flip state
  // back to 'running' and strand `step.gate`, which resolveGate then refuses to touch — the
  // user's Approve becomes a silent no-op.
  if (step.state === 'gate_pending_approval') return;
  const productive = isProductive(step, p);
  const progress = recordProgress(step, p);

  const info: ActionInfo = {
    ...host.actionInfo,
    runtimeRefusal: (action, via) => host.runtimeRefusal?.(jobId, stepId, action, via),
  };
  const verdict = validateNext(progress, p.next, info, productive, host.preapprovalsFor(jobId, stepId), () => diffSize);

  if (verdict.kind === 'reject') {
    // One corrective turn. A controller that violates policy twice running (with no accepted
    // move in between to earn forgiveness — see runMove) is not going to recover on a third try.
    if (step.pendingPolicyStrike) {
      host.failStep(jobId, stepId, `controller violated policy twice: ${verdict.reason}`,
        (s) => ({ ...recordProgress(s, p), pendingRound: undefined }));
      return;
    }
    const item = stamp(host, { kind: 'policy-rejection', reason: verdict.reason });
    const delivered = [item, ...heldNotices(step, step.controller)];
    const round = { id: host.newId(), action: step.controller, delivered, continues: true as const };
    host.mutateStep(jobId, stepId, (s) => {
      const updated = recordProgress(s, p);
      return {
        ...deliverImmediate({ ...updated, inbox: [...s.inbox, item] }, [item]),
        lastDelivered: delivered, supersededNotices: undefined, pendingPolicyStrike: true, pendingRound: round,
      };
    });
    host.resumeController(jobId, stepId, undefined, undefined, round.id);
    return;
  }

  return runMove(host, jobId, stepId, verdict.move, productive, (s) => ({
    ...recordProgress(s, p), ...dropControllerRevising(s), roundsSpent: s.roundsSpent + 1, pendingRound: undefined, pendingPolicyStrike: false,
  }), p.artifacts);
}

function openGate(
  host: OrchestratedHost, jobId: string, stepId: string,
  gate: { draft: string; question: string; choices?: string[]; raisedBy?: string }, update: UpdateRound,
): void {
  host.mutateStep(jobId, stepId, (s) => ({
    ...update(s),
    state: 'gate_pending_approval',
    gate: { ...gate, requestedAt: host.now() },
    // A fresh gate is an unanswered question — clear any verdict left over from a prior one,
    // or a controller reading gateApproved while this gate is still pending (or after it's
    // declined) would see stale approval from an earlier round.
    gateApproved: undefined,
    gateChoice: undefined,
    // A gated move is a move policy accepted, so it earns the same forgiveness runMove grants —
    // otherwise a strike survives a legitimate move and the next rejection fails the step.
    pendingPolicyStrike: false,
    // A gate is the strongest yield there is — the step parks and a human decides — so it
    // forgives the self-round budget at least as much as a dispatch or a wait does.
    consecutiveSelfRounds: 0,
  }));
}

function runMove(
  host: OrchestratedHost, jobId: string, stepId: string, move: NextMove, productive: boolean, update: UpdateRound,
  artifacts?: Record<string, string>,
): string[] | undefined {
  switch (move.kind) {
    case 'self-round': {
      const step = host.getStep(jobId, stepId)!;
      const action = move.action ?? step.controller;
      const notices = heldNotices(step, action);
      const delivered = notices.length ? [...(step.lastDelivered ?? []), ...notices] : step.lastDelivered;
      const round = { id: host.newId(), action, note: move.note, delivered, continues: true as const };
      host.mutateStep(jobId, stepId, (s) => ({
        ...update(s), state: 'running', waitingOn: undefined, pendingRound: round,
        ...(notices.length ? { lastDelivered: delivered, supersededNotices: undefined } : {}),
        consecutiveSelfRounds: productive ? 0 : s.consecutiveSelfRounds + 1,
      }));
      host.resumeController(jobId, stepId, move.action, move.note, round.id);
      return;
    }

    case 'dispatch': {
      const before = host.getStep(jobId, stepId)!;
      const latestSnapshot = before.uiSnapshots?.at(-1)?.id;
      const created: Dispatch[] = move.dispatches.map((d) => {
        const prior = d.retryOf ? before.dispatches.find((x) => x.id === d.retryOf) : undefined;
        return {
          id: host.newId(),
          action: d.action,
          brief: d.brief,
          ...(d.inputs ? { inputs: d.inputs } : {}),
          ...(d.workspace ? { workspace: d.workspace } : {}),
          ...(d.retryOf ? { retryOf: d.retryOf } : {}),
          ...(d.action === VISUAL_REVIEW && latestSnapshot ? { snapshotId: latestSnapshot } : {}),
          status: 'queued',
          attempts: (prior?.attempts ?? 0) + 1,
        };
      });
      host.mutateStep(jobId, stepId, (s) => ({
        ...update(s),
        dispatches: [...s.dispatches, ...created],
        state: 'waiting',
        consecutiveSelfRounds: 0,
        waitingOn: {
          reason: `Running ${created.map((d) => d.action).join(', ')}`,
          untilAllDispatchesDone: true,
        },
      }));
      for (const d of created) host.spawnDispatch(jobId, stepId, d);
      return;
    }

    case 'wait':
      host.mutateStep(jobId, stepId, (s) => ({
        ...update(s), state: 'waiting', waitingOn: move.wait, consecutiveSelfRounds: 0,
      }));
      return;

    case 'gate': {
      // Taken before openGate: a refused gate records nothing, not even this round's memo
      const taken = takeGate(host, jobId, stepId, move, artifacts);
      const { boundAction, controller } = host.getStep(jobId, stepId)!;
      // A pending controller draft here has no card (the step isn't parked on it), and deciding it
      // during the gate would settle the gate unposted; the gate supersedes it, as a redraft from the same raiser would
      const superseded = boundAction === TRIAGE_ACTION
        ? (host.getStep(jobId, stepId)!.drafts ?? []).filter((d) => !d.approvedAt && d.raisedBy.kind === 'controller')
        : [];
      // A write-draft gate-resolved, so the controller redecides once it next runs
      const notices: InboxItem[] = superseded.map((d) => ({
        id: host.newId(), at: host.now(), kind: 'gate-resolved', approved: false, source: 'write-draft',
        feedback: [
          `Your pending ${d.action} draft was superseded when a triage gate opened; the user never decided it.`,
          `Its calls: ${d.calls.map((c) => c.bash ?? c.tool?.name).join(' ; ')}`,
          ...(d.feedback?.length ? [`The user's feedback on it: ${d.feedback.join(' / ')}`] : []),
        ].join('\n'),
      }));
      openGate(host, jobId, stepId, {
        draft: move.draft, question: move.question, ...(move.choices ? { choices: move.choices } : {}),
        ...(boundAction && boundAction !== controller ? { raisedBy: boundAction } : {}),
      }, superseded.length
        ? (s) => releaseChangesAsked({
          ...update(s),
          drafts: (s.drafts ?? []).filter((d) => d.approvedAt || d.raisedBy.kind !== 'controller'),
          supersededNotices: [...(s.supersededNotices ?? []), ...notices],
        }, superseded.map((d) => d.action))
        : update);
      if (superseded.length) {
        host.decisions?.settle(draftKey(jobId, stepId, { kind: 'controller' }));
        for (const d of superseded) host.appendStepEvent?.(jobId, stepId, `${d.action} draft superseded by the triage gate, undecided`);
      }
      // A gate redrafted without decisions is approved whole; the declined gate's sequence would otherwise still guard it
      if (!taken) host.decisions?.settleStale(gateKey(jobId, stepId));
      return taken && host.decisions!.save(taken).warnings;
    }

    case 'resolve':
      host.resolveStep(jobId, stepId, move.output, update);
      return;

    case 'fail':
      host.failStep(jobId, stepId, move.reason, update);
      return;

    case 'replan':
      host.requestReplan(jobId, stepId, {
        reason: move.reason,
        ...(move.evidence ? { evidence: move.evidence } : {}),
        ...(move.suggestion ? { suggestion: move.suggestion } : {}),
      }, update);
      return;
  }
}

export function resolveGate(
  host: OrchestratedHost, jobId: string, stepId: string, approved: boolean, feedback?: string, choice?: string,
): void {
  const step = host.getStep(jobId, stepId);
  if (!step || step.state !== 'gate_pending_approval') return;
  // A choices gate is answered by a pick or a decline, never a bare approve.
  if (choice !== undefined ? !step.gate?.choices?.includes(choice) : approved && step.gate?.choices?.length) return;
  const item = stamp(host, { kind: 'gate-resolved', approved, ...(feedback ? { feedback } : {}), ...(choice !== undefined ? { choice } : {}) });
  // A declined gate goes back to the round that opened it, which alone can redraft it
  const rebind = approved ? undefined : step.gate?.raisedBy;
  const action = rebind ?? step.controller;
  const notices = heldNotices(step, action);
  const delivered = [item, ...notices];
  const round = { id: host.newId(), action, delivered };

  host.mutateStep(jobId, stepId, (s) => ({
    ...deliverImmediate({ ...s, inbox: [...s.inbox, item] }, [item]),
    ...(notices.length ? { lastDelivered: delivered, supersededNotices: undefined } : {}),
    gate: undefined,
    gateResolvedAt: host.now(),
    // Durable answers to the voluntary gate: decline's reason survives in gateFeedback,
    // approve's yes survives in gateApproved — both outlive the transient gate-resolved
    // item below, which the next inbox delivery overwrites in lastDelivered.
    ...(approved ? { gateApproved: true } : {}),
    ...(choice !== undefined ? { gateChoice: choice } : {}),
    ...(approved && s.artifacts?.spec && !s.artifacts?.implPlan ? { specApprovedAt: host.now() } : {}),
    ...(feedback ? { gateFeedback: [...(s.gateFeedback ?? []), feedback] } : {}),
    pendingRound: round,
  }));
  // A decline leaves the sequence open for the redrafted gate to revise
  if (approved || choice !== undefined) host.decisions?.settle(gateKey(jobId, stepId));
  host.resumeController(jobId, stepId, rebind, undefined, round.id);
}

export function pushInbox(host: OrchestratedHost, jobId: string, stepId: string, item: NewItem): void {
  const step = host.getStep(jobId, stepId);
  if (!step) return;
  host.mutateStep(jobId, stepId, (s) => ({ ...s, inbox: coalesceExternal(s.inbox, stamp(host, item)) }));
  deliverInbox(host, jobId, stepId);
}

export function deliverInbox(host: OrchestratedHost, jobId: string, stepId: string): void {
  let step = host.getStep(jobId, stepId);
  if (!step) return;
  // A pure timed soak has an empty inbox by construction, and shouldDeliver refuses to deliver
  // an empty one — so the wake has to materialize the item it delivers. This is the producer of
  // the `timer` InboxItem, and the only reason a `wait` carrying just `resumeAt` can ever fire.
  if (step.inbox.length === 0 && step.state === 'waiting'
      && step.waitingOn?.resumeAt !== undefined && host.now() >= step.waitingOn.resumeAt) {
    host.mutateStep(jobId, stepId, (s) => ({ ...s, inbox: [...s.inbox, stamp(host, { kind: 'timer' })] }));
    step = host.getStep(jobId, stepId)!;
  }
  // Held until acceptDraft resumes the reply round, which a delivery's round would otherwise race
  if (host.postingReplies?.(stepId)) return;
  const working = step.sessionId ? host.sessionWorking(step.sessionId) : false;
  if (!shouldDeliver(step, working, host.now())) {
    // Arm the wake the quiet period is waiting on. Only when the session is idle: a batch held
    // behind a live turn is re-checked when that turn ends, and arming here would race it.
    if (!working) {
      const at = externalHoldUntil(step, host.now());
      if (at !== undefined) host.scheduleDelivery(jobId, stepId, at);
    }
    return;
  }
  // The user's messages go to the round that opened the gate, the one that can redraft it; the rest wait for the controller
  const settled = step.pr?.prState === 'merged' || step.pr?.prState === 'closed';
  const opener = step.state === 'gate_pending_approval' && !settled ? step.gate?.raisedBy : undefined;
  const messages = step.inbox.filter((i) => i.kind === 'user-message');
  if (opener && messages.length) {
    const round = { id: host.newId(), action: opener, delivered: messages };
    host.mutateStep(jobId, stepId, (s) => ({ ...deliverImmediate(s, messages), gate: undefined, consecutiveSelfRounds: 0, pendingRound: round }));
    host.resumeController(jobId, stepId, opener, undefined, round.id);
    return;
  }
  const { step: drained } = drainForDelivery(step);
  const delivered = [...(drained.lastDelivered ?? []), ...(step.supersededNotices ?? [])];
  const round = {
    id: host.newId(), action: step.controller, delivered,
    // A child finishing is the step's own work coming back, even under a wait that also watches CI.
    ...(step.inbox.some((i) => i.kind === 'dispatch-done') ? { continues: true as const } : {}),
  };
  host.mutateStep(jobId, stepId, () => ({ ...drained, lastDelivered: delivered, supersededNotices: undefined, pendingRound: round }));
  host.resumeController(jobId, stepId, undefined, undefined, round.id);
}
