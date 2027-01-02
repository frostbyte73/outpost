import { describe, it, expect } from 'vitest';
import { checkDecisions, type Checked, type Resolve } from '../../src/decisions/check.js';

const decision = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Title ${id}`, background: 'Context.', choice: 'A', reasoning: 'Because.', alternatives: [{ option: 'B', whyNot: 'Slower.' }], refs: ['file:a.md'], ...extra,
});

const resolver = (texts: Record<string, string>): Resolve => (ref) => (ref.startsWith('miss:') ? { miss: 'Selects nothing.' } : texts[ref]);
const resolve = resolver({ 'file:a.md': 'alpha', 'file:b.md': 'beta' });

describe('checkDecisions refusals', () => {
  it.each([
    ['a non-array', 'nope', 'decisions must be an array.'],
    ['over the limit', Array.from({ length: 41 }, (_, i) => decision(`d${i}`)), 'Over 40 decisions: split the draft or merge trivial ones.'],
    ['a bad id', [decision('Bad_Id')], 'Decision 1: id must be 1-40 of a-z, 0-9 and -.'],
    ['a duplicate id', [decision('a'), decision('a')], 'Two decisions are called `a`.'],
    ['both alternatives and noAlternative', [decision('a', { noAlternative: 'None.' })], 'Decision 1 (`a`): give alternatives, or noAlternative with one line on why there is none.'],
    ['neither', [decision('a', { alternatives: undefined })], 'Decision 1 (`a`): give alternatives, or noAlternative with one line on why there is none.'],
    ['five alternatives', [decision('a', { alternatives: Array(5).fill({ option: 'B', whyNot: 'No.' }) })], 'Decision 1 (`a`): give alternatives, or noAlternative with one line on why there is none.'],
    ['an unresolved ref', [decision('a', { refs: ['file:c.md'] })], 'Decision 1 (`a`): `file:c.md` doesn\'t resolve in this draft.'],
    ['a resolver miss', [decision('a', { refs: ['miss:x'] })], 'Decision 1 (`a`): Selects nothing.'],
    ['an unknown dependsOn', [decision('a', { dependsOn: ['zz'] })], 'Decision 1 depends on `zz`, which isn\'t in this draft.'],
    ['a missing background', [decision('a', { background: undefined })], 'Decision 1 (`a`): background must be a string of at most 600 characters.'],
    ['a pointer the card doesn\'t show', [decision('a', { choice: 'Run steps 1, 3 in parallel' })], 'Decision 1 (`a`): "steps 1, 3" in choice points at something the card doesn\'t show — say what it is.'],
    ['a cycle', [decision('a', { dependsOn: ['c'] }), decision('b', { dependsOn: ['a'] }), decision('c', { dependsOn: ['b'] })], 'Decisions 1 and 2 depend on each other.'],
  ])('refuses %s', (_, raw, error) => {
    expect(checkDecisions(raw, resolve)).toEqual({ error });
  });
});

describe('checkDecisions', () => {
  it('keeps a carried decision\'s stored hash only for a ref the submit left unchanged', () => {
    const first = checkDecisions([decision('a', { refs: ['file:a.md', 'file:b.md'] })], resolve) as Checked;
    const carried = { decisions: [{ decision: decision('a', { refs: ['file:a.md', 'file:b.md'] }), refs: first.items[0]!.refs }] };
    const edited = resolver({ 'file:a.md': 'alpha 2', 'file:b.md': 'beta 2' });
    const kept = checkDecisions([], edited, { ...carried, unchanged: (ref) => ref === 'file:b.md' }) as Checked;
    expect(kept.items[0]!.refs.map((r) => r.hash)).toEqual([checkHash('alpha 2'), first.items[0]!.refs[1]!.hash]);
    expect(kept.sent).toEqual([]);
    const fresh = checkDecisions([], edited, { ...carried, unchanged: () => false }) as Checked;
    expect(fresh.items[0]!.refs[1]!.hash).toBe(checkHash('beta 2'));
  });
});

const checkHash = (text: string) => (checkDecisions([decision('h', { refs: ['x'] })], () => text) as Checked).items[0]!.refs[0]!.hash;
