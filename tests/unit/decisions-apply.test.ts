import { describe, it, expect, vi } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { DecisionStore, type DraftKey, type SavedItem } from '../../src/decisions/store.js';
import { createDecisionApplier, STAGE_NUDGE, type ApplierDeps } from '../../src/decisions/apply.js';
import { createDraftAdapters, type DraftAdapter, type DraftAdapters } from '../../src/decisions/drafts.js';
import { createDecisionIntake } from '../../src/decisions/intake.js';

const item = (authorId: string, position: number): SavedItem => ({
  authorId, position, title: `${authorId} title`, choice: 'X',
  alternatives: [{ option: 'other', whyNot: 'worse' }],
  reasoning: 'because', refs: [{ ref: 'draft#x', hash: 'h' }], dependsOn: [],
});

type Live = NonNullable<ReturnType<DraftAdapter['live']>>;

// A draft that stays live until approved, as a real one does once its approval path has run
function fakeAdapter(extra: Partial<Live> = {}, approveImpl: () => Promise<void> = async () => {}) {
  const approved = new Set<string>();
  const approve = vi.fn(async (seq: { id: string }) => { await approveImpl(); approved.add(seq.id); return { ok: true as const }; });
  const adapter: DraftAdapter = {
    live: (seq) => (approved.has(seq.id) ? undefined : { postedAt: 0, ...extra }),
    busy: () => undefined,
    approve,
    sendBack: async () => ({ ok: true }),
    decline: async () => ({ ok: true }),
  };
  return { adapter, approve };
}

const adapters = (a: DraftAdapter): DraftAdapters => ({ author_draft: a, gate: a, plan: a, write_draft: a });

const applierFor = (store: DecisionStore, adapter: DraftAdapter, extra: Partial<ApplierDeps> = {}) =>
  createDecisionApplier({ store, adapters: adapters(adapter), sendSessionTurn: async () => {}, inFlight: new Set(), ...extra });

const decide = (store: DecisionStore, key: DraftKey, authorId: string, verdict: 'accept' | 'reject' | 'undo', at: number) => {
  const seq = store.current(key)!;
  const r = store.decide({ itemId: seq.items.find((i) => i.authorId === authorId)!.id, verdict, version: seq.version, note: 'no' }, at);
  expect(r.ok).toBe(true);
};

