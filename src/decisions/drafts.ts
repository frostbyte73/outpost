import type { JobRecord, Step } from '../work/work-types.js';
import type { JobQueue } from '../work/work-queue.js';
import type { WorkEngine } from '../work/engine.js';
import type { PinnedCall } from '../work/write-draft.js';
import { draftKey } from '../work/write-draft-runner.js';
import { isTerminalStep } from '../steps/index.js';
import type { DecisionItem, DecisionStore, DraftKind, OpenQuery, PlanTarget, SequenceWithItems } from './store.js';

// How a decision sequence reaches the draft it decides: is it still waiting, approve it, send a Reject back (storage.md D15)

export const DECIDE_FIRST = 'decide its decisions';
export const STAGE_APPROVE = 'this draft is decided in stages: accept each decision and the author carries on to the next stage';

export type Outcome = { ok: true } | { ok: false; reason: string };

export interface Live {
  postedAt: number; draftVersion?: number; sessionId?: string; draftId?: string; calls?: PinnedCall[]; raiserRunning?: boolean;
  selfApproving?: boolean; heldQuestion?: boolean;
}

export interface DraftAdapter {
  live(seq: SequenceWithItems): Live | undefined;
  // No draft to decide yet, but one is coming that this sequence should carry over to (a Retry's next attempt)
  waiting?(seq: SequenceWithItems): boolean;
  // Nothing will ever run this sequence's draft, so the applier closes it rather than leave it open for good
  orphaned?(seq: SequenceWithItems): boolean;
  // A refusal that clears on its own, so a verdict or an apply waits rather than fails
  busy(live: Live): string | undefined;
  approve(seq: SequenceWithItems, live: Live): Promise<Outcome>;
  sendBack(seq: SequenceWithItems, live: Live, text: string): Promise<Outcome>;
  // Absent where the author can't take a turn without the draft moving: a write draft's raiser reports when its turn ends
  ask?(seq: SequenceWithItems, live: Live, text: string): Promise<Outcome>;
  // A busy author's verdict waits only where nothing can approve the draft past it; elsewhere it is refused
  queues?(live: Live): boolean;
  decline(seq: SequenceWithItems, live: Live, reason: string): Promise<Outcome>;
  // A Decline whose draft went away before it applied but whose author is still on it; absent, the Decline is dropped
  declineWithdrawn?(seq: SequenceWithItems, reason: string): Promise<Outcome>;
}

export type DraftAdapters = Record<DraftKind, DraftAdapter>;

export interface DraftDeps {
  jobQueue: Pick<JobQueue, 'get' | 'mutate'>;
  store: DecisionStore;
  engine: Pick<WorkEngine, 'approveAuthorDraft' | 'resolveStepGate' | 'onPlanApproved' | 'onReconciliationApproved'
    | 'onPlanRejected' | 'onReconciliationDiscarded' | 'acceptDraft' | 'reviseDraft' | 'isSessionWorking'
    | 'declineAuthorDraft' | 'denyDraft' | 'pushStepInbox'>;
  sendSessionTurn(sessionId: string, text: string): Promise<void>;
}

export type GuardQuery = { kind: 'author_draft' | 'gate'; jobId: string; stepId: string } | { kind: 'plan'; jobId: string }
  | { kind: 'write_draft'; jobId: string; stepId: string; draftId: string };

// A refusal, or leave to approve: the route calls done with whether its approval went through
export type GuardResult = { refusal: string } | { done(approved: boolean): void };

export type DecisionGuard = (q: GuardQuery) => GuardResult;

// Only kinds whose surface mounts the decision card: without it nothing can send a verdict, so refusing would wedge every draft with decisions[].
// pr-block's reply drafts are write drafts that mount none yet, so one sent with decisions[] can't be approved there
export const ENFORCED_KINDS: ReadonlySet<DraftKind> = new Set<DraftKind>(['author_draft', 'plan', 'gate', 'write_draft']);

const OK: Outcome = { ok: true };

export const rejectText = (item: DecisionItem, reason: string) => `Decision ${item.position} "${item.title}" rejected: ${reason}`;

