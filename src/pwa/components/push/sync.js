// Keeps this device's one push subscription registered with every connected backend that signs
// with its key, from boot on — whether or not the Settings section is mounted.

import { createStore } from '../../state/create-store.js';
import { backends, getBackend, servingId } from '../../state/backends.js';
import { conn } from '../../state/conn.js';
import { usage } from '../../state/usage.js';
import { registerPush, unregisterPush, testPush } from '../../net/push.js';
import { shouldRegister, needsResubscribe } from '../../vm/push.js';

const KEY_STORAGE = 'outpost:push-key:v1';

const store = createStore({
  supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator
    && typeof window !== 'undefined' && 'PushManager' in window,
  subscribed: false,
  endpoint: null,
  subKey: null,
  busy: false,
  status: '',
  backends: [],
  registered: {},
  tests: {},
});

let current = null;
let started = false;
let failedResubscribeKey = null;
const watched = new Map();
const links = new Map();
const inflight = new Set();

export const pushSync = { get: store.get, subscribe: store.subscribe };

export function initPushSync() {
  if (started) return;
  started = true;
  watch(backends.get().list);
  backends.subscribe(({ list }) => watch(list));
  if (!store.get().supported) return;
  liveSubscription().then(() => reconcile()).catch(() => { /* hydration is informational */ });
}

function watch(list) {
  for (const [id, unsub] of watched) {
    if (list.some((b) => b.id === id)) continue;
    unsub();
    watched.delete(id);
    links.delete(id);
  }
  for (const b of list) {
    if (watched.has(b.id)) continue;
    const offs = [conn.forBackend(b.id)?.subscribe(refresh), usage.forBackend(b.id)?.subscribe(refresh)];
    watched.set(b.id, () => offs.forEach((off) => off?.()));
  }
  refresh();
}

// Each connect gets a new epoch, and the daemonInfo held when the socket dropped is ignored until a
// fresh one arrives: a daemon that restarted with a new key must not be compared against the old one.
function linkOf(id, notify, info) {
  const prev = links.get(id) ?? { notify: undefined, epoch: 0, staleInfo: null };
  const next = { ...prev, notify };
  if (prev.notify === 'connected' && notify !== 'connected') next.staleInfo = info;
  if (notify === 'connected' && prev.notify !== 'connected') next.epoch = prev.epoch + 1;
  links.set(id, next);
  return next;
}

function refresh() {
  const list = backends.get().list.map((b) => {
    const c = conn.forBackend(b.id)?.get() ?? {};
    const info = usage.forBackend(b.id)?.get().daemonInfo ?? null;
    const link = linkOf(b.id, c.notify, info);
    return {
      id: b.id,
      name: b.name,
      serving: b.serving,
      notify: c.notify,
      lastSeenAt: c.lastSeenAt,
      epoch: link.epoch,
      vapidKey: info && info !== link.staleInfo ? info.vapidPublicKey ?? null : null,
    };
  });
  // A restarted daemon may have pruned the endpoint, so a reconnect registers again (the POST is idempotent).
  const live = new Set(list.filter((b) => b.notify === 'connected').map((b) => b.id));
  const keep = (map) => Object.fromEntries(Object.entries(map).filter(([id]) => live.has(id)));
  store.set((s) => ({ ...s, backends: list, registered: keep(s.registered), tests: keep(s.tests) }));
  void reconcile();
}

async function reconcile() {
  const s = store.get();
  if (s.busy) return;
  const permission = typeof Notification !== 'undefined' ? Notification.permission : 'denied';
  if (needsResubscribe(s, permission) && failedResubscribeKey !== servingKey()) {
    await resubscribe();
    return;
  }
  for (const b of s.backends) {
    const reg = s.registered[b.id];
    if (reg?.state === 'ok' && reg.endpoint === s.endpoint && b.vapidKey && b.vapidKey !== s.subKey) {
      void deregister(b.id, s.endpoint);
    } else if (shouldRegister(b, s)) {
      void register(b.id);
    }
  }
}

function backendView(id) {
  return store.get().backends.find((b) => b.id === id) ?? null;
}

// A result is kept only while the backend is still on the same connection and the endpoint unchanged.
function stillCurrent(id, epoch, endpoint) {
  const b = backendView(id);
  return !!b && b.notify === 'connected' && b.epoch === epoch && store.get().endpoint === endpoint;
}

function register(id) {
  const { endpoint } = store.get();
  const epoch = backendView(id)?.epoch;
  setReg(id, { state: 'pending', endpoint });
  const task = (async () => {
    let r;
    try {
      const sub = await liveSubscription();
      if (!sub || sub.endpoint !== endpoint) return;
      r = await registerPush(getBackend(id), sub.toJSON());
    } catch (e) {
      r = { ok: false, error: e?.message ?? String(e) };
    }
    if (!stillCurrent(id, epoch, endpoint)) return;
    setReg(id, r.ok ? { state: 'ok', endpoint } : { state: 'error', endpoint, error: r.error });
  })();
  inflight.add(task);
  return task.finally(() => inflight.delete(task));
}

