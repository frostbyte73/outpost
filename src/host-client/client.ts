import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import type { OutpostDb } from '../db/store.js';
import { hostPaths, type HostPaths } from '../host/paths.js';
import {
  encodeFrame, frameStream, PROTOCOLS, type EventFrame, type GateCloseReason, type HookRuntime, type HostFrame, type LiveFrame, type McpFrame, type ServerFrame,
} from '../host/protocol.js';
import { hookDeny } from '../host/sessions.js';

export interface HostClientOpts {
  runtimeDir: string;
  db: OutpostDb;
  retryMs?: number;
  log?: (msg: string) => void;
  // Every refused attach, not only the first logged one: the daemon restarts a host too old to attach.
  onProtocolMismatch?: () => void;
}

export interface HostHandler {
  // `busy` is undefined from a host that doesn't report it
  onHello(sessions: string[], busy: string[] | undefined): void;
  // Runs once every replayed event is committed and delivered, with send() already live
  onReplayDone(): void;
  onEntry(f: EventFrame): void;
  onLive(f: Extract<LiveFrame, { t: 'gate' | 'segment' }>): void;
  // `not_open`: the host answered a decide for a gate it no longer has
  onGateClosed(gateId: string, reason: GateCloseReason | 'not_open'): void;
  onDetach(): void;
}

export interface McpHandler {
  onFrame(f: McpFrame): void;
  // After the session handler's, so a session the host lost is no longer owned
  onReplayDone(): void;
  onDetach(): void;
}

// The last seq committed per session; an event at or below it was already delivered
class EventCursor {
  private readonly seqs = new Map<string, number>();

  constructor(private readonly db: OutpostDb) {}

  last(id: string): number {
    let n = this.seqs.get(id);
    if (n === undefined) {
      n = Number(this.db.get<{ last_seq: number }>('SELECT last_seq FROM host_event_cursors WHERE session_id = ?', [id])?.last_seq ?? 0);
      this.seqs.set(id, n);
    }
    return n;
  }

  commit(fresh: EventFrame[]): void {
    if (!fresh.length) return;
    const top = new Map<string, number>();
    for (const f of fresh) top.set(f.session_id, Math.max(f.seq, top.get(f.session_id) ?? 0));
    this.db.write((tx) => {
      for (const [id, seq] of top) {
        tx.run('INSERT INTO host_event_cursors (session_id, last_seq) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET last_seq = max(last_seq, excluded.last_seq)', [id, seq]);
      }
    });
    for (const [id, seq] of top) this.seqs.set(id, seq);
  }
}

// The daemon's side of host.sock. Host trouble is logged once per reason and retried; it never exits or blocks the daemon.
export class HostClient {
  readonly boot = randomUUID();
  hostVersion?: string;
  private readonly paths: HostPaths;
  private readonly retryMs: number;
  private readonly log: (msg: string) => void;
  private readonly cursor: EventCursor;
  private attached?: Socket;
  private pending?: Socket;
  private replayed = false;
  private timer?: NodeJS.Timeout;
  private closed = false;
  // Nothing connects before the boot's start(): an attach reconciles against state the boot has to load first
  private started = false;
  private readonly logged = new Set<string>();
  private handler?: HostHandler;
  private mcp?: McpHandler;
  private batch: EventFrame[] = [];
  private readonly hooks = new Map<string, { runtime: HookRuntime; resolve: (body: string) => void }>();

  private readonly onProtocolMismatch?: () => void;

  constructor(o: HostClientOpts) {
    this.paths = hostPaths(o.runtimeDir);
    this.retryMs = o.retryMs ?? 30_000;
    this.log = o.log ?? ((m) => console.log(`[host-client] ${m}`));
    this.cursor = new EventCursor(o.db);
    this.onProtocolMismatch = o.onProtocolMismatch;
  }

  get isAttached(): boolean {
    return !!this.attached && this.replayed;
  }

  bind(h: HostHandler): void {
    this.handler = h;
  }

  bindMcp(h: McpHandler): void {
    this.mcp = h;
  }

  // False while detached or replaying, so the caller can queue or deny; throws FrameTooLarge whether attached or not
  send(f: ServerFrame): boolean {
    const bytes = encodeFrame(f);
    const s = this.attached;
    if (!this.isAttached || !s || s.destroyed) return false;
    s.write(bytes);
    return true;
  }

  // Reconnect now rather than at the next retry, for a caller waiting on an attach
  kick(): void {
    if (!this.started || this.attached || this.pending || this.closed) return;
    clearTimeout(this.timer);
    this.start();
  }

  lastSeq(id: string): number {
    return this.cursor.last(id);
  }

  answer(callId: string, result: unknown): void {
    try {
      this.send({ t: 'rpc_result', call_id: callId, result });
    } catch (e) {
      this.log(`could not answer ${callId.slice(0, 8)}: ${(e as Error).message}`);
    }
  }

  hook(runtime: HookRuntime, daemonAuth: string, sessionId: string | undefined, body: string): Promise<string> {
    const call_id = randomUUID();
    return new Promise((resolve) => {
      this.hooks.set(call_id, { runtime, resolve });
      let sent = false;
      try {
        sent = this.send({ t: 'hook', call_id, runtime, daemon_auth: daemonAuth, ...(sessionId ? { session_id: sessionId } : {}), body });
      } catch (e) {
        this.log(`could not forward a ${runtime} hook: ${(e as Error).message}`);
      }
      if (sent) return;
      this.hooks.delete(call_id);
      resolve(hookDeny(runtime, 'Outpost session host is not attached.'));
    });
  }

