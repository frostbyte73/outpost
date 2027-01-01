import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import { actionHandler } from '../../src/steps/action.js';
import { OUTPOST_MCP_TOOLS } from '../../src/mcp-server.js';
import type { ActionStep, JobRecord } from '../../src/work/work-types.js';
import { openScratchDb } from '../../src/db/store.js';
import { createDecisionIntake, sequenceRefusal, type DecisionIntake } from '../../src/decisions/intake.js';
import { DecisionStore } from '../../src/decisions/store.js';

const actionRegistry = {
  getAction(name: string) {
    return { frontmatter: { outpost: { runner: 'claude', ...(name === 'project.shape' ? { conversational: true } : {}) } } };
  },
  listActions: () => [],
} as never;

function makeEngine(registry: unknown = actionRegistry, decisions?: DecisionIntake) {
  const dir = mkdtempSync(join(tmpdir(), 'conversational-step-'));
  const queue = new JobQueue(dir);
  const closed: string[] = [];
  const spawned: { sessionId: string; runtime: unknown }[] = [];
  let working = false;
  const sessionManager = {
    spawnDetached(sessionId: string, _cwd: string, _env: unknown, _mode: unknown, runtime: unknown) { spawned.push({ sessionId, runtime }); },
    sendTurn() {}, sendOrResume() {},
    isWorking() { return working; },
    async close(id: string) { closed.push(id); },
  } as never;
  const engine = new WorkEngine({
    queue, sessionManager,
    worktreeManager: { get: () => undefined, provision: async () => ({ path: null }) } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry: registry as never,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1000,
    writeSystemPrompt: () => {},
    decisions,
  });
  return { engine, queue, closed, spawned, setWorking: (v: boolean) => { working = v; } };
}

