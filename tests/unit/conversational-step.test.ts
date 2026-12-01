import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import type { ActionStep, JobRecord } from '../../src/work/work-types.js';

const actionRegistry = {
  getAction(name: string) {
    return { frontmatter: { outpost: { runner: 'claude', ...(name === 'project.shape' ? { conversational: true } : {}) } } };
  },
  listActions: () => [],
} as never;

function makeEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'conversational-step-'));
  const queue = new JobQueue(dir);
  const closed: string[] = [];
  let working = false;
  const sessionManager = {
    spawnDetached() {}, sendTurn() {}, sendOrResume() {},
    isWorking() { return working; },
    async close(id: string) { closed.push(id); },
  } as never;
  const engine = new WorkEngine({
    queue, sessionManager,
    worktreeManager: { get: () => undefined } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1000,
    writeSystemPrompt: () => {},
  });
  return { engine, queue, closed, setWorking: (v: boolean) => { working = v; } };
}

function shapeStep(extra: Partial<ActionStep> = {}): ActionStep {
  return {
    id: 's', type: 'action', title: 'Shape', description: '', goal: 'g',
    action: 'project.shape', inputs: {}, state: 'running', sessionId: 'sess-1',
    workspace: { kind: 'none' }, createdAt: 1000, updatedAt: 1000, ...extra,
  };
}

function seed(queue: JobQueue, engine: WorkEngine, step: ActionStep): string {
  const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
  queue.mutate(job.id, (j): JobRecord => ({ ...j, state: 'executing', steps: [step] }));
  return job.id;
}

const stepOf = (queue: JobQueue, jobId: string) => queue.get(jobId)!.steps[0] as ActionStep;

const draft = (content: string) => JSON.stringify({
  slug: 'space-game', files: [{ path: 'docs/projects/space-game/brief.md', content }],
});

describe('conversational drafts', () => {
  it('first draft is v1', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    const output = draft('# Brief');
    expect(await engine.onAuthorDraft(jobId, 's', output)).toBe(1);
    expect(stepOf(queue, jobId).authorDraft).toEqual({ version: 1, output, at: 1000 });
  });

  it('a second draft replaces the first as v2', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    await engine.onAuthorDraft(jobId, 's', draft('one'));
    const second = draft('two');
    expect(await engine.onAuthorDraft(jobId, 's', second)).toBe(2);
    expect(stepOf(queue, jobId).authorDraft).toEqual({ version: 2, output: second, at: 1000 });
  });

  it('bad diagram keeps the previous draft', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    await engine.onAuthorDraft(jobId, 's', draft('one'));
    await expect(engine.onAuthorDraft(jobId, 's', draft('```d2\na: @x\n```\n'))).rejects.toThrow('diagram 1 in');
    expect(stepOf(queue, jobId).authorDraft?.version).toBe(1);
  });

  it('refuses a malformed draft and stores nothing', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    const bad = JSON.stringify({ slug: 'x', files: [{ path: 'src/a.ts', content: '' }] });
    await expect(engine.onAuthorDraft(jobId, 's', bad)).rejects.toThrow('path not allowed');
    expect(stepOf(queue, jobId).authorDraft).toBeUndefined();
  });

  it('draft refused on a non-conversational or settled step', async () => {
    const { engine, queue } = makeEngine();
    const other = seed(queue, engine, shapeStep({ action: 'read.investigate' }));
    await expect(engine.onAuthorDraft(other, 's', draft('x'))).rejects.toThrow('submit_step_draft is only for conversational steps');
    const settled = seed(queue, engine, shapeStep({ state: 'resolved' }));
    await expect(engine.onAuthorDraft(settled, 's', draft('x'))).rejects.toThrow('the step has already settled');
  });

  it('approve resolves with the draft output', async () => {
    const { engine, queue, closed } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    await engine.onAuthorDraft(jobId, 's', draft('one'));
    const v2 = draft('two');
    await engine.onAuthorDraft(jobId, 's', v2);
    expect(engine.approveAuthorDraft(jobId, 's', 2)).toEqual({ ok: true });
    const step = stepOf(queue, jobId);
    expect(step.state).toBe('resolved');
    expect(step.output).toBe(v2);
    await new Promise((r) => setTimeout(r, 0));
    expect(closed).toContain('sess-1');
  });

  it('approve refuses a stale version', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    await engine.onAuthorDraft(jobId, 's', draft('one'));
    await engine.onAuthorDraft(jobId, 's', draft('two'));
    const before = stepOf(queue, jobId);
    expect(engine.approveAuthorDraft(jobId, 's', 1)).toEqual({ ok: false, status: 409, reason: 'draft v2 is newer — review it first' });
    expect(stepOf(queue, jobId)).toEqual(before);
  });

  it('approve refuses while a turn runs', async () => {
    const { engine, queue, setWorking } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    await engine.onAuthorDraft(jobId, 's', draft('one'));
    setWorking(true);
    expect(engine.approveAuthorDraft(jobId, 's', 1)).toEqual({ ok: false, status: 409, reason: 'wait for Claude to finish this turn' });
    expect(stepOf(queue, jobId).state).toBe('running');
  });

  it('approve before any draft, or on an unknown step', () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    expect(engine.approveAuthorDraft(jobId, 's', 1)).toEqual({ ok: false, status: 409, reason: 'no draft yet' });
    expect(engine.approveAuthorDraft(jobId, 'nope', 1)).toMatchObject({ ok: false, status: 404 });
    expect(engine.approveAuthorDraft('nope', 's', 1)).toMatchObject({ ok: false, status: 404 });
  });

  it('conversationalOutputRefusal names submit_step_draft for a conversational step only', () => {
    const { engine, queue } = makeEngine();
    const conv = seed(queue, engine, shapeStep());
    const other = seed(queue, engine, shapeStep({ action: 'read.investigate' }));
    expect(engine.isConversationalStep(conv, 's')).toBe(true);
    expect(engine.isConversationalStep(other, 's')).toBe(false);
    expect(engine.conversationalOutputRefusal(conv, 's')).toBe(
      'This step is conversational: submit drafts with submit_step_draft and wait for the user to approve one. Do not call submit_step_output.',
    );
    expect(engine.conversationalOutputRefusal(other, 's')).toBeUndefined();
  });
});