  // One connection at a time: a second auth would take over from the first, denying every open gate
  start(): void {
    this.started = true;
    if (this.closed || this.attached || this.pending) return;
    let secret = '';
    let reason = 'empty';
    try {
      secret = readFileSync(this.paths.secretPath, 'utf8').trim();
    } catch (e) {
      reason = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    }
    if (!secret) {
      this.once('secret', `host secret at ${this.paths.secretPath} unreadable (${reason}); retrying every ${this.retryMs / 1000}s`);
      return this.retry();
    }
    const s = createConnection(this.paths.sockPath);
    s.unref();
    this.pending = s;
    let connected = false;
    let helloSeen = false;
    let mismatch = false;
    s.on('connect', () => {
      connected = true;
      s.write(encodeFrame({ t: 'auth', secret, boot: this.boot, protocols: PROTOCOLS }));
    });
    s.on('error', (e: NodeJS.ErrnoException) => {
      const code = e.code ?? e.message;
      this.once(`socket:${code}`, `host socket ${this.paths.sockPath} unavailable (${code}); retrying every ${this.retryMs / 1000}s`);
    });
    s.on('close', () => {
      if (this.pending === s) this.pending = undefined;
      // The host answers a wrong secret by closing without a frame
      if (connected && !helloSeen && !mismatch && !this.closed) this.once('auth', 'session host rejected our secret; retrying');
      if (this.attached === s) {
        // Cleared first, so whatever the drained entries trigger queues rather than writing to this socket
        this.attached = undefined;
        this.replayed = false;
        this.drain();
        for (const { runtime, resolve } of this.hooks.values()) resolve(hookDeny(runtime, 'Outpost session host detached.'));
        this.hooks.clear();
        this.handler?.onDetach();
        this.mcp?.onDetach();
        if (!this.closed) this.log('detached from session host');
      }
      // A kick during the drain above may already have a connection under way
      if (!this.attached && !this.pending) this.retry();
    });
    frameStream(s, (raw) => {
      const f = raw as HostFrame;
      if (f.t === 'event') {
        this.batch.push(f);
        if (this.batch.length === 1) setImmediate(() => this.drain());
        return;
      }
      // Nothing overtakes the events that arrived before it, and nothing runs on a batch that failed to commit
      this.drain();
      if (s.destroyed) return;
      if (f.t === 'hello') {
        if (!PROTOCOLS.includes(f.protocol)) {
          mismatch = true;
          this.mismatch(f.protocol);
          return void s.destroy();
        }
        helloSeen = true;
        this.attached = s;
        this.hostVersion = f.host_version;
        // A later outage is news again
        this.logged.clear();
        this.log(`attached to session host ${f.host_version} (protocol ${f.protocol}, ${f.sessions.length} sessions)`);
        this.handler?.onHello(f.sessions, f.busy);
        return;
      }
      if (f.t === 'replay_done') {
        this.replayed = true;
        this.log('replay done');
        this.handler?.onReplayDone();
        this.mcp?.onReplayDone();
        return;
      }
      if (f.t === 'mcp') return this.mcp?.onFrame(f);
      if (f.t === 'gate' || f.t === 'segment') return this.handler?.onLive(f);
      if (f.t === 'gate_expired') return this.handler?.onGateClosed(f.gate_id, f.reason);
      if (f.t === 'error' && f.code === 'gate_not_open') return this.handler?.onGateClosed(f.ref, 'not_open');
      if (f.t === 'hook_result') {
        this.hooks.get(f.call_id)?.resolve(f.body);
        this.hooks.delete(f.call_id);
        return;
      }
      if (f.t === 'error' && f.code === 'protocol') {
        mismatch = true;
        return this.mismatch(f.protocol);
      }
      this.once(`frame:${f.t}`, `ignoring unexpected ${f.t} frame from session host`);
    });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.pending?.destroy();
    this.attached?.destroy();
  }

  // Commit, then deliver, then ack: an acked event is always committed, and a committed one is never delivered twice
  private drain(): void {
    const frames = this.batch;
    if (!frames.length) return;
    this.batch = [];
    const high = new Map<string, number>();
    const fresh: EventFrame[] = [];
    for (const f of frames) {
      const top = high.get(f.session_id) ?? this.cursor.last(f.session_id);
      if (f.seq > top) {
        if (top > 0 && f.seq > top + 1) this.log(`session ${f.session_id.slice(0, 8)} skipped from seq ${top} to ${f.seq}`);
        fresh.push(f);
        high.set(f.session_id, f.seq);
      } else high.set(f.session_id, top);
    }
    try {
      this.cursor.commit(fresh);
    } catch (e) {
      // A later batch's ack would drop these from the host, so reconnect and have it replay them
      this.log(`event commit failed (${(e as Error).message}); reconnecting so the host replays them`);
      this.attached?.destroy();
      return;
    }
    for (const f of fresh) {
      try {
        this.handler?.onEntry(f);
      } catch (e) {
        this.log(`delivering ${f.entry.k} for ${f.session_id.slice(0, 8)} failed: ${(e as Error).message}`);
      }
    }
    // Straight to the socket: acks flow during replay, before send() is live
    const s = this.attached;
    if (!s || s.destroyed) return;
    for (const [session_id, seq] of high) if (seq > 0) s.write(encodeFrame({ t: 'ack', session_id, seq }));
  }

  private mismatch(protocol: number): void {
    this.onProtocolMismatch?.();
    this.once('protocol', `session host speaks protocol ${protocol}; this daemon speaks ${PROTOCOLS.join(' or ')}. Restart the host; retrying every ${this.retryMs / 1000}s`);
  }

  private once(key: string, msg: string): void {
    if (this.logged.has(key)) return;
    this.logged.add(key);
    this.log(msg);
  }

  private retry(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.start(), this.retryMs);
    this.timer.unref();
  }
}
