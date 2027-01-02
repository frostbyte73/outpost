import type { Socket } from 'node:net';
import type { AcpAgentConfig } from '../runtime/acp/config.js';
import type {
  CanonicalEvent, FirstTurnSeed, GateRequest, PermissionMode, RuntimeId, SessionModel, UsageUpdate,
} from '../runtime/types.js';

export const PROTOCOL = 4;
// The first protocol whose host understands `set_model`
export const SET_MODEL_PROTOCOL = 4;
// The daemon also speaks N-1, so a host started before an upgrade keeps its sessions
export const PROTOCOLS = [PROTOCOL, PROTOCOL - 1];
// Bump on any host change that needs a restart
export const HOST_VERSION = '4';
export const MAX_FRAME = 16 * 1024 * 1024;

// What a daemon boot hands every runtime it builds; a host outlives boots, so each spawn carries them.
export interface BootValues {
  daemon_auth: string;
  hook_port: number;
  daemon_host: string;
  approval_timeout_ms: number;
  claude_projects_root: string;
}

export interface SpawnFrame {
  t: 'spawn';
  session_id: string;
  runtime: RuntimeId;
  first_seq?: number;
  start: {
    transcript_id?: string;
    native_id?: string;
    redact_seeds?: string[];
    launch_credential?: string;
    mode: 'new' | 'resume';
    cwd: string;
    env: Record<string, string>;
    model?: SessionModel;
    append_system_prompt?: string;
    permission_mode?: PermissionMode;
    is_action: boolean;
  };
  boot: BootValues;
  acp_agent?: AcpAgentConfig;
  log_dir?: string;
  seed?: FirstTurnSeed;
}

export interface TurnFrame {
  t: 'turn';
  session_id: string;
  turn_id: string;
  text: string;
  delivery_id?: string;
  retry_delivery?: boolean;
  images?: { mediaType: string; data: string }[];
  seed?: FirstTurnSeed;
}

export type HookRuntime = 'codex' | 'cursor';

export type ServerFrame =
  | { t: 'auth'; secret: string; boot: string; protocols: number[] }
  | { t: 'status' }
  | SpawnFrame
  | TurnFrame
  | { t: 'interrupt' | 'stop'; session_id: string }
  | { t: 'set_model'; session_id: string; model?: string }
  | { t: 'ack'; session_id: string; seq: number }
  | { t: 'tools_held'; session_id: string; held: boolean }
  | { t: 'rpc_result'; call_id: string; result: unknown }
  | { t: 'mcp_result'; call_id: string; result?: unknown; error?: string }
  | { t: 'decide'; gate_id: string; allow: boolean; reason?: string }
  | { t: 'hook'; call_id: string; runtime: HookRuntime; daemon_auth: string; session_id?: string; body: string };

export type OutEntry =
  // First entry of each incarnation, so the daemon can tell it from an earlier one still running under the same id
  | { k: 'spawned' }
  | { k: 'canonical'; event: CanonicalEvent }
  | { k: 'error'; message: string }
  | { k: 'exit'; code: number | null }
  | { k: 'seed'; outcome: 'accepted' | 'rejected' | 'uncertain'; token: string }
  | { k: 'turn_accepted'; delivery_id: string }
  | { k: 'native_id'; native_id: string }
  | { k: 'tool_failed'; toolUseId?: string; tool: string; input: unknown; interrupted: boolean }
  | { k: 'tool_completed'; tool: string; rawName: string; input: unknown; response: unknown }
  | { k: 'turn_ended' }
  | { k: 'turn_failed'; error: string; details?: string }
  | { k: 'usage'; usage: UsageUpdate }
  | { k: 'spawn_failed'; error: string }
  | { k: 'stopped' };

export interface EventFrame { t: 'event'; session_id: string; seq: number; at: string; entry: OutEntry }

// A gate is held open across detaches and re-sent on each attach until decided, closed or expired
export interface GateFrame { t: 'gate'; gate_id: string; req: GateRequest; opened_at: string; expires_at: string }
export type GateCloseReason = 'expired' | 'interrupted' | 'stopped';

// An agent's outpost MCP call, held and replayed like a gate until answered or expired
export interface McpFrame { t: 'mcp'; call_id: string; session_id: string; tool: string; args: Record<string, unknown>; expires_at: string }

// Sent only to an attached daemon and never buffered; open gates and calls are replayed from the relay instead.
export type LiveFrame =
  | GateFrame
  | McpFrame
  | { t: 'gate_expired'; gate_id: string; session_id: string; reason: GateCloseReason }
  | { t: 'segment'; call_id: string; session_id: string; queued_seed?: FirstTurnSeed }
  | { t: 'hook_result'; call_id: string; body: string };

// `busy`: the live sessions mid-turn; absent from a host that predates it
export type HelloFrame = { t: 'hello'; host_version: string; protocol: number; sessions: string[]; busy?: string[] };
export type ErrorFrame =
  | { t: 'error'; code: 'protocol'; protocol: number }
  | { t: 'error'; code: 'unknown_frame' | 'no_session' | 'gate_not_open'; ref: string };
// The only frame answered before auth, so it carries nothing but the version and a count of sessions a restart would lose (live, or ended with events the daemon hasn't acked)
export type StatusFrame = { t: 'status'; host_version: string; sessions: number };
export type HostFrame = HelloFrame | StatusFrame | { t: 'replay_done' } | ErrorFrame | EventFrame | LiveFrame;

export class FrameTooLarge extends Error {}

export function encodeFrame(frame: HostFrame | ServerFrame): Buffer {
  const body = Buffer.from(JSON.stringify(frame), 'utf8');
  if (body.length > MAX_FRAME) throw new FrameTooLarge(`frame of ${body.length} bytes`);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames: unknown[] = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > MAX_FRAME) throw new FrameTooLarge(`frame of ${len} bytes`);
      if (this.buf.length < 4 + len) break;
      frames.push(JSON.parse(this.buf.subarray(4, 4 + len).toString('utf8')));
      this.buf = this.buf.subarray(4 + len);
    }
    return frames;
  }
}

export function frameStream(socket: Socket, onFrame: (frame: unknown) => void): void {
  const decoder = new FrameDecoder();
  socket.on('data', (chunk: Buffer) => {
    let frames: unknown[];
    try {
      frames = decoder.push(chunk);
    } catch (e) {
      socket.destroy(e as Error);
      return;
    }
    for (const f of frames) {
      if (socket.destroyed || socket.writableEnded) return;
      onFrame(f);
    }
  });
}
