import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import type { PlanAutoApprove } from '../../src/work/plan-auto-approve.js';
import type { ProposedStep } from '../../src/work/work-types.js';

function setup(rules: Partial<PlanAutoApprove> = { singlePr: true, prSplit: true }) {
  const dir = mkdtempSync(join(tmpdir(), 'plan-auto-'));
  const queue = new JobQueue(dir);
  const engine = new WorkEngine({
    queue,
    sessionManager: { spawnDetached() {}, isWorking() { return false; }, send() {}, sendTurn() {}, sendOrResume() {} } as never,
    worktreeManager: { provision: async () => ({ path: dir }), get: () => undefined } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry: { getAction: () => ({ frontmatter: { outpost: {} } }), gatedFor: () => undefined, listActions: () => [] } as never,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1000,
    planAutoApprove: () => ({ singlePr: false, prSplit: false, ...rules }),
  });
  return { queue, engine };
}

const pr = (title: string, extra: Record<string, unknown> = {}): ProposedStep =>
  ({ type: 'orchestrated', title, description: 'd', controller: 'code.orchestrate-pr', goal: 'g', ...extra }) as ProposedStep;
const review = (title: string): ProposedStep =>
  ({ type: 'orchestrated', title, description: 'd', controller: 'code.orchestrate-review', goal: 'g', inputs: { prUrl: 'https://github.com/o/r/pull/1' } }) as ProposedStep;
const act = (title: string, extra: Record<string, unknown> = {}): ProposedStep =>
  ({ type: 'action', title, description: 'd', action: 'read.investigate', goal: 'g', ...extra }) as ProposedStep;

describe('a single PR or review plan', () => {
  it.each([['PR', pr('a')], ['review', review('a')]])('approves a first plan that is one %s step', (_n, s) => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
    engine.onPlanReady(job.id, 'initial', [s]);
    const j = queue.get(job.id)!;
    expect(j.state).toBe('executing');
    expect(j.events?.find((e) => e.kind === 'plan_approved')).toMatchObject({ who: 'system', body: 'auto-approved: a single PR or review' });
  });

  it('clamps the step\'s proposed pre-approvals to the job\'s', () => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
    engine.onPlanReady(job.id, 'initial', [pr('a', { proposedPreapprovals: { merge: true } })]);
    expect((queue.get(job.id)!.steps[0] as { preapprovals?: { merge?: boolean } }).preapprovals?.merge).toBe(false);
  });

  it.each([
    ['two PR steps', [pr('a'), pr('b')]],
    ['an investigation then a PR', [act('a'), pr('b')]],
    ['one action step', [act('a')]],
  ])('gates %s', (_n, steps) => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
    engine.onPlanReady(job.id, 'initial', steps);
    expect(queue.get(job.id)!.state).toBe('plan_pending_review');
  });

  it('gates a plan posted after the user rejected one', () => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
    engine.onPlanReady(job.id, 'initial', [act('a'), pr('b')]);
    engine.onPlanRejected(job.id, 'just do the PR');
    engine.onPlanReady(job.id, 'initial', [pr('b')]);
    expect(queue.get(job.id)!.state).toBe('plan_pending_review');
  });

  it('gates it with the setting off', () => {
    const { queue, engine } = setup({ singlePr: false });
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
    engine.onPlanReady(job.id, 'initial', [pr('a')]);
    expect(queue.get(job.id)!.state).toBe('plan_pending_review');
  });
});

