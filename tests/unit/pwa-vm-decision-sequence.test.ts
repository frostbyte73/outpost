import { describe, it, expect } from 'vitest';
// @ts-expect-error PWA modules are plain JS; tests import them at runtime.
import { nextAfterAccept, sequenceView } from '../../src/pwa/vm/decision-sequence.js';

type Item = { id: string; position: number; version: number; draftVersion: number; state: string; undoUntil?: number; undoTo?: string; queued?: string };

const item = (id: string, position: number, state = 'open', extra: Partial<Item> = {}): Item =>
  ({ id, position, version: 1, draftVersion: 1, state, ...extra });
const seq = (items: Item[], extra: object = {}) =>
  ({ id: 's', draftKind: 'author_draft', version: 1, stage: false, busy: false, selfApproving: false, items, ...extra });

describe('decision order', () => {
  it('moves to the next open decision after an accept, skipping rejected ones and wrapping', () => {
    const s = seq([item('a', 1), item('b', 2), item('c', 3, 'rejected'), item('d', 4)]);
    expect(nextAfterAccept(s, 'b', { now: 0 })?.id).toBe('d');
    const pending = new Map([['b', { verdict: 'accept', version: 1, at: 0 }]]);
    expect(nextAfterAccept(s, 'd', { pending, now: 0 })?.id).toBe('a');
  });

  it('falls back to a decision waiting on its author, then to nothing once all are accepted', () => {
    const waiting = sequenceView(seq([item('a', 1, 'accepted'), item('b', 2, 'rejected')]), { now: 0 });
    expect(waiting.item.id).toBe('b');
    expect(waiting.waitingOnAuthor).toBe(true);
    const done = sequenceView(seq([item('a', 1, 'accepted'), item('b', 2, 'reworded')]), { now: 0 });
    expect(done.item).toBeNull();
    expect(done.complete).toBe(true);
  });
});

describe('pending verdicts', () => {
  it('ignores a pending accept given on a version the item has moved past', () => {
    const s = seq([item('a', 1, 'reopened', { version: 2 }), item('b', 2)]);
    const pending = new Map([['a', { verdict: 'accept', version: 1, at: 0 }]]);
    expect(sequenceView(s, { pending, now: 0 }).item.id).toBe('a');
  });

  it('a pending undo restores the state the accept found the item in', () => {
    const s = seq([item('a', 1, 'accepted', { undoTo: 'reopened' }), item('b', 2, 'accepted')]);
    const pending = new Map([['a', { verdict: 'undo', version: 1, at: 0 }]]);
    const v = sequenceView(s, { pending, now: 0 });
    expect(v.item).toMatchObject({ id: 'a', state: 'reopened' });
    expect(v.complete).toBe(false);
  });
});
