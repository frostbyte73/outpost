import { describe, it, expect } from 'vitest';
import { rebasePlanRefs } from '../../src/decisions/plan-edits.js';

const s = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, ...extra });
const plan = ['a', 'b', 'c'].map((id) => s(id));
const item = (...refs: string[]) => [{ authorId: 'd', refs: refs.map((ref) => ({ ref, hash: 'h' })) }];
const rebased = (refs: string[], after: ReturnType<typeof s>[]) => {
  const r = rebasePlanRefs(item(...refs), plan, after);
  if (r.drops.length) return 'dropped';
  return r.rewrites[0]?.refs.map((x) => `${x.ref}${x.edited ? '*' : ''}`) ?? 'unchanged';
};

describe('rebasePlanRefs', () => {
  it.each([
    ['a reorder moves a step ref with its step', ['step:2'], [s('a'), s('c'), s('b')], ['step:3']],
    ['cancelling a step drops its decision', ['step:2'], [s('a'), s('b', { cancelled: true }), s('c')], 'dropped'],
    ['cancelling another step leaves the ref where it is', ['step:3'], [s('a'), s('b', { cancelled: true }), s('c')], 'unchanged'],
    ['an added step edits the gap it fills', ['step:after-1'], [s('a'), s('x'), s('b'), s('c')], ['step:after-1*']],
    ['an edit flags the step ref in place', ['step:1'], [s('a', { title: 'A2' }), s('b'), s('c')], ['step:1*']],
    ['the gap before the first step stays put when the first step does', ['step:after-0'], [s('a'), s('c'), s('b')], 'unchanged'],
    ['a gap follows its left neighbour and is edited when its right one changes', ['step:after-1'], [s('b'), s('a'), s('c')], ['step:after-2*']],
    ['a save that only fills in empty fields is no edit', ['step:1'], [s('a', { title: ' a ', inputs: {}, description: '' }), s('b'), s('c')], 'unchanged'],
    ["cancelling a gap's neighbour edits the gap", ['step:after-1'], [s('a'), s('b', { cancelled: true }), s('c')], ['step:after-1*']],
  ])('%s', (_name, refs, after, want) => {
    expect(rebased(refs, after)).toEqual(want);
  });
});
