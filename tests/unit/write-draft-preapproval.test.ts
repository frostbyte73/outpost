import { describe, it, expect, vi } from 'vitest';
import { denyDraft, reviseDraft, submitDraft, type DraftHost } from '../../src/work/write-draft-runner.js';
import type { JobRecord, OrchestratedStep, Preapprovals, Step } from '../../src/work/work-types.js';
import type { PinnedCall, WriteDraft } from '../../src/work/write-draft.js';
import { openScratchDb } from '../../src/db/store.js';
import { createDecisionIntake } from '../../src/decisions/intake.js';
import { DecisionStore } from '../../src/decisions/store.js';

// A pre-approval replaces the user's click, never the pin: the daemon calls acceptDraft itself
// with the drafted calls, so everything below the decision is the same path a manual Accept takes.

const SHA = 'b'.repeat(40);

function harness(step: Step, jobPre?: Preapprovals, readiness?: string | Error, global?: { pre?: Preapprovals; merging?: boolean; rerun?: string | Error }) {
  let cur: Step = step;
  const resumeRaiser = vi.fn();
  const events: string[] = [];
  const host: DraftHost = {
    now: () => 1000,
    newId: (() => { let n = 0; return () => `d${++n}`; })(),
    getJob: (): JobRecord => ({
      id: 'j1', source: 'manual', title: 't', description: '', state: 'executing',
      steps: [cur], createdAt: 0, updatedAt: 0, ...(jobPre ? { preapprovals: jobPre } : {}),
    }),
    getStep: () => cur,
    mutateStep: (_j, _s, fn) => { cur = fn(cur); },
    appendStepEvent: (_j, _s, _who, body) => { events.push(body); },
    resumeRaiser,
    settleDispatch: () => {},
    notifyControllerDenied: () => {},
    declineStep: () => {},
    journal: () => {},
    mergeReadiness: async () => {
      if (readiness instanceof Error) throw readiness;
      return readiness;
    },
    rerunReadiness: async () => {
      if (global?.rerun instanceof Error) throw global.rerun;
      return global?.rerun;
    },
    preapprovalDefaults: () => global?.pre,
    mergingFromBase: async () => global?.merging ?? false,
  };
  return { host, step: () => cur, resumeRaiser, events };
}

function step(over: Partial<OrchestratedStep> = {}): OrchestratedStep {
  return {
    id: 's1', type: 'orchestrated', title: 'bump', description: '', controller: 'code.orchestrate-pr', goal: 'g',
    workspace: { kind: 'writable', repoCwd: '/tmp/repo', branch: 'deps/bump-ws' }, baseBranch: 'main',
    boundAction: 'code.orchestrate-pr', dispatches: [], inbox: [], roundsSpent: 3, consecutiveSelfRounds: 0,
    state: 'running', sessionId: 'sess1', createdAt: 0, updatedAt: 0, ...over,
  };
}

const draft = (calls: PinnedCall[], action = 'code.orchestrate-pr'): Omit<WriteDraft, 'id' | 'requestedAt'> =>
  ({ action, raisedBy: { kind: 'controller' }, summary: 's', calls });

const push: PinnedCall = { id: 'c1', label: 'push', bash: 'git push -u origin deps/bump-ws' };
const prCreate: PinnedCall = { id: 'c2', label: 'open PR', bash: 'gh pr create --base main --head deps/bump-ws --title t --body b' };
const merge: PinnedCall = { id: 'c3', label: 'merge', bash: `gh pr merge 42 --squash --match-head-commit ${SHA}` };
const withPr = { pr: { prUrl: 'https://github.com/livekit/agents-js/pull/42', prState: 'open' as const } };

describe('a step with no pre-approvals', () => {
  it('parks the draft exactly as before', async () => {
    const h = harness(step());
    expect(await submitDraft(h.host, 'j1', 's1', draft([push]))).toEqual({ ok: true });
    expect(h.step().state).toBe('gate_pending_approval');
    expect(h.step().drafts![0]!.approvedAt).toBeUndefined();
    expect(h.step().drafts![0]!.autoApproveMiss).toBeUndefined();
  });
});

