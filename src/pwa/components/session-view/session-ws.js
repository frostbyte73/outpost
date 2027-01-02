// Per-session WebSocket manager. Sole owner of `/ws/sessions/<id>` sockets.
// Each open session-view holds a reference here — the manager de-dupes by
// session id, so mounting the same session in two panes doesn't open two
// WebSockets. Mobile enters via session-view too, so a session has at most one
// live WS regardless of layout.
//
// The connection stays open across mount/unmount cycles until refCount hits 0,
// then arms a grace timer (see CLOSE_GRACE_MS) so quick tab-switches reuse the
// socket instead of thrashing.
//
// Messages route through app.js's handleWsMessage, passing the session id as
// the second argument so mutations land in the correct slice. Connection state
// is published to state/conn.js so the UI's indicator and disconnect banner
// stay in sync without polling.

import { sessions, reconcileTurnState, sessionBackendId } from '../../state/sessions.js';
import { conn, backendReadOnly } from '../../state/conn.js';
import { catchUpFromDisk, openSession, refreshSessions } from '../../app-bridge.js';
import { wsUrl } from '../../net/backend.js';
import { activeBackend, workspace } from '../../state/workspace.js';

const BACKOFF_MS = 750;
const MAX_BACKOFF_MULT = 6;
const FAIL_THRESHOLD = 3;

// Grace period between the last view unmounting and the WS actually closing.
// Tab switches unmount the outgoing view before mounting the incoming one, so
// a naive close-on-zero-refcount policy would kill the socket every time the
// user hops tabs — and the background session, meanwhile, wouldn't receive
// live updates while off-screen. The grace lets those quick unmount/remount
// pairs reuse the same connection AND keeps the WS alive while the session
// is genuinely just "not visible right now". Set to 60s: long enough to
// cover any reasonable UI transition, short enough that a session the user
// truly stopped attending drops after a minute.
const CLOSE_GRACE_MS = 60_000;

// Map<sessionId, ConnInfo>. ConnInfo:
//   ws:         WebSocket
//   refCount:   number  (view mounts referencing this session)
//   retries:    number  (backoff counter)
//   timer:      number|null (setTimeout handle for next retry)
//   closingIntent: boolean  (true → don't reconnect on close)
//   pendingMode: string|null (approval mode picked while the socket wasn't OPEN,
//                             flushed on the next `onopen` so the change isn't dropped)
const conns = new Map();

// Message handler installed by app.js at boot. Session-ws routes non-protocol
// frames through it, tagged with the session id.
let _handleWsMessage = null;
export function _installWsHandler(fn) { _handleWsMessage = fn; }

// Recompute the aggregate session-WS conn state from every live connection.
// 'failed' beats 'reconnecting' beats 'connected' beats 'idle'.
function republishConn() {
  let worst = 'idle';
  const activeId = workspace.get().activeId;
  for (const info of conns.values()) {
    if (info.backend?.id !== activeId) continue;
    if (info.ws && info.ws.readyState === WebSocket.OPEN) {
      if (worst === 'idle') worst = 'connected';
      continue;
    }
    if (info.retries >= FAIL_THRESHOLD) { worst = 'failed'; break; }
    if (worst !== 'failed') worst = 'reconnecting';
  }
  conn.setSession(worst);
}

function sessionWsUrl(id, sinceSeq, spawn, epoch, backend) {
  const params = new URLSearchParams();
  params.set('since', String(sinceSeq | 0));
  if (epoch) params.set('epoch', epoch);
  // Spawn hints are only meaningful on the FIRST attach — the daemon ignores
  // them if the session already exists. We include them on every connect so
  // that a reconnect racing with a fresh spawn still lands correctly.
  if (spawn?.cwd)         params.set('cwd', spawn.cwd);
  if (spawn?.spawnMode)   params.set('spawn', spawn.spawnMode);
  if (spawn?.baseBranch)  params.set('base', spawn.baseBranch);
  if (spawn?.model)       params.set('model', spawn.model);
  if (spawn?.runtime)     params.set('runtime', spawn.runtime);
  if (spawn?.approvalMode) params.set('mode', spawn.approvalMode);
  const q = params.toString();
  return wsUrl(`/ws/sessions/${id}${q ? `?${q}` : ''}`, backend);
}

