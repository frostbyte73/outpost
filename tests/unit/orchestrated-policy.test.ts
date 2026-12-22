import { describe, expect, it } from 'vitest';
import {
  validateNext, briefKey, MAX_CONSECUTIVE_SELF_ROUNDS, MAX_DISPATCH_ATTEMPTS,
  MERGE_ACTION, unkeptVisualLoop, type ActionInfo,
} from '../../src/steps/orchestrated-policy.js';
import { DIFF_SLACK, PLAN_MAX_FILES, PLAN_MAX_LINES } from '../../src/steps/plan-size.js';
import { REVIEW_MAX_BLOCKING_PASSES } from '../../src/steps/review-convergence.js';
import type { Dispatch, NextMove, OrchestratedStep, UiSnapshot } from '../../src/work/work-types.js';

const info: ActionInfo = {
  sideEffects: (a) => ({
    'code.review-diff': 'none',
    'code.review-visual': 'none',
    'code.review-ux': 'none',
    'code.implement': 'worktree-edit',
    'code.fix-ci': 'external-write',
    'code.merge-pr': 'external-write',
    'write.linear-comment': 'gated-write',
    'write.linear-issue': 'external-write',
  } as Record<string, ReturnType<ActionInfo['sideEffects']>>)[a],
};

function step(over: Partial<OrchestratedStep> = {}): OrchestratedStep {
  return {
    id: 's1', title: 't', description: 'd', type: 'orchestrated',
    controller: 'code.orchestrate-pr', workspace: { kind: 'none' }, goal: 'g',
    dispatches: [], inbox: [], roundsSpent: 0, consecutiveSelfRounds: 0,
    state: 'running', createdAt: 0, updatedAt: 0, specApprovedAt: 1, ...over,
  } as OrchestratedStep;
}

function dispatch(over: Partial<Dispatch> = {}): Dispatch {
  return { id: 'd1', action: 'code.review-diff', brief: 'b', status: 'done', attempts: 1, ...over };
}

