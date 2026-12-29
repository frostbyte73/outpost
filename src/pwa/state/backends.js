import { createStore } from './create-store.js';

// The daemons this PWA talks to. The serving daemon (location.origin) is always
// first and can't be removed; a backend's id is its normalized origin.

const STORAGE_KEY = 'outpost:backends:v1';

export function normalizeOrigin(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
}

export function servingId() {
  return typeof location !== 'undefined' ? location.origin : 'http://localhost';
}

// An IP literal has no meaningful first label: 127.0.0.1 would become "127".
const IP_HOST = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i;

function defaultName(origin) {
  const { hostname } = new URL(origin);
  if (IP_HOST.test(hostname)) return hostname;
  return hostname.split('.')[0] || origin;
}

function cleanName(name, origin) {
  return typeof name === 'string' && name.trim() ? name.trim() : defaultName(origin);
}

function load() {
  let stored = [];
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (Array.isArray(v)) stored = v;
  } catch { /* fall back to the serving daemon alone */ }
  const sid = servingId();
  const seen = new Set([sid]);
  let servingName = defaultName(sid);
  const peers = [];
  for (const entry of stored) {
    const id = normalizeOrigin(entry?.origin);
    if (!id) continue;
    // The serving entry is persisted for its name; fold it back in rather than listing it as a peer.
    if (id === sid) { servingName = cleanName(entry.name, id); continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    peers.push({ id, origin: id, name: cleanName(entry.name, id), serving: false });
  }
  return { list: [{ id: sid, origin: sid, name: servingName, serving: true }, ...peers] };
}

const store = createStore(load());

const serialize = (list) => JSON.stringify(list.map(({ origin, name }) => ({ origin, name })));

store.subscribe(({ list }) => {
  try {
    localStorage.setItem(STORAGE_KEY, serialize(list));
  } catch { /* localStorage full or blocked */ }
});

// Every set rewrites the whole list, so a window holding a stale copy would erase another window's edit.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== null && e.key !== STORAGE_KEY) return;
    const next = load();
    if (serialize(next.list) !== serialize(store.get().list)) store.set(next);
  });
}

export function getBackend(id) {
  return store.get().list.find((b) => b.id === id) ?? null;
}

export const backends = {
  get: store.get,
  subscribe: store.subscribe,
  add({ name, origin }) {
    const id = normalizeOrigin(origin);
    if (!id) return { ok: false, error: 'invalid origin' };
    if (getBackend(id)) return { ok: false, error: 'already added' };
    store.set((s) => ({ list: [...s.list, { id, origin: id, name: cleanName(name, id), serving: false }] }));
    return { ok: true, id };
  },
  rename(id, name) {
    const next = typeof name === 'string' ? name.trim() : '';
    if (!next || !getBackend(id)) return;
    store.set((s) => ({ list: s.list.map((b) => (b.id === id ? { ...b, name: next } : b)) }));
  },
  remove(id) {
    if (id === servingId() || !getBackend(id)) return;
    store.set((s) => ({ list: s.list.filter((b) => b.id !== id) }));
  },
};
