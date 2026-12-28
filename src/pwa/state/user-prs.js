import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';
import { apiFetch } from '../net/backend.js';

function createUserPrsStore(backend) {
  const store = createStore({
    prs: [],
    lastSyncAt: null,
    lastError: null,
    loading: false,
    refreshing: false,
  });

  async function fetchJson(path, init) {
    const res = await apiFetch(path, init, backend);
    if (!res.ok) throw new Error(`user-prs api ${res.status}`);
    return res.json();
  }

  return {
    get: store.get,
    subscribe: store.subscribe,

    async load() {
      store.set((s) => ({ ...s, loading: true }));
      try {
        const data = await fetchJson('/api/user-prs');
        store.set((s) => ({
          ...s,
          prs: Array.isArray(data?.prs) ? data.prs : [],
          lastSyncAt: data?.lastSyncAt ?? null,
          lastError: data?.lastError ?? null,
          loading: false,
        }));
      } catch (e) {
        store.set((s) => ({ ...s, loading: false, lastError: e.message }));
      }
    },

    async refresh() {
      store.set((s) => ({ ...s, refreshing: true }));
      try {
        const data = await fetchJson('/api/user-prs/refresh', { method: 'POST' });
        store.set((s) => ({
          ...s,
          prs: Array.isArray(data?.prs) ? data.prs : s.prs,
          lastSyncAt: data?.lastSyncAt ?? s.lastSyncAt,
          lastError: data?.lastError ?? null,
          refreshing: false,
        }));
      } catch (e) {
        store.set((s) => ({ ...s, refreshing: false, lastError: e.message }));
      }
    },

    applyWsEvent(snapshot) {
      if (!snapshot) return;
      store.set((s) => ({
        ...s,
        prs: Array.isArray(snapshot.prs) ? snapshot.prs : s.prs,
        lastSyncAt: snapshot.lastSyncAt ?? s.lastSyncAt,
        lastError: snapshot.lastError ?? null,
      }));
    },
  };
}

export const userPrs = perBackend(createUserPrsStore);