describe('a merge from the base under the Settings default', () => {
  const calls: PinnedCall[] = [
    { id: 'm1', label: 'commit', bash: 'git commit --no-edit' },
    { id: 'm2', label: 'push', bash: 'git push origin deps/bump-ws' },
  ];

  it('is auto-approved while the merge is in progress', async () => {
    const h = harness(step(), undefined, undefined, { pre: { syncBase: true }, merging: true });
    expect(await submitDraft(h.host, 'j1', 's1', draft(calls, 'code.resolve-conflicts'))).toEqual({ ok: true, autoApproved: true });
  });

  it('reaches the user when the job turns syncBase off', async () => {
    const h = harness(step(), { syncBase: false }, undefined, { pre: { syncBase: true }, merging: true });
    expect(await submitDraft(h.host, 'j1', 's1', draft(calls, 'code.resolve-conflicts'))).toEqual({ ok: true });
  });
});

describe('a covered draft', () => {
  it('is approved by the daemon, marked as such, and resumes the raiser', async () => {
    const h = harness(step(), { push: true, openPr: true });
    expect(await submitDraft(h.host, 'j1', 's1', draft([push, prCreate]))).toEqual({ ok: true, autoApproved: true });
    const d = h.step().drafts![0]!;
    expect(d.approvedAt).toBe(1000);
    expect(d.approvedBy).toBe('preapproval');
    expect(d.calls.map((c) => c.bash)).toEqual([push.bash, prCreate.bash]);
    expect(h.step().state).toBe('running');
    expect(h.resumeRaiser).toHaveBeenCalledOnce();
    expect(h.events.at(-1)).toBe('auto-approved (push, openPr): push, open PR');
  });

  it('leaves no decision sequence open', async () => {
    const store = new DecisionStore(openScratchDb());
    const h = harness(step(), { push: true });
    h.host.decisions = createDecisionIntake({ store, decisionOf: () => undefined });
    const decisions = [{ id: 'push', title: 'Push', choice: 'c', reasoning: 'r', refs: ['call:1'], noAlternative: 'none' }];
    expect(await submitDraft(h.host, 'j1', 's1', draft([push]), { decisions })).toEqual({ ok: true, autoApproved: true });
    const seq = store.current({ jobId: 'j1', stepId: 's1', draftKind: 'write_draft', draftRef: 'raiser:controller' });
    expect(seq?.resolvedAt).toBeDefined();
    expect(seq?.items.map((i) => i.state)).toEqual(['accepted']);
  });

  describe('after the user rejects a call', () => {
    const HELD = 'you asked for changes to this draft, so approve it yourself';
    const rejectPush = async () => {
      const store = new DecisionStore(openScratchDb());
      const h = harness(step(), { push: true, openPr: true });
      h.host.decisions = createDecisionIntake({ store, decisionOf: () => undefined });
      expect(await submitDraft(h.host, 'j1', 's1', draft([push, merge]))).toEqual({ ok: true });
      const seq = store.current({ jobId: 'j1', stepId: 's1', draftKind: 'write_draft', draftRef: 'raiser:controller' })!;
      const rejected = store.decide({ itemId: seq.items[0]!.id, verdict: 'reject', version: seq.version, note: 'not yet' });
      if (!rejected.ok) throw new Error(rejected.reason);
      expect(reviseDraft(h.host, 'j1', 's1', h.step().drafts![0]!.id, 'not yet')).toEqual({ ok: true });
      store.markSent(rejected.verdict.id);
      h.resumeRaiser.mockClear();
      return h;
    };
    const redraft = async (h: Awaited<ReturnType<typeof rejectPush>>, calls: PinnedCall[]) => {
      expect(await submitDraft(h.host, 'j1', 's1', draft(calls))).toEqual({ ok: true });
      expect(h.step().drafts!.at(-1)!.autoApproveMiss).toBe(HELD);
    };

    it('holds a redraft past 20 calls and the redraft after it', async () => {
      const h = await rejectPush();
      await redraft(h, Array.from({ length: 21 }, (_, i) => ({ ...push, id: `p${i}` })));
      await redraft(h, [push, prCreate]);
      expect(h.resumeRaiser).not.toHaveBeenCalled();
    });

    it('holds the rejected call when a redraft drops it and a later one adds it back', async () => {
      const h = await rejectPush();
      await redraft(h, [prCreate]);
      await redraft(h, [push, prCreate]);
      expect(h.resumeRaiser).not.toHaveBeenCalled();
    });

    it('still pre-approves another action\'s draft under the same raiser', async () => {
      const h = await rejectPush();
      expect(await submitDraft(h.host, 'j1', 's1', draft([push], 'code.fix-ci'))).toEqual({ ok: true, autoApproved: true });
    });

    it('pre-approves another action\'s redraft after its first draft missed', async () => {
      const h = await rejectPush();
      const issue: PinnedCall = { id: 'c9', label: 'comment issue', bash: 'gh issue comment 5 --body hi' };
      expect(await submitDraft(h.host, 'j1', 's1', draft([push, issue], 'code.fix-ci'))).toEqual({ ok: true });
      expect(await submitDraft(h.host, 'j1', 's1', draft([push], 'code.fix-ci'))).toEqual({ ok: true, autoApproved: true });
    });

    it('holds the asked-to-change action after another action\'s draft in between', async () => {
      const h = await rejectPush();
      expect(await submitDraft(h.host, 'j1', 's1', draft([push], 'code.fix-ci'))).toEqual({ ok: true, autoApproved: true });
      await redraft(h, [push, prCreate]);
    });

    it('still holds it after the user denies another action\'s draft in between', async () => {
      const h = await rejectPush();
      const issue: PinnedCall = { id: 'c9', label: 'comment issue', bash: 'gh issue comment 5 --body hi' };
      expect(await submitDraft(h.host, 'j1', 's1', draft([push, issue], 'code.fix-ci'))).toEqual({ ok: true });
      expect(denyDraft(h.host, 'j1', 's1', h.step().drafts!.at(-1)!.id, 'no')).toEqual({ ok: true });
      await redraft(h, [push, prCreate]);
    });
  });

  it('honours a step override that turns a job setting off', async () => {
    const h = harness(step({ preapprovals: { openPr: false } }), { push: true, openPr: true });
    await submitDraft(h.host, 'j1', 's1', draft([prCreate]));
    expect(h.step().state).toBe('gate_pending_approval');
  });
});

