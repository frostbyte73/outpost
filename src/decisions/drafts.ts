import type { JobRecord, Step } from '../work/work-types.js';
import type { JobQueue } from '../work/work-queue.js';
import type { WorkEngine } from '../work/engine.js';
import type { PinnedCall } from '../work/write-draft.js';
import { draftKey } from '../work/write-draft-runner.js';
import { isTerminalStep } from '../steps/index.js';
import type { DecisionItem, DecisionStore, DraftKind, OpenQuery, SequenceWithItems } from './store.js';

// How a decision sequence reaches the draft it decides: is it still waiting, approve it, send a Reject back (storage.md D15)

export const DECIDE_FIRST = 'decide its decisions';

export type Outcome = { ok: true } | { ok: false; reason: string };

export interface Live { postedAt: number; draftVersion?: number; sessionId?: string; draftId?: string; calls?: PinnedCall[]; raiserRunning?: boolean }

export interface DraftAdapter {
  live(seq: SequenceWithItems): Live | undefined;
  // No draft to decide yet, but one is coming that this sequence should carry over to (a Retry's next attempt)
  waiting?(seq: SequenceWithItems): boolean;
  // A refusal that clears on its own, so a verdict or an apply waits rather than fails
  busy(live: Live): string | undefined;
  approve(seq: SequenceWithItems, live: Live): Promise<Outcome>;
  sendBack(seq: SequenceWithItems, live: Live, text: string): Promise<Outcome>;
}

export type DraftAdapters = Record<DraftKind, DraftAdapter>;

export interface DraftDeps {
  jobQueue: Pick<JobQueue, 'get'>;
  store: DecisionStore;
  engine: Pick<WorkEngine, 'approveAuthorDraft' | 'resolveStepGate' | 'onPlanApproved' | 'onReconciliationApproved'
    | 'onPlanRejected' | 'onReconciliationDiscarded' | 'acceptDraft' | 'reviseDraft' | 'isSessionWorking'>;
  sendSessionTurn(sessionId: string, text: string): Promise<void>;
}

export type GuardQuery = { kind: 'author_draft' | 'gate'; jobId: string; stepId: string } | { kind: 'plan'; jobId: string }
  | { kind: 'write_draft'; jobId: string; stepId: string; draftId: string };

// A refusal, or leave to approve: the route calls done with whether its approval went through
export type GuardResult = { refusal: string } | { done(approved: boolean): void };

export type DecisionGuard = (q: GuardQuery) => GuardResult;

// Off until the PWA's decision card ships: before then nothing can send a verdict, so refusing would wedge every draft with decisions[]
export const ENFORCE_DECISIONS = false;

const OK: Outcome = { ok: true };

export const rejectText = (item: DecisionItem, reason: string) => `Decision ${item.position} "${item.title}" rejected: ${reason}`;

export const isComplete = (seq: SequenceWithItems) =>
  seq.items.every((i) => i.state === 'dropped' || i.state === 'accepted' || i.state === 'reworded');

// A sequence decides a draft only if it was revised for it: a redraft sent without decisions[] leaves the old sequence behind
export function binds(seq: SequenceWithItems, live: Live): boolean {
  const savedFor = (seq.versionEvents.at(-1)?.at ?? seq.createdAt) >= live.postedAt;
  return seq.draftKind === 'author_draft' ? savedFor && seq.draftVersion === live.draftVersion : savedFor;
}

