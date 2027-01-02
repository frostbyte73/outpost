import type { Dispatch, OrchestratedStep, WorkspaceRef } from './work-types.js';
import type { WriteDraft } from './write-draft.js';
import { readonlyView } from './workspace.js';
import { PASS_RE } from '../steps/review-convergence.js';
import { nextPipelineStep, REVIEW_STAGE, type PipelineStep } from '../steps/review-pipeline.js';

export interface ReviewPipelineHost {
  getStep(jobId: string, stepId: string): OrchestratedStep | undefined;
  mutateStep(jobId: string, stepId: string, fn: (s: OrchestratedStep) => OrchestratedStep): void;
  // False once the job is done, abandoned or being torn down: nothing may spawn for it after that.
  jobAcceptsWork(jobId: string): boolean;
  provision(dispatchId: string, ws: WorkspaceRef, stepInputs: Record<string, unknown> | undefined): Promise<string | null>;
  releaseTree(dispatchId: string): void;
  spawnChild(jobId: string, stepId: string, d: Dispatch): void;
  closeSessions(sessionIds: string[]): void;
  settle(jobId: string, stepId: string, dispatchId: string, status: 'done' | 'failed' | 'cancelled', r: { output?: string; failure?: string }): void;
  newId(): string;
  now(): number;
}

const LIVE = new Set<Dispatch['status']>(['queued', 'running', 'awaiting_approval']);

type Spare = (d: Dispatch) => boolean;
const spareNone: Spare = () => false;

// Cancels every live stage child; the running parents are returned for the caller to settle, which queues dispatch-done.
export function stopReviews(dispatches: Dispatch[], now: number): { dispatches: Dispatch[]; sessions: string[]; parents: string[] } {
  const stops = (d: Dispatch) => LIVE.has(d.status) && !!d.parentDispatchId;
  return {
    dispatches: dispatches.map((d) => stops(d) ? { ...d, status: 'cancelled', finishedAt: now } : d),
    sessions: dispatches.filter((d) => stops(d) && d.sessionId).map((d) => d.sessionId!),
    parents: dispatches.filter((d) => d.status === 'running' && d.pipeline).map((d) => d.id),
  };
}

// Cancels unspared live dispatches in place: once a step stops or restarts, their dispatch-done would be stale
export function stopLiveDispatches(dispatches: Dispatch[], now: number, reason: string, spare: Spare = spareNone): Dispatch[] {
  return dispatches.map((d) => LIVE.has(d.status) && !spare(d) ? { ...d, status: 'cancelled', finishedAt: now, failure: reason } : d);
}

// Session ids of the live dispatches stopLiveDispatches would cancel
export function liveSessions(dispatches: Dispatch[], spare: Spare = spareNone): string[] {
  return dispatches.filter((d) => LIVE.has(d.status) && !spare(d) && d.sessionId).map((d) => d.sessionId!);
}

// Killed midway, a dispatch running a write the user approved leaves nothing recording which calls landed
export function runsApprovedWrite(drafts: WriteDraft[] | undefined, isWorking: (sessionId: string) => boolean): Spare {
  // A pin is consumed as its call starts, so the last call still runs with every pin spent
  return (d) => d.status === 'running' && (drafts ?? []).some((w) =>
    !!w.approvedAt && w.raisedBy.kind === 'dispatch' && w.raisedBy.dispatchId === d.id
    && ((!!d.sessionId && isWorking(d.sessionId)) || w.calls.some((c) => c.consumedAt === undefined)));
}