describe('a draft that is not fully covered', () => {
  it('goes to the user whole, with the reason recorded', async () => {
    const issue: PinnedCall = { id: 'c9', label: 'comment issue', bash: 'gh issue comment 5 --body hi' };
    const h = harness(step(), { push: true });
    expect(await submitDraft(h.host, 'j1', 's1', draft([push, issue]))).toEqual({ ok: true });
    const d = h.step().drafts![0]!;
    expect(d.approvedAt).toBeUndefined();
    expect(d.autoApproveMiss).toContain('comment issue');
    expect(h.step().state).toBe('gate_pending_approval');
    expect(h.resumeRaiser).not.toHaveBeenCalled();
  });
});

describe('a pre-approved merge', () => {
  it('is approved when the fresh readiness check passes', async () => {
    const h = harness(step(withPr), { merge: true }, undefined);
    expect(await submitDraft(h.host, 'j1', 's1', draft([merge], 'code.merge-pr'))).toEqual({ ok: true, autoApproved: true });
  });

  it('goes to the user when the readiness check names a blocker', async () => {
    const h = harness(step(withPr), { merge: true }, 'review is CHANGES_REQUESTED');
    await submitDraft(h.host, 'j1', 's1', draft([merge], 'code.merge-pr'));
    expect(h.step().drafts![0]!.autoApproveMiss).toContain('CHANGES_REQUESTED');
  });

  it('goes to the user, not a throw, when the readiness check itself fails', async () => {
    const h = harness(step(withPr), { merge: true }, new Error('gh: timeout'));
    await expect(submitDraft(h.host, 'j1', 's1', draft([merge], 'code.merge-pr'))).resolves.toEqual({ ok: true });
    expect(h.step().drafts![0]!.autoApproveMiss).toContain('gh: timeout');
  });
});

