import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { DecisionStore, STEP_REMOVED, type DraftKey, type SavedItem } from '../../src/decisions/store.js';

const key: DraftKey = { jobId: 'j1', stepId: 's1', draftKind: 'gate', draftRef: 'spec' };

const item = (authorId: string, position: number, choice: string, extra: Partial<SavedItem> = {}): SavedItem => ({
  authorId, position, title: `${authorId} title`, choice,
  alternatives: [{ option: 'other', whyNot: 'worse' }],
  reasoning: 'because', refs: [{ ref: 'draft#x', hash: 'h' }], dependsOn: [], ...extra,
});

describe('DecisionStore.save', () => {
  it('revises the open sequence in place and starts a new one once it is resolved', () => {
    const db = openScratchDb();
    const store = new DecisionStore(db);

    const first = store.save({ ...key, items: [item('a', 1, 'X'), item('b', 2, 'Y')] }, 10);
    expect(first.version).toBe(1);
    const aId = first.items[0]!.id;
    const bId = first.items[1]!.id;

    store.save({ ...key, items: [item('a', 1, 'X', { state: 'accepted' }), item('b', 2, 'Z'), item('c', 3, 'W')] }, 20);
    const third = store.save({ ...key, items: [item('b', 2, 'Z')] }, 30);

    expect(third.id).toBe(first.id);
    expect(third.version).toBe(3);
    expect(third.versionEvents.map((e) => e.at)).toEqual([10, 20, 30]);
    const [a, b, c] = third.items;
    expect(a).toMatchObject({ id: aId, state: 'accepted', version: 2 });
    expect(b).toMatchObject({ id: bId, version: 3, choice: 'Z', wasChoice: 'Y', state: 'open' });
    expect(c).toMatchObject({ authorId: 'c', version: 1 });

    expect(store.current({ ...key, draftRef: 'other' })).toBeUndefined();

    db.write((tx) => tx.run('UPDATE decision_sequence SET resolved_at = 1'));
    const next = store.save({ ...key, items: [item('a', 1, 'X')] }, 40);
    expect(next.id).not.toBe(first.id);
    expect(next.version).toBe(1);
    expect(store.current(key)!.id).toBe(next.id);
  });
});