describe('decision applier', () => {
  const key: DraftKey = { jobId: 'j1', stepId: 's1', draftKind: 'gate', draftRef: 'gate' };

  it('applies once, more than 5 s after the newest verdict, and an undo restarts the wait', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter, approve } = fakeAdapter();
    const applier = applierFor(store, adapter);
    store.save({ ...key, items: [item('a', 1), item('b', 2)] }, 0);
    decide(store, key, 'a', 'accept', 1000);
    decide(store, key, 'b', 'accept', 1000);

    await applier.sweep(5999);
    expect(approve).not.toHaveBeenCalled();

    decide(store, key, 'b', 'undo', 3000);
    expect(store.current(key)!.items[1]!.state).toBe('open');
    await applier.sweep(9000);
    expect(approve).not.toHaveBeenCalled();

    decide(store, key, 'b', 'accept', 9000);
    await applier.sweep(14000);
    expect(approve).not.toHaveBeenCalled();
    await applier.sweep(14001);
    await applier.sweep(20000);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(store.current(key)!.resolvedAt).toBeDefined();
  });

  it('does not apply a revision whose items all carried their accepts over until the user accepts at that version', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter, approve } = fakeAdapter();
    const applier = applierFor(store, adapter);
    store.save({ ...key, items: [item('a', 1)] }, 0);
    decide(store, key, 'a', 'accept', 1000);
    store.save({ ...key, items: [{ ...item('a', 1), state: 'accepted' }] }, 2000);

    await applier.sweep(20000);
    expect(approve).not.toHaveBeenCalled();
  });

  it('undoing an accept that followed a reject leaves the item rejected', () => {
    const store = new DecisionStore(openScratchDb());
    store.save({ ...key, items: [item('a', 1)] }, 0);
    decide(store, key, 'a', 'reject', 1000);
    decide(store, key, 'a', 'accept', 2000);
    decide(store, key, 'a', 'undo', 3000);
    expect(store.current(key)!.items[0]).toMatchObject({ state: 'rejected', stateReason: 'no' });
  });

  it('a reject taken back after its send failed leaves the earlier accept undoable', () => {
    const store = new DecisionStore(openScratchDb());
    store.save({ ...key, items: [item('a', 1)] }, 0);
    decide(store, key, 'a', 'accept', 1000);
    decide(store, key, 'a', 'reject', 2000);
    store.retract(store.current(key)!.items[0]!.id, 'send-back failed', 2001);
    expect(store.current(key)!.items[0]!.state).toBe('accepted');
    decide(store, key, 'a', 'undo', 3000);
    expect(store.current(key)!.items[0]!.state).toBe('open');
  });

  it('does not approve a sequence rejected while an earlier approval was awaited', async () => {
    const store = new DecisionStore(openScratchDb());
    let release!: () => void;
    const gateOpen = new Promise<void>((r) => { release = r; });
    const { adapter, approve } = fakeAdapter({}, () => gateOpen);
    const applier = applierFor(store, adapter);
    const other: DraftKey = { ...key, stepId: 's2' };
    store.save({ ...key, items: [item('a', 1)] }, 0);
    store.save({ ...other, items: [item('a', 1)] }, 0);
    decide(store, key, 'a', 'accept', 0);
    decide(store, other, 'a', 'accept', 0);

    const sweeping = applier.sweep(10000);
    decide(store, other, 'a', 'reject', 1);
    release();
    await sweeping;
    expect(approve).toHaveBeenCalledTimes(1);
    expect(store.current(other)!.resolvedAt).toBeUndefined();
  });

  it('does not approve again when a sweep died between approving and resolving', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter, approve } = fakeAdapter();
    const log = vi.fn();
    const resolve = store.resolve.bind(store);
    const crashing = vi.spyOn(store, 'resolve').mockImplementationOnce(() => { throw new Error('daemon killed'); });
    const applier = applierFor(store, adapter, { log });
    store.save({ ...key, items: [item('a', 1)] }, 0);
    decide(store, key, 'a', 'accept', 0);

    await applier.sweep(10000);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('daemon killed'));
    crashing.mockImplementation(resolve);

    await applier.sweep(11000);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(store.current(key)!.resolvedAt).toBeDefined();
  });

  it('nudges a stage once and never approves its draft', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter, approve } = fakeAdapter({ sessionId: 'sess', draftVersion: 1 });
    const sendSessionTurn = vi.fn(async () => {});
    const applier = applierFor(store, adapter, { sendSessionTurn });
    const stageKey: DraftKey = { jobId: 'j1', stepId: 's1', draftKind: 'author_draft', draftRef: 'author-draft' };
    store.save({ ...stageKey, draftVersion: 1, stage: true, items: [item('a', 1)] }, 0);
    decide(store, stageKey, 'a', 'accept', 0);

    await applier.sweep(10000);
    await applier.sweep(20000);
    expect(sendSessionTurn).toHaveBeenCalledTimes(1);
    expect(sendSessionTurn).toHaveBeenCalledWith('sess', STAGE_NUDGE);
    expect(approve).not.toHaveBeenCalled();
  });

  it('nudges a fully accepted stage the author resubmitted unchanged', async () => {
    const store = new DecisionStore(openScratchDb());
    const live = { sessionId: 'sess', draftVersion: 1 };
    const { adapter } = fakeAdapter(live);
    const sendSessionTurn = vi.fn(async () => {});
    const applier = applierFor(store, adapter, { sendSessionTurn });
    const stageKey: DraftKey = { jobId: 'j1', stepId: 's1', draftKind: 'author_draft', draftRef: 'author-draft' };
    store.save({ ...stageKey, draftVersion: 1, stage: true, items: [item('a', 1)] }, 0);
    decide(store, stageKey, 'a', 'accept', 0);
    store.save({ ...stageKey, draftVersion: 2, stage: true, items: [{ ...item('a', 1), bump: false }] }, 1000);
    live.draftVersion = 2;

    await applier.sweep(11000);
    expect(sendSessionTurn).toHaveBeenCalledWith('sess', STAGE_NUDGE);
    expect(store.current(stageKey)!.resolvedAt).toBeDefined();
  });

  it('sends queued verdicts one per idle author, in the order given', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter } = fakeAdapter();
    let busy = true;
    const sendBack = vi.fn(async () => { busy = true; return { ok: true as const }; });
    const ask = vi.fn(async () => { busy = true; return { ok: true as const }; });
    const applier = applierFor(store, { ...adapter, busy: () => (busy ? 'busy' : undefined), sendBack, ask });
    store.save({ ...key, items: [item('a', 1), item('b', 2)] }, 0);
    decide(store, key, 'a', 'reject', 1);
    const seq = store.current(key)!;
    expect(store.decide({ itemId: seq.items[1]!.id, verdict: 'ask', version: seq.version, note: 'why?' }, 2).ok).toBe(true);

    await applier.sweep(10);
    expect(sendBack).not.toHaveBeenCalled();
    busy = false;
    await applier.sweep(20);
    expect(sendBack).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'Decision 1 "a title" rejected: no');
    expect(ask).not.toHaveBeenCalled();
    busy = false;
    await applier.sweep(30);
    expect(ask).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.stringContaining('Question on decision 2 "b title"'));
    expect(store.verdicts(seq.id).filter((v) => v.verdict !== 'accept').every((v) => v.sentAt !== undefined)).toBe(true);
  });

  it('delivers a verdict queued behind a redraft with no decisions, then closes the old sequence', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter } = fakeAdapter({ postedAt: 100 });
    let busy = true;
    const sendBack = vi.fn(async () => ({ ok: true as const }));
    const applier = applierFor(store, { ...adapter, busy: () => (busy ? 'busy' : undefined), sendBack });
    store.save({ ...key, items: [item('a', 1), item('b', 2)] }, 0);
    decide(store, key, 'b', 'reject', 1);

    createDecisionIntake({ store }).settleStale(key);
    expect(store.current(key)!.resolvedAt).toBeUndefined();
    busy = false;
    await applier.sweep(200);
    expect(sendBack).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'Decision 2 "b title" rejected: no');
    expect(store.current(key)!.resolvedAt).toBeDefined();
  });

  it('takes back a queued verdict that cannot be sent, so the next one goes', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter } = fakeAdapter();
    const sendBack = vi.fn(async () => ({ ok: false as const, reason: 'no transcript' }));
    const ask = vi.fn(async () => ({ ok: true as const }));
    const log = vi.fn();
    const applier = applierFor(store, { ...adapter, sendBack, ask }, { log });
    store.save({ ...key, items: [item('a', 1), item('b', 2)] }, 0);
    decide(store, key, 'a', 'reject', 1);
    const seq = store.current(key)!;
    store.decide({ itemId: seq.items[1]!.id, verdict: 'ask', version: seq.version, note: 'why?' }, 2);

    await applier.sweep(10);
    expect(store.current(key)!.items[0]!.state).toBe('open');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no transcript'));
    await applier.sweep(20);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('drops a decline when the draft moved past the version it was given on', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter } = fakeAdapter();
    const decline = vi.fn(async () => ({ ok: true as const }));
    const applier = applierFor(store, { ...adapter, decline });
    const seq = store.save({ ...key, items: [item('a', 1)] }, 0);
    store.decline(seq.id, seq.version, 'not this', 1000);
    store.save({ ...key, items: [item('a', 1)] }, 2000);

    await applier.sweep(10_000);
    expect(decline).not.toHaveBeenCalled();
    expect(store.current(key)!.resolvedAt).toBeUndefined();
    expect(store.dueDeclines(20_000)).toEqual([]);
  });

  it('keeps the sequence open for a Retry that withdrew the declined draft', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter } = fakeAdapter();
    const decline = vi.fn(async () => ({ ok: true as const }));
    const applier = applierFor(store, { ...adapter, live: () => undefined, waiting: () => true, decline });
    const seq = store.save({ ...key, items: [item('a', 1)] }, 0);
    store.decline(seq.id, seq.version, 'not this', 1000);

    await applier.sweep(10_000);
    expect(decline).not.toHaveBeenCalled();
    expect(store.current(key)!.resolvedAt).toBeUndefined();
    expect(store.declined(seq.id)).toBe(false);
  });

  it('tells a controller of a decline whose gate a typed message cleared, and closes the sequence', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter } = fakeAdapter();
    const declineWithdrawn = vi.fn(async () => ({ ok: true as const }));
    const applier = applierFor(store, { ...adapter, live: () => undefined, waiting: () => true, declineWithdrawn });
    const seq = store.save({ ...key, items: [item('a', 1)] }, 0);
    store.decline(seq.id, seq.version, 'not this', 1000);

    await applier.sweep(10_000);
    expect(declineWithdrawn).toHaveBeenCalledWith(expect.anything(), 'not this');
    expect(store.current(key)!.resolvedAt).toBeDefined();
  });

  it('applies a decline past its undo window, unless the author is busy', async () => {
    const store = new DecisionStore(openScratchDb());
    const { adapter } = fakeAdapter();
    let busy = true;
    const decline = vi.fn(async () => ({ ok: true as const }));
    const applier = applierFor(store, { ...adapter, busy: () => (busy ? 'busy' : undefined), decline });
    const seq = store.save({ ...key, items: [item('a', 1)] }, 0);
    expect(store.decline(seq.id, seq.version, 'not this', 1000).ok).toBe(true);

    await applier.sweep(5000);
    await applier.sweep(7000);
    expect(decline).not.toHaveBeenCalled();
    busy = false;
    await applier.sweep(7000);
    expect(decline).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'not this');
    expect(store.current(key)!.resolvedAt).toBeDefined();
  });
});

