import { it, expect, vi } from 'vitest';

type Deferred = { resolve: (v: unknown) => void; body: { verdict: string } };
const calls: Deferred[] = [];
const decideItem = vi.fn((_job: string, _step: string, _item: string, body: { verdict: string }) =>
  new Promise((resolve) => { calls.push({ resolve, body }); }));

vi.mock('../../src/pwa/state/workspace.js', () => ({
  perBackend: (factory: (b: { id: string }) => unknown) => {
    let inst: unknown;
    return { forBackend: () => (inst ??= factory({ id: 'b' })) };
  },
}));
vi.mock('../../src/pwa/state/work.js', () => ({ work: { forBackend: () => null } }));
vi.mock('../../src/pwa/net/work.js', () => ({ createWorkApi: () => ({ decideItem }) }));

const item = (id: string, state = 'open') => ({ id, position: 1, version: 1, draftVersion: 1, state });
const snap = (asOf: number, items: ReturnType<typeof item>[]) =>
  ({ asOf, sequences: [{ id: 's', draftKind: 'author_draft', version: 1, items }] });
const flush = () => new Promise((r) => setTimeout(r, 0));

it('sends an undo only after its accept lands, and settles a same-version reopen on a snapshot after the commit', async () => {
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const { decisions } = await import('../../src/pwa/state/decisions.js');
  const store = decisions.forBackend('b');

  const accept = store.decide('j', 'st', item('a'), { verdict: 'accept', version: 1 });
  const undo = store.decide('j', 'st', item('a'), { verdict: 'undo', version: 1 });
  await flush();
  expect(calls.map((c) => c.body.verdict)).toEqual(['accept']);
  store.applySnapshot('j', snap(50, [item('a')]), true);
  expect(store.get().pending.get('a')?.verdict).toBe('undo');
  calls[0]!.resolve({ at: 100 });
  await accept;
  await flush();
  expect(calls.map((c) => c.body.verdict)).toEqual(['accept', 'undo']);
  calls[1]!.resolve({ at: 200 });
  await undo;

  const reaccept = store.decide('j', 'st', item('b'), { verdict: 'accept', version: 1 });
  await flush();
  calls[2]!.resolve({ at: 300 });
  await reaccept;
  store.applySnapshot('j', snap(250, [item('b', 'reopened')]), true);
  expect(store.get().pending.has('b')).toBe(true);
  store.applySnapshot('j', snap(301, [item('b', 'reopened')]), true);
  expect(store.get().pending.has('b')).toBe(false);
});
