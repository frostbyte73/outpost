import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';

// Bumps a session's cockpit order the instant dc sends, before the daemon's next session-list read.
function createEngagementStore() {
  const store = createStore(new Map());
  return {
    get: store.get,
    subscribe: store.subscribe,
    markSession(id) { store.set((m) => new Map(m).set(id, Date.now())); },
  };
}

export const engagement = perBackend(createEngagementStore);