export function createDraftAdapters(deps: DraftDeps): DraftAdapters {
  const { engine } = deps;
  const liveJob = (jobId: string): JobRecord | undefined => {
    const job = deps.jobQueue.get(jobId);
    return job && job.state !== 'abandoned' && job.state !== 'done' ? job : undefined;
  };
  const liveStep = (seq: SequenceWithItems): Step | undefined => {
    const step = liveJob(seq.jobId)?.steps.find((s) => s.id === seq.stepId);
    return step && !isTerminalStep(step) ? step : undefined;
  };
  const pendingDraft = (seq: SequenceWithItems, step: Step) =>
    (step.drafts ?? []).find((d) => !d.approvedAt && draftKey(seq.jobId, step.id, d.raisedBy).draftRef === seq.draftRef);

  return {
    author_draft: {
      live(seq) {
        const step = liveStep(seq);
        if (step?.type !== 'action' || !step.authorDraft) return undefined;
        return { postedAt: step.authorDraft.at, draftVersion: step.authorDraft.version, sessionId: step.sessionId };
      },
      // A Retry clears the draft but leaves the sequence open for the next attempt's first draft to revise
      waiting: (seq) => {
        const step = liveStep(seq);
        return step?.type === 'action' && !step.authorDraft;
      },
      busy: (live) => (engine.isSessionWorking(live.sessionId) ? 'wait for Claude to finish this turn' : undefined),
      async approve(seq) {
        const r = engine.approveAuthorDraft(seq.jobId, seq.stepId!, seq.draftVersion!);
        return r.ok ? OK : { ok: false, reason: r.reason };
      },
      async sendBack(_seq, live, text) {
        if (!live.sessionId) return { ok: false, reason: 'the step has no session to send this to' };
        await deps.sendSessionTurn(live.sessionId, text);
        return OK;
      },
    },
    gate: {
      live(seq) {
        const step = liveStep(seq);
        if (step?.type !== 'orchestrated' || step.state !== 'gate_pending_approval' || !step.gate || step.gate.choices?.length) return undefined;
        return { postedAt: step.gate.requestedAt };
      },
      // A declined gate is being redrafted and a choices gate is answered by a pick: neither is gone
      waiting: (seq) => {
        const step = liveStep(seq);
        return step?.type === 'orchestrated' && (!step.gate || !!step.gate.choices?.length);
      },
      busy: () => undefined,
      async approve(seq) { engine.resolveStepGate(seq.jobId, seq.stepId!, true); return OK; },
      async sendBack(seq, _live, text) { engine.resolveStepGate(seq.jobId, seq.stepId!, false, text); return OK; },
    },
    plan: {
      live(seq) {
        const job = liveJob(seq.jobId);
        if (job?.state !== 'plan_pending_review') return undefined;
        return { postedAt: job.pendingReconciliation?.proposedAt ?? job.plan?.postedAt ?? 0 };
      },
      busy: () => undefined,
      async approve(seq) {
        if (deps.jobQueue.get(seq.jobId)?.pendingReconciliation) engine.onReconciliationApproved(seq.jobId);
        else engine.onPlanApproved(seq.jobId);
        return OK;
      },
      // An amendment's reject must not go through onPlanRejected, which replaces the executing job's steps
      async sendBack(seq, _live, text) {
        if (deps.jobQueue.get(seq.jobId)?.pendingReconciliation) engine.onReconciliationDiscarded(seq.jobId, text);
        else engine.onPlanRejected(seq.jobId, text);
        return OK;
      },
    },
    write_draft: {
      live(seq) {
        const step = liveStep(seq);
        const d = step && pendingDraft(seq, step);
        if (!d) return undefined;
        const by = d.raisedBy;
        const raiserRunning = by.kind === 'dispatch'
          ? step.type === 'orchestrated' && step.dispatches.some((x) => x.id === by.dispatchId && x.status === 'running')
          : step.state === 'running';
        return { postedAt: d.requestedAt, draftId: d.id, calls: d.calls, raiserRunning };
      },
      // After a Reject's reviseDraft the raiser is revising, and a second one would land mid-turn
      busy: (live) => (live.raiserRunning ? 'wait for the author to finish revising this draft' : undefined),
      async approve(seq, live) {
        const r = await engine.acceptDraft(seq.jobId, seq.stepId!, live.draftId!, live.calls!);
        return r.ok ? OK : { ok: false, reason: r.reason };
      },
      async sendBack(seq, live, text) {
        const r = engine.reviseDraft(seq.jobId, seq.stepId!, live.draftId!, text);
        return r.ok ? OK : { ok: false, reason: r.reason };
      },
    },
  };
}

// Approve routes refuse until every decision is accepted, then finish the draft with the pre-approvals and acks only they carry
export function createDecisionGuard(
  deps: Pick<DraftDeps, 'jobQueue' | 'store'>, adapters: DraftAdapters, opts: { enforce: boolean; inFlight: Set<string> },
): DecisionGuard {
  const pass: GuardResult = { done: () => {} };
  return (q) => {
    const open = openQueryFor(deps, q);
    const seq = open && deps.store.openFor(open);
    const live = seq && adapters[seq.draftKind].live(seq);
    if (!seq || !live || !binds(seq, live)) return pass;
    if (opts.inFlight.has(seq.id)) return { refusal: 'this draft is being acted on — try again in a moment' };
    if (!isComplete(seq)) return opts.enforce ? { refusal: DECIDE_FIRST } : pass;
    // A complete sequence is the applier's to approve too: hold its lock, and resolve it once the route has approved
    opts.inFlight.add(seq.id);
    return {
      done: (approved) => {
        try { if (approved) deps.store.resolve(seq); } finally { opts.inFlight.delete(seq.id); }
      },
    };
  };
}

function openQueryFor(deps: Pick<DraftDeps, 'jobQueue'>, q: GuardQuery): OpenQuery | undefined {
  if (q.kind === 'plan') return { jobId: q.jobId, draftKind: 'plan' };
  if (q.kind !== 'write_draft') return { jobId: q.jobId, stepId: q.stepId, draftKind: q.kind };
  const d = deps.jobQueue.get(q.jobId)?.steps.find((s) => s.id === q.stepId)?.drafts?.find((x) => x.id === q.draftId);
  return d && { jobId: q.jobId, stepId: q.stepId, draftKind: 'write_draft', draftRef: draftKey(q.jobId, q.stepId, d.raisedBy).draftRef };
}
