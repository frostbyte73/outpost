import { describe, it, expect, vi } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { DecisionStore, type DraftKey, type SavedItem } from '../../src/decisions/store.js';
import { createDecisionApplier, STAGE_NUDGE, type ApplierDeps } from '../../src/decisions/apply.js';
import type { DraftAdapter, DraftAdapters } from '../../src/decisions/drafts.js';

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
});
