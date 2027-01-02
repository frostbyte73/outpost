import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';
import { createPreferencesApi } from '../net/preferences.js';
import { DEFAULT_EDITOR_COMMAND, VALID_THEMES } from './settings.js';

// Fallbacks mirror how src/storage/preferences-store.ts reads an absent key.
const bool = (v) => (typeof v === 'boolean' ? v : undefined);
const strings = (v) => Array.isArray(v) && v.every((r) => typeof r === 'string');
const plainObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : undefined);

function parseReviewIntake(v) {
  if (!plainObject(v) || !strings(v.repos)) return undefined;
  // `true` is the stored shape from before scoping existed
  const mode = v.reviewRequested === true ? 'all' : ['all', 'scoped'].includes(v.reviewRequested) ? v.reviewRequested : 'off';
  const scopes = strings(v.reviewRequestedScopes) ? v.reviewRequestedScopes : [];
  return { repos: v.repos, reviewRequested: mode, reviewRequestedScopes: scopes };
}
const KEYS = {
  shellCommands: { fallback: false, parse: bool },
  improverAutoApply: { fallback: false, parse: bool },
  launchConcurrency: { fallback: 5, parse: (v) => (Number.isInteger(v) && v >= 1 ? v : undefined) },
  editorCommand: { fallback: DEFAULT_EDITOR_COMMAND, parse: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined) },
  prReviewIntake: {
    fallback: { repos: [], reviewRequested: 'off', reviewRequestedScopes: [] },
    parse: parseReviewIntake,
  },
  prReviewers: { fallback: [], parse: (v) => (strings(v) ? v : undefined) },
  preapprovalDefaults: { fallback: {}, parse: plainObject },
  preapprovalPresets: { fallback: {}, parse: plainObject },
  planAutoApprove: { fallback: {}, parse: plainObject },
  // null is a stored value (a reset), not an absent one.
  cockpitLayout: { fallback: null, parse: (v) => (v === null ? null : plainObject(v)) },
  theme: { fallback: undefined, parse: (v) => (VALID_THEMES.includes(v) ? v : undefined) },
};

const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30000;
const REQUEST_TIMEOUT_MS = 10000;

// AbortController + setTimeout rather than AbortSignal.timeout, which needs Safari 16.
async function bounded(request) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`timed out after ${REQUEST_TIMEOUT_MS / 1000}s`)), REQUEST_TIMEOUT_MS);
  try {
    return await request({ signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function createDaemonPrefsStore(backend) {
  const api = createPreferencesApi(backend);
  const fallbacks = Object.fromEntries(Object.entries(KEYS).map(([k, d]) => [k, d.fallback]));
  const store = createStore({ loaded: false, err: null, ...fallbacks });
  const rev = Object.fromEntries(Object.keys(KEYS).map((k) => [k, 0]));
  // What the daemon last said it holds, so a failed save never rolls back to an unaccepted value.
  const confirmed = { ...fallbacks };
  // One PATCH per key at a time, so saves reach the daemon and settle in the order they were made.
  const queue = {};
  const inflight = Object.fromEntries(Object.keys(KEYS).map((k) => [k, 0]));
  const settled = Object.fromEntries(Object.keys(KEYS).map((k) => [k, 0]));
  let loading = null;
  let retryTimer = null;
  let retryDelay = RETRY_MIN_MS;
  let disposed = false;

  async function fetchOnce() {
    const before = { ...rev };
    const busyBefore = { ...inflight };
    const settledBefore = { ...settled };
    try {
      const remote = await bounded((init) => api.get(init));
      // Responses on separate connections arrive in any order, so a key with a save pending or
      // settled at any point during this GET, or changed over WS, keeps the newer value.
      const fresh = Object.entries(KEYS).filter(([k]) =>
        rev[k] === before[k] && !busyBefore[k] && !inflight[k] && settled[k] === settledBefore[k]);
      for (const [k, d] of fresh) confirmed[k] = d.parse(remote?.[k]) ?? d.fallback;
      store.set((s) => {
        const next = { ...s, loaded: true, err: null };
        for (const [k] of fresh) next[k] = confirmed[k];
        return next;
      });
      clearTimeout(retryTimer);
      retryTimer = null;
      retryDelay = RETRY_MIN_MS;
      return true;
    } catch (e) {
      store.set((s) => ({ ...s, err: e.message }));
      // Surfaces don't remount on a workspace switch, so nothing else would try again.
      if (!disposed && !store.get().loaded && !retryTimer) {
        retryTimer = setTimeout(() => { retryTimer = null; void load(); }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
      }
      return false;
    } finally {
      loading = null;
    }
  }

  function load() {
    if (disposed) return Promise.resolve(false);
    loading ??= fetchOnce();
    return loading;
  }

  return {
    get: store.get,
    subscribe: store.subscribe,

    load,
    ensureLoaded() {
      return store.get().loaded ? Promise.resolve(true) : load();
    },
    // Refused until loaded, so a fallback is never written over the daemon's real value.
    async set(key, value) {
      const v = KEYS[key]?.parse(value);
      if (!store.get().loaded || v === undefined) return false;
      const mine = ++rev[key];
      store.set((s) => ({ ...s, [key]: v }));
      inflight[key]++;
      const sent = (queue[key] ?? Promise.resolve()).then(() => {
        // A re-added backend gets a fresh queue, so an orphaned save could land after its newer one.
        if (disposed) throw new Error('backend removed');
        return bounded((init) => api.patch({ [key]: v }, init));
      });
      queue[key] = sent.catch(() => {});
      let ok = true;
      try {
        await sent;
        confirmed[key] = v;
      } catch {
        ok = false;
      }
      inflight[key]--;
      settled[key]++;
      if (!ok && rev[key] === mine) {
        store.set((s) => ({ ...s, [key]: confirmed[key] }));
        // After the counters settle, or the re-sync would skip this very key. A GET already in
        // flight predates this save, so the re-sync is a fresh one after it.
        void (loading ? loading.then(load) : load());
      }
      return ok;
    },
    applyRemote(key, value) {
      const v = KEYS[key]?.parse(value);
      if (v === undefined) return;
      confirmed[key] = v;
      rev[key]++;
      store.set((s) => ({ ...s, [key]: v }));
    },
    dispose() {
      disposed = true;
      clearTimeout(retryTimer);
    },
  };
}

export const daemonPrefs = perBackend(createDaemonPrefsStore);

// Part of a paint key for anything that renders pre-approval controls; `err` only shows while loading.
export function preapprovalPrefsKey() {
  const p = daemonPrefs.get();
  return p.loaded
    ? `1:${JSON.stringify(p.preapprovalDefaults)}:${JSON.stringify(p.preapprovalPresets)}`
    : `0:${p.err}`;
}