// Stamps a queued code.review-diff dispatch as a running pipeline, then drives its first stage.
export async function startReviewPipeline(h: ReviewPipelineHost, jobId: string, stepId: string, parentId: string): Promise<void> {
  const step = h.getStep(jobId, stepId);
  const parent = step?.dispatches.find((d) => d.id === parentId);
  if (!step || !parent) return;
  if (parent.pipeline) { advanceReviewPipeline(h, jobId, stepId, parentId); return; }
  if (parent.status !== 'queued') return;

  const stopped = (s: OrchestratedStep) => s.cancelled || !!s.failure || !h.jobAcceptsWork(jobId);
  const cancelParent = (s: OrchestratedStep): OrchestratedStep => ({
    ...s, dispatches: s.dispatches.map((d) => d.id === parentId && d.status === 'queued' ? { ...d, status: 'cancelled', finishedAt: h.now() } : d),
  });
  const failProvision = (failure: string) => {
    const cur = h.getStep(jobId, stepId);
    if (!cur || stopped(cur)) h.mutateStep(jobId, stepId, cancelParent);
    else h.settle(jobId, stepId, parentId, 'failed', { failure });
  };

  let worktreePath = typeof parent.inputs?.worktreePath === 'string' ? parent.inputs.worktreePath : undefined;
  const provisioned = !worktreePath;
  if (!worktreePath) {
    try {
      worktreePath = await h.provision(parent.id, parent.workspace ?? readonlyView(step.workspace), step.inputs) ?? undefined;
    } catch (e) {
      failProvision(`workspace provision failed: ${(e as Error).message ?? e}`);
      return;
    }
    if (!worktreePath) {
      failProvision('the review has no tree to read: pass inputs.worktreePath or a workspace');
      return;
    }
  }
  const range = typeof parent.inputs?.diffRange === 'string' ? parent.inputs.diffRange : undefined;
  const base = range?.split(/\.\.\.?/)[0] || 'HEAD';
  const m = PASS_RE.exec(parent.brief);
  const pass = m ? Number(m[1]) : 1 + step.dispatches.filter((d) => d.pipeline && d.status === 'done').length;
  const pipeline = { pass, worktreePath, base };
  let stamped = false;
  h.mutateStep(jobId, stepId, (s) => {
    if (stopped(s)) return cancelParent(s);
    return {
      ...s,
      dispatches: s.dispatches.map((d) => {
        if (d.id !== parentId || d.status !== 'queued') return d;
        stamped = true;
        return { ...d, status: 'running', startedAt: h.now(), pipeline };
      }),
    };
  });
  if (!stamped) {
    if (provisioned) h.releaseTree(parentId);
    return;
  }
  advanceReviewPipeline(h, jobId, stepId, parentId);
}

// Decides and records the next stage in one mutation, so a replayed settle or a second caller creates nothing twice.
export function advanceReviewPipeline(h: ReviewPipelineHost, jobId: string, stepId: string, parentId: string): void {
  let act: PipelineStep = { kind: 'wait' };
  let created: Dispatch[] = [];
  let orphaned: string[] = [];
  let stoppedParents: string[] = [];
  h.mutateStep(jobId, stepId, (s) => {
    const parent = s.dispatches.find((d) => d.id === parentId);
    if (parent?.status !== 'running' || !parent.pipeline) return s;
    // A step stopped without settleOrchestratedStep leaves nobody else to end its review
    if (s.cancelled || s.failure || !h.jobAcceptsWork(jobId)) {
      const stopped = stopReviews(s.dispatches, h.now());
      orphaned = stopped.sessions;
      // Nobody is left to hear a finished job's review end, so its parents are just cancelled
      if (h.jobAcceptsWork(jobId)) stoppedParents = stopped.parents;
      const dispatches = h.jobAcceptsWork(jobId) ? stopped.dispatches
        : stopped.dispatches.map((d) => stopped.parents.includes(d.id) ? { ...d, status: 'cancelled' as const, finishedAt: h.now() } : d);
      return { ...s, dispatches };
    }
    act = nextPipelineStep(s, parent);
    if (act.kind === 'finish') return { ...s, reviewSeen: act.seen };
    if (act.kind !== 'spawn') return s;
    const { angles, verify } = act;
    created = act.children.map((c) => ({
      id: h.newId(), action: REVIEW_STAGE, brief: c.brief, inputs: c.inputs, workspace: { kind: 'none' },
      parentDispatchId: parentId, stage: c.stage, status: 'queued', attempts: c.attempts,
      ...(c.retryOf ? { retryOf: c.retryOf } : {}),
    }));
    const dispatches = angles || verify
      ? s.dispatches.map((d) => d.id === parentId
        ? { ...d, pipeline: { ...d.pipeline!, ...(angles ? { angles } : {}), ...(verify ? { verify } : {}) } }
        : d)
      : s.dispatches;
    return { ...s, dispatches: [...dispatches, ...created] };
  });
  if (orphaned.length) h.closeSessions(orphaned);
  for (const id of stoppedParents) h.settle(jobId, stepId, id, 'cancelled', { failure: 'review stopped: its step or job stopped' });
  for (const d of created) h.spawnChild(jobId, stepId, d);
  const done = act as PipelineStep;
  if (done.kind === 'finish') h.settle(jobId, stepId, parentId, 'done', { output: done.output });
  if (done.kind === 'fail') h.settle(jobId, stepId, parentId, 'failed', { failure: done.reason });
}
