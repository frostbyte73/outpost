import { backends } from './backends.js';
import { updateStore } from './update.js';

// Which backends to tell to sync: all of them once two report different running commits. A backend
// that's level with or ahead of origin/main does nothing on sync, so nobody needs to know which is newest.
export function nudgeTargets(statuses) {
  const running = [...statuses].filter(([, s]) => s?.current);
  const distinct = new Set(running.map(([, s]) => s.current));
  return distinct.size > 1 ? running.map(([id]) => id) : [];
}

// When one outpost updates, the PWA tells the rest to follow, so nobody has to pull and kickstart by hand.
export function installFleetUpdate() {
  const subs = new Map();
  const sent = new Set();
  // A failed nudge (a sleeping peer) waits for that backend's next ensureFresh rather than retrying on every repaint.
  const failedAt = new Map();

  function evaluate() {
    const statuses = new Map();
    for (const id of subs.keys()) statuses.set(id, updateStore.forBackend(id)?.get().status ?? null);
    const targets = nudgeTargets(statuses);
    if (!targets.length) return;
    const commits = [...new Set(targets.map((id) => statuses.get(id).current))].sort().join(',');
    for (const id of targets) {
      const store = updateStore.forBackend(id);
      if (!store) continue;
      const key = `${id}|${commits}`;
      if (sent.has(key) || failedAt.get(id) === store.get().fresh) continue;
      sent.add(key);
      failedAt.delete(id);
      void store.sync().then((ok) => {
        if (ok) return;
        sent.delete(key);
        failedAt.set(id, store.get().fresh);
      });
    }
  }

  function bind({ list }) {
    for (const [id, unsub] of subs) {
      if (list.some((b) => b.id === id)) continue;
      unsub();
      subs.delete(id);
    }
    for (const b of list) {
      if (subs.has(b.id)) continue;
      const store = updateStore.forBackend(b.id);
      if (store) subs.set(b.id, store.subscribe(evaluate));
    }
  }

  bind(backends.get());
  const unsubBackends = backends.subscribe(bind);
  return () => {
    unsubBackends();
    for (const unsub of subs.values()) unsub();
    subs.clear();
  };
}