export function askText(seq: SequenceWithItems, item: DecisionItem, text: string): string {
  const where = `jobId: "${seq.jobId}"${seq.stepId ? `, stepId: "${seq.stepId}"` : ''}`;
  const tail = seq.draftKind === 'gate'
    ? `Don't open the gate again yourself. Bind the round that opened it (code.spec for a spec gate) with note \`re-gate after question on ${item.authorId}: <your answer>\`; it re-opens the gate with the whole decisions[], naming ${item.authorId} in changed[] if the answer changes the draft.`
    : `If the answer changes the draft, resubmit it with ${item.authorId} in changed[].`;
  return `Question on decision ${item.position} "${item.title}" (\`${item.authorId}\`): ${text}\n\n`
    + `Answer it with answer_decision({${where}, itemId: "${item.id}", text}). ${tail}`;
}

// While the author revises a rejected decision, it and everything depending on it, directly or through others, wait
export function answering(store: DecisionStore, seq: SequenceWithItems, item: DecisionItem): DecisionItem | undefined {
  const sent = store.sentRejectIds(seq.id);
  if (!sent.size) return undefined;
  const byId = new Map(seq.items.map((i) => [i.authorId, i]));
  const seen = new Set<string>();
  for (const stack = [item.authorId]; stack.length;) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (sent.has(id)) return byId.get(id);
    stack.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return undefined;
}

// The oldest live queued Reject or Ask as its own turn; one that can't be sent is taken back so it never blocks the rest
export async function sendNext(store: DecisionStore, adapter: DraftAdapter, seq: SequenceWithItems, live: Live):
  Promise<{ verdictId: string; outcome: Outcome } | undefined> {
  if (adapter.busy(live)) return undefined;
  const q = store.nextQueued(seq.id);
  const item = q && seq.items.find((i) => i.id === q.itemId);
  if (!q || !item) return undefined;
  const send = q.verdict === 'reject'
    ? adapter.sendBack(seq, live, rejectText(item, q.note))
    : adapter.ask ? adapter.ask(seq, live, askText(seq, item, q.note)) : Promise.resolve<Outcome>({ ok: false, reason: 'this draft takes no questions' });
  const outcome = await send.catch((e: Error): Outcome => ({ ok: false, reason: e.message }));
  if (outcome.ok) store.markSent(q.id);
  else if (q.verdict === 'ask') store.dropAsk(q.id);
  else store.retract(q.itemId, `send-back failed: ${outcome.reason}`);
  return { verdictId: q.id, outcome };
}

export const isComplete = (seq: SequenceWithItems) =>
  seq.items.every((i) => i.state === 'dropped' || i.state === 'accepted' || i.state === 'reworded');

// A sequence decides a draft only if it was revised for it: a redraft sent without decisions[] leaves the old sequence behind
export function binds(seq: SequenceWithItems, live: Live): boolean {
  const savedFor = (seq.versionEvents.at(-1)?.at ?? seq.createdAt) >= live.postedAt;
  return seq.draftKind === 'author_draft' ? savedFor && seq.draftVersion === live.draftVersion : savedFor;
}

// A wholesale replan leaves the old amendment on the job, so an amendment is the plan only while it is newer than the posted one
export function planTargetOf(job: JobRecord | undefined): PlanTarget | undefined {
  const recon = job?.pendingReconciliation;
  const postedAt = job?.plan?.postedAt;
  if (recon && (postedAt === undefined || recon.proposedAt >= postedAt)) return { kind: 'reconciliation', at: recon.proposedAt };
  return postedAt === undefined ? undefined : { kind: 'initial', at: postedAt };
}

// Left on the approved job, the replaced amendment's Apply would land it over the plan. Dropped in the queue, since an engine discard ticks and races the approval's own tick
export function dropStaleAmendment(jobQueue: Pick<JobQueue, 'get' | 'mutate'>, jobId: string): void {
  const job = jobQueue.get(jobId);
  if (job?.pendingReconciliation && planTargetOf(job)?.kind === 'initial') {
    jobQueue.mutate(jobId, ({ pendingReconciliation: _, ...rest }) => rest);
  }
}