describe('validateNext', () => {
  it('allows a plain self-round', () => {
    expect(validateNext(step(), { kind: 'self-round' }, info))
      .toEqual({ kind: 'allow', move: { kind: 'self-round' } });
  });

  it('rejects any move once the step is terminal', () => {
    for (const state of ['resolved', 'failed'] as const) {
      const v = validateNext(step({ state }), { kind: 'self-round' }, info);
      expect(v.kind).toBe('reject');
    }
  });

  // `.failure` can land before `state` catches up to 'failed' — this must reject on its own,
  // not just on `state === 'failed'` (see the matching OR in applyMove's early-return guard).
  it('rejects any move once .failure is set, even if state has not caught up to failed yet', () => {
    const v = validateNext(step({ state: 'running', failure: { reason: 'boom', at: 1 } }), { kind: 'self-round' }, info);
    expect(v.kind).toBe('reject');
  });

  // There is no round cap — a high roundsSpent is a long job, not a violation.
  it('allows a move however many rounds the step has already spent', () => {
    expect(validateNext(step({ roundsSpent: 500 }), { kind: 'self-round' }, info).kind).toBe('allow');
  });

  it('rejects consecutive self-rounds past the cap but still allows a dispatch', () => {
    const s = step({ consecutiveSelfRounds: MAX_CONSECUTIVE_SELF_ROUNDS });
    expect(validateNext(s, { kind: 'self-round' }, info).kind).toBe('reject');
    expect(validateNext(s, { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'x' }] }, info).kind)
      .toBe('allow');
  });

  // Nothing can ever satisfy it: no event to match, no dispatches to finish. The step parks
  // with no gate for the user to resolve — a permanent hang.
  it('rejects a wait that names nothing to wake on', () => {
    const v = validateNext(step(), { kind: 'wait', wait: { reason: 'thinking' } }, info);
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/wake on/);
  });

  it('allows a wait naming any one wake condition', () => {
    const waits = [
      { reason: 'CI', events: ['ci' as const] },
      { reason: 'the author pushes', events: ['head-moved' as const] },
      { reason: 'children', untilAllDispatchesDone: true },
    ];
    for (const wait of waits) {
      expect(validateNext(step(), { kind: 'wait', wait }, info).kind, wait.reason).toBe('allow');
    }
  });

  // The daemon is the only thing that wakes a step. A self-armed timer wakes the controller to
  // learn nothing changed and costs two rounds each time (the delivery + the re-armed wait) —
  // which is how a step burns its budget polling instead of working. Refused at the boundary
  // rather than discouraged in skill prose, because prose did not hold.
  it('refuses a controller-armed resumeAt, even alongside real events', () => {
    for (const wait of [
      { reason: 'soak', resumeAt: 1_700_000_000_000 },
      { reason: 'check back', events: ['pr-state' as const], resumeAt: 1_700_000_000_000 },
    ]) {
      const v = validateNext(step(), { kind: 'wait', wait }, info);
      expect(v, wait.reason).toMatchObject({ kind: 'reject' });
      // The refusal has to hand back both alternatives, or the controller's only read is
      // "that move is illegal" and its next guess is as likely to be `fail`.
      const reason = (v as { reason: string }).reason;
      expect(reason).toContain('head-moved');
      expect(reason).toContain('gate');
    }
  });

  // The rejection text is the only place a controller learns the vocabulary at runtime, so
  // it has to name every event the watcher can actually emit.
  it('names every watched event in the nothing-to-wake-on rejection', () => {
    const v = validateNext(step(), { kind: 'wait', wait: { reason: 'thinking' } }, info);
    const reason = (v as { reason: string }).reason;
    for (const e of ['ci', 'review-state', 'pr-state', 'pr-comments', 'head-moved', 'dispatches']) {
      expect(reason, e).toContain(e);
    }
  });

  // The cap counts unproductive rounds; a round that moved phase or an artifact is real work
  // and is allowed no matter what the counter reads.
  it('allows a self-round at the cap when the round was productive', () => {
    const s = step({ consecutiveSelfRounds: MAX_CONSECUTIVE_SELF_ROUNDS });
    expect(validateNext(s, { kind: 'self-round' }, info, true).kind).toBe('allow');
  });

  // A dispatch workspace is authored by the controller and goes straight to provision().
  // An unknown kind silently degrades to a detached checkout there, so it has to be caught here.
  it('rejects a dispatch workspace the daemon could not provision', () => {
    const bad = { kind: 'readonly' } as unknown as Dispatch['workspace'];
    const v = validateNext(step(), { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'x', workspace: bad! }] }, info);
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/repoCwd/);

    const bogus = { kind: 'sideways', repoCwd: '/x' } as unknown as Dispatch['workspace'];
    expect(validateNext(step(), { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'x', workspace: bogus! }] }, info).kind)
      .toBe('reject');
  });

  it('rejects a dispatch to an unknown action', () => {
    const v = validateNext(step(), { kind: 'dispatch', dispatches: [{ action: 'nope.nope', brief: 'x' }] }, info);
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/unknown action/i);
  });

  it('rejects re-dispatching an identical (action, brief) pair', () => {
    const prior = dispatch({ action: 'code.review-diff', brief: 'same' });
    const v = validateNext(
      step({ dispatches: [prior] }),
      { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'same' }] },
      info,
    );
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/already dispatched/i);
  });

  it('allows the same action with a different brief', () => {
    const prior = dispatch({ action: 'code.review-diff', brief: 'first' });
    const v = validateNext(
      step({ dispatches: [prior] }),
      { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'second' }] },
      info,
    );
    expect(v.kind).toBe('allow');
  });

  it('rejects a dispatch that has burned its attempts', () => {
    const prior = dispatch({ brief: 'same', status: 'failed', attempts: MAX_DISPATCH_ATTEMPTS });
    const v = validateNext(
      step({ dispatches: [prior] }),
      { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'same' }] },
      info,
    );
    expect(v).toMatchObject({ kind: 'reject' });
  });

  it('a dispatch bound to an external-write action is allowed without a gate', () => {
    const move = { kind: 'dispatch' as const, dispatches: [{ action: 'write.linear-issue', brief: 'file it' }] };
    expect(validateNext(step(), move, info).kind).toBe('allow');
  });

  it('a self-round bound to an external-write action is allowed without a gate', () => {
    const move = { kind: 'self-round' as const, action: 'code.merge-pr' };
    expect(validateNext(step(), move, info).kind).toBe('allow');
  });

  it('does not gate a worktree-edit or read-only action', () => {
    expect(validateNext(step(), { kind: 'self-round', action: 'code.implement' }, info).kind).toBe('allow');
    expect(validateNext(step(), { kind: 'self-round', action: 'code.review-diff' }, info).kind).toBe('allow');
  });

  // The branch belongs to the controller: a second worktree on it makes WorktreeManager
  // relocate the controller's own checkout into the child's slot, invalidating its session cwd.
  it('rejects a dispatch that asks for a writable workspace, pointing at the self-round instead', () => {
    const move: NextMove = {
      kind: 'dispatch',
      dispatches: [{
        action: 'code.implement', brief: 'edit it',
        workspace: { kind: 'writable', repoCwd: '/repo', branch: 'feature/x' },
      }],
    };
    const v = validateNext(step(), move, info);
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/self-round/);
    expect((v as { reason: string }).reason).toMatch(/writable/);
  });

  it('allows a dispatch with a readonly or no workspace', () => {
    const readonly: NextMove = {
      kind: 'dispatch',
      dispatches: [{ action: 'code.review-diff', brief: 'read it', workspace: { kind: 'readonly', repoCwd: '/repo' } }],
    };
    expect(validateNext(step(), readonly, info).kind).toBe('allow');
    expect(validateNext(step(), { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'r2' }] }, info).kind)
      .toBe('allow');
  });

});