describe('plan adapter target', () => {
  const key: DraftKey = { jobId: 'j1', draftKind: 'plan', draftRef: 'plan:0' };
  const engineFake = () => ({
    onPlanApproved: vi.fn(), onReconciliationApproved: vi.fn(), onPlanRejected: vi.fn(), onReconciliationDiscarded: vi.fn(),
    isSessionWorking: () => false,
  });

  // A wholesale replan leaves the amendment it replaced on the job
  it.each([
    { name: 'posted plan past a stale amendment', postedAt: 200, proposedAt: 100, target: { kind: 'initial', at: 200 }, acts: 'plan' },
    { name: 'the replaced amendment', postedAt: 200, proposedAt: 100, target: { kind: 'reconciliation', at: 100 }, acts: 'none' },
    { name: 'a live amendment', postedAt: 100, proposedAt: 200, target: { kind: 'reconciliation', at: 200 }, acts: 'reconciliation' },
  ] as const)('acts on $name', async ({ postedAt, proposedAt, target, acts }) => {
    const store = new DecisionStore(openScratchDb());
    const seq = store.save({ ...key, planTarget: target, items: [item('a', 1)] }, 300);
    let job: Record<string, unknown> = { id: 'j1', state: 'plan_pending_review', steps: [], plan: { postedAt, iterationsRejected: [] },
      pendingReconciliation: { proposed: [], drops: [], feedback: '', proposedAt } };
    const engine = engineFake();
    const jobQueue = { get: () => job, mutate: (_id: string, fn: (j: typeof job) => typeof job) => (job = fn(job)) };
    const plan = createDraftAdapters({ jobQueue: jobQueue as never, store, engine: engine as never, sendSessionTurn: async () => {} }).plan;

    expect(plan.live(seq) !== undefined).toBe(acts !== 'none');
    expect((await plan.approve(seq, { postedAt: 0 })).ok).toBe(acts !== 'none');
    // Approving the posted plan drops the stale amendment from the job, with no engine discard whose tick would race the approval's
    expect('pendingReconciliation' in job).toBe(acts !== 'plan');
    expect(engine.onPlanApproved).toHaveBeenCalledTimes(acts === 'plan' ? 1 : 0);
    expect(engine.onReconciliationApproved).toHaveBeenCalledTimes(acts === 'reconciliation' ? 1 : 0);
    expect(engine.onReconciliationDiscarded).not.toHaveBeenCalled();

    expect((await plan.sendBack(seq, { postedAt: 0 }, 'no')).ok).toBe(acts !== 'none');
    expect(engine.onPlanRejected).toHaveBeenCalledTimes(acts === 'plan' ? 1 : 0);
    expect(engine.onReconciliationDiscarded).toHaveBeenCalledTimes(acts === 'reconciliation' ? 1 : 0);
  });
});
