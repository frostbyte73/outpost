import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';
import { apiFetch } from '../net/backend.js';
import { BUILTIN_MODELS } from '../utils/model-choices.js';

// Seeded with the built-in aliases so a picker renders before (or without) the daemon's answer.
function createClaudeModelsStore(backend) {
  const store = createStore({ models: BUILTIN_MODELS, loaded: false, loading: false, error: null });
  let inflight = null;

  function fetchList(refresh) {
    store.set((s) => ({ ...s, loading: true }));
    inflight = (async () => {
      try {
        const r = await apiFetch(`/api/runtimes/claude/models${refresh ? '?refresh=1' : ''}`, undefined, backend);
        if (!r.ok) throw new Error((await r.text()) || `HTTP ${r.status}`);
        const { models } = await r.json();
        if (!Array.isArray(models) || !models.length) throw new Error('daemon returned no models');
        store.set((s) => ({ ...s, models, loaded: true, loading: false, error: null }));
      } catch (e) {
        store.set((s) => ({ ...s, loading: false, error: e.message }));
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  return {
    get: store.get,
    subscribe: store.subscribe,
    load() {
      if (store.get().loaded) return Promise.resolve();
      return inflight ?? fetchList(false);
    },
    refresh() { return inflight ?? fetchList(true); },
  };
}

export const claudeModels = perBackend(createClaudeModelsStore);