// A controller that owns its PR must not settle the step while that PR is still open. The
// observed failure: a controller near the (since-removed) round wall chose `resolve` over
// `gate` and the unfinished step rendered as complete, taking an approved-but-unmerged PR
// out of the cockpit.
describe('validateNext — resolving a step whose PR is still open', () => {
  const owner = (over: Partial<OrchestratedStep> = {}) => step({
    workspace: { kind: 'writable', repoCwd: '/repo', branch: 'b' },
    pr: { prUrl: 'https://github.com/o/r/pull/1', prState: 'open' },
    ...over,
  });
  const resolve: NextMove = { kind: 'resolve', output: 'handed back one check from merge' };

  it('rejects, naming gate and fail as the ways out', () => {
    const v = validateNext(owner(), resolve, info);
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/gate/);
    expect((v as { reason: string }).reason).toMatch(/fail/);
  });

  // SKILL.md's failure modes call a PR closed without merging a `fail`, not a resolve.
  it('rejects a closed-without-merging PR too', () => {
    expect(validateNext(owner({ pr: { prUrl: 'https://github.com/o/r/pull/1', prState: 'closed' } }), resolve, info).kind)
      .toBe('reject');
  });

  it('still allows fail, which is the honest settle for an open PR', () => {
    expect(validateNext(owner(), { kind: 'fail', reason: 'stuck on a broken base' }, info).kind).toBe('allow');
  });

  it('allows the resolve once the PR is merged', () => {
    expect(validateNext(owner({ pr: { prUrl: 'https://github.com/o/r/pull/1', prState: 'merged' } }), resolve, info).kind)
      .toBe('allow');
  });

  // The merge round re-reads the PR from GitHub and only resolves on a confirmed merge, so it
  // holds truth `step.pr` does not — the watcher has not swept since the merge landed. Without
  // this exemption a correct merge is rejected, and the retry is a second strike that fails the
  // step.
  it('allows the resolve from the merge round, whose own check is fresher than step.pr', () => {
    expect(validateNext(owner({ boundAction: MERGE_ACTION }), resolve, info).kind).toBe('allow');
  });

  it('allows a resolve on a step that never opened a PR', () => {
    expect(validateNext(owner({ pr: undefined }), resolve, info).kind).toBe('allow');
    expect(validateNext(owner({ pr: { prState: 'open' } }), resolve, info).kind).toBe('allow');
  });

  // code.orchestrate-review reviews somebody else's PR from a readonly workspace and settles on a
  // verdict, never a merge. Guarding it would strand every review step it ever runs.
  it('allows a readonly reviewer to resolve while the PR it reviewed stays open', () => {
    expect(validateNext(owner({ workspace: { kind: 'readonly', repoCwd: '/repo' }, controller: 'code.orchestrate-review' }), resolve, info).kind)
      .toBe('allow');
  });

  // The guard's reason recommends `gate` — an owner barred from resolving must be able to take
  // the move it was just told to take, or the corrective turn draws a second rejection and the
  // step fails with the PR mid-flight.
  it('leaves gate and keeping-going reachable for an owner barred from resolving', () => {
    const s = owner({ roundsSpent: 500 });
    expect(validateNext(s, resolve, info).kind).toBe('reject');
    expect(validateNext(s, { kind: 'gate', draft: 'd', question: 'q' }, info).kind).toBe('allow');
    expect(validateNext(s, { kind: 'self-round' }, info).kind).toBe('allow');
  });
});

