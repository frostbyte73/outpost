import { createStore } from './create-store.js';
import { register, push } from './preferences.js';
import { workspace } from './workspace.js';
import { servingId } from './backends.js';

// Raw and unnormalised layouts; only the serving one syncs, in the shape older builds read, and peers' stay on this device.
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
const sync = () => {
  const { serving, peers } = layouts.get();
  store.set(onServing() ? serving : peers[workspace.get().activeId] ?? null);
};
sync();
layouts.subscribe(sync);
workspace.subscribe(sync);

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
  const peers = { ...layouts.get().peers, ...loadPeers() };
  if (layout == null) delete peers[workspace.get().activeId];
  else peers[workspace.get().activeId] = layout;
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
