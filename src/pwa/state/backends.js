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

function defaultName(origin) {
  return new URL(origin).hostname.split('.')[0] || origin;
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

store.subscribe(({ list }) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list.map(({ origin, name }) => ({ origin, name }))));
  } catch { /* localStorage full or blocked */ }
});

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