describe('validateNext — dispatch retries', () => {
  const same = { action: 'code.review-diff', brief: 'same' };

  it('still rejects a bare duplicate, and names retryOf in the reason', () => {
    const prior = dispatch({ id: 'd1', ...same, status: 'failed', attempts: 1 });
    const v = validateNext(step({ dispatches: [prior] }), { kind: 'dispatch', dispatches: [same] }, info);
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/retryOf/);
  });

  it('allows an identical brief when retryOf names a failed dispatch under the cap', () => {
    const prior = dispatch({ id: 'd1', ...same, status: 'failed', attempts: 1 });
    const v = validateNext(
      step({ dispatches: [prior] }),
      { kind: 'dispatch', dispatches: [{ ...same, retryOf: 'd1' }] },
      info,
    );
    expect(v.kind).toBe('allow');
  });

  it('refuses to retry a dispatch that did not fail', () => {
    const prior = dispatch({ id: 'd1', ...same, status: 'done', attempts: 1 });
    const v = validateNext(
      step({ dispatches: [prior] }),
      { kind: 'dispatch', dispatches: [{ ...same, retryOf: 'd1' }] },
      info,
    );
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/failed/i);
  });

  it('refuses once the attempt cap is reached — this is what stops a retry loop', () => {
    const prior = dispatch({ id: 'd1', ...same, status: 'failed', attempts: MAX_DISPATCH_ATTEMPTS });
    const v = validateNext(
      step({ dispatches: [prior] }),
      { kind: 'dispatch', dispatches: [{ ...same, retryOf: 'd1' }] },
      info,
    );
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/attempt/i);
  });

  it('refuses a retryOf naming an unknown dispatch', () => {
    const v = validateNext(step(), { kind: 'dispatch', dispatches: [{ ...same, retryOf: 'nope' }] }, info);
    expect(v).toMatchObject({ kind: 'reject' });
  });

  it('refuses a retryOf naming a failed dispatch of a different action', () => {
    const prior = dispatch({ id: 'd1', action: 'code.review-diff', brief: 'b', status: 'failed', attempts: 1 });
    const v = validateNext(
      step({ dispatches: [prior] }),
      { kind: 'dispatch', dispatches: [{ action: 'code.implement', brief: 'b', retryOf: 'd1' }] },
      info,
    );
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/same action/i);
  });

  it('refuses to retry an original that has already been retried — must name the most recent attempt', () => {
    const original = dispatch({ id: 'd1', ...same, status: 'failed', attempts: 1 });
    const retry = dispatch({ id: 'd2', ...same, retryOf: 'd1', status: 'failed', attempts: 2 });
    const v = validateNext(
      step({ dispatches: [original, retry] }),
      { kind: 'dispatch', dispatches: [{ ...same, retryOf: 'd1' }] },
      info,
    );
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/most recent attempt/i);
  });

  it('rejects two entries in the same move naming the same retryOf', () => {
    const prior = dispatch({ id: 'd1', ...same, status: 'failed', attempts: 1 });
    const v = validateNext(
      step({ dispatches: [prior] }),
      { kind: 'dispatch', dispatches: [{ ...same, retryOf: 'd1' }, { ...same, retryOf: 'd1' }] },
      info,
    );
    expect(v).toMatchObject({ kind: 'reject' });
    expect((v as { reason: string }).reason).toMatch(/most recent attempt/i);
  });

  it('a full retry chain terminates at the cap: d1 fails, retry to d2, d2 fails, retrying d2 is rejected', () => {
    const d1 = dispatch({ id: 'd1', ...same, status: 'failed', attempts: 1 });
    const retryD1 = validateNext(step({ dispatches: [d1] }), { kind: 'dispatch', dispatches: [{ ...same, retryOf: 'd1' }] }, info);
    expect(retryD1.kind).toBe('allow');

    const d2 = dispatch({ id: 'd2', ...same, retryOf: 'd1', status: 'failed', attempts: MAX_DISPATCH_ATTEMPTS });
    const retryD2 = validateNext(
      step({ dispatches: [d1, d2] }),
      { kind: 'dispatch', dispatches: [{ ...same, retryOf: 'd2' }] },
      info,
    );
    expect(retryD2).toMatchObject({ kind: 'reject' });
    expect((retryD2 as { reason: string }).reason).toMatch(/attempt/i);

    const retryD1Again = validateNext(
      step({ dispatches: [d1, d2] }),
      { kind: 'dispatch', dispatches: [{ ...same, retryOf: 'd1' }] },
      info,
    );
    expect(retryD1Again).toMatchObject({ kind: 'reject' });
    expect((retryD1Again as { reason: string }).reason).toMatch(/most recent attempt/i);
  });
});

