import { isTerminalStep } from '../steps/index.js';
import type { SessionRole } from './restart-reconcile.js';
import type { Step } from './work-types.js';
import { draftKey, replaceDraft, type DraftHost } from './write-draft-runner.js';

export type ReviseHost = Pick<DraftHost, 'getStep' | 'mutateStep' | 'appendStepEvent' | 'now' | 'raiserBusy' | 'decisions'>;

const REOPENED = 'The author ended its turn without revising this — decide it again.';

// Nothing else returns a Rejected draft whose raiser never redrafted; `apply: false` only asks whether it would
export function handBackRevisedDraft(host: ReviseHost, role: SessionRole | undefined, sessionId: string, apply = true): boolean {
  if (!role || role.role === 'orchestrator') return false;
  const { jobId, stepId } = role;
  const step = host.getStep(jobId, stepId);
  if (!step || isTerminalStep(step)) return false;
  const dispatchId = role.role === 'dispatch' ? role.dispatchId : undefined;
  const draft = step.drafts?.find((d) => !d.approvedAt && (dispatchId
    ? d.raisedBy.kind === 'dispatch' && d.raisedBy.dispatchId === dispatchId
    : d.raisedBy.kind !== 'dispatch'));
  if (!draft?.revising?.resumed) return false;
  const dispatch = dispatchId && step.type === 'orchestrated' ? step.dispatches.find((x) => x.id === dispatchId) : undefined;
  const raiser = dispatchId ? dispatch && { sessionId: dispatch.sessionId, state: dispatch.status } : step;
  if (!raiser || raiser.sessionId !== sessionId || raiser.state !== 'running') return false;
  if (host.raiserBusy?.(sessionId, dispatchId ? `${jobId}#${stepId}#${dispatchId}` : `${jobId}#${stepId}`)) return false;
  if (!apply) return true;

  host.mutateStep(jobId, stepId, (s) => {
    const next = { ...replaceDraft(s, draft.id, ({ revising: _revising, ...d }) => d), updatedAt: host.now() };
    if (!dispatchId) return { ...next, state: 'gate_pending_approval' as const };
    if (next.type !== 'orchestrated') return next;
    return {
      ...next,
      dispatches: next.dispatches.map((x) => x.id === dispatchId ? { ...x, status: 'awaiting_approval' as const } : x),
    };
  });
  host.appendStepEvent(jobId, stepId, 'system', `${draft.action} ended its turn without a new draft — back to you to decide`);
  try {
    host.decisions?.handBack(draftKey(jobId, stepId, draft.raisedBy), REOPENED);
  } catch (e) {
    console.warn(`[work] reopening the rejected decisions on step ${stepId} failed: ${(e as Error).message}`);
  }
  return true;
}

// A controller that answered with a move instead of a redraft left its draft behind, so a later round's end is not this revise's
export function dropControllerRevising(s: Step): Pick<Step, 'drafts'> | undefined {
  if (!s.drafts?.some((d) => d.revising && d.raisedBy.kind === 'controller')) return undefined;
  return {
    drafts: s.drafts.map((d) => {
      if (!d.revising || d.raisedBy.kind !== 'controller') return d;
      const { revising: _revising, ...rest } = d;
      return rest;
    }),
  };
}
