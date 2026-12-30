import { createStore } from '../../state/create-store.js';
import { perBackend } from '../../state/workspace.js';
import { expansion } from './expansion.js';

// A new session exists on the daemon only once its view connects, so the cockpit must hold its row until then.
// Per backend: a session launched on one daemon must not appear on another's cockpit.
function createLaunchesStore() {
  const store = createStore(new Set());
  return {
    get: store.get,
    subscribe: store.subscribe,
    add(id) { store.set((s) => new Set(s).add(id)); },
    drop(id) { store.set((s) => { if (!s.has(id)) return s; const n = new Set(s); n.delete(id); return n; }); },
  };
}

export const launches = perBackend(createLaunchesStore);

export function openNewSessionInCockpit(id) {
  launches.add(id);
  expansion.open(`session:${id}`, 'caret');
}