describe('briefKey', () => {
  it('is stable and distinguishes briefs', () => {
    expect(briefKey('a', 'one')).toBe(briefKey('a', 'one'));
    expect(briefKey('a', 'one')).not.toBe(briefKey('a', 'two'));
    expect(briefKey('a', 'one')).not.toBe(briefKey('b', 'one'));
  });
});

describe('the visual loop', () => {
  const snap = (id: string, tree = `tree-${id}`): UiSnapshot => ({ id, commit: `c-${id}`, tree, takenAt: 0, shots: [] });
  const pass = (snapshotId: string, total: number): Dispatch =>
    dispatch({ id: `d-${snapshotId}`, action: 'code.review-visual', brief: snapshotId, snapshotId, output: JSON.stringify({ total, verdict: 'dont-ship', hardFails: [] }) });
  const visual = (uiSnapshots: UiSnapshot[], dispatches: Dispatch[]) =>
    step({ inputs: { lenses: ['visual'] }, uiSnapshots, dispatches });
  const review: NextMove = { kind: 'dispatch', dispatches: [{ action: 'code.review-visual', brief: 'pass n', workspace: { kind: 'none' } }] };
  const exhausted = (latestTree?: string) => visual(
    [snap('s1'), snap('s2'), snap('s3'), ...(latestTree ? [snap('s4', latestTree)] : [])],
    [pass('s1', 15), pass('s2', 12), pass('s3', 11)],
  );

  it('refuses a visual review the planner did not ask for', () => {
    expect(validateNext(step({ uiSnapshots: [snap('s1')] }), review, info).kind).toBe('reject');
  });

  it('refuses another pass once two in a row failed to beat the best', () => {
    expect(validateNext(exhausted('tree-other'), review, info).kind).toBe('reject');
  });

  it('refuses re-reviewing a snapshot that already has a pass, and allows a new one', () => {
    expect(validateNext(visual([snap('s1')], [pass('s1', 15)]), review, info).kind).toBe('reject');
    expect(validateNext(visual([snap('s1'), snap('s2')], [pass('s1', 15)]), review, info).kind).toBe('allow');
  });

  it('refuses landing until the worktree is back on the best pass', () => {
    const push = [{ bash: 'git push origin HEAD:main' }];
    expect(unkeptVisualLoop(exhausted(), push)).toContain('s1');
    expect(unkeptVisualLoop(visual([snap('s1')], []), push)).toBeDefined();
    expect(unkeptVisualLoop(exhausted('tree-s1'), push)).toBeUndefined();
  });
});

