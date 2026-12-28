// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';

const PEER = 'https://peer.tail.ts.net';

async function load() {
  vi.resetModules();
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const b = await import('../../src/pwa/state/backends.js');
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const w = await import('../../src/pwa/state/workspace.js');
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const { createStore } = await import('../../src/pwa/state/create-store.js');
  return { ...b, ...w, createStore };
}

beforeEach(() => {
  localStorage.clear();
});

describe('backend registry', () => {
  it('keeps the serving daemon first, folds its stored entry back in, and dedupes peer spellings', async () => {
    localStorage.setItem('outpost:backends:v1', JSON.stringify([
      { origin: PEER, name: 'Peer' },
      { origin: location.origin, name: 'Mine' },
      { origin: 'HTTPS://PEER.tail.ts.net:443/', name: 'dup' },
    ]));
    const { backends } = await load();
    expect(backends.get().list.map((x: any) => [x.id, x.name, x.serving])).toEqual([
      [location.origin, 'Mine', true],
      [PEER, 'Peer', false],
    ]);
  });

  it('falls back to the serving daemon when the active backend is removed', async () => {
    const { backends, workspace, servingId } = await load();
    backends.add({ origin: PEER });
    workspace.switchTo(PEER);
    backends.remove(PEER);
    expect(workspace.get().activeId).toBe(servingId());
  });
});

describe('perBackend', () => {
  it('keeps instances apart and moves subscribers to the new active instance on switch', async () => {
    const { backends, workspace, perBackend, servingId, createStore } = await load();
    backends.add({ origin: PEER });
    const counter = perBackend(() => {
      const s = createStore({ n: 0 });
      return { get: s.get, subscribe: s.subscribe, inc: () => s.set((x: any) => ({ n: x.n + 1 })) };
    });
    counter.inc();
    const seen: number[] = [];
    const unsub = counter.subscribe((st: any) => seen.push(st.n));

    workspace.switchTo(PEER);
    expect(seen).toEqual([0]);
    expect(counter.get().n).toBe(0);
    expect(counter.forBackend(servingId()).get().n).toBe(1);

    counter.forBackend(servingId()).inc();
    expect(seen).toEqual([0]);
    counter.inc();
    expect(seen).toEqual([0, 1]);

    unsub();
    counter.inc();
    expect(seen).toEqual([0, 1]);
  });
});
