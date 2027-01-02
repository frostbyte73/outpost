// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const PEER = 'https://peer.tail.ts.net';

type Status = { current: string | null; phase?: string };
let statuses: Record<string, Status>;
let syncs: string[];
let gets: string[];
let failSync: Set<string>;

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  localStorage.clear();
  statuses = {};
  syncs = [];
  gets = [];
  failSync = new Set();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname === '/api/update/sync' && init?.method === 'POST') {
      syncs.push(u.origin);
      if (failSync.has(u.origin)) throw new TypeError('Failed to fetch');
      return reply({ phase: 'idle', ...statuses[u.origin] });
    }
    if (u.pathname === '/api/update') {
      gets.push(u.origin);
      return reply({ phase: 'idle', ...statuses[u.origin] });
    }
    return reply({});
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function load() {
  vi.resetModules();
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const { backends } = await import('../../src/pwa/state/backends.js');
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const { updateStore } = await import('../../src/pwa/state/update.js');
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const fleet = await import('../../src/pwa/state/fleet-update.js');
  backends.add({ origin: PEER });
  return { backends, updateStore, ...fleet };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('nudgeTargets', () => {
  it('nudges everyone on a commit only when commits disagree', async () => {
    const { nudgeTargets } = await load();
    expect(nudgeTargets(new Map([['a', { current: 'x' }], ['b', { current: 'x' }]]))).toEqual([]);
    expect(nudgeTargets(new Map([['a', { current: 'x' }], ['b', { current: 'y' }], ['c', { current: null }], ['d', null]]))).toEqual(['a', 'b']);
    expect(nudgeTargets(new Map([['a', { current: 'x' }]]))).toEqual([]);
  });
});

describe('installFleetUpdate', () => {
  it('nudges once per distinct set of commits', async () => {
    const { updateStore, installFleetUpdate } = await load();
    const me = location.origin;
    statuses[me] = { current: 'x' };
    statuses[PEER] = { current: 'y' };
    const stop = installFleetUpdate();
    await updateStore.forBackend(me).load();
    await updateStore.forBackend(PEER).load();
    await flush();
    expect(syncs.sort()).toEqual([me, PEER].sort());

    await updateStore.forBackend(PEER).load();
    await flush();
    expect(syncs).toHaveLength(2);

    statuses[PEER] = { current: 'z' };
    await updateStore.forBackend(PEER).load();
    await flush();
    expect(syncs).toHaveLength(4);
    stop();
  });

  it('retries a failed nudge only after ensureFresh', async () => {
    const { updateStore, installFleetUpdate } = await load();
    const me = location.origin;
    statuses[me] = { current: 'x' };
    statuses[PEER] = { current: 'y' };
    failSync.add(PEER);
    const stop = installFleetUpdate();
    await updateStore.forBackend(me).load();
    await updateStore.forBackend(PEER).load();
    await flush();
    const peerSyncs = () => syncs.filter((o) => o === PEER).length;
    expect(peerSyncs()).toBe(1);

    updateStore.forBackend(me).applyWsEvent({ phase: 'idle', current: 'x', checkedAt: 2 });
    await flush();
    expect(peerSyncs()).toBe(1);

    failSync.clear();
    await updateStore.forBackend(PEER).ensureFresh();
    await flush();
    expect(peerSyncs()).toBe(2);
    stop();
  });

  it('ensureFresh refetches /api/update even after a successful load', async () => {
    const { updateStore } = await load();
    statuses[PEER] = { current: 'y' };
    await updateStore.forBackend(PEER).ensureFresh();
    statuses[PEER] = { current: 'z' };
    await updateStore.forBackend(PEER).ensureFresh();
    expect(gets.filter((o) => o === PEER)).toHaveLength(2);
    expect(updateStore.forBackend(PEER).get().status.current).toBe('z');
  });
});