describe('the ux lens', () => {
  const entry = { action: 'code.review-ux', brief: 'ux pass 1', workspace: { kind: 'none' as const } };
  const review: NextMove = { kind: 'dispatch', dispatches: [entry] };
  const ux = (dispatches: Dispatch[] = []) => step({ inputs: { lenses: ['ux'] }, dispatches });

  it('runs only when the planner asked for it', () => {
    expect(validateNext(step(), review, info).kind).toBe('reject');
    expect(validateNext(ux(), review, info).kind).toBe('allow');
  });

  it('runs once: refused after a done or in-flight pass and twice in one move, but a failed one can be retried', () => {
    expect(validateNext(ux([dispatch({ id: 'u1', action: 'code.review-ux', brief: 'ux pass 1, earlier' })]), review, info).kind).toBe('reject');
    const running = dispatch({ id: 'u1', action: 'code.review-ux', brief: 'ux pass 1', status: 'running' });
    expect(validateNext(ux([running]), { kind: 'dispatch', dispatches: [{ ...entry, brief: 'ux pass 1, again' }] }, info).kind).toBe('reject');
    expect(validateNext(ux(), { kind: 'dispatch', dispatches: [entry, { ...entry, brief: 'other' }] }, info).kind).toBe('reject');
    const failed = dispatch({ id: 'u1', action: 'code.review-ux', brief: 'ux pass 1', status: 'failed' });
    expect(validateNext(ux([failed]), { kind: 'dispatch', dispatches: [{ ...entry, retryOf: 'u1' }] }, info).kind).toBe('allow');
  });
});

// Blocking review findings are always fixed; a controller kept gating "fix, land as is, or
// defer?" after a few passes, so the policy refuses that gate until a fix round addresses it.
describe('validateNext — gate while review is blocking', () => {
  const gate: NextMove = { kind: 'gate', draft: 'd', question: 'Fix, land as is, or defer?', choices: ['Fix', 'Land', 'Defer'] };
  const blocking = 'pass 4 — blocking (1 blocking, 0 advisory)\n\n### Blocking\n- a.ts:1 — x';

  it('rejects a gate when the latest pass is blocking and unfixed', () => {
    const v = validateNext(step({ artifacts: { review: blocking } }), gate, info);
    expect(v.kind).toBe('reject');
    expect((v as { reason: string }).reason).toMatch(/code\.implement/);
  });

  it('rejects when the fix round addressed only an earlier pass', () => {
    const v = validateNext(step({ artifacts: { review: blocking, reviewFixes: 'addressed pass 3\n' } }), gate, info);
    expect(v.kind).toBe('reject');
  });

  it('allows the gate once the pass has been addressed, or the review is clean', () => {
    expect(validateNext(step({ artifacts: { review: blocking, reviewFixes: 'addressed pass 4\n' } }), gate, info).kind).toBe('allow');
    expect(validateNext(step({ artifacts: { review: 'pass 4 — clean (0 blocking, 3 advisory)' } }), gate, info).kind).toBe('allow');
  });

  it('still allows the fix round, a replan and a fail', () => {
    const s = step({ artifacts: { review: blocking } });
    expect(validateNext(s, { kind: 'self-round', action: 'code.implement', note: 'fix' }, info).kind).toBe('allow');
    expect(validateNext(s, { kind: 'replan', reason: 'fix lives in another repo' }, info).kind).toBe('allow');
    expect(validateNext(s, { kind: 'fail', reason: 'r' } as NextMove, info).kind).toBe('allow');
  });

  it('leaves other controllers alone', () => {
    expect(validateNext(step({ controller: 'code.orchestrate-review', artifacts: { review: blocking } }), gate, info).kind).toBe('allow');
  });
});