// A spawned step carries the stamp its spawn wrote from the registry.
function shapeStep(extra: Partial<ActionStep> = {}): ActionStep {
  const action = extra.action ?? 'project.shape';
  return {
    id: 's', type: 'action', title: 'Shape', description: '', goal: 'g',
    action, inputs: {}, state: 'running', sessionId: 'sess-1',
    ...(action === 'project.shape' ? { conversational: true } : {}),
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
    expect((await engine.onAuthorDraft(jobId, 's', { output })).version).toBe(1);
    expect(stepOf(queue, jobId).authorDraft).toEqual({ version: 1, output, at: 1000 });
  });

  it('a second draft replaces the first as v2', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    await engine.onAuthorDraft(jobId, 's', { output: draft('one') });
    const second = draft('two');
    expect((await engine.onAuthorDraft(jobId, 's', { output: second })).version).toBe(2);
    expect(stepOf(queue, jobId).authorDraft).toEqual({ version: 2, output: second, at: 1000 });
  });

  it('refuses a sequence action\'s draft without decisions and keeps the previous version', async () => {
    const store = new DecisionStore(openScratchDb());
    const intake = createDecisionIntake({ store, decisionOf: (a) => (a === 'project.shape' ? 'sequence' : undefined) });
    const { engine, queue } = makeEngine(actionRegistry, intake);
    const jobId = seed(queue, engine, shapeStep());
    const first = draft('one');
    const decisions = [{
      id: 'scope', title: 'Scope', choice: 'One page', reasoning: 'r', refs: ['file:docs/projects/space-game/brief.md'],
      alternatives: [{ option: 'Two pages', whyNot: 'too long' }],
    }];
    await engine.onAuthorDraft(jobId, 's', { output: first, decisions });
    await expect(engine.onAuthorDraft(jobId, 's', { output: draft('two') })).rejects.toThrow(sequenceRefusal('project.shape'));
    expect(stepOf(queue, jobId).authorDraft).toEqual({ version: 1, output: first, at: 1000 });
    expect(store.current({ jobId, stepId: 's', draftKind: 'author_draft', draftRef: 'author-draft' })?.version).toBe(1);
  });

  it('bad diagram keeps the previous draft', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    await engine.onAuthorDraft(jobId, 's', { output: draft('one') });
    await expect(engine.onAuthorDraft(jobId, 's', { output: draft('```d2\na: @x\n```\n') })).rejects.toThrow('diagram 1 in');
    expect(stepOf(queue, jobId).authorDraft?.version).toBe(1);
  });

  it('refuses a malformed draft and stores nothing', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    const bad = JSON.stringify({ slug: 'x', files: [{ path: 'src/a.ts', content: '' }] });
    await expect(engine.onAuthorDraft(jobId, 's', { output: bad })).rejects.toThrow('path not allowed');
    expect(stepOf(queue, jobId).authorDraft).toBeUndefined();
  });

  it('draft refused on a non-conversational or settled step', async () => {
    const { engine, queue } = makeEngine();
    const other = seed(queue, engine, shapeStep({ action: 'read.investigate' }));
    await expect(engine.onAuthorDraft(other, 's', { output: draft('x') })).rejects.toThrow('submit_step_draft is only for conversational steps');
    const settled = seed(queue, engine, shapeStep({ state: 'resolved' }));
    await expect(engine.onAuthorDraft(settled, 's', { output: draft('x') })).rejects.toThrow('the step has already settled');
  });

  it('a draft from a session the step was retried away from during the render is dropped', async () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    const pending = engine.onAuthorDraft(jobId, 's', { output: draft('stale') });
    queue.mutate(jobId, (j): JobRecord => ({ ...j, steps: [{ ...j.steps[0]!, sessionId: 'sess-2' } as ActionStep] }));
    await expect(pending).rejects.toThrow('this session no longer runs the step');
    expect(stepOf(queue, jobId).authorDraft).toBeUndefined();
  });

  it('approve resolves with the draft output', async () => {
    const { engine, queue, closed } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    await engine.onAuthorDraft(jobId, 's', { output: draft('one') });
    const v2 = draft('two');
    await engine.onAuthorDraft(jobId, 's', { output: v2 });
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
    await engine.onAuthorDraft(jobId, 's', { output: draft('one') });
    await engine.onAuthorDraft(jobId, 's', { output: draft('two') });
    const before = stepOf(queue, jobId);
    expect(engine.approveAuthorDraft(jobId, 's', 1)).toEqual({ ok: false, status: 409, reason: 'draft v2 is newer — review it first' });
    expect(stepOf(queue, jobId)).toEqual(before);
  });

  it('approve refuses while a turn runs', async () => {
    const { engine, queue, setWorking } = makeEngine();
    const jobId = seed(queue, engine, shapeStep());
    await engine.onAuthorDraft(jobId, 's', { output: draft('one') });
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

  it('a spawned step answers from its stamp; only an unspawned one asks the registry', () => {
    const { engine, queue } = makeEngine();
    const stampedOther = seed(queue, engine, shapeStep({ action: 'read.investigate', conversational: true }));
    const unstampedShape = seed(queue, engine, shapeStep({ conversational: undefined }));
    const pending = seed(queue, engine, shapeStep({ sessionId: undefined, conversational: undefined }));
    expect(engine.isConversationalStep(stampedOther, 's')).toBe(true);
    expect(engine.isConversationalStep(unstampedShape, 's')).toBe(false);
    expect(engine.isConversationalStep(pending, 's')).toBe(true);
  });
});

