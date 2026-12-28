// Notifications WebSockets — one per registered backend, opened at boot and as
// backends are added, closed when one is removed, each reconnecting with its
// own backoff. Carries cross-session broadcasts (approvals, work updates,
// sessions_changed, etc.) that don't belong on any particular session's WS.
//
// The message handler is installed by app.js at boot via installNotifyHandlers
// so this module doesn't need to import from app.js (which would circle).
//
// State is published to each backend's state/conn.js instance so the UI's
// connection indicator and the disconnect banner see updates without polling.

import { conn } from './conn.js';
import { backends, getBackend } from './backends.js';
import { workspace } from './workspace.js';
import { wsUrl } from '../net/backend.js';

const BACKOFF_MS = 1500;
const FAIL_THRESHOLD = 3;

const sockets = new Map();
let started = false;
let _handleMessage = null;
let _onOpen = null;

export function installNotifyHandlers({ onMessage, onOpen }) {
  _handleMessage = onMessage;
  _onOpen = onOpen;
}

function publish(id) {
  const entry = sockets.get(id);
  if (!entry) return;
  const c = conn.forBackend(id);
  if (entry.ws && entry.ws.readyState === WebSocket.OPEN) c.setNotify('connected');
  else if (entry.retries >= FAIL_THRESHOLD) c.setNotify('failed');
  else c.setNotify('reconnecting');
}

function abandon(ws) {
  ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
  try { ws.close(); } catch { /* already dead */ }
}

function connect(id) {
  const entry = sockets.get(id);
  const backend = getBackend(id);
  if (!entry || !backend) return;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (entry.ws) abandon(entry.ws);
  publish(id);
  const socket = new WebSocket(wsUrl('/ws/notifications', backend));
  entry.ws = socket;
  socket.onmessage = (e) => {
    entry.lastMessageAt = Date.now();
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    _handleMessage?.(msg, id);
  };
  socket.onopen = () => {
    entry.retries = 0;
    entry.lastMessageAt = Date.now();
    conn.forBackend(id).setLastSeen(entry.lastMessageAt);
    publish(id);
    _onOpen?.(id);
  };
  socket.onclose = () => {
    if (sockets.get(id) !== entry || entry.ws !== socket) return;
    entry.ws = null;
    if (entry.lastMessageAt) conn.forBackend(id).setLastSeen(entry.lastMessageAt);
    entry.retries += 1;
    publish(id);
    entry.timer = setTimeout(() => connect(id), BACKOFF_MS * Math.min(entry.retries, 4));
  };
  socket.onerror = () => { /* close handler retries */ };
}

function sync(list) {
  const ids = new Set(list.map((b) => b.id));
  for (const [id, entry] of sockets) {
    if (ids.has(id)) continue;
    sockets.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.ws) abandon(entry.ws);
  }
  for (const id of ids) {
    if (sockets.has(id)) continue;
    sockets.set(id, { ws: null, retries: 0, timer: null, lastMessageAt: null });
    connect(id);
  }
}

export function openNotifyWs() {
  if (!started) {
    started = true;
    sync(backends.get().list);
    backends.subscribe(({ list }) => sync(list));
    return;
  }
  for (const [id, entry] of sockets) {
    const state = entry.ws?.readyState;
    if (state !== WebSocket.OPEN && state !== WebSocket.CONNECTING) connect(id);
  }
}

// Reset retries + reconnect immediately, bypassing backoff. Called by the
// user-facing "reconnect" button.
export function forceReconnectNotifyWs() {
  for (const [id, entry] of sockets) {
    entry.retries = 0;
    connect(id);
  }
}

// Send a frame on a backend's notify WS if it's open. Returns true on success.
// Used for approval decisions, which prefer this channel because it survives
// session-WS churn (a session subprocess exit shouldn't drop the decision).
export function sendOnNotifyWs(wire, id = workspace.get().activeId) {
  const ws = sockets.get(id)?.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(typeof wire === 'string' ? wire : JSON.stringify(wire));
  return true;
}

export function notifyWsReadyState(id = workspace.get().activeId) {
  return sockets.get(id)?.ws?.readyState ?? -1;
}
