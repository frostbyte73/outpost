import { createStore } from '../../state/create-store.js';
import { perBackend } from '../../state/workspace.js';

// Per backend: one workspace's rows aren't on another's board, so a shared map would be pruned bare on every switch.
function createExpansionStore() {
  const store = createStore(new Map());
  return {
    get: store.get,
    subscribe: store.subscribe,
    open(key, mode) { store.set((m) => new Map(m).set(key, mode)); },
    close(key) { store.set((m) => { if (!m.has(key)) return m; const n = new Map(m); n.delete(key); return n; }); },
    toggle(key, mode) { if (store.get().get(key) === mode) this.close(key); else this.open(key, mode); },
  };
}

export const expansion = perBackend(createExpansionStore);
