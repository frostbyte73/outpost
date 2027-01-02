import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openScratchDb } from '../../src/db/store.js';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import { draftKey } from '../../src/work/write-draft-runner.js';
import type { ProposedStep } from '../../src/work/work-types.js';
import { createDecisionApplier } from '../../src/decisions/apply.js';
import { serverCallDecisions, uncoveredRefusal, writeDecisionHooks } from '../../src/decisions/calls.js';
import { createDraftAdapters } from '../../src/decisions/drafts.js';
import { createDecisionIntake, writeRefs } from '../../src/decisions/intake.js';
import { DecisionStore, type DecisionItem, type DraftKey } from '../../src/decisions/store.js';
import type { PinnedCall } from '../../src/work/write-draft.js';

describe('write draft call decisions', () => {
  it('keeps an unchanged call accepted across a redraft and reopens the one that changed', () => {
    const store = new DecisionStore(openScratchDb());
    const intake = createDecisionIntake({ store });
    const key: DraftKey = { jobId: 'j', stepId: 's', draftKind: 'write_draft', draftRef: 'raiser:controller' };
    const submit = (calls: PinnedCall[], summary: string) => {
      const taken = intake.take({ action: 'code.fix-ci', key, args: {}, refs: () => writeRefs(calls), hooks: writeDecisionHooks('code.fix-ci', calls, summary) });
      return intake.save(taken!).sequence;
    };

    const first = submit([{ id: 'a', label: 'commit', bash: 'git commit -m fix' }, { id: 'b', label: 'push', bash: 'git push origin HEAD' }], 'Land the fix');
    expect(first.items.map((i) => [i.authorId, i.refs[0]!.ref])).toEqual([['call-1', 'call:1'], ['call-2', 'call:2']]);
    let seq = first;
    for (const item of first.items) {
      const d = store.decide({ itemId: item.id, verdict: 'accept', version: seq.version });
      if (!d.ok) throw new Error(d.reason);
      seq = d.sequence;
    }

    const second = submit([{ id: 'a', label: 'commit', bash: 'git commit -m fix' }, { id: 'b', label: 'push', bash: 'git push -u origin HEAD' }], 'Land the CI fix');
    const state = Object.fromEntries(second.items.map((i) => [i.authorId, i.state]));
    expect(state['call-1']).toBe('accepted');
    expect(state['call-2']).toBe('updated');

    const a: PinnedCall = { id: 'a', bash: 'git add -A' };
    const b: PinnedCall = { id: 'b', bash: 'git commit -m x' };
    const c: PinnedCall = { id: 'c', bash: 'git push origin HEAD' };
    store.resolve(key);
    seq = submit([a, b, c], 'Ship it');
    for (const [item, verdict] of seq.items.map((i, n) => [i, n === 1 ? 'reject' : 'accept'] as const)) {
      const d = store.decide({ itemId: item.id, verdict, version: seq.version, note: 'not this one' });
      if (!d.ok) throw new Error(d.reason);
      seq = d.sequence;
    }
    const dropped = submit([a, c], 'Ship it');
    const live = dropped.items.filter((i) => i.state !== 'dropped').map((i) => [i.authorId, i.state]);
    expect(live).toEqual([['call-1', 'accepted'], ['call-3', 'accepted']]);
  });

  it('decides a review sent without decisions comment by comment, one item per comment', () => {
    const store = new DecisionStore(openScratchDb());
    const intake = createDecisionIntake({ store });
    const key: DraftKey = { jobId: 'j', stepId: 's', draftKind: 'write_draft', draftRef: 'raiser:controller' };
    const review = JSON.stringify({ event: 'COMMENT', comments: [{ path: 'a.ts', line: 1, body: 'x' }, { path: 'b.ts', line: 9, body: 'y' }] });
    const calls: PinnedCall[] = [{ id: 'a', bash: 'gh api repos/o/r/pulls/1/reviews --input /tmp/review.json', files: { '/tmp/review.json': review } }];
    const taken = intake.take({ action: 'code.post-pr-review', key, args: {}, refs: () => writeRefs(calls), hooks: writeDecisionHooks('code.post-pr-review', calls, 'Review') });

    const items = intake.save(taken!).sequence.items;
    expect(items.map((i) => [i.authorId, i.refs[0]!.ref, i.title, i.choice])).toEqual([
      ['comment-1', 'comment:1', 'a.ts:1', 'x'], ['comment-2', 'comment:2', 'b.ts:9', 'y'],
    ]);
  });

  it('refuses a draft whose decisions leave a call or review comment uncovered', () => {
    const review = JSON.stringify({ event: 'COMMENT', comments: [{ path: 'a.ts', line: 1, body: 'x' }, { path: 'a.ts', line: 2, body: 'y' }] });
    const calls: PinnedCall[] = [
      { id: 'a', bash: 'git push origin HEAD' },
      { id: 'b', bash: 'gh api repos/o/r/pulls/1/reviews --input /tmp/review.json', files: { '/tmp/review.json': review } },
    ];
    const refusal = (...refs: string[]) => uncoveredRefusal(calls, new Set(refs));

    expect(refusal('comment:1', 'comment:2')).toMatch(/Call 1 isn't covered.*call:1/);
    expect(refusal('call:1', 'call:2')).toMatch(/Call 2 posts review comments/);
    expect(refusal('call:1', 'comment:1')).toMatch(/Comment 2 isn't covered.*comment:2/);
    expect(refusal('call:1', 'comment:1', 'comment:2')).toBeUndefined();

    const inputs: PinnedCall[] = [{ id: 'a', bash: 'gh api repos/o/r/dispatches --input /tmp/in.json', files: { '/tmp/in.json': '{"comments":["x"]}' } }];
    expect(uncoveredRefusal(inputs, new Set(['call:1']))).toBeUndefined();
  });

  // A minted id must parse back to itself, or the next redraft no longer treats its item as the server's
  it('mints a fresh id within the clamp that nothing already holds', () => {
    const item = (authorId: string, state: string, hash = authorId) =>
      ({ authorId, state, refs: [{ ref: 'call:1', hash }], noAlternative: 'The author gave none.', dependsOn: [] }) as unknown as DecisionItem;
    const previous = [item('call-1', 'dropped'), item('call-999999', 'accepted'), item('call-1234567', 'accepted')];
    const calls: PinnedCall[] = [{ id: 'a', bash: 'git add -A' }, { id: 'b', bash: 'git push origin HEAD' }];

    expect(serverCallDecisions(calls, 'Ship it', previous).decisions.map((d) => (d as { id: string }).id)).toEqual(['call-3', 'call-2']);
  });

  // No later draft revises a write draft's sequence, so one whose draft is gone would sit open in the store for good
  it('closes the sequence of a draft nothing will run, and leaves a pending one open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calls-orphan-'));
    const queue = new JobQueue(dir);
    const store = new DecisionStore(openScratchDb());
    const decisions = createDecisionIntake({ store });
    const engine = new WorkEngine({
      queue, decisions,
      sessionManager: { spawnDetached() {}, sendTurn() {}, isWorking: () => false, sendOrResume() {} } as never,
      worktreeManager: { get: () => undefined, provision: async () => ({ path: dir }) } as never,
      linearWriter: { setState: async () => undefined } as never,
      actionsStore: {} as never,
      jobsDir: join(dir, 'jobs'),
      newId: (() => { let n = 0; return () => `id-${++n}`; })(),
      now: () => 1,
    });
    const sendSessionTurn = async () => {};
    const applier = createDecisionApplier({
      store, adapters: createDraftAdapters({ jobQueue: queue, store, engine, sendSessionTurn }), sendSessionTurn, inFlight: new Set(),
    });
    const calls: PinnedCall[] = [{ id: 'a', bash: 'git add -A' }, { id: 'b', bash: 'git push origin HEAD' }];
    const draft = (raisedBy: object) => ({ id: `d-${JSON.stringify(raisedBy)}`, action: 'code.fix-ci', summary: 's', calls, raisedBy, requestedAt: 1 });
    const open = (key: DraftKey) => decisions.save(decisions.take({ action: 'code.fix-ci', key, args: {}, refs: () => writeRefs(calls), hooks: writeDecisionHooks('code.fix-ci', calls, 's') })!);
    const jobId = engine.createJob({ source: 'manual', title: 't', description: 'd' }).id;
    queue.mutate(jobId, (j) => ({ ...j, state: 'executing' }));
    const actionId = engine.addStepManually(jobId, {
      type: 'action', action: 'code.fix-ci', title: 't', description: 'd', goal: 'g', workspace: { kind: 'none' },
    } as ProposedStep)!.id;
    const lostId = engine.addStepManually(jobId, {
      type: 'action', action: 'code.fix-ci', title: 'lost', description: 'd', goal: 'g', workspace: { kind: 'none' },
    } as ProposedStep)!.id;
    const orchId = engine.addStepManually(jobId, {
      type: 'orchestrated', controller: 'code.orchestrate-pr', title: 't', description: 'd', goal: 'g', workspace: { kind: 'none' },
    } as ProposedStep)!.id;
    queue.mutate(jobId, (j) => ({
      ...j, steps: j.steps.map((s) => s.id === actionId ? { ...s, state: 'gate_pending_approval', drafts: [draft({ kind: 'step' })] } as never
        : s.id === lostId ? { ...s, state: 'running', failure: { reason: 'session lost', at: 1, resumable: true }, drafts: [draft({ kind: 'step' })] } as never
          : s.id === orchId ? { ...s, state: 'waiting', dispatches: [{ id: 'x', action: 'code.review-diff', brief: 'b', status: 'cancelled' }], drafts: [draft({ kind: 'dispatch', dispatchId: 'x' })] } as never
            : s),
    }));
    const actionKey = draftKey(jobId, actionId, { kind: 'step' });
    const lostKey = draftKey(jobId, lostId, { kind: 'step' });
    const dispatchKey = draftKey(jobId, orchId, { kind: 'dispatch', dispatchId: 'x' });
    for (const key of [actionKey, lostKey, dispatchKey]) open(key);
    const lost = store.current(lostKey)!;
    const rejected = store.decide({ itemId: lost.items[0]!.id, verdict: 'reject', version: lost.version, note: 'not this one' });
    if (!rejected.ok) throw new Error(rejected.reason);

    // Each draft is still on its step and can still be approved, or brought back by Resume; the queued Reject waits for it
    await applier.sweep();
    expect([actionKey, lostKey, dispatchKey].map((k) => store.current(k)?.resolvedAt)).toEqual([undefined, undefined, undefined]);

    engine.onStepRetry(jobId, actionId);
    await applier.sweep();
    expect(store.current(actionKey)?.resolvedAt).toBeDefined();
  });
});
