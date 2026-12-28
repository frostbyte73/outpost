import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';

const OWN_FIELDS = ['pending', 'pendingDecides'];

// Id-keyed and written by session sockets that outlive a workspace switch, so shared by every backend.
const shared = createStore({
  rejectionDrafts: new Map(),
  rejectionReasons: new Map(),
  consumedTaskResults: new Set(),
  pendingAsks: new Map(),
});

function createBackendView() {
  const own = createStore({ pending: [], pendingDecides: [] });
  let lastOwn = null;
  let lastShared = null;
  let merged = null;
  const get = () => {
    const o = own.get();
    const sh = shared.get();
    if (o !== lastOwn || sh !== lastShared) {
      lastOwn = o;
      lastShared = sh;
      merged = { ...o, ...sh };
    }
    return merged;
  };
  const set = (updater) => {
    const cur = get();
    const next = typeof updater === 'function' ? updater(cur) : updater;
    if (next === cur) return;
    const split = (keep) => Object.fromEntries(Object.entries(next).filter(([k]) => keep(k)));
    const nextOwn = split((k) => OWN_FIELDS.includes(k));
    const nextShared = split((k) => !OWN_FIELDS.includes(k));
    const changed = (part) => Object.keys(part).some((k) => part[k] !== cur[k]);
    if (changed(nextOwn)) own.set({ ...own.get(), ...nextOwn });
    if (changed(nextShared)) shared.set({ ...shared.get(), ...nextShared });
  };
  const subscribe = (fn) => {
    const a = own.subscribe(() => fn(get()));
    const b = shared.subscribe(() => fn(get()));
    return () => { a(); b(); };
  };
  return { get, set, subscribe };
}

// In-progress Ask card state keyed by approvalId. reply=free-text draft; picks maps
// question-index → selected option-indices (single-select is a 1-element array,
// multi-select is 0+ toggled indices). Persisted across transcript re-renders so
// typing and selections survive the innerHTML rebuild that fires on every WS event.
//
// Kept OFF the reactive store on purpose: routing keystroke-driven draft updates
// through store.set would notify subscribers (session-view's paint), rebuild the
// textarea DOM mid-keystroke, and lose focus/caret/scroll. The ask-card handlers
// already update option-button classes and armed state in place, so no subscriber
// needs to react to draft changes.
const askDrafts = new Map();

function createApprovalsStore() {
  const store = createBackendView();
  return {
    get: store.get,
    set: store.set,
    subscribe: store.subscribe,

    setPending(list) {
      store.set((s) => ({ ...s, pending: list }));
    },
    addPending(a) {
      store.set((s) => {
        if (s.pending.some((x) => x.approvalId === a.approvalId)) return s;
        return { ...s, pending: [...s.pending, a] };
      });
    },
    removePending(id) {
      store.set((s) => ({ ...s, pending: s.pending.filter((x) => x.approvalId !== id) }));
    },
    setRejectionDraft(id, text) {
      store.set((s) => {
        const next = new Map(s.rejectionDrafts);
        next.set(id, text);
        return { ...s, rejectionDrafts: next };
      });
    },
    clearRejectionDraft(id) {
      store.set((s) => {
        const next = new Map(s.rejectionDrafts);
        next.delete(id);
        return { ...s, rejectionDrafts: next };
      });
    },
    recordRejection(toolUseId, reason) {
      store.set((s) => {
        const next = new Map(s.rejectionReasons);
        next.set(toolUseId, { reason });
        return { ...s, rejectionReasons: next };
      });
    },
    markTaskResultConsumed(toolUseId) {
      store.set((s) => {
        const next = new Set(s.consumedTaskResults);
        next.add(toolUseId);
        return { ...s, consumedTaskResults: next };
      });
    },
    registerPendingAsk(toolUseId, entry) {
      store.set((s) => {
        const next = new Map(s.pendingAsks);
        next.set(toolUseId, entry);
        return { ...s, pendingAsks: next };
      });
    },
    resolvePendingAsk(toolUseId) {
      store.set((s) => {
        const next = new Map(s.pendingAsks);
        const had = next.delete(toolUseId);
        return had ? { ...s, pendingAsks: next } : s;
      });
    },
    getAskDraft(id) {
      return askDrafts.get(id) || { reply: '', picks: {} };
    },
    setAskReplyDraft(id, text) {
      const cur = askDrafts.get(id) || { reply: '', picks: {} };
      askDrafts.set(id, { ...cur, reply: text });
    },
    toggleAskPick(id, qi, oi, multi) {
      const cur = askDrafts.get(id) || { reply: '', picks: {} };
      const picks = { ...cur.picks };
      const existing = picks[qi] || [];
      if (multi) {
        picks[qi] = existing.includes(oi) ? existing.filter((x) => x !== oi) : [...existing, oi];
      } else {
        picks[qi] = existing.length === 1 && existing[0] === oi ? [] : [oi];
      }
      askDrafts.set(id, { ...cur, picks });
    },
    clearAskDraft(id) {
      askDrafts.delete(id);
    },
    enqueueDecide(d) {
      store.set((s) => ({ ...s, pendingDecides: [...s.pendingDecides, d] }));
    },
    drainDecides() {
      const out = store.get().pendingDecides;
      store.set((s) => ({ ...s, pendingDecides: [] }));
      return out;
    },
  };
}

export const approvals = perBackend(createApprovalsStore);
