import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import { parsePlanReview } from '../../src/work/preapprovals.js';
import type { ProposedStep } from '../../src/work/work-types.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'plan-review-'));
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
  });
  return { queue, engine };
}

const step = (title: string, extra: Record<string, unknown> = {}): ProposedStep =>
  ({ type: 'action', title, description: 'd', action: 'read.investigate', goal: 'g', ...extra }) as ProposedStep;

describe('planReview auto-initial', () => {
  it('approves the first plan as the system', () => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd', planReview: 'auto-initial' });
    engine.onPlanReady(job.id, 'initial', [step('a')]);
    const j = queue.get(job.id)!;
    expect(j.state).toBe('executing');
    expect((j.events ?? []).some((e) => e.kind === 'plan_approved' && e.who === 'system')).toBe(true);
  });

  it('clamps an orchestrated step\'s proposed preapprovals to the ceiling', () => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd', planReview: 'auto-initial' });
    engine.onPlanReady(job.id, 'initial', [{ type: 'orchestrated', title: 'o', description: 'd', controller: 'code.orchestrate-pr', goal: 'g', proposedPreapprovals: { push: true, merge: true } } as ProposedStep]);
    const s = queue.get(job.id)!.steps[0] as { preapprovals?: Record<string, unknown> };
    expect(s.preapprovals?.push).toBeFalsy();
    expect(s.preapprovals?.merge).toBeFalsy();
  });

  it.each([['mode initial', 'initial' as const], ['mode omitted', undefined]])('does not auto-approve a wholesale plan on an approved job (%s)', (_n, mode) => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd', planReview: 'auto-initial' });
    engine.onPlanReady(job.id, 'initial', [step('a')]);
    expect(queue.get(job.id)!.state).toBe('executing');
    // The daemon entry points default an omitted mode to 'initial'.
    engine.onPlanReady(job.id, mode ?? 'initial', [step('b')]);
    expect(queue.get(job.id)!.state).toBe('plan_pending_review');
  });

  it('still gates an amendment', () => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd', planReview: 'auto-initial' });
    engine.onPlanReady(job.id, 'initial', [step('a')]);
    const first = queue.get(job.id)!.steps[0]!;
    engine.onPlanReady(job.id, 'replan', [step('a', { keepId: first.id }), step('b')]);
    const j = queue.get(job.id)!;
    expect(j.state).toBe('plan_pending_review');
    expect(j.pendingReconciliation).toBeDefined();
  });

  it('parses as a user-settable mode', () => {
    expect(parsePlanReview('auto-initial')).toEqual({ ok: true, value: 'auto-initial' });
    expect(parsePlanReview('bogus').ok).toBe(false);
  });
});

describe('a meta.job step with childPlanReview', () => {
  it('creates its child in that mode, over the parent mode', () => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd', planReview: 'auto' });
    queue.mutate(job.id, (j) => ({
      ...j, state: 'executing',
      steps: [{
        id: 's1', type: 'action', title: 'm', description: 'd', action: 'meta.job', goal: 'g', workspace: { kind: 'none' },
        inputs: { title: 'child', brief: 'b' }, childPlanReview: 'auto-initial', state: 'running', createdAt: 1, updatedAt: 1,
      } as never],
    }));
    (engine as unknown as { startChildJob(a: string, b: string): void }).startChildJob(job.id, 's1');
    const child = queue.get((queue.get(job.id)!.steps[0] as { childJobId: string }).childJobId)!;
    expect(child.planReview).toBe('auto-initial');
  });
});

describe('a plan posted through onPlanReady', () => {
  it('cannot set childPlanReview, initially or in an amendment', () => {
    const { queue, engine } = setup();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
    engine.onPlanReady(job.id, 'initial', [step('a', { childPlanReview: 'auto-initial' })]);
    const first = queue.get(job.id)!.steps[0] as unknown as Record<string, unknown>;
    expect(first.childPlanReview).toBeUndefined();
    queue.mutate(job.id, (j) => ({ ...j, state: 'executing' }));
    engine.onPlanReady(job.id, 'replan', [step('a', { keepId: first.id as string, childPlanReview: 'auto-initial' }), step('b', { childPlanReview: 'auto-initial' })]);
    const pending = queue.get(job.id)!.pendingReconciliation!;
    expect(JSON.stringify(pending.proposed)).not.toContain('childPlanReview');
  });
});