describe('an amendment splitting an oversized or review-stalled PR', () => {
  // A running job whose second step's plan round asked to be split.
  function oversized(rules?: Partial<PlanAutoApprove>, reason = 'oversized: 14 files, 900 lines') {
    const h = setup(rules);
    const job = h.engine.createJob({ source: 'manual', title: 't', description: 'd' });
    h.engine.onPlanReady(job.id, 'initial', [act('investigate'), pr('big'), pr('after')]);
    h.engine.onPlanApproved(job.id);
    h.queue.mutate(job.id, (j) => ({
      ...j,
      steps: j.steps.map((s, i) => i === 1 ? { ...s, state: 'replan_requested', replanRequest: { reason, at: 1000 } } as typeof s : s),
    }));
    const [a, big, after] = h.queue.get(job.id)!.steps.map((s) => s.id) as [string, string, string];
    return { ...h, jobId: job.id, a, big, after };
  }
  const keep = (id: string, s: ProposedStep) => ({ ...s, keepId: id }) as ProposedStep;

  it('approves dropping it for two PR steps, everything else untouched', () => {
    const h = oversized();
    h.engine.onPlanReady(h.jobId, 'replan', [keep(h.a, act('investigate')), pr('big part 1'), pr('big part 2'), keep(h.after, pr('after'))], [h.big]);
    const j = h.queue.get(h.jobId)!;
    expect(j.pendingReconciliation).toBeUndefined();
    expect(j.events?.find((e) => e.kind === 'plan_reconciled')).toMatchObject({ who: 'system', body: 'auto-approved: splits a PR too big or stalled in review' });
    expect(j.steps.filter((s) => !s.cancelled).map((s) => s.title)).toEqual(['investigate', 'big part 1', 'big part 2', 'after']);
  });

  it('approves narrowing it in place and adding the remainder', () => {
    const h = oversized();
    h.engine.onPlanReady(h.jobId, 'replan', [keep(h.a, act('investigate')), keep(h.big, pr('big part 1', { goal: 'narrower' })), pr('big part 2'), keep(h.after, pr('after'))]);
    expect(h.queue.get(h.jobId)!.state).toBe('executing');
  });

  it.each([
    ['changes another step', (h: ReturnType<typeof oversized>) => [keep(h.a, act('investigate')), pr('p1'), pr('p2'), keep(h.after, pr('after', { goal: 'changed' }))]],
    ['adds a non-PR step', (h: ReturnType<typeof oversized>) => [keep(h.a, act('investigate')), pr('p1'), act('check'), keep(h.after, pr('after'))]],
    ['only rewords it', (h: ReturnType<typeof oversized>) => [keep(h.a, act('investigate')), keep(h.big, pr('big', { goal: 'smaller' })), keep(h.after, pr('after'))]],
  ])('gates an amendment that %s', (_n, build) => {
    const h = oversized();
    const proposed = build(h);
    h.engine.onPlanReady(h.jobId, 'replan', proposed, proposed.some((p) => p.keepId === h.big) ? [] : [h.big]);
    expect(h.queue.get(h.jobId)!.pendingReconciliation).toBeDefined();
  });

  it('gates dropping a step other than the oversized one', () => {
    const h = oversized();
    h.engine.onPlanReady(h.jobId, 'replan', [keep(h.a, act('investigate')), pr('p1'), pr('p2')], [h.big, h.after]);
    expect(h.queue.get(h.jobId)!.pendingReconciliation).toBeDefined();
  });

  it('approves splitting a review-stalled step the same way', () => {
    const h = oversized(undefined, 'review-stalled: 3 findings keep coming back');
    h.engine.onPlanReady(h.jobId, 'replan', [keep(h.a, act('investigate')), keep(h.big, pr('big (core)', { goal: 'narrower' })), pr('big residual'), keep(h.after, pr('after'))]);
    expect(h.queue.get(h.jobId)!.state).toBe('executing');
  });

  it('gates a review-stalled step only narrowed in place', () => {
    const h = oversized(undefined, 'review-stalled: 3 findings keep coming back');
    h.engine.onPlanReady(h.jobId, 'replan', [keep(h.a, act('investigate')), keep(h.big, pr('big', { goal: 'smaller' })), keep(h.after, pr('after'))]);
    expect(h.queue.get(h.jobId)!.pendingReconciliation).toBeDefined();
  });

  it('gates a replan asked for any other reason', () => {
    const h = oversized(undefined, 'false premise: the approach cannot work');
    h.engine.onPlanReady(h.jobId, 'replan', [keep(h.a, act('investigate')), pr('p1'), pr('p2'), keep(h.after, pr('after'))], [h.big]);
    expect(h.queue.get(h.jobId)!.pendingReconciliation).toBeDefined();
  });

  it('gates it with the setting off', () => {
    const h = oversized({ prSplit: false });
    h.engine.onPlanReady(h.jobId, 'replan', [keep(h.a, act('investigate')), pr('p1'), pr('p2'), keep(h.after, pr('after'))], [h.big]);
    expect(h.queue.get(h.jobId)!.pendingReconciliation).toBeDefined();
  });
});
