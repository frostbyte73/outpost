import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { DecisionStore, type DraftKey, type SavedItem } from '../../src/decisions/store.js';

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