describe('drafts that are never auto-approved', () => {
  it('leaves an action step alone', async () => {
    const h = harness({
      id: 's1', type: 'action', title: 't', description: '', action: 'write.linear-comment', goal: 'g',
      workspace: { kind: 'none' }, state: 'running', sessionId: 'x', createdAt: 0, updatedAt: 0,
    }, { push: true });
    await submitDraft(h.host, 'j1', 's1', { ...draft([push]), raisedBy: { kind: 'step' } });
    expect(h.step().state).toBe('gate_pending_approval');
    expect(h.resumeRaiser).not.toHaveBeenCalled();
  });
});

describe('a pre-approved CI rerun', () => {
  const rerun: PinnedCall = { id: 'r1', label: 'rerun', bash: 'gh run rerun 37994209652 --failed' };

  it('is auto-approved once the run checks out', async () => {
    const h = harness(step(), { rerunCi: true });
    expect(await submitDraft(h.host, 'j1', 's1', draft([rerun], 'code.fix-ci'))).toEqual({ ok: true, autoApproved: true });
  });

  it('reaches the user with the reason when the run does not', async () => {
    const h = harness(step(), { rerunCi: true }, undefined, { rerun: 'run is already on attempt 2' });
    expect(await submitDraft(h.host, 'j1', 's1', draft([rerun], 'code.fix-ci'))).toEqual({ ok: true });
    expect(h.step().drafts![0]!.autoApproveMiss).toContain('attempt 2');
  });

  it('reaches the user when the run cannot be read', async () => {
    const h = harness(step(), { rerunCi: true }, undefined, { rerun: new Error('gh: HTTP 404') });
    expect(await submitDraft(h.host, 'j1', 's1', draft([rerun], 'code.fix-ci'))).toEqual({ ok: true });
    expect(h.step().drafts![0]!.autoApproveMiss).toContain('HTTP 404');
  });
});

describe('a review step approving the PR it reviewed', () => {
  const reviewStep = (over: Partial<OrchestratedStep> = {}) => step({
    controller: 'code.orchestrate-review', boundAction: 'code.submit-pr-verdict',
    workspace: { kind: 'readonly', repoCwd: '/tmp/repo', ref: 'refs/pull/42/head' }, baseBranch: undefined,
    inputs: { prUrl: 'https://github.com/livekit/agents-js/pull/42' }, ...over,
  });
  const approve: PinnedCall = { id: 'c9', label: 'verdict', bash: 'gh pr review 42 --approve' };

  function withReadiness(s: OrchestratedStep, pre: Preapprovals | undefined, blocker?: string) {
    const h = harness(s, pre);
    h.host.approveReadiness = async () => blocker;
    return h;
  }

  it('is approved by the daemon when approvePr is on and the PR re-reads clean', async () => {
    const h = withReadiness(reviewStep(), { approvePr: true });
    expect(await submitDraft(h.host, 'j1', 's1', draft([approve], 'code.submit-pr-verdict'))).toEqual({ ok: true, autoApproved: true });
    expect(h.step().drafts![0]!.approvedBy).toBe('preapproval');
    expect(h.events.at(-1)).toBe('auto-approved (approvePr): verdict');
  });

  it('goes to the user with the re-read\'s reason', async () => {
    const h = withReadiness(reviewStep(), { approvePr: true }, 'head moved to fffffff since the review of def4567');
    await submitDraft(h.host, 'j1', 's1', draft([approve], 'code.submit-pr-verdict'));
    expect(h.step().state).toBe('gate_pending_approval');
    expect(h.step().drafts![0]!.autoApproveMiss).toContain('head moved');
  });

  it('stays gated without approvePr', async () => {
    const h = withReadiness(reviewStep(), { push: true });
    await submitDraft(h.host, 'j1', 's1', draft([approve], 'code.submit-pr-verdict'));
    expect(h.step().state).toBe('gate_pending_approval');
  });
});