describe('queued verdicts and declines', () => {
  const setup = () => {
    const db = openScratchDb();
    const store = new DecisionStore(db);
    const seq = store.save({ ...key, items: [item('a', 1, 'X'), item('b', 2, 'Y')] }, 0);
    const ids = { a: seq.items[0]!.id, b: seq.items[1]!.id };
    const decide = (who: 'a' | 'b', verdict: 'accept' | 'reject' | 'ask' | 'undo', at: number) => {
      const r = store.decide({ itemId: ids[who], verdict, version: store.current(key)!.version, note: `${verdict} ${who}` }, at);
      if (!r.ok) throw new Error(r.reason);
      return r.verdict.id;
    };
    return { db, store, seq, ids, decide };
  };

  it('hands out queued verdicts oldest first and only while they can still be sent', () => {
    const { store, seq, ids, decide } = setup();
    const reject = decide('a', 'reject', 10);
    const ask = decide('b', 'ask', 20);
    expect(store.queuedSequenceIds()).toEqual([seq.id]);
    expect(store.nextQueued(seq.id)).toMatchObject({ id: reject, verdict: 'reject', itemId: ids.a });
    expect(store.sentRejectIds(seq.id).size).toBe(0);

    store.markSent(reject, 30);
    expect(store.sentRejectIds(seq.id)).toEqual(new Set(['a']));
    expect(store.nextQueued(seq.id)).toMatchObject({ id: ask, verdict: 'ask', note: 'ask b' });

    // Unchanged words keep the queued Ask; changed words take it back
    store.save({ ...key, items: [item('a', 1, 'X', { bump: false }), item('b', 2, 'Y', { bump: false })] }, 40);
    expect(store.nextQueued(seq.id)?.id).toBe(ask);
    store.save({ ...key, items: [item('a', 1, 'X', { bump: false }), item('b', 2, 'Y2')] }, 50);
    expect(store.nextQueued(seq.id)).toBeUndefined();
    expect(store.threadView(ids.b).map((m) => m.status)).toEqual(['withdrawn']);
  });

  it('a later accept or a retract kills a queued reject, and a backfilled reject never queues', () => {
    const { db, store, seq, ids, decide } = setup();
    decide('a', 'reject', 10);
    decide('a', 'accept', 20);
    expect(store.nextQueued(seq.id)).toBeUndefined();

    decide('b', 'reject', 30);
    store.retract(ids.b, 'send-back failed', 31);
    expect(store.nextQueued(seq.id)).toBeUndefined();
    expect(store.current(key)!.items[1]!.state).toBe('open');

    decide('b', 'reject', 40);
    db.write((tx) => tx.run("UPDATE decision_verdict SET sent_at = at WHERE verdict = 'reject'"));
    expect(store.nextQueued(seq.id)).toBeUndefined();
    expect(store.sentRejectIds(seq.id)).toEqual(new Set(['b']));
  });

  it('a queued reject whose overriding accept was undone still goes out', () => {
    const { store, seq, decide } = setup();
    const reject = decide('a', 'reject', 10);
    decide('a', 'accept', 20);
    expect(store.nextQueued(seq.id)).toBeUndefined();
    decide('a', 'undo', 21);
    expect(store.current(key)!.items[0]!.state).toBe('rejected');
    expect(store.nextQueued(seq.id)?.id).toBe(reject);
  });

  it('an ask after the last accept holds approval until the user accepts again, and a decline holds the queue', () => {
    const { store, seq, decide } = setup();
    decide('a', 'accept', 0);
    decide('b', 'accept', 0);
    decide('b', 'ask', 1000);
    expect(store.due(100_000)).toEqual([]);
    decide('b', 'undo', 1001);
    decide('b', 'accept', 2000);
    expect(store.due(100_000).map((s) => s.id)).toEqual([seq.id]);

    expect(store.decline(seq.id, seq.version, 'no', 3000).ok).toBe(true);
    expect(store.nextQueued(seq.id)).toBeUndefined();
    expect(store.queuedSequenceIds()).toEqual([]);
  });

  it('a fully accepted stage still comes due after an unchanged resubmit; a plain draft waits for its Approve', () => {
    for (const stage of [true, false]) {
      const store = new DecisionStore(openScratchDb());
      const k: DraftKey = { jobId: 'j1', stepId: 's1', draftKind: 'author_draft', draftRef: 'author-draft' };
      const items = [item('a', 1, 'X'), item('b', 2, 'Y')];
      const seq = store.save({ ...k, stage, items }, 0);
      for (const i of seq.items) expect(store.decide({ itemId: i.id, verdict: 'accept', version: 1 }, 1).ok).toBe(true);
      expect(store.save({ ...k, stage, items: items.map((i) => ({ ...i, bump: false })) }, 2).version).toBe(2);
      expect(store.due(100_000).map((s) => s.id)).toEqual(stage ? [seq.id] : []);
      if (!stage) continue;
      expect(store.decide({ itemId: seq.items[0]!.id, verdict: 'ask', version: 2, note: 'why?' }, 3).ok).toBe(true);
      expect(store.due(100_000)).toEqual([]);
    }
  });

  it('an ask does not stand in the way of undoing an accept', () => {
    const { store, ids, decide } = setup();
    decide('a', 'accept', 10);
    decide('a', 'ask', 11);
    decide('a', 'undo', 12);
    expect(store.current(key)!.items[0]!.state).toBe('open');
    expect(store.threadView(ids.a)).toMatchObject([{ role: 'you', text: 'ask a', status: 'queued' }]);
  });

  it('a decline holds the draft for 5 s, can be undone inside them, and then comes due', () => {
    const { store, seq, decide } = setup();
    decide('a', 'accept', 0);
    decide('b', 'accept', 0);
    const d = store.decline(seq.id, seq.version, 'wrong approach', 1000);
    expect(d.ok).toBe(true);
    expect(store.due(10_000)).toEqual([]);
    expect(() => decide('a', 'ask', 1001)).toThrow('Undo the Decline first');
    expect(store.decline(seq.id, seq.version, 'again', 1002)).toMatchObject({ ok: false, reason: 'already declined' });

    expect(store.undoDecline(seq.id, 5999).ok).toBe(true);
    expect(store.due(11_000).map((s) => s.id)).toEqual([seq.id]);

    expect(store.decline(seq.id, seq.version, 'really', 20_000).ok).toBe(true);
    expect(store.undoDecline(seq.id, 25_001)).toMatchObject({ ok: false, reason: 'too late to undo' });
    expect(store.dueDeclines(25_000)).toEqual([]);
    expect(store.dueDeclines(25_001)).toMatchObject([{ sequence: { id: seq.id }, reason: 'really' }]);
  });
});

