import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';
import { apiFetch } from '../net/backend.js';

export function updateAvailable(status) {
  return !!status && status.behind > 0 && !status.blocked && status.phase !== 'restart-pending';
}

function createUpdateStore(backend) {
  const store = createStore({ status: null, busy: false, error: null });
  let loading = null;
  let loadFailed = false;
  let inFlight = 0;

  async function call(path, init) {
    store.set((s) => ({ ...s, busy: true, error: null }));
    try {
      const res = await apiFetch(path, init, backend);
      if (!res.ok) throw new Error(await res.text() || `update api ${res.status}`);
      const status = await res.json();
      loadFailed = false;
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
      if (!(await call('/api/update'))) loadFailed = true;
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
    // Socket open and workspace switch retry a failed load (a sleeping peer); header repaints don't.
    ensureFresh() {
      if (loadFailed && !inFlight) loading = null;
      return ensureLoaded();
    },
    check() { return call('/api/update/check', { method: 'POST' }); },
    apply() { return call('/api/update/apply', { method: 'POST' }); },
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
