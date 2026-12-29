import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';
import { isReadOnly } from '../vm/workspaces.js';

// Connection state for the two WebSocket channels, per backend:
//   session — one or more `/ws/sessions/<id>` sockets, managed by session-ws.js
//   notify  — the backend's `/ws/notifications` socket, managed by notify-ws.js
//
// Each channel publishes one of:
//   'idle'         — no attempt in flight (e.g., no session mounted yet)
//   'connected'    — socket open
//   'reconnecting' — closed and backing off, still under retry threshold
//   'failed'       — closed and past retry threshold; UI surfaces a banner
//
// lastSeenAt is when the notify socket was last open or heard from.
// conn.get()/subscribe() are the active backend's; conn.forBackend(id) reaches any other.

function createConnStore() {
  const store = createStore({ session: 'idle', notify: 'idle', lastSeenAt: null });
  return {
    get: store.get,
    subscribe: store.subscribe,
    setSession(next) {
      store.set((s) => (s.session === next ? s : { ...s, session: next }));
    },
    setNotify(next) {
      store.set((s) => (s.notify === next ? s : { ...s, notify: next }));
    },
    setLastSeen(ts) {
      store.set((s) => (s.lastSeenAt === ts ? s : { ...s, lastSeenAt: ts }));
    },
  };
}

export const conn = perBackend(createConnStore);

export function backendReadOnly(id) {
  return isReadOnly(conn.forBackend(id)?.get());
}