// Detach a socket being replaced. iOS can deliver a severed socket's onclose long after
// we've moved on, and that late close would null out (and re-retry over) its successor.
function abandon(ws) {
  ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
  try { ws.close(); } catch { /* already dead */ }
}

function connect(id) {
  const info = conns.get(id);
  if (!info) return;
  if (info.timer) { clearTimeout(info.timer); info.timer = null; }
  if (info.ws) abandon(info.ws);
  const slice = sessions.getSlice(id);
  const since = slice?.lastSeenSeq ?? 0;
  const ws = new WebSocket(sessionWsUrl(id, since, info.spawn, info.epoch, info.backend));
  info.ws = ws;
  let replayBuffer;
  let refreshingEpoch;
  const refreshHistory = (epoch) => {
    if (epoch === info.epoch || epoch === refreshingEpoch) return;
    refreshingEpoch = epoch;
    sessions.for(id).setLastSeenSeq(0);
    const pending = [];
    replayBuffer = pending;
    const current = () => info.ws === ws && replayBuffer === pending;
    const refresh = async () => {
      const snapshot = await catchUpFromDisk(id, current, epoch, info.backend);
      if (!current()) return;
      if (!snapshot) {
        setTimeout(() => { if (current()) void refresh(); }, BACKOFF_MS);
        return;
      }
      info.epoch = epoch;
      refreshingEpoch = undefined;
      replayBuffer = undefined;
      const itemKey = (item) => item?.type === 'assistant_message' && item.messageId
        ? `${item.type}:${item.messageId}|${item.text}` : `${item?.type}:${item?.id}`;
      const items = new Set(snapshot.items.map(itemKey));
      for (const message of pending) {
        const msg = JSON.parse(message.data);
        if (msg._seq <= snapshot.cursor && (msg.type === 'item.completed' || msg.type === 'item.started')
          && items.has(itemKey(msg.item)) && msg.item?.type !== 'tool_call') continue;
        receive(message);
      }
      sessions.for(id).setLastSeenSeq(Math.max(sessions.getSlice(id)?.lastSeenSeq ?? 0, snapshot.cursor));
    };
    void refresh();
  };
  function receive(e) {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'session_runtime_changed') {
      refreshHistory(msg.version);
      refreshSessions();
      return;
    }
    if (msg.type === 'session_state' && msg.epoch) refreshHistory(msg.epoch);
    if (replayBuffer && typeof msg._seq === 'number') {
      replayBuffer.push(e);
      return;
    }
    // Track per-slice lastSeenSeq so a reconnect asks for `since` correctly.
    // handleWsMessage does the actual per-slice mutation on non-protocol frames.
    if (typeof msg._seq === 'number') {
      const sl = sessions.getSlice(id);
      if (!sl || msg._seq > sl.lastSeenSeq) sessions.for(id).setLastSeenSeq(msg._seq);
    }
    if (msg.type === 'session_state') {
      // A respawned process starts a fresh event log; a stale high-water mark would skip its events.
      const sl = sessions.getSlice(id);
      if (sl && typeof msg.latestSeq === 'number' && msg.latestSeq < sl.lastSeenSeq) sessions.for(id).setLastSeenSeq(msg.latestSeq);
      if (msg.live && sl?.runState === 'inactive') sessions.setRunState(id, 'foreground');
      // spawnCwd lets first tool tile render project-relative paths before /api/sessions refreshes.
      if (typeof msg.spawnCwd === 'string' && msg.spawnCwd.length > 0
          && id === sessions.get().currentSessionId) {
        sessions.set((s) => ({ ...s, currentSessionSpawnCwd: msg.spawnCwd }));
      }
      // The daemon's turn state is authoritative — a reconnect that lands past the
      // replay window would otherwise inherit whatever the strip believed before the
      // socket dropped. See reconcileTurnState.
      reconcileTurnState(id, msg);
      if (typeof msg.runtime === 'string') {
        sessions.for(id).setModelInfo({ agentRuntime: msg.runtime, modelChoice: typeof msg.model === 'string' ? msg.model : null });
      }
      return;
    }
    if (msg.type === 'replay_gap') {
      sessions.for(id).incrReplayGap();
      catchUpFromDisk(id, undefined, undefined, info.backend);
      const sl2 = sessions.getSlice(id);
      const nextSeq = Math.max(sl2?.lastSeenSeq ?? 0, (msg.earliest ?? 1) - 1);
      sessions.for(id).setLastSeenSeq(nextSeq);
      return;
    }
    if (msg.type === 'daemon_error' && msg.fatal) {
      // The daemon refused the attach itself, so the close that follows is a verdict on this
      // URL, not a dropped socket — reconnecting re-sends the identical query and is refused
      // identically. Retrying anyway loops forever at the base backoff (the upgrade completes
      // before attach() runs, so `onopen` fires and zeroes `retries` on every pass), appending
      // an error line each time. Falls through to the dispatcher so the user still sees it once.
      info.closingIntent = true;
    }
    if (msg.type === 'daemon_session_renamed') {
      // /clear spawned a new internal session_id; if this WS's session was the
      // mobile-current one, snap the shell onto the new id so the user stays
      // on the live subprocess. Desktop tabs are per-id so they won't follow
      // this rename yet — that's a separate concern.
      if (id === sessions.get().currentSessionId && typeof msg.newId === 'string') {
        openSession({ id: msg.newId });
        refreshSessions();
      }
      return;
    }
    _handleWsMessage?.(msg, id);
  }
  ws.onmessage = receive;
  ws.onopen = () => {
    info.retries = 0;
    republishConn();
    sessions.for(id).markSessionWsHasConnected();
    // Flush a mode change queued while the socket was connecting/reconnecting
    // (sendApprovalModeSet couldn't send it then). The daemon echoes it back as
    // `approval_mode`, reconciling the optimistic UI update.
    if (info.pendingMode) {
      const mode = info.pendingMode;
      info.pendingMode = null;
      try { ws.send(JSON.stringify({ type: 'approval_mode_set', mode })); } catch { /* onclose retries */ }
    }
    // Flush frames queued while the socket was down — reconnectAndQueue stashes them
    // when the user sends (or runs a `!` command) in an interrupted/exited session.
    // Ordering preserved; the daemon replays them to the resumed subprocess.
    if (info.queued?.length) {
      const pending = info.queued;
      info.queued = [];
      for (const frame of pending) {
        try { ws.send(JSON.stringify(frame)); }
        catch { (info.queued ||= []).push(frame); /* onclose retries */ }
      }
    }
    // Re-run disk catch-up on every open so gaps from suspend/reconnect fill in.
    catchUpFromDisk(id, () => info.ws === ws && !replayBuffer, undefined, info.backend);
  };
  ws.onclose = () => {
    if (conns.get(id) !== info) return;
    info.ws = null;
    if (info.closingIntent) {
      conns.delete(id);
      republishConn();
      return;
    }
    info.retries += 1;
    republishConn();
    const delay = BACKOFF_MS * Math.min(info.retries, MAX_BACKOFF_MULT);
    info.timer = setTimeout(() => { if (conns.get(id) === info) connect(id); }, delay);
  };
  ws.onerror = () => { /* close handler retries */ };
}

