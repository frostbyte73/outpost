import { describe, it, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import { resolveWorkSession } from '../../src/work/work-launch.js';
import type { ActionStep, JobRecord } from '../../src/work/work-types.js';

const BUILTIN = new Set(['meta.wait', 'meta.session']);
const actionRegistry = {
  getAction(name: string) {
    return { frontmatter: { outpost: { runner: BUILTIN.has(name) ? 'builtin' : 'claude' } } };
  },
  listActions: () => [],
} as never;

function makeEngine(clock = { t: 1000 }) {
  const dir = mkdtempSync(join(tmpdir(), 'engine-wait-'));
  const queue = new JobQueue(dir);
  const spawned: string[] = [];
  const prompts = new Map<string, string>();
  const sessionManager = {
    spawnDetached(id: string) { spawned.push(id); },
    sendTurn() {}, isWorking() { return false; }, sendOrResume() {},
  } as never;
  const engine = new WorkEngine({
    queue, sessionManager,
    worktreeManager: { get: () => undefined, provision: async () => ({ path: '/wt/readonly' }) } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => clock.t,
    writeSystemPrompt: (id, text) => prompts.set(id, text),
  });
  return { engine, queue, spawned, prompts, clock };
}

function waitStep(extra: Partial<ActionStep> = {}): ActionStep {
  return {
    id: 'w', type: 'action', title: 'Wait for prod', description: '', goal: 'g',
    action: 'meta.wait', inputs: { reason: 'Until PR #412 is live in prod' }, state: 'running',
    workspace: { kind: 'none' }, createdAt: 1000, updatedAt: 1000, ...extra,
  };
}

function seed(queue: JobQueue, engine: WorkEngine, steps: ActionStep[]): string {
  const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
  queue.mutate(job.id, (j): JobRecord => ({ ...j, state: 'executing', steps }));
  return job.id;
}

const stepOf = (queue: JobQueue, jobId: string, id = 'w') =>
  queue.get(jobId)!.steps.find((s) => s.id === id) as ActionStep;

describe('WorkEngine meta.wait', () => {
  it('holds with no session and no timer until the user resumes', async () => {
    const { engine, queue, spawned, clock } = makeEngine();
    const jobId = seed(queue, engine, [waitStep()]);

    await engine.tick(jobId);
    clock.t += 30 * 24 * 3600 * 1000;
    await engine.tick(jobId);

    const step = stepOf(queue, jobId);
    expect(step.state).toBe('waiting');
    expect(step.resumeAt).toBeUndefined();
    expect(step.manualSession).toBeUndefined();
    expect(spawned).toEqual([]);
  });

  it('a timed wait continues on its own once duration_sec passes, unreviewed', async () => {
    const { engine, queue, clock } = makeEngine();
    const jobId = seed(queue, engine, [waitStep({ inputs: { reason: 'Let the canary bake', duration_sec: 600 } })]);

    await engine.tick(jobId);
    expect(stepOf(queue, jobId).resumeAt).toBe(1000 + 600_000);

    clock.t += 599_000;
    await engine.tick(jobId);
    expect(stepOf(queue, jobId).state).toBe('waiting');

    clock.t += 1_000;
    await engine.tick(jobId);
    const step = stepOf(queue, jobId);
    expect(step.state).toBe('resolved');
    expect(step.resumeAt).toBeUndefined();
    expect(step.reviewed).toBe(true);
    expect(JSON.parse(step.output!)).toEqual({ resumed_by: 'timer' });
  });

  it('resolves a timed wait that came due while the daemon was down', async () => {
    const { engine, queue, clock } = makeEngine();
    const jobId = seed(queue, engine, [waitStep({ state: 'waiting', inputs: { reason: 'bake', duration_sec: 60 }, resumeAt: 5000 })]);
    clock.t = 10_000;

    engine.reconcileStartDelays();
    await new Promise((r) => setTimeout(r, 5));

    expect(stepOf(queue, jobId).state).toBe('resolved');
  });

  it('Resume ends a timed wait early', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, [waitStep({ inputs: { reason: 'bake', duration_sec: 3600 } })]);
    await engine.tick(jobId);

    expect(engine.resumeSession(jobId, 'w')).toBe(true);
    expect(stepOf(queue, jobId).state).toBe('resolved');
    expect(JSON.parse(stepOf(queue, jobId).output!)).toEqual({ resumed_by: 'user' });
  });

  it('reviews a Resume only when it carries a note', async () => {
    const { engine, queue } = makeEngine();
    const bare = seed(queue, engine, [waitStep()]);
    const noted = seed(queue, engine, [waitStep()]);
    await engine.tick(bare);
    await engine.tick(noted);

    engine.resumeSession(bare, 'w');
    engine.resumeSession(noted, 'w', '  deployed, but the flag is off  ');

    expect(stepOf(queue, bare).reviewed).toBe(true);
    expect(stepOf(queue, noted).reviewed).toBeUndefined();
    expect(JSON.parse(stepOf(queue, noted).output!)).toEqual({ resumed_by: 'user', note: 'deployed, but the flag is off' });
  });

  it('opens a session to look around in, which cannot end the wait', async () => {
    const { engine, queue, spawned, prompts } = makeEngine();
    const jobId = seed(queue, engine, [waitStep()]);
    await engine.tick(jobId);

    const opened = await engine.openWaitSession(jobId, 'w', '/repo');

    expect(spawned).toEqual([]);
    expect(stepOf(queue, jobId).manualSession).toEqual({ id: opened.sessionId, cwd: '/repo' });
    const prompt = prompts.get(opened.sessionId)!;
    expect(prompt).toContain('paused at a wait step');
    expect(prompt).toContain('Until PR #412 is live in prod');
    expect(prompt).not.toContain('submit_session_report');
    expect(resolveWorkSession(queue.get(jobId), { stepId: 'w', allowManualSession: true })).toBeUndefined();
    expect(engine.onSessionReport(jobId, 'w', { summary: 's', report: 'r' })).toBe(false);
    expect(stepOf(queue, jobId).state).toBe('waiting');
  });

  it('refuses a bad duration_sec and a writable workspace at the plan boundary', () => {
    const { engine, queue } = makeEngine();
    const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
    const wait = (extra: object) => [{ type: 'action', title: 'wait', description: '', goal: 'g', action: 'meta.wait', ...extra } as never];
    expect(() => engine.onPlanReady(job.id, 'initial', wait({ inputs: { reason: 'r', duration_sec: 1.5 } }))).toThrow(/duration_sec/);
    expect(() => engine.onPlanReady(job.id, 'initial', wait({ inputs: { reason: 'r', duration_sec: 0 } }))).toThrow(/duration_sec/);
    const writable = { kind: 'writable', repoCwd: '/repo', branch: 'x' } as const;
    expect(() => engine.onPlanReady(job.id, 'initial', wait({ workspace: writable }))).toThrow(/meta\.wait/);

    const jobId = seed(queue, engine, [waitStep({ state: 'waiting' })]);
    expect(() => engine.editStepManually(jobId, 'w', { workspace: writable })).toThrow(/meta\.wait/);
  });
});
