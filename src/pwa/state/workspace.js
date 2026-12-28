import { createStore } from './create-store.js';
import { backends, getBackend, servingId } from './backends.js';

// The active backend, and perBackend(): one store instance per backend behind
// the export a store already has, so its importers don't change.

const STORAGE_KEY = 'outpost:active-backend:v1';

function readStored() {
  try { return localStorage.getItem(STORAGE_KEY); } catch { return null; }
}

function valid(id) {
  return id && getBackend(id) ? id : servingId();
}

const store = createStore({ activeId: valid(readStored()) });

store.subscribe(({ activeId }) => {
  try { localStorage.setItem(STORAGE_KEY, activeId); } catch { /* localStorage full or blocked */ }
});

// Subscribed before any perBackend wrapper, so a removed active backend falls back before they rebind.
backends.subscribe(() => {
  const id = valid(store.get().activeId);
  if (id !== store.get().activeId) store.set({ activeId: id });
});

export const workspace = {
  get: store.get,
  subscribe: store.subscribe,
  switchTo(id) {
    if (getBackend(id) && id !== store.get().activeId) store.set({ activeId: id });
  },
};

export function activeBackend() {
  return getBackend(store.get().activeId);
}

// get/subscribe/mutators follow the active backend; forBackend, not for, because sessions.for(sid) exists.
export function perBackend(factory) {
  const instances = new Map();
  const forBackend = (id) => {
    let inst = instances.get(id);
    if (!inst) {
      const backend = getBackend(id);
      if (!backend) return null;
      inst = factory(backend);
      instances.set(id, inst);
    }
    return inst;
  };
  const active = () => forBackend(store.get().activeId);
  const subs = new Set();
  let boundId = store.get().activeId;
  store.subscribe(({ activeId }) => {
    if (activeId === boundId) return;
    boundId = activeId;
    const inst = active();
    for (const s of subs) {
      s.unsub();
      s.unsub = inst.subscribe(s.fn);
      s.fn(inst.get());
    }
  });
  backends.subscribe(({ list }) => {
    for (const [id, inst] of instances) {
      if (list.some((b) => b.id === id)) continue;
      inst.dispose?.();
      instances.delete(id);
    }
  });
  const wrapper = {
    get: () => active().get(),
    subscribe(fn) {
      const s = { fn, unsub: active().subscribe(fn) };
      subs.add(s);
      return () => { s.unsub(); subs.delete(s); };
    },
    forBackend,
  };
  for (const [key, value] of Object.entries(active())) {
    if (typeof value === 'function' && !(key in wrapper)) wrapper[key] = (...args) => active()[key](...args);
  }
  return wrapper;
}
