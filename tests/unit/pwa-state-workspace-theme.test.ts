// @vitest-environment jsdom
import { it, expect, vi, beforeEach, afterEach } from 'vitest';

const registered: Record<string, { apply: (v: unknown) => void; current: () => unknown }> = {};
const pushed: Array<[string, unknown]> = [];
vi.mock('../../src/pwa/state/preferences.js', () => ({
  register: ({ key, apply, current }: any) => { registered[key] = { apply, current }; },
  push: (key: string, value: unknown) => { pushed.push([key, value]); return Promise.resolve(true); },
}));

const PEER = 'https://peer.example';
const theme = () => document.documentElement.getAttribute('data-theme');

async function onPeer(remote: Record<string, unknown>) {
  const patches: Array<[string, unknown]> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') patches.push([url, JSON.parse(String(init.body))]);
    return new Response(JSON.stringify(init?.method === 'PATCH' ? {} : remote), { status: 200 });
  }));
  vi.resetModules();
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const { workspaceTheme } = await import('../../src/pwa/state/workspace-theme.js');
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const { workspace } = await import('../../src/pwa/state/workspace.js');
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const { backends } = await import('../../src/pwa/state/backends.js');
  // @ts-expect-error PWA modules are plain JS; tests import them at runtime.
  const { daemonPrefs } = await import('../../src/pwa/state/daemon-prefs.js');
  backends.add({ origin: PEER });
  workspace.switchTo(PEER);
  await daemonPrefs.forBackend(PEER).load();
  return { workspaceTheme, workspace, patches };
}

beforeEach(() => {
  localStorage.clear();
  pushed.length = 0;
  document.documentElement.removeAttribute('data-theme');
  localStorage.setItem('cr:theme', 'almanac');
});
afterEach(() => { vi.unstubAllGlobals(); });

it('a pick on a peer goes to that daemon and never to the serving theme', async () => {
  const { workspaceTheme, patches } = await onPeer({ theme: 'plasma' });
  expect(theme()).toBe('plasma');
  workspaceTheme.set('ink');
  expect(theme()).toBe('ink');
  await vi.waitFor(() => expect(patches).toEqual([[`${PEER}/api/preferences`, { theme: 'ink' }]]));
  expect(pushed).toEqual([]);
  expect(localStorage.getItem('cr:theme')).toBe('almanac');
  expect(JSON.parse(localStorage.getItem('outpost.theme.peers')!)).toEqual({ [PEER]: 'ink' });
});

it('another window\'s pick for the same peer is shown, not written back over', async () => {
  await onPeer({ theme: 'plasma' });
  localStorage.setItem('outpost.theme.peers', JSON.stringify({ [PEER]: 'ink' }));
  window.dispatchEvent(new StorageEvent('storage', { key: 'outpost.theme.peers' }));
  expect(JSON.parse(localStorage.getItem('outpost.theme.peers')!)).toEqual({ [PEER]: 'ink' });
});

it('the serving daemon\'s theme arriving while a peer is active does not repaint the peer', async () => {
  const { workspace } = await onPeer({ theme: 'plasma' });
  registered.theme!.apply('nordic');
  expect(theme()).toBe('plasma');
  expect(localStorage.getItem('cr:theme')).toBe('nordic');
  workspace.switchTo(location.origin);
  expect(theme()).toBe('nordic');
});