// Ensure a WS is open for `id`. Increments the view refcount and cancels any
// pending grace-period close so quick unmount/remount cycles reuse the socket.
export function openSessionWs(id, spawn) {
  if (!id) return;
  let info = conns.get(id);
  if (info) {
    info.refCount += 1;
    // Later views may know spawn hints the first view didn't; keep whichever
    // one has them so reconnects during first-attach can still carry the info.
    if (spawn && !info.spawn) info.spawn = spawn;
    if (info.graceTimer) { clearTimeout(info.graceTimer); info.graceTimer = null; }
    return;
  }
  info = { ws: null, refCount: 1, retries: 0, timer: null, graceTimer: null, closingIntent: false, spawn: spawn || null, pendingMode: null, backend: activeBackend() };
  conns.set(id, info);
  connect(id);
}

// Conns stay on the backend they were opened on across a switch and close through the usual grace path.
workspace.subscribe(republishConn);

// Decrement the view refcount. When it hits zero, arm a grace timer instead of
// closing immediately — see CLOSE_GRACE_MS. If a view reopens within the grace
// window, openSessionWs cancels the timer and the socket keeps its state.
export function closeSessionWs(id) {
  if (!id) return;
  const info = conns.get(id);
  if (!info) return;
  info.refCount = Math.max(0, info.refCount - 1);
  if (info.refCount > 0) return;
  // Clear any prior grace timer so we always arm from "now".
  if (info.graceTimer) clearTimeout(info.graceTimer);
  info.graceTimer = setTimeout(() => {
    // Refcount could have gone back up between then and now — recheck.
    if (info.refCount > 0) { info.graceTimer = null; return; }
    info.closingIntent = true;
    if (info.timer) { clearTimeout(info.timer); info.timer = null; }
    if (info.ws && info.ws.readyState === WebSocket.OPEN) info.ws.close();
    else {
      if (info.ws) abandon(info.ws);
      conns.delete(id);
    }
  }, CLOSE_GRACE_MS);
}

