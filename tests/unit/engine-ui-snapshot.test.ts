import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import type { JobRecord, OrchestratedStep } from '../../src/work/work-types.js';

// The visual loop only has something to review if a code.implement-ui submit leaves a snapshot
// behind before its move applies, and the next review is stamped with it. Neither half errors
// when it's missing: the loop just finds nothing new and stalls.

function dirtyRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'engine-ui-snapshot-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.css'), 'a {}\n');
  git('add', 'a.css');
  git('commit', '-qm', 'base');
  writeFileSync(join(repo, 'a.css'), 'a { color: red }\n');
  return repo;
}

function harness(repo: string) {
  const dir = mkdtempSync(join(tmpdir(), 'engine-ui-snapshot-q-'));
  const queue = new JobQueue(dir);
  const step = {
    id: 'step-1', title: 'screen', description: 'd', type: 'orchestrated',
    controller: 'code.orchestrate-pr', workspace: { kind: 'writable', repoCwd: repo, branch: 'feat/x' }, goal: 'g',
    inputs: { lenses: ['visual'] }, boundAction: 'code.implement-ui',
    dispatches: [], inbox: [], roundsSpent: 0, consecutiveSelfRounds: 0,
    state: 'running', createdAt: 1, updatedAt: 1, sessionId: 'ctrl-sess',
  } as unknown as OrchestratedStep;
  const job: JobRecord = {
    id: 'job-1', source: 'manual', title: 't', description: 'd', state: 'executing',
    steps: [step], createdAt: 1, updatedAt: 1,
  };
  queue.upsert(job);
  const engine = new WorkEngine({
    queue,
    sessionManager: {
      spawnDetached() {}, sendTurn() {}, isWorking() { return false; }, sendOrResume() {}, close: async () => {},
    } as never,
    worktreeManager: {
      provision: async () => ({ path: null }), archive: async () => {},
      get: (key: string) => (key === 'step-1' ? { worktreePath: repo, projectCwd: repo } : undefined),
    } as never,
    actionRegistry: { getAction: () => ({ frontmatter: { outpost: { side_effects: 'none' } } }) } as never,
    linearWriter: { setState: async () => undefined } as never,
    jobsDir: join(dir, 'jobs'),
  });
  const current = () => queue.get('job-1')!.steps[0] as OrchestratedStep;
  return { engine, queue, current };
}

describe('a code.implement-ui submit on a visual-lens step', () => {
  it('snapshots the worktree before the move applies, and the next review is stamped with it', async () => {
    const repo = dirtyRepo();
    const { engine, queue, current } = harness(repo);
    const uiMatrix = JSON.stringify({ cells: [{ id: 'empty-375-light', shot: 'x.png' }] });

    await engine.onStepProgress('job-1', 'step-1', { artifacts: { uiMatrix }, next: { kind: 'self-round' } });

    const snap = current().uiSnapshots?.[0];
    expect(snap?.id).toBe('s1');
    expect(snap?.shots).toEqual([{ cell: 'empty-375-light', shot: 'x.png' }]);
    expect(execFileSync('git', ['-C', repo, 'show', `${snap!.commit}:a.css`], { encoding: 'utf8' })).toBe('a { color: red }\n');

    queue.upsert({ ...queue.get('job-1')!, steps: [{ ...current(), pendingRound: undefined, boundAction: 'code.orchestrate-pr' }] });
    await engine.onStepProgress('job-1', 'step-1', {
      next: { kind: 'dispatch', dispatches: [{ action: 'code.review-visual', brief: 'visual pass 1', workspace: { kind: 'none' } }] },
    });
    expect(current().dispatches.at(-1)?.snapshotId).toBe('s1');
  });
});
