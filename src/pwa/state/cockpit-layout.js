import { createStore } from './create-store.js';
import { register, push } from './preferences.js';
import { workspace } from './workspace.js';
import { servingId } from './backends.js';
import { daemonPrefs } from './daemon-prefs.js';

// Raw and unnormalised layouts. The serving one syncs through preferences.js in the shape older builds read; a peer's
// lives in that daemon's own preferences, so its workspace looks the same here as it does served from that daemon.
// PEERS_KEY is what this device kept before peers synced: shown until the daemon's value loads, and kept for a daemon
// that has none, so an arrangement made here isn't lost.
const MIRROR_KEY = 'outpost.cockpitLayout';
const PEERS_KEY = 'outpost.cockpitLayout.peers';

function load(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function save(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function loadPeers() {
  const peers = load(PEERS_KEY);
  return peers && typeof peers === 'object' && !Array.isArray(peers) ? peers : {};
}

const layouts = createStore({ serving: load(MIRROR_KEY), peers: loadPeers() });

// Another window's write would otherwise be overwritten by this window's next save.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === null || e.key === PEERS_KEY) layouts.set((s) => ({ ...s, peers: loadPeers() }));
    if (e.key === null || e.key === MIRROR_KEY) layouts.set((s) => ({ ...s, serving: load(MIRROR_KEY) }));
  });
}
const store = createStore(null);

const onServing = () => workspace.get().activeId === servingId();
const peerPrefs = () => daemonPrefs.forBackend(workspace.get().activeId);
const sync = () => {
  const { serving, peers } = layouts.get();
  if (onServing()) { store.set(serving); return; }
  const remote = peerPrefs()?.get();
  store.set((remote?.loaded ? remote.cockpitLayout : null) ?? peers[workspace.get().activeId] ?? null);
};
sync();
layouts.subscribe(sync);
workspace.subscribe(sync);
daemonPrefs.subscribe(sync);

function setServing(layout) {
  save(MIRROR_KEY, layout);
  layouts.set((s) => ({ ...s, serving: layout }));
}

function setActive(layout) {
  if (onServing()) {
    setServing(layout);
    void push('cockpitLayout', layout);
    return;
  }
  const id = workspace.get().activeId;
  const prefs = peerPrefs();
  const synced = Boolean(prefs?.get().loaded);
  // The daemon's copy wins once it holds one, so the local copy goes; until it has loaded, the edit stays here.
  if (synced) void prefs.set('cockpitLayout', layout);
  const peers = { ...layouts.get().peers, ...loadPeers() };
  if (synced || layout == null) delete peers[id];
  else peers[id] = layout;
  save(PEERS_KEY, Object.keys(peers).length ? peers : null);
  layouts.set((s) => ({ ...s, peers }));
}

register({ key: 'cockpitLayout', apply: (layout) => setServing(layout ?? null), current: () => layouts.get().serving ?? undefined });

export const cockpitLayout = {
  get: store.get,
  subscribe: store.subscribe,
  set: setActive,
  reset: () => setActive(null),
};