describe('conversational lifecycle', () => {
  function bound(step: ActionStep = shapeStep()) {
    const h = makeEngine();
    const jobId = seed(h.queue, h.engine, step);
    h.engine.rehydrateSessionBindings();
    return { ...h, jobId };
  }

  it('turn end parks the step', () => {
    const { engine, queue, jobId } = bound();
    expect(engine.onConversationalTurnEnded('sess-1')).toBe(true);
    expect(stepOf(queue, jobId).state).toBe('waiting');
    expect(engine.armUnresolvedCheck('sess-1', 'x')).toBe(false);
  });

  it('turn end on an ordinary step is not ours', () => {
    const { engine, queue, jobId } = bound(shapeStep({ action: 'read.investigate' }));
    expect(engine.onConversationalTurnEnded('sess-1')).toBe(false);
    expect(stepOf(queue, jobId).state).toBe('running');
  });

  it('user message resumes it', () => {
    const { engine, queue, jobId } = bound(shapeStep({ state: 'waiting' }));
    engine.onConversationalUserMessage('sess-1');
    expect(stepOf(queue, jobId).state).toBe('running');
  });

  it('user message on a settled step is ignored', () => {
    for (const extra of [{ state: 'resolved' }, { state: 'replan_requested' }, { state: 'waiting', cancelled: true }] as Partial<ActionStep>[]) {
      const { engine, queue, jobId } = bound(shapeStep(extra));
      const before = stepOf(queue, jobId);
      engine.onConversationalUserMessage('sess-1');
      expect(stepOf(queue, jobId)).toEqual(before);
    }
  });

  it('restart keeps the conversation', () => {
    const authorDraft = { version: 2, output: draft('two'), at: 900 };
    const { engine, queue, spawned, jobId } = bound(shapeStep({ authorDraft }));
    engine.reconcileInterruptedSteps();
    const step = stepOf(queue, jobId);
    expect(step.state).toBe('waiting');
    expect(step.sessionId).toBe('sess-1');
    expect(step.authorDraft).toEqual(authorDraft);
    expect(spawned).toEqual([]);
  });

  it('an unexpected exit mid-turn hands the conversation back instead of leaving it running', () => {
    const { engine, queue, jobId } = bound();
    expect(engine.onSessionExit('sess-1', 1, { stderrTail: 'boom' })).toBe(true);
    const step = stepOf(queue, jobId);
    expect(step.state).toBe('waiting');
    expect(step.failure).toBeUndefined();
    expect(step.sessionId).toBe('sess-1');
  });

  it('an exit while already waiting, or an expected one, owes no push', () => {
    const waiting = bound(shapeStep({ state: 'waiting' }));
    expect(waiting.engine.onSessionExit('sess-1', 1, { stderrTail: '' })).toBe(false);
    expect(stepOf(waiting.queue, waiting.jobId).state).toBe('waiting');
    const closed = bound();
    expect(closed.engine.onSessionExit('sess-1', 0, { expected: 'archived', stderrTail: '' })).toBe(false);
    expect(stepOf(closed.queue, closed.jobId).state).toBe('running');
  });

  it('an unexpected exit still fails an ordinary step', () => {
    const { engine, queue, jobId } = bound(shapeStep({ action: 'read.investigate' }));
    expect(engine.onSessionExit('sess-1', 1, { stderrTail: '' })).toBe(false);
    expect(JSON.stringify(stepOf(queue, jobId).failure)).toMatch(/session exited unexpectedly/);
  });

  it('a live conversation can be cancelled, which closes its session', async () => {
    for (const state of ['running', 'waiting'] as const) {
      const { engine, queue, closed, jobId } = bound(shapeStep({ state }));
      expect(engine.cancelStepManually(jobId, 's')).toBe(true);
      expect(stepOf(queue, jobId).cancelled).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(closed).toContain('sess-1');
    }
  });

  it('a mid-turn ordinary step still refuses a cancel', () => {
    const { engine, queue, jobId } = bound(shapeStep({ action: 'read.investigate' }));
    expect(engine.cancelStepManually(jobId, 's')).toBe(false);
    expect(stepOf(queue, jobId).cancelled).toBeUndefined();
  });

  it('wheel refused', () => {
    const { engine } = bound();
    expect(engine.wheelRefusal('sess-1')).toBe('This step is already a conversation with you — reply in it instead of taking the wheel.');
    const other = bound(shapeStep({ action: 'read.investigate' }));
    expect(other.engine.wheelRefusal('sess-1')).toBeUndefined();
  });

  it('runtime switch refused', () => {
    const { engine } = bound();
    expect(engine.sessionSwitchRefusal('sess-1', 'codex')).toBe('A conversational step runs on Claude only');
  });

  it('waiting conversational step needs no spawn', async () => {
    const { engine, spawned, jobId } = bound(shapeStep({ state: 'waiting' }));
    await engine.tick(jobId);
    expect(spawned).toEqual([]);
  });

  it('stamps conversational on the spawned step, and only on conversational ones', async () => {
    for (const [action, expected] of [['project.shape', true], ['read.investigate', undefined]] as const) {
      const { engine, queue, jobId } = bound(shapeStep({ sessionId: undefined, action }));
      await engine.tick(jobId);
      await new Promise((r) => setTimeout(r, 0));
      expect(stepOf(queue, jobId).sessionId).toBeTruthy();
      expect(stepOf(queue, jobId).conversational).toBe(expected);
    }
  });

  it('runs on Claude whatever the job runtime', async () => {
    const { engine, queue, spawned, jobId } = bound(shapeStep({ sessionId: undefined }));
    queue.mutate(jobId, (j): JobRecord => ({ ...j, runtime: 'codex' }));
    await engine.tick(jobId);
    await new Promise((r) => setTimeout(r, 0));
    expect(spawned).toEqual([{ sessionId: expect.any(String), runtime: 'claude' }]);
  });
});

