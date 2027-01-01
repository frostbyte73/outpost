import { describe, it, expect, vi } from 'vitest';
import { handBackRevisedDraft, type ReviseHost } from '../../src/work/draft-revise.js';
import { reviseDraft, type DraftHost } from '../../src/work/write-draft-runner.js';
import type { ActionStep, JobRecord, OrchestratedStep, Step } from '../../src/work/work-types.js';
import type { DraftRaisedBy, WriteDraft } from '../../src/work/write-draft.js';

// Each guard is a window where handing a Rejected draft back would let the user approve it under a raiser still on it

function draft(raisedBy: DraftRaisedBy, revising?: WriteDraft['revising']): WriteDraft {
  return { id: 'd1', action: 'write.linear-comment', raisedBy, summary: 's', calls: [{ id: 'c1', bash: 'true' }], requestedAt: 1, ...(revising ? { revising } : {}) };
}

function actionStep(d: WriteDraft, over: Partial<ActionStep> = {}): ActionStep {
  return {
    id: 's1', type: 'action', title: 't', description: '', goal: 'g', action: 'write.linear-comment',
    workspace: { kind: 'none' }, state: 'running', sessionId: 'sess', createdAt: 0, updatedAt: 0, drafts: [d], ...over,
  } as ActionStep;
}

function controllerStep(d: WriteDraft, over: Partial<OrchestratedStep> = {}): OrchestratedStep {
  return {
    id: 's1', type: 'orchestrated', title: 't', description: '', controller: 'code.orchestrate-pr', goal: 'g',
    workspace: { kind: 'writable', repoCwd: '/tmp/r', branch: 'b' }, boundAction: 'code.orchestrate-pr',
    dispatches: [{ id: 'x1', action: 'code.review-diff', brief: 'b', status: 'running', sessionId: 'child' }] as OrchestratedStep['dispatches'],
    inbox: [], roundsSpent: 1, consecutiveSelfRounds: 0, state: 'running', sessionId: 'sess', createdAt: 0, updatedAt: 0, drafts: [d], ...over,
  };
}

function harness(step: Step, busy = false) {
  let cur = step;
  const handBack = vi.fn();
  const host: ReviseHost = {
    now: () => 5,
    getStep: () => cur,
    mutateStep: (_j, _s, fn) => { cur = fn(cur); },
    appendStepEvent: () => {},
    raiserBusy: () => busy,
    decisions: { handBack } as unknown as ReviseHost['decisions'],
  };
  return { host, step: () => cur, handBack };
}

const RESUMED = { id: 'r1', resumed: true as const };
const stepRole = { role: 'step' as const, jobId: 'j1', stepId: 's1' };

describe('handBackRevisedDraft', () => {
  it('hands a controller round that ended with neither a redraft nor progress back to the user', () => {
    const h = harness(controllerStep(draft({ kind: 'controller' }, RESUMED)));
    expect(handBackRevisedDraft(h.host, stepRole, 'sess')).toBe(true);
    expect(h.step().state).toBe('gate_pending_approval');
    expect(h.handBack).toHaveBeenCalledWith({ jobId: 'j1', stepId: 's1', draftKind: 'write_draft', draftRef: 'raiser:controller' }, expect.any(String));
  });

  it.each<[string, Step, string, boolean?]>([
    ['the resume is still provisioning', actionStep(draft({ kind: 'step' }, { id: 'r1' })), 'sess'],
    ['the session is working or its resume is queued', actionStep(draft({ kind: 'step' }, RESUMED)), 'sess', true],
    ['the step is terminal', actionStep(draft({ kind: 'step' }, RESUMED), { cancelled: true } as Partial<ActionStep>), 'sess'],
    ['the draft was never sent back', actionStep(draft({ kind: 'step' })), 'sess'],
    ['the Stop is a superseded session\'s', actionStep(draft({ kind: 'step' }, RESUMED)), 'old-sess'],
    ['the controller moved on with submit_step_progress', controllerStep(draft({ kind: 'controller' }, RESUMED), { state: 'waiting' }), 'sess'],
  ])('does nothing when %s', (_why, step, sessionId, busy) => {
    const h = harness(step, busy);
    expect(handBackRevisedDraft(h.host, stepRole, sessionId)).toBe(false);
    expect(h.step()).toBe(step);
    expect(h.handBack).not.toHaveBeenCalled();
  });
});

describe('reviseDraft', () => {
  it('marks only the latest Reject resumed, even when both land in the same millisecond', async () => {
    let cur: Step = actionStep(draft({ kind: 'step' }), { state: 'gate_pending_approval' });
    let n = 0;
    const resumes: Array<() => void> = [];
    const host = {
      now: () => 10,
      newId: () => `r${++n}`,
      getStep: () => cur,
      mutateStep: (_j: string, _s: string, fn: (s: Step) => Step) => { cur = fn(cur); },
      appendStepEvent: () => {},
      getJob: () => ({ steps: [cur] }) as unknown as JobRecord,
      resumeRaiser: () => new Promise<void>((r) => { resumes.push(r); }),
    } as unknown as DraftHost;

    expect(reviseDraft(host, 'j1', 's1', 'd1', 'first').ok).toBe(true);
    cur = { ...cur, state: 'gate_pending_approval' };
    expect(reviseDraft(host, 'j1', 's1', 'd1', 'second').ok).toBe(true);
    expect(cur.drafts![0]!.revising).toEqual({ id: 'r2' });

    resumes[0]!();
    await Promise.resolve(); await Promise.resolve();
    expect(cur.drafts![0]!.revising).toEqual({ id: 'r2' });
    resumes[1]!();
    await Promise.resolve(); await Promise.resolve();
    expect(cur.drafts![0]!.revising).toEqual({ id: 'r2', resumed: true });
  });
});