// A message sent to a read-only backend would run whenever it wakes, long after the user moved on.
export function sessionReadOnly(id) {
  return backendReadOnly(sessionBackendId(id) ?? workspace.get().activeId);
}

// Send a user_message on the session's WS. Returns true if the send fired,
// false if the socket isn't open (caller can toast + keep composer text so the
// user can retry). Does NOT append to the transcript — that's the caller's job
// (session-view appends first for immediate feedback, then sends).
// `clientId` comes back on a daemon_error if the daemon refuses the message (restoreRefused).
export function sendUserMessage(id, text, attachments = [], clientId) {
  if (sessionReadOnly(id)) return false;
  const info = conns.get(id);
  if (!info?.ws || info.ws.readyState !== WebSocket.OPEN) return false;
  info.ws.send(JSON.stringify(userMessageFrame(text, attachments, clientId)));
  return true;
}

function userMessageFrame(text, attachments, clientId) {
  return {
    type: 'user_message',
    content: text,
    ...(attachments.length ? { attachments } : {}),
    ...(clientId ? { clientId } : {}),
  };
}

// Run a `!` command server-side in the session's cwd. The daemon answers with a
// `shell_result` frame carrying the same execId, which fills in the tile the
// caller already appended. Returns false if the socket isn't open.
export function sendShellExec(id, execId, command) {
  if (sessionReadOnly(id)) return false;
  const info = conns.get(id);
  if (!info?.ws || info.ws.readyState !== WebSocket.OPEN) return false;
  info.ws.send(JSON.stringify({ type: 'shell_exec', execId, command }));
  return true;
}

const WAKE_THROTTLE_MS = 30_000;
const lastWake = new Map();

// Typing in the composer wakes the session so its process is up by the time the message is sent.
export function sendWake(id) {
  const info = conns.get(id);
  if (!info?.ws || info.ws.readyState !== WebSocket.OPEN) return;
  const now = Date.now();
  if (now - (lastWake.get(id) ?? 0) < WAKE_THROTTLE_MS) return;
  lastWake.set(id, now);
  info.ws.send(JSON.stringify({ type: 'wake' }));
}

// Send a frame, queueing it behind a reconnect if the socket is down; true if it sent immediately.
function reconnectAndQueue(id, frame) {
  if (!id) return false;
  let info = conns.get(id);
  if (!info) {
    // Torn down (fatal attach or grace close) under a still-mounted view: re-open with a fresh ref.
    openSessionWs(id);
    info = conns.get(id);
    if (!info) return false;
  } else if (info.ws && info.ws.readyState === WebSocket.OPEN) {
    info.ws.send(JSON.stringify(frame));
    return true;
  } else {
    // A retry is backing off (or the socket is mid-close). Cancel closing
    // intent and kick a fresh connect now instead of waiting out the backoff.
    info.closingIntent = false;
    info.retries = 0;
    if (info.timer) { clearTimeout(info.timer); info.timer = null; }
    if (!info.ws || info.ws.readyState === WebSocket.CLOSED) connect(id);
  }
  (info.queued ||= []).push(frame);
  republishConn();
  return false;
}

export function reconnectAndSend(id, text, attachments = [], clientId) {
  return reconnectAndQueue(id, userMessageFrame(text, attachments, clientId));
}

export function reconnectAndRunShell(id, execId, command) {
  return reconnectAndQueue(id, { type: 'shell_exec', execId, command });
}

