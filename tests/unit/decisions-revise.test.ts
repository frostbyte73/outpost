import { describe, it, expect } from 'vitest';
import type { CheckedDecision } from '../../src/decisions/check.js';
import type { ItemState } from '../../src/decisions/store.js';
import { contentKey, reviseItems, type OldItem } from '../../src/decisions/revise.js';

const d = (authorId: string, position: number, o: { dependsOn?: string[]; hash?: string; choice?: string } = {}): CheckedDecision => ({
  authorId, position, title: `${authorId} title`, choice: o.choice ?? 'X', noAlternative: 'none', reasoning: 'because',
  refs: [{ ref: `draft#${authorId}`, hash: o.hash ?? 'h' }], dependsOn: o.dependsOn ?? [],
});

const o = (item: CheckedDecision, state: ItemState): OldItem =>
  ({ authorId: item.authorId, state, reason: null, choice: item.choice, wasChoice: null, content: contentKey(item) });

const none = { changed: new Set<string>(), reworded: new Set<string>() };
const byId = (r: ReturnType<typeof reviseItems>) => Object.fromEntries(r.items.map((i) => [i.authorId, i]));

describe('reviseItems', () => {
  it('reopens only the items that depend on a rejected one, through other items too', () => {
    const next = [d('a', 1), d('b', 2, { dependsOn: ['a'] }), d('c', 3, { dependsOn: ['b'] }), d('x', 4)];
    const old = [o(next[0]!, 'rejected'), o(next[1]!, 'accepted'), o(next[2]!, 'accepted'), o(next[3]!, 'accepted')];
    const r = byId(reviseItems(old, next, none, new Set(['a'])));
    const why = 'Reopened: it depends on decision 1, which you rejected.';
    expect(r.b).toMatchObject({ state: 'reopened', reason: why });
    expect(r.c).toMatchObject({ state: 'reopened', reason: why });
    expect(r.x).toMatchObject({ state: 'accepted', bump: false });
  });

  it('marks a named change updated and reopens what depends on it', () => {
    const before = d('a', 1, { choice: 'X' });
    const next = [d('a', 1, { choice: 'Y' }), d('b', 2, { dependsOn: ['a'] })];
    const old = [o(before, 'accepted'), o(next[1]!, 'accepted')];
    const r = byId(reviseItems(old, next, { changed: new Set(['a']), reworded: new Set() }, new Set()));
    expect(r.a).toMatchObject({ state: 'updated', wasChoice: 'X', bump: true });
    expect(r.b).toMatchObject({ state: 'reopened', reason: 'Reopened: it depends on decision 1, which changed.' });
  });

  it('reopens an accepted item whose ref hash changed without being named', () => {
    const r = byId(reviseItems([o(d('a', 1), 'accepted')], [d('a', 1, { hash: 'h2' })], none, new Set()));
    expect(r.a).toMatchObject({ state: 'reopened', reason: 'Changed without notice', bump: true });
  });

  it('drops items the resubmit leaves out, once', () => {
    const r = reviseItems([o(d('a', 1), 'accepted'), o(d('b', 2), 'open'), o(d('z', 3), 'dropped')], [d('a', 1)], none, new Set());
    expect(r.dropped).toEqual(['b']);
  });
});