describe('conversational replans and retries', () => {
  const v3 = draft('three');
  const withDraft = () => shapeStep({ authorDraft: { version: 3, output: v3, at: 1000 } });

  it('a second replan request is allowed', () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, shapeStep({ attempts: [{ at: 1, kind: 'replan', failure: 'asked for a replan: x' }] }));
    engine.onReplanRequested(jobId, 's', { reason: 'again' });
    const s = stepOf(queue, jobId);
    expect(s.state).toBe('replan_requested');
    expect(s.failure).toBeUndefined();
  });

  it('reset carries the draft', () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, withDraft());
    engine.onStepRetry(jobId, 's');
    const s = stepOf(queue, jobId);
    expect(s.authorDraft).toBeUndefined();
    expect(s.attempts!.at(-1)!.lastDraft).toBe(v3);
    const env = actionHandler.buildEnvelope(s, queue.get(jobId)!, {} as never) as { previousAttempts: { lastDraft?: string }[] };
    expect(env.previousAttempts.at(-1)!.lastDraft).toBe(v3);
  });

  it('only the newest attempt carries a draft', () => {
    const { engine, queue } = makeEngine();
    const older = { at: 1, kind: 'replan' as const, failure: 'asked for a replan: x', lastDraft: draft('one') };
    const jobId = seed(queue, engine, shapeStep({ attempts: [older], authorDraft: { version: 3, output: v3, at: 1000 } }));
    engine.onStepRetry(jobId, 's');
    const attempts = stepOf(queue, jobId).attempts!;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toEqual({ at: 1, kind: 'replan', failure: 'asked for a replan: x' });
    expect(attempts[1]!.lastDraft).toBe(v3);
  });

  it('a reset with no new draft keeps the older one', () => {
    const { engine, queue } = makeEngine();
    const older = { at: 1, kind: 'replan' as const, failure: 'asked for a replan: x', lastDraft: draft('one') };
    const jobId = seed(queue, engine, shapeStep({ attempts: [older] }));
    engine.onStepRetry(jobId, 's');
    expect(stepOf(queue, jobId).attempts![0]).toEqual(older);
  });

  it('a replan amendment carries the draft', () => {
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, withDraft());
    engine.onReplanRequested(jobId, 's', { reason: 'wrong shape' });
    expect(stepOf(queue, jobId).authorDraft?.version).toBe(3);
    const e = engine as unknown as { resetStep(s: unknown, a: unknown): ActionStep; replanAttempt(s: unknown): unknown };
    const cur = stepOf(queue, jobId);
    const reset = e.resetStep(cur, e.replanAttempt(cur));
    expect(reset.authorDraft).toBeUndefined();
    expect(reset.attempts!.at(-1)).toMatchObject({ kind: 'replan', lastDraft: v3 });
  });
});

describe('submit_step_draft tool', () => {
  it('takes jobId, stepId and either an output string or a project delta', () => {
    const tool = OUTPOST_MCP_TOOLS.find((t) => t.name === 'submit_step_draft')!;
    const schema = tool.inputSchema as { properties: Record<string, { type: string }>; required: string[] };
    expect(schema.required).toEqual(['jobId', 'stepId']);
    expect(schema.properties.output!.type).toBe('string');
    expect(Object.keys(schema.properties)).toEqual(['jobId', 'stepId', 'output', 'ops', 'files', 'removeFiles', 'summary', 'decisions', 'changed', 'reworded', 'stage']);
    expect(tool.description).toMatch(/submit_step_output/);
  });
});

