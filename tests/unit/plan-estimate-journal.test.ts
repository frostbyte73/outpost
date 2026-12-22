import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import type { JobRecord, OrchestratedStep } from '../../src/work/work-types.js';

// A repo whose uncommitted work is `lines` added lines in one hand-written file.
function worktree(lines: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'estimate-wt-'));
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  writeFileSync(join(dir, 'README.md'), 'r\n');
  git('add', '-A'); git('commit', '-qm', 'base');
  writeFileSync(join(dir, 'model.ts'), 'x\n'.repeat(lines));
  return dir;
}

function setup(wt: string, artifacts: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'estimate-'));
  const queue = new JobQueue(dir);
  const journal: { action: string; outcome: string; lesson: string }[] = [];
  const engine = new WorkEngine({
    queue,
    sessionManager: { spawnDetached() {}, sendTurn() {}, isWorking() { return false; }, sendOrResume() {}, async close() {} } as never,
    worktreeManager: { get: () => ({ worktreePath: wt }), provision: async () => ({ path: wt }), archive: async () => {} } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry: { getAction: () => ({ frontmatter: { outpost: { runner: 'claude', side_effects: 'none' } } }), listActions: () => [] } as never,
    journalStore: { append: (e: never) => { journal.push(e); return null; }, recent: () => [], hasEntryForStep: () => false } as never,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1000,
  });
  const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
  const step: OrchestratedStep = {
    id: 'c', type: 'orchestrated', title: 'PR', description: '', goal: 'g', controller: 'code.orchestrate-pr',
    workspace: { kind: 'writable', repoCwd: '/repo', branch: 'feat/x' }, state: 'running', sessionId: 'sess-c',
    dispatches: [], inbox: [], roundsSpent: 3, consecutiveSelfRounds: 0, artifacts,
    createdAt: 1000, updatedAt: 1000,
  };
  queue.mutate(job.id, (j): JobRecord => ({ ...j, state: 'executing', steps: [step] }));
  const implement = () => engine.onStepProgress(job.id, 'c', {
    memo: 'm', phase: 'review', artifacts: { implementation: 'done' }, next: { kind: 'wait', wait: { reason: 'r', untilAllDispatchesDone: true } },
  });
  const review = () => engine.onStepProgress(job.id, 'c', {
    memo: 'm', phase: 'review',
    next: { kind: 'dispatch', dispatches: [{ action: 'code.review-diff', brief: 'pass 1 — x', workspace: { kind: 'none' } }] },
  });
  const stepNow = () => queue.get(job.id)!.steps[0] as OrchestratedStep;
  return { journal, implement, review, stepNow };
}

describe('journaling a low size estimate', () => {
  it('journals against code.plan when the first implementation runs well past the estimate', async () => {
    const { journal, implement } = setup(worktree(900), { implPlan: 'size: 4 files, ~400 lines\n# Plan' });
    implement();
    await vi.waitFor(() => expect(journal).toHaveLength(1));
    expect(journal[0]).toMatchObject({ action: 'code.plan', outcome: 'underestimated' });
    expect(journal[0]!.lesson).toMatch(/900 added lines/);
  });

  it('stays quiet on an honest estimate, and after the first implementation', async () => {
    const honest = setup(worktree(420), { implPlan: 'size: 1 files, ~400 lines\n# Plan' });
    honest.implement();
    const later = setup(worktree(900), { implPlan: 'size: 1 files, ~400 lines\n# Plan', implementation: 'earlier' });
    later.implement();
    await new Promise((r) => setTimeout(r, 300));
    expect(honest.journal).toEqual([]);
    expect(later.journal).toEqual([]);
  });
});

describe('measuring the diff before a review pass', () => {
  it('refuses the pass when the measured diff is past the limit', async () => {
    const { review, stepNow } = setup(worktree(900), { implPlan: 'size: 4 files, ~400 lines\n# Plan', implementation: 'done' });
    await review();
    expect(stepNow().dispatches).toEqual([]);
    expect(stepNow().pendingRound?.delivered?.at(-1)).toMatchObject({ kind: 'policy-rejection', reason: expect.stringMatching(/900 added lines/) });
  });

  it('lets the pass through on a diff within it', async () => {
    const { review, stepNow } = setup(worktree(400), { implPlan: 'size: 4 files, ~400 lines\n# Plan', implementation: 'done' });
    await review();
    expect(stepNow().dispatches.map((d) => d.action)).toEqual(['code.review-diff']);
  });
});