// The planner's sizing prose didn't hold, so the first implement round is refused on a plan
// past the limit while splitting still costs no code.
describe('validateNext — implementing an oversized plan', () => {
  const implement: NextMove = { kind: 'self-round', action: 'code.implement' };
  const plan = (size: string) => `${size}\n# Plan — x\n\n## Task 1`;

  it('allows a plan within the limit', () => {
    expect(validateNext(step({ artifacts: { implPlan: plan('size: 7 files, ~450 lines') } }), implement, info).kind).toBe('allow');
    expect(validateNext(step({ artifacts: { implPlan: plan(`size: ${PLAN_MAX_FILES} files, ~${PLAN_MAX_LINES} lines`) } }), implement, info).kind).toBe('allow');
  });

  it('rejects a plan past either limit and points at a split replan', () => {
    for (const size of [`size: ${PLAN_MAX_FILES + 1} files, ~400 lines`, `size: 8 files, ~${PLAN_MAX_LINES + 1} lines`]) {
      const v = validateNext(step({ artifacts: { implPlan: plan(size) } }), implement, info);
      expect(v.kind).toBe('reject');
      expect((v as { reason: string }).reason).toMatch(/replan/);
    }
    expect(validateNext(step({ artifacts: { implPlan: plan('size: 8 files, ~1,500 lines') } }), implement, info).kind).toBe('reject');
    const ui = validateNext(step({ artifacts: { implPlan: plan('size: 20 files, ~1500 lines') } }), { kind: 'self-round', action: 'code.implement-ui' }, { sideEffects: () => 'worktree-edit' });
    expect(ui.kind).toBe('reject');
  });

  it('rejects a plan with no size line and asks for a plan round', () => {
    const v = validateNext(step({ artifacts: { implPlan: '# Plan — x' } }), implement, info);
    expect(v.kind).toBe('reject');
    expect((v as { reason: string }).reason).toMatch(/code\.plan/);
  });

  it('still allows the replan, and leaves fix rounds, planless steps and kept steps alone', () => {
    const big = plan('size: 30 files, ~2400 lines');
    expect(validateNext(step({ artifacts: { implPlan: big } }), { kind: 'replan', reason: 'oversized: split' }, info).kind).toBe('allow');
    expect(validateNext(step({ artifacts: { implPlan: big, implementation: 'done' } }), implement, info).kind).toBe('allow');
    expect(validateNext(step(), implement, info).kind).toBe('allow');
    expect(validateNext(step({ artifacts: { implPlan: big }, attempts: [{ at: 1, failure: 'asked for a replan: oversized', kind: 'replan' }] }), implement, info).kind).toBe('allow');
    expect(validateNext(step({ controller: 'code.orchestrate-review', artifacts: { implPlan: big } }), implement, info).kind).toBe('allow');
  });
});