// Change the session's approval mode server-side. Daemon broadcasts the new
// mode back via `approval_mode`, which the WS handler routes into the slice.
// If the socket isn't OPEN yet (initial connect, reconnect backoff) the change
// is queued on the ConnInfo and flushed by `onopen` rather than silently
// dropped — callers update the UI optimistically, so a dropped send would
// leave the daemon out of sync with what the user sees. Returns false only
// when there's no connection entry at all (nothing to queue against).
export function sendApprovalModeSet(id, mode) {
  const info = conns.get(id);
  if (!info) return false;
  if (info.ws && info.ws.readyState === WebSocket.OPEN) {
    info.ws.send(JSON.stringify({ type: 'approval_mode_set', mode }));
    info.pendingMode = null;
    return true;
  }
  info.pendingMode = mode;
  return true;
}

// Switch a running Claude session's model (null = the CLI's default). The daemon answers with a
// `session_model` broadcast on success or a `daemon_error` to this socket alone; no optimistic
// update, since a refused switch would otherwise leave the picker showing a model nobody runs.
export function sendModelSet(id, model) {
  const info = conns.get(id);
  if (!info?.ws || info.ws.readyState !== WebSocket.OPEN) return false;
  info.ws.send(JSON.stringify({ type: 'model_set', model }));
  return true;
}

// SIGINT the claude subprocess for `id`. Daemon acks via daemon_proc_exit; the
// caller sets expectedInterrupt on the slice first so that handler silently
// resumes instead of surfacing an error tile.
export function sendInterrupt(id) {
  const info = conns.get(id);
  if (!info?.ws || info.ws.readyState !== WebSocket.OPEN) return false;
  info.ws.send(JSON.stringify({ type: 'interrupt' }));
  return true;
}

// Send an arbitrary frame on the session's WS. Used by sendApprovalDecide's
// fallback path and by the __outpostSendWs test hook. Accepts a pre-serialized
// string or a plain object (in which case JSON.stringify runs here).
export function sendOnSessionWs(id, msg) {
  if (sessionReadOnly(id)) return false;
  const info = conns.get(id);
  if (!info?.ws || info.ws.readyState !== WebSocket.OPEN) return false;
  info.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  return true;
}

// Force-reconnect every session WS. Called by the user-facing "reconnect"
// button and on every return to the foreground. Zeroes retry counters so backoff
// restarts from base. A live socket is closed and its close handler schedules the
// retry; anything else — closed with a retry pending, or severed by iOS without
// an onclose — reconnects now.
export function forceReconnectAll() {
  for (const [id, info] of conns) {
    if (info.closingIntent) continue;
    info.retries = 0;
    if (info.timer) { clearTimeout(info.timer); info.timer = null; }
    if (info.ws && info.ws.readyState === WebSocket.OPEN) info.ws.close();
    else connect(id);
  }
  republishConn();
}

// True once a view has opened the session's connection, open yet or not; reconnectAndSend can queue on it.
export function hasSessionWs(id) {
  return conns.has(id);
}

// Diagnostic used by the test hook __outpostSessionWsReadyState: returns the
// readyState of a specific session's socket, or -1 if none.
export function sessionWsReadyState(id) {
  const info = conns.get(id);
  return info?.ws?.readyState ?? -1;
}

// Force-close a session's WS via the test hook __outpostForceCloseSessionWs.
// Fires onclose which triggers backoff reconnect — used by Playwright to
// exercise the reconnect path deterministically.
export function forceCloseFromTest(id) {
  const info = conns.get(id);
  if (info?.ws && info.ws.readyState === WebSocket.OPEN) info.ws.close();
}

// Return the raw WebSocket for a session id (or null). Used by the
// __outpostWaitWsMsg test hook to attach a one-shot message listener.
export function getSessionWs(id) {
  return conns.get(id)?.ws ?? null;
}

// Diagnostic: exposed for debugging in the browser console.
export function _connsSnapshot() {
  const out = {};
  for (const [id, info] of conns) {
    out[id] = {
      refCount: info.refCount,
      retries: info.retries,
      readyState: info.ws?.readyState ?? -1,
      closingIntent: info.closingIntent,
    };
  }
  return out;
}
