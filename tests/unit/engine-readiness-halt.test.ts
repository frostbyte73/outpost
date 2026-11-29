import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import { JournalStore } from '../../src/storage/journal-store.js';
import type { ActionStep, JobRecord } from '../../src/work/work-types.js';

const READINESS = 'project.check-readiness';

const actionRegistry = {
  getAction: (name: string) => ({ frontmatter: { outpost: { runner: name === 'meta.job' ? 'builtin' : 'claude' } } }),
  listActions: () => [],
} as never;

function makeEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'engine-readiness-'));
  const queue = new JobQueue(dir);
  const journalStore = new JournalStore(join(dir, 'journal'));
  const engine = new WorkEngine({
    queue,
    sessionManager: { spawnDetached() {}, sendTurn() {}, isWorking: () => false, sendOrResume() {} } as never,
    worktreeManager: { get: () => undefined, provision: async () => ({ path: dir }) } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry,
    journalStore,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1000,
  });
  const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
  const step = (id: string, action: string, inputs: Record<string, unknown> = {}): ActionStep => ({
    id, type: 'action', title: id, description: 'd', goal: 'g', action, inputs, state: 'running',
    workspace: { kind: 'none' }, createdAt: 1000, updatedAt: 1000,
  });
  queue.mutate(job.id, (j): JobRecord => ({
    ...j, state: 'executing',
    steps: [step('ready', READINESS, { slug: 'x' }), step('build', 'meta.job', { title: 'M1', brief: 'Build it' })],
  }));
  const ready = () => queue.get(job.id)!.steps.find((s) => s.id === 'ready') as ActionStep;
  return { engine, queue, journalStore, jobId: job.id, ready };
}

const verdict = (v: string, reasons: unknown[] = []) => JSON.stringify({ slug: 'x', verdict: v, reasons, summary: 's' });

describe('project.check-readiness verdicts', () => {
  it('stops the job on FAIL without journaling against the action', async () => {
    const { engine, queue, journalStore, jobId, ready } = makeEngine();
    const output = verdict('FAIL', [
      { check: 'files', level: 'fail', detail: 'docs/projects/x/architecture.md is missing' },
      { check: 'feature-coverage', level: 'ok', detail: 'all mapped' },
      { check: 'dependencies', level: 'ok', detail: 'no cycle' },
      { check: 'review-flags', level: 'concern', detail: 'no arch.review has run' },
    ]);

    engine.onStepResolved(jobId, 'ready', { output });
    await engine.tick(jobId);

    expect(ready().failure?.reason).toBe('readiness FAIL: docs/projects/x/architecture.md is missing');
    expect(ready().state).not.toBe('resolved');
    expect(ready().output).toBe(output);
    expect(journalStore.recent(READINESS)).toEqual([]);
    expect(queue.get(`${jobId}-build`)).toBeUndefined();
  });

  it('fails closed on output it cannot read, and blames the action', () => {
    const { engine, journalStore, jobId, ready } = makeEngine();
    engine.onStepResolved(jobId, 'ready', { output: 'not json' });
    expect(ready().failure?.reason).toBe(`${READINESS} returned no readable verdict`);
    expect(journalStore.recent(READINESS)).toHaveLength(1);
  });
});
