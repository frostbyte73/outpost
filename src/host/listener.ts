import { timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { isAbsolute } from 'node:path';
import { isRuntimeId } from '../runtime/types.js';
import { startMcpEndpoint } from './mcp-endpoint.js';
import { Outbox } from './outbox.js';
import { hostPaths } from './paths.js';
import { encodeFrame, frameStream, PROTOCOL, type HostFrame, type SpawnFrame, type TurnFrame } from './protocol.js';
import { Relay } from './relay.js';
import { HostRuntimes } from './runtimes.js';
import { HostSessions } from './sessions.js';

export interface HostServices {
  outbox: Outbox;
  relay: Relay;
  sessions: HostSessions;
}

export interface ListenerDeps extends HostServices {
  secret: string;
  version: string;
}

export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

export async function hostServices(
  runtimeDir: string,
  warn: (event: string, fields: Record<string, unknown>) => void,
): Promise<HostServices & { mcp: HttpServer }> {
  const fakeDir = fakeRuntimeDir(process.env.OUTPOST_HOST_FAKE_RUNTIME, warn);
  const outbox = new Outbox(warn);
  let relay: Relay | undefined;
  let sessions: HostSessions | undefined;
  // Listening before any runtime is built, so every spawn's MCP config carries the port
  const mcp = await startMcpEndpoint({
    owner: (c) => sessions!.ownerForCredential(c), call: (o, t, a) => relay!.mcpCall(o, t, a), warn,
  });
  const runtimes = new HostRuntimes(runtimeDir, () => relay!, mcp.url, hostPaths(runtimeDir).hookSockPath, fakeDir);
  sessions = new HostSessions(outbox, runtimes, warn, () => relay!);
  relay = new Relay(outbox, (id) => sessions!.owner(id), warn, (id) => sessions!.gateBudgetMs(id), (id) => sessions!.turnSettled(id));
  // A timer doesn't advance while the machine sleeps, so the wall clock is checked too
  setInterval(() => relay!.sweep(), 10_000).unref();
  return { outbox, relay, sessions, mcp: mcp.server };
}

// Test-only: every claude session runs the scripted fake, so a bad value stops the host rather than running real sessions
function fakeRuntimeDir(dir: string | undefined, warn: (event: string, fields: Record<string, unknown>) => void): string | undefined {
  if (!dir) return undefined;
  if (!isAbsolute(dir) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    warn('fake_runtime_invalid', { dir });
    throw new Error(`OUTPOST_HOST_FAKE_RUNTIME must be an existing absolute directory, got ${dir}`);
  }
  warn('fake_runtime_enabled', { dir });
  return dir;
}

// One daemon is attached at a time; a newer auth closes the older connection
export function listen(d: ListenerDeps): Server {
  let attached: Socket | undefined;
  return createServer((socket) => {
    let authed = false;
    const send = (f: HostFrame) => {
      if (socket.write(encodeFrame(f)) || socket.isPaused()) return;
      socket.pause();
      socket.once('drain', () => socket.resume());
    };
    socket.on('error', (e) => log('socket_error', { error: e.message }));
    socket.on('close', () => {
      if (attached !== socket) return;
      attached = undefined;
      d.outbox.detach();
      d.relay.failPending();
      log('host_detached');
    });
    frameStream(socket, (raw) => {
      const f = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      if (authed) {
        handle(d, send, f).catch((e: Error) => log('frame_failed', { t: f.t, error: e.message }));
        return;
      }
      // Never attaches, so install can read the version without displacing the daemon or failing its gates
      if (f.t === 'status') {
        return void socket.end(encodeFrame({ t: 'status', host_version: d.version, sessions: d.sessions.unsettledCount() }));
      }
      if (f.t !== 'auth' || !secretMatches(d.secret, f.secret)) {
        log('auth_rejected');
        return void socket.destroy();
      }
      if (!Array.isArray(f.protocols) || !f.protocols.includes(PROTOCOL)) {
        return void socket.end(encodeFrame({ t: 'error', code: 'protocol', protocol: PROTOCOL }));
      }
      authed = true;
      attached?.destroy();
      // Empty on a plain attach; on a takeover the displaced daemon's close handler skips this, so its open calls fail here
      d.relay.failPending();
      attached = socket;
      d.outbox.attach(send);
      send({ t: 'hello', host_version: d.version, protocol: PROTOCOL, sessions: d.sessions.liveIds(), busy: d.sessions.busyIds() });
      for (const g of d.relay.openGates()) send(g);
      for (const c of d.relay.replayMcpCalls()) send(c);
      for (const e of d.outbox.unacked()) send(e);
      send({ t: 'replay_done' });
      log('host_attached', { boot: f.boot });
    });
  });
}

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const optional = (v: unknown, check: (v: unknown) => boolean) => v === undefined || check(v);
const optStr = (v: unknown) => optional(v, (x) => typeof x === 'string');
const seedOk = (v: unknown) => optional(v, (x) => obj(x) && typeof x.token === 'string' && typeof x.block === 'string');

async function handle(
  d: ListenerDeps,
  send: (f: HostFrame) => void,
  f: Record<string, unknown>,
): Promise<void> {
  const t = typeof f.t === 'string' ? f.t.slice(0, 64) : '';
  const malformed = () => send({ t: 'error', code: 'unknown_frame', ref: t });
  const noSession = (ok: boolean) => {
    if (!ok) send({ t: 'error', code: 'no_session', ref: f.session_id as string });
  };
  if (t !== 'rpc_result' && t !== 'mcp_result' && t !== 'decide' && !str(f.session_id)) return malformed();
  switch (t) {
    case 'spawn':
      if (!validSpawn(f)) return malformed();
      return d.sessions.spawn(f as unknown as SpawnFrame);
    case 'turn':
      if (!validTurn(f)) return malformed();
      return noSession(d.sessions.turn(f as unknown as TurnFrame));
    case 'interrupt':
      return noSession(d.sessions.interrupt(f.session_id as string));
    case 'stop':
      return noSession(await d.sessions.stop(f.session_id as string));
    case 'set_model':
      if (!optStr(f.model)) return malformed();
      return noSession(d.sessions.setModel(f.session_id as string, f.model as string | undefined));
    case 'tools_held':
      if (typeof f.held !== 'boolean') return malformed();
      return noSession(d.sessions.toolsHeld(f.session_id as string, f.held));
    case 'ack':
      if (!Number.isInteger(f.seq)) return malformed();
      return d.sessions.ack(f.session_id as string, f.seq as number);
    case 'rpc_result':
      if (!str(f.call_id)) return malformed();
      return d.relay.answer(f.call_id, f.result);
    case 'mcp_result':
      if (!str(f.call_id) || !optStr(f.error)) return malformed();
      return d.relay.answerMcp(f.call_id, f.result, f.error as string | undefined);
    case 'decide':
      if (!str(f.gate_id) || typeof f.allow !== 'boolean' || !optStr(f.reason)) return malformed();
      if (!d.relay.decide(f.gate_id, f.allow, f.reason as string | undefined)) send({ t: 'error', code: 'gate_not_open', ref: f.gate_id });
      return;
    default:
      return malformed();
  }
}

function validSpawn(f: Record<string, unknown>): boolean {
  const { start, boot } = f;
  return isRuntimeId(f.runtime)
    && optional(f.first_seq, (v) => Number.isInteger(v) && (v as number) >= 1)
    && optional(f.log_dir, str) && seedOk(f.seed)
    && optional(f.acp_agent, (v) => obj(v) && str(v.id) && str(v.command))
    && obj(start) && str(start.cwd) && (start.mode === 'new' || start.mode === 'resume')
    && obj(start.env) && Object.values(start.env).every((v) => typeof v === 'string')
    && typeof start.is_action === 'boolean'
    && optional(start.redact_seeds, (v) => Array.isArray(v) && v.every((s) => typeof s === 'string'))
    && [start.transcript_id, start.native_id, start.launch_credential, start.model, start.append_system_prompt, start.permission_mode].every(optStr)
    && obj(boot) && str(boot.daemon_auth) && Number.isInteger(boot.hook_port) && str(boot.daemon_host)
    && Number.isInteger(boot.approval_timeout_ms) && str(boot.claude_projects_root);
}

function validTurn(f: Record<string, unknown>): boolean {
  return str(f.turn_id) && typeof f.text === 'string' && optStr(f.delivery_id) && seedOk(f.seed)
    && optional(f.retry_delivery, (v) => typeof v === 'boolean')
    && optional(f.images, (v) => Array.isArray(v) && v.every((i) => obj(i) && typeof i.mediaType === 'string' && typeof i.data === 'string'));
}

function secretMatches(want: string, got: unknown): boolean {
  if (!want || typeof got !== 'string') return false;
  const a = Buffer.from(want);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}