describe('DecisionStore.rebase', () => {
  it("a user's cancel that drops the last undecided decision doesn't approve the plan", () => {
    const store = new DecisionStore(openScratchDb());
    const k: DraftKey = { jobId: 'j1', draftKind: 'plan', draftRef: 'plan:0' };
    const seq = store.save({ ...k, items: [item('a', 1, 'X'), item('b', 2, 'Y')] }, 0);
    expect(store.decide({ itemId: seq.items[0]!.id, verdict: 'accept', version: 1 }, 1).ok).toBe(true);

    store.rebase(seq.id, { rewrites: [], drops: ['b'] }, 2);

    expect(store.due(100_000)).toEqual([]);
    expect(store.current(k)!.items[1]).toMatchObject({ state: 'dropped', stateReason: STEP_REMOVED });

    // With nothing left to decide, no card shows it and the plan's own Approve does
    store.rebase(seq.id, { rewrites: [], drops: ['a'] }, 3);
    expect(store.current(k)!.resolvedAt).toBeUndefined();
    expect(store.openForJob('j1')).toEqual([]);
  });

  it('a queued reject still goes out after its step moves', () => {
    const store = new DecisionStore(openScratchDb());
    const k: DraftKey = { jobId: 'j1', draftKind: 'plan', draftRef: 'plan:0' };
    const seq = store.save({ ...k, items: [item('a', 1, 'X', { refs: [{ ref: 'step:2', hash: 'h' }] })] }, 0);
    expect(store.decide({ itemId: seq.items[0]!.id, verdict: 'reject', version: 1, note: 'no' }, 1).ok).toBe(true);

    store.rebase(seq.id, { rewrites: [{ authorId: 'a', refs: [{ ref: 'step:1', hash: 'h' }] }], drops: [] }, 2);

    expect(store.current(k)!.items[0]!.version).toBe(seq.items[0]!.version + 1);
    expect(store.nextQueued(seq.id)?.itemId).toBe(seq.items[0]!.id);
  });

  it('a Decline carries over a cancel: it still applies, and undoing it approves nothing', () => {
    const store = new DecisionStore(openScratchDb());
    const k: DraftKey = { jobId: 'j1', draftKind: 'plan', draftRef: 'plan:0' };
    const seq = store.save({ ...k, items: [item('a', 1, 'X'), item('b', 2, 'Y')] }, 0);
    expect(store.decide({ itemId: seq.items[0]!.id, verdict: 'accept', version: 1 }, 1).ok).toBe(true);
    expect(store.decline(seq.id, 1, 'no', 2).ok).toBe(true);

    store.rebase(seq.id, { rewrites: [], drops: ['b'] }, 3);

    expect(store.dueDeclines(10_000)).toMatchObject([{ version: 2 }]);
    expect(store.undoDecline(seq.id, 4).ok).toBe(true);
    expect(store.due(100_000)).toEqual([]);

    // A standing Decline keeps a sequence with nothing left to decide in view, with its Undo
    expect(store.decline(seq.id, 2, 'no', 5).ok).toBe(true);
    store.rebase(seq.id, { rewrites: [], drops: ['a'] }, 6);
    expect(store.openForJob('j1').map((s) => s.id)).toEqual([seq.id]);
  });

  it('a Decline a resubmit already made stale stays stale through a cancel', () => {
    const store = new DecisionStore(openScratchDb());
    const k: DraftKey = { jobId: 'j1', draftKind: 'plan', draftRef: 'plan:0' };
    const items = [item('a', 1, 'X'), item('b', 2, 'Y')];
    const seq = store.save({ ...k, items }, 0);
    expect(store.decline(seq.id, 1, 'no', 1).ok).toBe(true);
    store.save({ ...k, items: [item('a', 1, 'X', { state: 'accepted' }), items[1]!] }, 2);

    store.rebase(seq.id, { rewrites: [], drops: ['b'] }, 3);

    expect(store.current(k)!.version).toBe(3);
    expect(store.dueDeclines(10_000)).toMatchObject([{ version: 1 }]);
  });
});