const PLAN_MOVED = 'the plan changed since these decisions were made';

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
  // Only once the draft can never be approved: a draft still on its step keeps the guard in force, even a dead dispatch's
  const writeDraftGone = (seq: SequenceWithItems): boolean => {
    const step = liveJob(seq.jobId)?.steps.find((s) => s.id === seq.stepId);
    if (!step || !pendingDraft(seq, step)) return true;
    // An action step that lost its session comes back with its draft on Resume
    return isTerminalStep(step) && !(step.failure?.resumable && !step.cancelled);
  };
  const turn = async (sessionId: string | undefined, text: string, none: string): Promise<Outcome> => {
    if (!sessionId) return { ok: false, reason: none };
    await deps.sendSessionTurn(sessionId, text);
    return OK;
  };
  // The kind of plan to act on, or undefined once the job's plan is no longer the one decided; a NULL target falls back to whether an amendment is pending
  const planKind = (seq: SequenceWithItems): PlanTarget['kind'] | undefined => {
    const job = liveJob(seq.jobId);
    if (job?.state !== 'plan_pending_review') return undefined;
    if (!seq.planTarget) return job.pendingReconciliation ? 'reconciliation' : 'initial';
    const now = planTargetOf(job);
    return now?.kind === seq.planTarget.kind && now.at === seq.planTarget.at ? now.kind : undefined;
  };
  // An amendment's reject must not go through onPlanRejected, which replaces the executing job's steps
  const sendPlanBack = (seq: SequenceWithItems, text: string): Outcome => {
    const kind = planKind(seq);
    if (!kind) return { ok: false, reason: PLAN_MOVED };
    if (kind === 'reconciliation') engine.onReconciliationDiscarded(seq.jobId, text);
    else engine.onPlanRejected(seq.jobId, text);
    return OK;
  };

  return {
    author_draft: {
      live(seq) {
        const step = liveStep(seq);
        if (step?.type !== 'action' || !step.authorDraft) return undefined;
        return {
          postedAt: step.authorDraft.at, draftVersion: step.authorDraft.version, sessionId: step.sessionId,
          selfApproving: step.selfApprove !== undefined,
        };
      },
      // A self-approval applies at turn end, outside the queue, so a verdict can't wait behind it
      queues: (live) => !live.selfApproving,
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
      sendBack: (_seq, live, text) => turn(live.sessionId, text, 'the step has no session to send this to'),
      ask: (_seq, live, text) => turn(live.sessionId, text, 'the step has no session to send this to'),
      async decline(seq, _live, reason) { engine.declineAuthorDraft(seq.jobId, seq.stepId!, reason); return OK; },
    },
    gate: {
      live(seq) {
        const step = liveStep(seq);
        if (step?.type !== 'orchestrated' || step.state !== 'gate_pending_approval' || !step.gate || step.gate.choices?.length) return undefined;
        return { postedAt: step.gate.requestedAt, heldQuestion: step.inbox.some((i) => i.kind === 'user-message') };
      },
      queues: () => true,
      // A declined gate is being redrafted and a choices gate is answered by a pick: neither is gone
      waiting: (seq) => {
        const step = liveStep(seq);
        return step?.type === 'orchestrated' && (!step.gate || !!step.gate.choices?.length);
      },
      // An Ask waits in the inbox until the controller ends the turn that opened the gate
      busy: (live) => (live.heldQuestion ? 'wait for the controller to take your question' : undefined),
      async approve(seq) {
        return engine.resolveStepGate(seq.jobId, seq.stepId!, true) ? OK : { ok: false, reason: 'a triage gate settles its own decisions once its replies are accepted' };
      },
      async sendBack(seq, _live, text) { engine.resolveStepGate(seq.jobId, seq.stepId!, false, text); return OK; },
      // A user message is the one delivery a gated step takes: the controller answers, then binds the round that re-opens the gate
      async ask(seq, _live, text) { engine.pushStepInbox(seq.jobId, seq.stepId!, { kind: 'user-message', body: text }); return OK; },
      async decline(seq, _live, reason) {
        engine.resolveStepGate(seq.jobId, seq.stepId!, false, `Declined the whole draft: ${reason}`);
        return OK;
      },
      // A message the user typed cleared the gate inside the Decline's window: the controller still hears it
      async declineWithdrawn(seq, reason) {
        engine.pushStepInbox(seq.jobId, seq.stepId!, { kind: 'user-message', body: `The user declined the whole draft: ${reason}` });
        return OK;
      },
    },
    plan: {
      live(seq) {
        const job = liveJob(seq.jobId);
        if (!job || !planKind(seq)) return undefined;
        return {
          postedAt: seq.planTarget?.at ?? job.pendingReconciliation?.proposedAt ?? job.plan?.postedAt ?? 0,
          sessionId: job.orchestratorSessionId,
        };
      },
      // A reject while the planner is mid-turn would start a second planner beside it
      busy: (live) => (engine.isSessionWorking(live.sessionId) ? 'wait for the planner to finish this turn' : undefined),
      async approve(seq) {
        const kind = planKind(seq);
        if (!kind) return { ok: false, reason: PLAN_MOVED };
        if (kind === 'reconciliation') { engine.onReconciliationApproved(seq.jobId); return OK; }
        dropStaleAmendment(deps.jobQueue, seq.jobId);
        engine.onPlanApproved(seq.jobId);
        return OK;
      },
      sendBack: async (seq, _live, text) => sendPlanBack(seq, text),
      decline: async (seq, _live, reason) => sendPlanBack(seq, `Plan declined: ${reason}`),
    },
    write_draft: {
      live(seq) {
        const step = liveStep(seq);
        const d = step && pendingDraft(seq, step);
        if (!d) return undefined;
        const by = d.raisedBy;
        const dispatch = by.kind === 'dispatch' && step.type === 'orchestrated' ? step.dispatches.find((x) => x.id === by.dispatchId) : undefined;
        const raiserRunning = by.kind === 'dispatch' ? dispatch?.status === 'running' : step.state === 'running';
        const sessionId = by.kind === 'dispatch' ? dispatch?.sessionId : step.sessionId;
        return { postedAt: d.requestedAt, draftId: d.id, calls: d.calls, raiserRunning, sessionId };
      },
      orphaned: writeDraftGone,
      waiting: (seq) => !writeDraftGone(seq),
      // Resume brings the draft back, and the Decline applies to it then
      declineWithdrawn: async () => ({ ok: false, reason: 'the step is waiting to be resumed' }),
      // After a Reject's reviseDraft the raiser is revising, and a second one would land mid-turn; a session still mid-turn may redraft
      busy: (live) => (live.raiserRunning || engine.isSessionWorking(live.sessionId) ? 'wait for the author to finish its turn' : undefined),
      async approve(seq, live) {
        const r = await engine.acceptDraft(seq.jobId, seq.stepId!, live.draftId!, live.calls!);
        return r.ok ? OK : { ok: false, reason: r.reason };
      },
      async sendBack(seq, live, text) {
        const r = engine.reviseDraft(seq.jobId, seq.stepId!, live.draftId!, text);
        return r.ok ? OK : { ok: false, reason: r.reason };
      },
      async decline(seq, live, reason) {
        const r = engine.denyDraft(seq.jobId, seq.stepId!, live.draftId!, reason);
        return r.ok ? OK : { ok: false, reason: r.reason };
      },
    },
  };
}