// Every blocking pass forces a fix and a re-review, so without this nothing ended a loop that
// wasn't converging: Majula M7's steps ran 12, 18 and 23 passes.
describe('validateNext — a review loop that is not converging', () => {
  const review = (n: number, errors: number, at = 10 + n): Dispatch => dispatch({
    id: `r${n}`, brief: `pass ${n} — review the diff`, startedAt: at,
    output: JSON.stringify({ summary: 's', issues: Array.from({ length: errors }, () => ({ severity: 'error', file: 'a', line: 1, comment: 'c' })) }),
  });
  const passes = (counts: number[]) => counts.map((e, i) => review(i + 1, e));
  const blocking = (n: number) => ({ review: `pass ${n} — blocking (1 blocking, 0 advisory)` });
  const fix: NextMove = { kind: 'self-round', action: 'code.implement', note: 'fix' };
  const reReview = (n: number): NextMove => ({ kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: `pass ${n} — again`, workspace: { kind: 'none' } }] });
  const gate: NextMove = { kind: 'gate', draft: 'd', question: 'Land as is?' };
  const reason = (v: ReturnType<typeof validateNext>) => (v as { reason: string }).reason;

  it('lets the loop run while the error count keeps falling', () => {
    const s = step({ dispatches: passes([20, 12, 7, 5]), artifacts: blocking(4) });
    expect(validateNext(s, fix, info).kind).toBe('allow');
    expect(validateNext(s, reReview(5), info).kind).toBe('allow');
  });

  it('refuses the fix round and the re-review once a pass finds no fewer errors than an earlier one', () => {
    const s = step({ dispatches: passes([20, 7, 12, 5, 7]), artifacts: blocking(5) });
    for (const move of [fix, reReview(6)]) {
      const v = validateNext(s, move, info);
      expect(v.kind).toBe('reject');
      expect(reason(v)).toMatch(/review-stalled:/);
      expect(reason(v)).toMatch(/20, 7, 12, 5, 7/);
    }
    expect(validateNext(s, { kind: 'replan', reason: 'review-stalled: x' }, info).kind).toBe('allow');
  });

  it('refuses past the blocking-pass bound even while the count falls', () => {
    const counts = Array.from({ length: REVIEW_MAX_BLOCKING_PASSES }, (_, i) => 30 - i);
    expect(validateNext(step({ dispatches: passes(counts), artifacts: blocking(counts.length) }), fix, info).kind).toBe('reject');
  });

  it('leaves a clean verdict, a retry of a failed pass and a short loop alone', () => {
    const stalled = passes([20, 7, 12, 5, 7]);
    expect(validateNext(step({ dispatches: stalled, artifacts: { review: 'pass 5 — clean (0 blocking, 7 advisory)' } }), fix, info).kind).toBe('allow');
    const withFailed = [...stalled, dispatch({ id: 'f6', brief: 'pass 6 — x', status: 'failed', attempts: 1 })];
    const retry: NextMove = { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'pass 6 — x', workspace: { kind: 'none' }, retryOf: 'f6' }] };
    expect(validateNext(step({ dispatches: withFailed, artifacts: blocking(5) }), retry, info).kind).toBe('allow');
    expect(validateNext(step({ dispatches: passes([5, 9, 9]), artifacts: blocking(3) }), fix, info).kind).toBe('allow');
  });

  it('counts only the passes since the latest replan or gate answer', () => {
    const replanned = step({ dispatches: passes([20, 7, 12, 5, 7]), artifacts: blocking(5), attempts: [{ at: 15, failure: 'asked for a replan: review-stalled', kind: 'replan' }] });
    expect(validateNext(replanned, fix, info).kind).toBe('allow');
    expect(validateNext(step({ dispatches: passes([20, 7, 12, 5, 7]), artifacts: blocking(5), gateResolvedAt: 15 }), fix, info).kind).toBe('allow');
  });

  it('after a replan, a second stall gates the user instead of replanning again', () => {
    const counts = [9, 4, 6, 3, 5];
    const s = step({
      dispatches: counts.map((e, i) => review(i + 1, e, 100 + i)), artifacts: blocking(5),
      attempts: [{ at: 50, failure: 'asked for a replan: review-stalled', kind: 'replan' }],
    });
    const v = validateNext(s, fix, info);
    expect(v.kind).toBe('reject');
    expect(reason(v)).toMatch(/`gate` the user/);
    expect(validateNext(s, gate, info).kind).toBe('allow');
  });

  it('leaves other controllers alone', () => {
    const s = step({ controller: 'code.orchestrate-review', dispatches: passes([20, 7, 12, 5, 7]), artifacts: blocking(5) });
    expect(validateNext(s, fix, info).kind).toBe('allow');
  });
});

// The plan check trusts an estimate; a 480-line plan that landed at 734 lines in 13 files ran 12 passes.
describe('validateNext — reviewing an oversized diff', () => {
  const review: NextMove = { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'pass 1 — x', workspace: { kind: 'none' } }] };
  const check = (s: OrchestratedStep, files: number, lines: number, move = review) =>
    validateNext(s, move, info, false, undefined, () => ({ files, lines }));

  it('allows a diff within the limit plus slack', () => {
    expect(check(step(), Math.floor(PLAN_MAX_FILES * DIFF_SLACK), Math.floor(PLAN_MAX_LINES * DIFF_SLACK)).kind).toBe('allow');
  });

  it('refuses a new pass on a diff past it and points at an oversized replan', () => {
    for (const [files, lines] of [[13, 734], [8, 900]] as const) {
      const v = check(step(), files, lines);
      expect(v.kind).toBe('reject');
      expect((v as { reason: string }).reason).toMatch(/oversized:/);
    }
  });

  it('leaves retries, kept steps, unmeasured diffs and other controllers alone', () => {
    const failed = step({ dispatches: [dispatch({ id: 'f1', brief: 'pass 1 — x', status: 'failed' })] });
    const retry: NextMove = { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'pass 1 — x', workspace: { kind: 'none' }, retryOf: 'f1' }] };
    expect(check(failed, 20, 2000, retry).kind).toBe('allow');
    expect(check(step({ attempts: [{ at: 1, failure: 'asked for a replan: oversized', kind: 'replan' }] }), 20, 2000).kind).toBe('allow');
    expect(validateNext(step(), review, info).kind).toBe('allow');
    expect(check(step({ controller: 'code.orchestrate-review' }), 20, 2000).kind).toBe('allow');
  });
});
