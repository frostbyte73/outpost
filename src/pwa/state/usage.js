import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';
import { apiFetch } from '../net/backend.js';

function createUsageStore(backend) {
  const store = createStore({
    daemonInfo: null,
    slashCommands: [],
    accountUsage: null,
    contextWindow: 200_000,
    projectContextWindow: null,
    meterBreakdownOpen: false,
  });

  return {
    get: store.get,
    set: store.set,
    subscribe: store.subscribe,

    async loadInfo() {
      try {
        const r = await apiFetch('/api/info', undefined, backend);
        if (!r.ok) return false;
        const info = await r.json();
        store.set((s) => ({
          ...s,
          daemonInfo: info,
          slashCommands: Array.isArray(info.slashCommands) ? info.slashCommands : s.slashCommands,
        }));
        return true;
      } catch { return false; } // offline-ok
    },
    setDaemonInfo(info) {
      store.set((s) => ({ ...s, daemonInfo: info }));
    },
    setAccountUsage(u) {
      store.set((s) => ({ ...s, accountUsage: u }));
    },
    setContextWindow(n) {
      store.set((s) => (s.contextWindow === n ? s : { ...s, contextWindow: n }));
    },
    setProjectContextWindow(n) {
      store.set((s) => (s.projectContextWindow === n ? s : { ...s, projectContextWindow: n }));
    },
    setMeterBreakdownOpen(v) {
      store.set((s) => ({ ...s, meterBreakdownOpen: !!v }));
    },
  };
}

export const usage = perBackend(createUsageStore);