describe('self-approval', () => {
  const SLUG = 'space-game';
  const specFor = (selfApprove: boolean) => ({
    levels: ['L3'], gate: 'none', writes: ['{folder}/milestones/*.md'], ...(selfApprove ? { selfApprove: true } : {}),
  });
  const registry = {
    getAction(name: string) {
      const project = name === 'project.elaborate' || name === 'project.requirements';
      return { frontmatter: { outpost: {
        runner: 'claude',
        ...(project ? { conversational: true, projectModel: specFor(name === 'project.elaborate') } : {}),
      } } };
    },
    listActions: () => [],
  };
  const specDraft = (version: number, warnings: string[] = []) => ({
    version, at: 1000,
    output: JSON.stringify({
      slug: SLUG, files: [{ path: `docs/projects/${SLUG}/milestones/M2.md`, content: `# M2 v${version}` }],
      summary: 's', gate: 'none', ops: [], upstream: [], warnings,
    }),
  });
  function setup(extra: Partial<ActionStep> = {}, decisions?: DecisionIntake) {
    const h = makeEngine(registry, decisions);
    const jobId = seed(h.queue, h.engine, shapeStep({
      action: 'project.elaborate', title: 'Specify M2', conversational: true,
      inputs: { slug: SLUG, milestone: 'M2' }, authorDraft: specDraft(1), ...extra,
    }));
    h.engine.rehydrateSessionBindings();
    const pushes: string[] = [];
    const endTurn = async () => {
      const handled = h.engine.onConversationalTurnEnded('sess-1', () => pushes.push('needs-you'));
      await new Promise((r) => setTimeout(r, 0));
      return handled;
    };
    return { ...h, jobId, pushes, endTurn };
  }

  it('self-approves at turn end with no triggers', async () => {
    const { engine, queue, jobId, pushes, endTurn, closed } = setup();
    queue.mutate(jobId, (j): JobRecord => ({ ...j, steerNext: false }));
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toEqual({ ok: true });
    expect(stepOf(queue, jobId).selfApprove).toBe(1);
    expect(await endTurn()).toBe(true);
    const step = stepOf(queue, jobId);
    expect(step.state).toBe('resolved');
    expect(step.userEngaged).toBeUndefined();
    expect(pushes).toEqual([]);
    expect(closed).toContain('sess-1');
    const events = queue.get(jobId)!.events ?? [];
    expect(events.find((e) => e.kind === 'step_self_approved')).toMatchObject({
      who: 'session', stepId: 's', body: 'Specify M2: specified with no changes to plan or design',
    });
    expect(events.find((e) => e.kind === 'step_resolved')).toMatchObject({ who: 'session' });
    expect(queue.get(jobId)!.steerNext).toBeFalsy();
  });

  it('records the open decisions as the session\'s, unless the user rejected one or has a verdict on its way', async () => {
    const run = async (bState?: 'rejected', asked?: boolean) => {
      const store = new DecisionStore(openScratchDb());
      const h = setup({}, createDecisionIntake({ store, decisionOf: () => 'sequence' }));
      h.queue.mutate(h.jobId, (j): JobRecord => ({ ...j, steerNext: false }));
      const key = { jobId: h.jobId, stepId: 's', draftKind: 'author_draft' as const, draftRef: 'author-draft' };
      const item = (authorId: string, position: number) => ({
        authorId, position, title: authorId, choice: 'c', alternatives: [{ option: 'o', whyNot: 'w' }],
        reasoning: 'r', refs: [{ ref: 'file:x', hash: 'h' }], dependsOn: [],
      });
      const saved = store.save({ ...key, draftVersion: 1, items: [item('a', 1), { ...item('b', 2), ...(bState ? { state: bState } : {}) }] });
      if (asked) store.recordVerdict({ sequenceId: saved.id, itemId: saved.items[0]!.id, verdict: 'ask', note: 'why?' });
      await h.engine.requestSelfApproval(h.jobId, 's', 1);
      await h.endTurn();
      return { step: stepOf(h.queue, h.jobId), seq: store.current(key)!, store };
    };

    const clear = await run();
    expect(clear.step.state).toBe('resolved');
    expect(clear.seq.resolvedAt).toBeDefined();
    expect(clear.seq.items.map((i) => [i.state, i.decidedBy])).toEqual([['accepted', 'session'], ['accepted', 'session']]);
    expect(clear.store.verdicts(clear.seq.id).map((v) => [v.verdict, v.by])).toEqual([['accept', 'session'], ['accept', 'session']]);

    const rejected = await run('rejected');
    expect(rejected.step.state).toBe('waiting');
    expect(rejected.seq.resolvedAt).toBeUndefined();
    expect(rejected.seq.items.some((i) => i.decidedBy === 'session')).toBe(false);

    const asked = await run(undefined, true);
    expect(asked.step.state).toBe('waiting');
    expect(asked.seq.resolvedAt).toBeUndefined();
    expect(asked.store.queued(asked.seq.id)).toHaveLength(1);
  });

  it('refuses for an action without self_approve', async () => {
    const { engine, queue, jobId } = setup({ action: 'project.requirements' });
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toMatchObject({ ok: false });
    expect(stepOf(queue, jobId).selfApprove).toBeUndefined();
  });

  it('refuses a step without inputs.milestone', async () => {
    const { engine, jobId } = setup({ inputs: { slug: SLUG } });
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toMatchObject({ ok: false, reason: expect.stringMatching(/milestone/) });
  });

  it('refuses with gate warnings', async () => {
    const { engine, queue, jobId } = setup({ authorDraft: specDraft(1, ['F3 has no steps']) });
    const r = await engine.requestSelfApproval(jobId, 's', 1);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/F3 has no steps/) });
    expect(stepOf(queue, jobId).selfApprove).toBeUndefined();
  });

  it('refuses a version that is not the newest', async () => {
    const { engine, jobId } = setup({ authorDraft: specDraft(2) });
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toMatchObject({ ok: false });
  });

  it('refuses once the user has been in the step', async () => {
    const { engine, queue, jobId, endTurn, pushes } = setup();
    expect(await endTurn()).toBe(true);
    expect(stepOf(queue, jobId)).toMatchObject({ state: 'waiting', userEngaged: true });
    expect(pushes).toEqual(['needs-you']);
    engine.onConversationalUserMessage('sess-1');
    expect(stepOf(queue, jobId).state).toBe('running');
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toMatchObject({ ok: false });
    expect(stepOf(queue, jobId).selfApprove).toBeUndefined();
  });

  it('does not self-approve when a newer draft landed', async () => {
    const { engine, queue, jobId, endTurn, pushes } = setup();
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toEqual({ ok: true });
    const v2 = await engine.onAuthorDraft(jobId, 's', { files: [{ path: `docs/projects/${SLUG}/milestones/M2.md`, content: '# M2 v2' }], summary: 'v2' });
    expect(v2.version).toBe(2);
    expect(await endTurn()).toBe(true);
    const step = stepOf(queue, jobId);
    expect(step.state).toBe('waiting');
    expect(step.selfApprove).toBeUndefined();
    expect(step.userEngaged).toBe(true);
    expect(pushes).toEqual(['needs-you']);
  });

  it('recomputes triggers at turn end', async () => {
    const { engine, queue, jobId, endTurn, pushes } = setup();
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toEqual({ ok: true });
    queue.mutate(jobId, (j): JobRecord => ({ ...j, steerNext: true }));
    expect(await endTurn()).toBe(true);
    const step = stepOf(queue, jobId);
    expect(step.state).toBe('waiting');
    expect(step.selfApprove).toBeUndefined();
    expect(step.triggers).toEqual([expect.objectContaining({ kind: 'steer' })]);
    expect(pushes).toEqual(['needs-you']);
    expect(queue.get(jobId)!.steerNext).toBe(true);
  });

  it('returns triggers on refusal', async () => {
    const { engine, queue, jobId } = setup();
    queue.mutate(jobId, (j): JobRecord => ({ ...j, steerNext: true }));
    const r = await engine.requestSelfApproval(jobId, 's', 1);
    expect(r).toMatchObject({ ok: false, triggers: [expect.objectContaining({ kind: 'steer' })] });
    const step = stepOf(queue, jobId);
    expect(step.triggers).toEqual([expect.objectContaining({ kind: 'steer' })]);
    expect(step.selfApprove).toBeUndefined();
  });

  it("a turn end the caller can't wait on drops a pending self-approval and hands the step to the user", () => {
    const { engine, queue, jobId } = setup({ selfApprove: 1 });
    expect(engine.onConversationalTurnEnded('sess-1')).toBe(true);
    expect(stepOf(queue, jobId)).toMatchObject({ state: 'waiting', userEngaged: true });
    expect(stepOf(queue, jobId).selfApprove).toBeUndefined();
  });

  it('a restart mid-turn drops a pending self-approval and hands the step to the user', () => {
    const { engine, queue, jobId } = setup({ selfApprove: 1 });
    engine.reconcileInterruptedSteps();
    expect(stepOf(queue, jobId)).toMatchObject({ state: 'waiting', userEngaged: true });
    expect(stepOf(queue, jobId).selfApprove).toBeUndefined();
  });

  it('a reply during the trigger check keeps the step from approving itself', async () => {
    const { engine, queue, jobId, pushes } = setup();
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toEqual({ ok: true });
    const needsYou = () => pushes.push('needs-you');
    expect(engine.onConversationalTurnEnded('sess-1', needsYou)).toBe(true);
    engine.onConversationalUserMessage('sess-1');
    expect(engine.onConversationalTurnEnded('sess-1', needsYou)).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    const step = stepOf(queue, jobId);
    expect(step.state).toBe('waiting');
    expect(step.userEngaged).toBe(true);
    expect(step.selfApprove).toBeUndefined();
    expect(pushes).toEqual(['needs-you']);
    expect(queue.get(jobId)!.events?.some((e) => e.kind === 'step_self_approved')).toBe(false);
  });

  it('a reply mid-turn, after the request, keeps the step from approving itself', async () => {
    const { engine, queue, jobId, endTurn } = setup();
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toEqual({ ok: true });
    engine.onConversationalUserMessage('sess-1');
    await endTurn();
    expect(stepOf(queue, jobId)).toMatchObject({ state: 'waiting', userEngaged: true });
  });

  it('a step left waiting before userEngaged existed refuses after the user replies', async () => {
    const { engine, queue, jobId } = setup({ state: 'waiting' });
    engine.onConversationalUserMessage('sess-1');
    expect(stepOf(queue, jobId)).toMatchObject({ state: 'running', userEngaged: true });
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toMatchObject({ ok: false });
  });

  it('a self-approval that throws hands the step to the user instead of crashing', async () => {
    const { engine, queue, jobId, endTurn, pushes } = setup();
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toEqual({ ok: true });
    (engine as unknown as { onStepResolved: () => void }).onStepResolved = () => { throw new Error('boom'); };
    expect(await endTurn()).toBe(true);
    const step = stepOf(queue, jobId);
    expect(step).toMatchObject({ state: 'waiting', userEngaged: true });
    expect(step.selfApprove).toBeUndefined();
    expect(pushes).toEqual(['needs-you']);
  });

  const projectOut = (files: Record<string, string>) => JSON.stringify({
    slug: SLUG, files: Object.entries(files).map(([p, content]) => ({ path: `docs/projects/${SLUG}/${p}`, content })),
    summary: 's', gate: 'none', ops: [], upstream: [], warnings: [],
  });
  const acceptance = (milestone: string, results: Array<Record<string, unknown>>) => JSON.stringify({ milestone, results });
  const earlierStep = (id: string, action: string, output: string, milestone = 'M1'): ActionStep => ({
    id, type: 'action', title: id, description: '', goal: 'g', action, inputs: { slug: SLUG, milestone },
    state: 'resolved', output, workspace: { kind: 'none' }, createdAt: 1000, updatedAt: 1000,
  });
  const landing = (id: string) => ({ id, type: 'orchestrated', state: 'resolved', inputs: {}, workspace: { kind: 'none' } }) as never;
  const prepend = (queue: JobQueue, jobId: string, earlier: unknown[]) =>
    queue.mutate(jobId, (j): JobRecord => ({ ...j, steps: [...(earlier as JobRecord['steps']), ...j.steps] }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe' }).toString();
  function repoWith(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'self-approve-repo-'));
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    for (const [p, content] of Object.entries(files)) {
      const full = join(dir, 'docs/projects', SLUG, p);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    return dir;
  }

  it('reads an unlanded accept step\'s failure, not just the landed base', async () => {
    const { engine, queue, jobId } = setup();
    prepend(queue, jobId, [earlierStep('acc1', 'project.accept-milestone', projectOut({ 'acceptance/M1.json': acceptance('M1', [{ id: 'F-001', status: 'fail' }]) }))]);
    const r = await engine.requestSelfApproval(jobId, 's', 1);
    expect(r).toMatchObject({ ok: false, triggers: [expect.objectContaining({ kind: 'acceptance-failed' })] });
  });

  it('unverified-twice across a landed acceptance file and an unlanded one', async () => {
    const src = repoWith({ 'acceptance/M1.json': acceptance('M1', [{ id: 'F-001', status: 'unverified' }]) });
    const work = mkdtempSync(join(tmpdir(), 'self-approve-clone-'));
    execFileSync('git', ['clone', '-q', src, work]);
    // A local commit origin doesn't have: the base is origin's, not this HEAD.
    writeFileSync(join(work, 'docs/projects', SLUG, 'acceptance/M1.json'), acceptance('M1', [{ id: 'F-001', status: 'pass' }]));
    git(work, 'commit', '-qam', 'local');
    const { engine, queue, jobId } = setup({ inputs: { slug: SLUG, milestone: 'M3' }, workspace: { kind: 'readonly', repoCwd: work } });
    prepend(queue, jobId, [earlierStep('acc2', 'project.accept-milestone', projectOut({ 'acceptance/M2.json': acceptance('M2', [{ id: 'F-001', status: 'unverified' }]) }), 'M2')]);
    const r = await engine.requestSelfApproval(jobId, 's', 1);
    expect(r).toMatchObject({ ok: false, triggers: [expect.objectContaining({ kind: 'unverified-twice' })] });
  });

  it('a base with no remote ref is unknown, so no entity-changed from a stale local HEAD', async () => {
    const repo = repoWith({ 'screens/S-1.md': 'old' });
    const { engine, queue, jobId } = setup({ workspace: { kind: 'readonly', repoCwd: repo } });
    prepend(queue, jobId, [earlierStep('design', 'project.design', projectOut({ 'screens/S-1.md': 'new' })), landing('land')]);
    expect(await engine.requestSelfApproval(jobId, 's', 1)).toEqual({ ok: true });
  });

  it("a user Approve of a self-approving step clears the job's steer", async () => {
    const { engine, queue, jobId, endTurn } = setup();
    queue.mutate(jobId, (j): JobRecord => ({ ...j, steerNext: true }));
    await endTurn();
    expect(engine.approveAuthorDraft(jobId, 's', 1)).toEqual({ ok: true });
    expect(queue.get(jobId)!.steerNext).toBeFalsy();
    expect(queue.get(jobId)!.events!.find((e) => e.kind === 'step_resolved')).toMatchObject({ who: 'user' });
  });
});

describe('submit_draft_approval tool', () => {
  it('takes jobId, stepId and version', () => {
    const tool = OUTPOST_MCP_TOOLS.find((t) => t.name === 'submit_draft_approval')!;
    const schema = tool.inputSchema as { properties: Record<string, { type: string }>; required: string[] };
    expect(schema.required).toEqual(['jobId', 'stepId', 'version']);
    expect(tool.description).toBe('Project steps whose skill allows it: approve your own newest draft. Applies when your turn ends, '
      + 'only if nothing needs the user; otherwise returns the triggers — open the conversation with them.');
  });
});
