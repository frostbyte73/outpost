import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';
import { apiFetch } from '../net/backend.js';

export function updateAvailable(status) {
  return !!status && status.behind > 0 && !status.blocked && status.phase !== 'restart-pending';
}

function createUpdateStore(backend) {
  const store = createStore({ status: null, busy: false, error: null, fresh: 0 });
  let loading = null;
  let inFlight = 0;

  // A status reload keeps an action's error: a socket reopening shouldn't hide why Update now failed.
  async function call(path, init, { keepError = false } = {}) {
    store.set((s) => ({ ...s, busy: true, error: keepError ? s.error : null }));
    try {
      const res = await apiFetch(path, init, backend);
      if (!res.ok) throw new Error(await res.text() || `update api ${res.status}`);
      const status = await res.json();
      store.set((s) => ({ ...s, status, busy: false }));
      return true;
    } catch (e) {
      store.set((s) => ({ ...s, busy: false, error: e.message }));
      return false;
    }
  }

  async function load() {
    inFlight++;
    try {
      await call('/api/update', undefined, { keepError: true });
    } finally {
      inFlight--;
    }
  }

  // Headers repaint constantly; later changes arrive over WS, so one fetch per page load does.
  function ensureLoaded() {
    loading ??= load();
    return loading;
  }

  return {
    get: store.get,
    subscribe: store.subscribe,

    load,
    ensureLoaded,
    // Socket open and workspace switch refetch (a restarted peer is on a new commit, a sleeping one may answer now); header repaints don't.
    ensureFresh() {
      if (!inFlight) {
        loading = null;
        store.set((s) => ({ ...s, fresh: s.fresh + 1 }));
      }
      return ensureLoaded();
    },
    check() { return call('/api/update/check', { method: 'POST' }); },
    apply() { return call('/api/update/apply', { method: 'POST' }); },
    sync() { return call('/api/update/sync', { method: 'POST' }); },
    setAuto(enabled) {
      return call('/api/update/auto', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
    },

    applyWsEvent(status) {
      if (status) store.set((s) => ({ ...s, status }));
    },
  };
}

export const updateStore = perBackend(createUpdateStore);
