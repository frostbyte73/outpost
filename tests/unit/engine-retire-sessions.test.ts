import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import type { ProposedStep, Step } from '../../src/work/work-types.js';

function makeEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'retire-sessions-'));
  const queue = new JobQueue(dir);
  const calls: string[] = [];
  const sessionManager = {
    spawnDetached() { /* no subprocess in the harness */ },
    sendTurn() { /* not exercised */ },
    isWorking() { return false; },
    sendOrResume() { /* not exercised */ },
    async close(id: string) { calls.push(`close:${id}`); },
  } as never;
  const engine = new WorkEngine({
    queue,
    sessionManager,
    worktreeManager: { get: () => undefined, provision: async () => ({ path: dir }) } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1,
    onSessionsRetired: (ids) => calls.push(`retired:${ids.join(',')}`),
  });
  return { engine, queue, calls };
}

function seedStep(engine: WorkEngine, queue: JobQueue, patch: (s: Step) => Step) {
  const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
  queue.mutate(job.id, (j) => ({ ...j, state: 'executing' }));
  const proposed: ProposedStep = {
    type: 'action', action: 'read.investigate', title: 'Investigate', description: 'd', goal: 'g', workspace: { kind: 'none' },
  };
  const step = engine.addStepManually(job.id, proposed)!;
  queue.mutate(job.id, (j) => ({ ...j, steps: j.steps.map((s) => (s.id === step.id ? patch(s) : s)) }));
  return { jobId: job.id, stepId: step.id };
}

describe('retiring step sessions', () => {
  it('reports the session a retry drops', () => {
    const { engine, queue, calls } = makeEngine();
    const { jobId, stepId } = seedStep(engine, queue, (s) => ({ ...s, sessionId: 'old', failure: { reason: 'boom', at: 1 } } as Step));

    engine.onStepRetry(jobId, stepId);

    expect(calls).toContain('retired:old');
  });

  it('reports a meta.session step’s own session, which is not its sessionId', () => {
    const { engine, queue, calls } = makeEngine();
    const { jobId, stepId } = seedStep(engine, queue, (s) => ({
      ...s, action: 'meta.session', manualSession: { id: 'manual', cwd: '/tmp' }, failure: { reason: 'boom', at: 1 },
    } as Step));

    engine.onStepRetry(jobId, stepId);

    expect(calls).toContain('retired:manual');
  });

  it('leaves a meta.wait step’s session alone, since its retry reopens the same one', () => {
    const { engine, queue, calls } = makeEngine();
    const { jobId, stepId } = seedStep(engine, queue, (s) => ({
      ...s, action: 'meta.wait', manualSession: { id: 'manual', cwd: '/tmp' }, failure: { reason: 'boom', at: 1 },
    } as Step));

    engine.onStepRetry(jobId, stepId);

    expect(calls.filter((c) => c.startsWith('retired:'))).toEqual([]);
  });

  it('reports nothing when the retry resumes the same session', () => {
    const { engine, queue, calls } = makeEngine();
    const { jobId, stepId } = seedStep(engine, queue, (s) => ({
      ...s, type: 'orchestrated', controller: 'code.orchestrate-pr', state: 'running', sessionId: 'live',
      dispatches: [], roundsSpent: 1, consecutiveSelfRounds: 0, pendingRound: { id: 'r1', action: 'code.implement' },
    } as unknown as Step));
    queue.mutate(jobId, (j) => ({ ...j, stalls: [{ sessionId: 'live', error: 'rate_limit', at: 1, stepId }] }));

    engine.onStepRetry(jobId, stepId);

    expect(calls.filter((c) => c.startsWith('retired:'))).toEqual([]);
  });

  it('reports every session of a job before it closes any of them', async () => {
    const { engine, queue, calls } = makeEngine();
    const { jobId } = seedStep(engine, queue, (s) => ({ ...s, sessionId: 'step-session' } as Step));
    queue.mutate(jobId, (j) => ({ ...j, orchestratorSessionId: 'planner' }));

    await engine.abandonJob(jobId);

    expect(calls[0]).toBe('retired:planner,step-session');
    expect(calls.slice(1, 3)).toEqual(['close:planner', 'close:step-session']);
  });

  it('cancels an abandoned job’s live dispatches, and a child exiting afterwards wakes nothing', async () => {
    const { engine, queue } = makeEngine();
    const { jobId, stepId } = seedStep(engine, queue, (s) => ({
      ...s, type: 'orchestrated', controller: 'code.orchestrate-pr', state: 'waiting', sessionId: 'controller',
      waitingOn: { reason: 'lenses', untilAllDispatchesDone: true }, roundsSpent: 1, consecutiveSelfRounds: 0, inbox: [],
      dispatches: [
        { id: 'd-run', action: 'read.investigate', brief: 'b1', status: 'running', sessionId: 'child-1', attempts: 1 },
        { id: 'd-wait', action: 'read.investigate', brief: 'b2', status: 'awaiting_approval', sessionId: 'child-2', attempts: 1 },
      ],
      drafts: [{ id: 'draft-1', raisedBy: { kind: 'dispatch', dispatchId: 'd-wait' } }],
    } as unknown as Step));

    await engine.abandonJob(jobId);
    engine.onStepFailed(jobId, 'd-run', 'session exited');

    const step = queue.get(jobId)!.steps.find((s) => s.id === stepId)!;
    if (step.type !== 'orchestrated') throw new Error('seeded an orchestrated step');
    expect(step.dispatches.map((d) => d.status)).toEqual(['cancelled', 'cancelled']);
    expect(step.drafts).toEqual([]);
    expect(step.inbox).toEqual([]);
    expect(step.pendingRound).toBeUndefined();
  });
});