// Approve routes refuse until every decision is accepted, then finish the draft with the pre-approvals and acks only they carry
export function createDecisionGuard(
  deps: Pick<DraftDeps, 'jobQueue' | 'store'>, adapters: DraftAdapters, opts: { enforce: ReadonlySet<DraftKind>; inFlight: Set<string> },
): DecisionGuard {
  const pass: GuardResult = { done: () => {} };
  return (q) => {
    const open = openQueryFor(deps, q);
    // Between stages the last one is resolved, so openFor sees nothing while the live draft is still that stage's version
    const last = open && deps.store.lastFor(open);
    const lastLive = last?.stage ? adapters[last.draftKind].live(last) : undefined;
    if (last && lastLive && binds(last, lastLive)) return { refusal: STAGE_APPROVE };
    // One the user's plan edits dropped every decision of decides nothing, but its approval still resolves it
    const seq = open && (deps.store.openFor(open) ?? (last && last.resolvedAt === undefined ? last : undefined));
    const live = seq && adapters[seq.draftKind].live(seq);
    if (!seq || !live || !binds(seq, live)) return pass;
    if (opts.inFlight.has(seq.id)) return { refusal: 'this draft is being acted on — try again in a moment' };
    // An author mid-turn may still resubmit, and a Decline or a verdict still on its way would be overtaken by the approval
    const busy = adapters[seq.draftKind].busy(live);
    if (busy) return { refusal: busy };
    if (deps.store.declined(seq.id)) return { refusal: 'Undo the Decline first' };
    if (deps.store.nextQueued(seq.id)) return { refusal: 'a verdict is still on its way to the author' };
    if (!isComplete(seq)) return opts.enforce.has(seq.draftKind) ? { refusal: DECIDE_FIRST } : pass;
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