async function deregister(id, endpoint) {
  setReg(id, null);
  await unregisterPush(getBackend(id), endpoint);
}

function setReg(id, reg) {
  store.set((s) => {
    if (!s.backends.some((b) => b.id === id)) return s;
    const registered = { ...s.registered };
    if (reg) registered[id] = reg;
    else delete registered[id];
    return { ...s, registered };
  });
}

function setStatus(patch) {
  store.set((s) => ({ ...s, ...patch }));
}

function adopt(sub) {
  current = sub ?? null;
  setStatus({ subscribed: !!sub, endpoint: sub?.endpoint ?? null, subKey: sub ? keyOf(sub) : null, registered: {} });
}

// Another tab may have replaced or dropped the subscription since this one last looked.
async function liveSubscription() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if ((sub?.endpoint ?? null) !== (current?.endpoint ?? null)) {
    adopt(sub);
    void reconcile();
  }
  current = sub;
  return sub;
}

async function settleInflight() {
  await Promise.allSettled([...inflight]);
}

async function unregisterEverywhere(endpoint) {
  await Promise.allSettled(backends.get().list.map((b) => unregisterPush(b, endpoint)));
}

// A browser that hides the subscription's key falls back to the one recorded when this device subscribed.
function keyOf(sub) {
  const raw = sub.options?.applicationServerKey;
  if (raw) return bytesToBase64Url(raw);
  try { return localStorage.getItem(KEY_STORAGE); } catch { return null; }
}

function servingKey() {
  return usage.forBackend(servingId())?.get().daemonInfo?.vapidPublicKey ?? null;
}

async function subscribeWith(key) {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub && keyOf(sub) !== key) {
    await sub.unsubscribe();
    sub = null;
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) });
  }
  try { localStorage.setItem(KEY_STORAGE, key); } catch { /* localStorage full or blocked */ }
  adopt(sub);
}

async function adoptWhateverRemains() {
  try {
    adopt(await (await navigator.serviceWorker.ready).pushManager.getSubscription());
  } catch {
    adopt(null);
  }
}

async function resubscribe() {
  const key = servingKey();
  setStatus({ busy: true });
  try {
    await settleInflight();
    const old = await liveSubscription();
    if (old) await unregisterEverywhere(old.endpoint);
    await subscribeWith(key);
    failedResubscribeKey = null;
  } catch (e) {
    failedResubscribeKey = key;
    await adoptWhateverRemains();
    setStatus({ status: `Re-subscribe failed: ${e?.message ?? e}` });
  } finally {
    setStatus({ busy: false });
    void reconcile();
  }
}

export async function enablePush() {
  if (!store.get().supported) {
    setStatus({ status: 'Push not supported in this browser.' });
    return;
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    setStatus({ status: 'Permission not granted.' });
    return;
  }
  const key = servingKey();
  if (!key) {
    setStatus({ status: 'Daemon has no VAPID key yet — reload and try again.' });
    return;
  }
  setStatus({ busy: true });
  try {
    await subscribeWith(key);
    failedResubscribeKey = null;
    setStatus({ status: 'Subscribed.' });
  } catch (e) {
    console.warn('enablePush failed', e);
    setStatus({ status: `Subscribe failed: ${e?.message ?? e}` });
  } finally {
    setStatus({ busy: false });
    void reconcile();
  }
}

export async function disablePush() {
  setStatus({ busy: true });
  try {
    await settleInflight();
    const sub = await liveSubscription();
    if (sub) {
      await unregisterEverywhere(sub.endpoint);
      await sub.unsubscribe();
    }
    adopt(null);
    setStatus({ tests: {}, status: 'Unsubscribed.' });
  } catch (e) {
    console.warn('disablePush failed', e);
    await adoptWhateverRemains();
    setStatus({ status: `Unsubscribe failed: ${e?.message ?? e}` });
  } finally {
    setStatus({ busy: false });
    void reconcile();
  }
}

export async function testBackend(id) {
  const { endpoint } = store.get();
  const epoch = backendView(id)?.epoch;
  const setTest = (t) => store.set((s) => {
    const tests = { ...s.tests };
    if (t) tests[id] = t;
    else delete tests[id];
    return { ...s, tests };
  });
  setTest({ state: 'sending' });
  const r = await testPush(getBackend(id));
  if (!stillCurrent(id, epoch, endpoint) || !store.get().subscribed) setTest(null);
  else setTest(r.ok ? { state: 'sent' } : { state: 'error', error: r.error });
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToBase64Url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
