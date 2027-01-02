import { timingSafeEqual } from 'node:crypto';
import { cursorDeny } from '../runtime/cursor/hooks.js';
import type { CodexRuntime } from '../runtime/codex/runtime.js';
import type { CursorRuntime } from '../runtime/cursor/runtime.js';
import { openNdjsonLog, type NdjsonLog } from '../runtime/event-ndjson.js';
import type { AgentRuntime, FirstTurnSeed, RuntimeId, RuntimeSession, StartOpts } from '../runtime/types.js';
import type { Outbox } from './outbox.js';
import type { HookRuntime, OutEntry, SpawnFrame, TurnFrame } from './protocol.js';
import type { Relay } from './relay.js';
import type { HostRuntimes } from './runtimes.js';

interface Entry {
  session?: RuntimeSession;
  rt?: AgentRuntime;
  // False once a respawn of the same id replaced this one: its callbacks stop counting
  current: boolean;
  // Exited, stopped or failed to spawn: gone to every frame, but its own late callbacks still append until its buffer is acked away
  ended: boolean;
  stopping: boolean;
  held: boolean;
  // A turn was sent or started and hasn't completed: a daemon attaching after a restart has no other way to know
  busy: boolean;
  runtime: RuntimeId;
  // How long an open gate of this session waits, from the spawn's boot
  budgetMs: number;
  // What the agent sends as X-Outpost-Launch to reach the host's MCP endpoint
  credential?: string;
  turnIds: Set<string>;
  seed?: FirstTurnSeed;
  // The seed the runtime was last handed, which a segment request offers back as the one it has queued
  lastSeed?: FirstTurnSeed;
  log?: NdjsonLog;
}

// The sessions this host runs, driven by the daemon's frames; every callback leaves as an outbox entry.
export class HostSessions {
  private readonly table = new Map<string, Entry>();
  // A runtime's own id after /clear → the spawn's id
  private readonly aliases = new Map<string, string>();

  constructor(
    private readonly outbox: Outbox,
    private readonly runtimes: HostRuntimes,
    private readonly warn: (event: string, fields: Record<string, unknown>) => void,
    private readonly relay: () => Relay,
  ) {}

  // A stopping or ended session still owns its id until its buffer is acked away, so its last callbacks reach the daemon.
  owner(id: string): string | undefined {
    if (this.table.has(id)) return id;
    const spawned = this.aliases.get(id);
    return spawned && this.table.has(spawned) ? spawned : undefined;
  }

  ack(id: string, seq: number): void {
    this.outbox.ack(id, seq);
    this.dropIfAcked(id);
  }

  gateBudgetMs(id: string): number | undefined {
    return this.table.get(id)?.budgetMs;
  }

  ownerForCredential(credential: string): string | undefined {
    for (const [id, e] of this.table) {
      if (e.credential && e.current && !e.ended && !e.stopping && sameSecret(e.credential, credential)) return id;
    }
    return undefined;
  }

  liveIds(): string[] {
    return [...this.table].filter(([, e]) => this.isLive(e)).map(([id]) => id);
  }

  // Live sessions plus ended ones whose final events the daemon hasn't acked; a restart loses all of them
  unsettledCount(): number {
    return this.table.size;
  }

  busyIds(): string[] {
    return [...this.table].filter(([, e]) => this.isLive(e) && e.busy).map(([id]) => id);
  }

  // A failed or interrupted turn emits no canonical turn.completed
  turnSettled(id: string): void {
    const e = this.table.get(id);
    if (e) e.busy = false;
  }

  spawn(f: SpawnFrame): void {
    const id = f.session_id;
    this.outbox.open(id, f.first_seq ?? 1);
    const old = this.table.get(id);
    if (old) this.retire(id, old);
    const e: Entry = {
      current: true, ended: false, stopping: false, held: false, busy: false, runtime: f.runtime, budgetMs: f.boot.approval_timeout_ms, turnIds: new Set(),
      ...(f.seed ? { seed: f.seed } : {}),
      ...(f.start.launch_credential ? { credential: f.start.launch_credential } : {}),
    };
    this.table.set(id, e);
    const emit = (entry: OutEntry) => {
      if (this.holds(id, e)) this.outbox.append(id, entry);
    };
    emit({ k: 'spawned' });
    try {
      if (f.log_dir) e.log = openNdjsonLog(f.log_dir, id);
      const rt = this.runtimes.get(f.runtime, f.boot, f.acp_agent);
      e.rt = rt;
      if (!rt.available) throw new Error(`Runtime ${f.runtime} is unavailable`);
      const s = f.start;
      const opts: StartOpts = {
        sessionId: id,
        ...(s.transcript_id ? { transcriptId: s.transcript_id } : {}),
        ...(s.native_id ? { nativeId: s.native_id } : {}),
        ...(s.redact_seeds ? { redactSeeds: s.redact_seeds } : {}),
        ...(s.launch_credential ? { launchCredential: s.launch_credential } : {}),
        saveNativeId: (nativeId) => emit({ k: 'native_id', native_id: nativeId }),
        // With no turn queued the daemon sends no seed, and the next turn's own seed is the one to use
        newTranscriptSegment: async () => {
          const { id: segmentId, seed } = await this.relay().segment(id, e.lastSeed);
          return {
            id: segmentId,
            prepareSeed: (queued) => {
              const use = seed ?? queued;
              if (!use) throw new Error('the new transcript segment has no seed');
              return use;
            },
          };
        },
        acceptsCallbacks: () => e.current,
        canStartTool: () => e.current && !e.ended && !e.held,
        mode: s.mode,
        cwd: s.cwd,
        env: s.env,
        isAction: s.is_action,
        ...(s.model ? { model: s.model } : {}),
        ...(s.append_system_prompt ? { appendSystemPrompt: s.append_system_prompt } : {}),
        ...(s.permission_mode ? { permissionMode: s.permission_mode } : {}),
        ...(e.log ? { log: e.log } : {}),
      };
      e.session = rt.start(opts, {
        onSeedAccepted: (token) => emit({ k: 'seed', outcome: 'accepted', token }),
        onSeedRejected: (token) => emit({ k: 'seed', outcome: 'rejected', token }),
        onSeedUncertain: (token) => emit({ k: 'seed', outcome: 'uncertain', token }),
        onEvent: (event) => {
          if (!this.holds(id, e)) return;
          if (event.type === 'session.started' && !event.subagent && event.sessionId !== id) this.aliases.set(event.sessionId, id);
          if (event.type === 'turn.started' && !event.subagent) e.busy = true;
          if (event.type === 'turn.completed' && !event.subagent) e.busy = false;
          // Deltas are already in the native log, and they are most of a turn's frames
          if (event.type !== 'content.delta') e.log?.canonical(event);
          this.outbox.append(id, { k: 'canonical', event });
        },
        onError: (message) => emit({ k: 'error', message }),
        onExit: (code) => {
          emit({ k: 'exit', code });
          // A stop in progress finishes the session itself, after its `stopped` entry
          if (!e.stopping) this.finish(id, e);
        },
      });
    } catch (err) {
      emit({ k: 'spawn_failed', error: (err as Error).message });
      this.finish(id, e);
    }
  }

  turn(f: TurnFrame): boolean {
    const e = this.live(f.session_id);
    if (!e) return false;
    if (e.turnIds.has(f.turn_id)) return true;
    e.turnIds.add(f.turn_id);
    e.busy = true;
    const seed = f.seed ?? e.seed;
    delete e.seed;
    if (seed) e.lastSeed = seed;
    e.session!.sendTurn({
      text: f.text,
      ...(f.delivery_id ? {
        deliveryId: f.delivery_id,
        onAccepted: (d: string) => {
          if (this.holds(f.session_id, e)) this.outbox.append(f.session_id, { k: 'turn_accepted', delivery_id: d });
        },
      } : {}),
      ...(f.retry_delivery ? { retryDelivery: true } : {}),
      ...(f.images ? { images: f.images } : {}),
    }, seed);
    return true;
  }

  interrupt(id: string): boolean {
    const e = this.live(id);
    if (!e) return false;
    this.relay().closeSessionGates(id, 'interrupted');
    e.busy = false;
    e.session!.interrupt();
    return true;
  }

  // Answered before the switch settles, like interrupt; a failure reaches the session as an error.
  setModel(id: string, model: string | undefined): boolean {
    const e = this.live(id);
    if (!e) return false;
    e.session!.setModel?.(model).catch((err: Error) => {
      if (this.holds(id, e)) this.outbox.append(id, { k: 'error', message: `model switch failed: ${err.message}` });
    });
    return true;
  }

  async stop(id: string): Promise<boolean> {
    const e = this.live(id);
    if (!e) return false;
    e.stopping = true;
    this.closeOpen(id);
    try {
      await e.session!.kill();
    } finally {
      // A respawn during the kill retired this entry and took the id's numbering over
      if (this.holds(id, e)) this.outbox.append(id, { k: 'stopped' });
      this.finish(id, e);
    }
    return true;
  }

  toolsHeld(id: string, held: boolean): boolean {
    const e = this.live(id);
    if (e) e.held = held;
    return !!e;
  }

  // The launch credential names the session, so Cursor's session comes from it rather than a header
  async hook(runtime: HookRuntime, credential: string, body: string): Promise<string | undefined> {
    const id = this.ownerForCredential(credential);
    const e = id ? this.table.get(id) : undefined;
    if (!id || !e?.rt || e.runtime !== runtime) return undefined;
    try {
      return runtime === 'codex'
        ? await (e.rt as CodexRuntime).handlePreToolUse(body)
        : await (e.rt as CursorRuntime).handleHook(body, id);
    } catch (err) {
      this.warn('hook_failed', { runtime, error: (err as Error).message });
      return hookDeny(runtime, 'Outpost could not read this hook call.');
    }
  }

  private live(id: string): Entry | undefined {
    const e = this.table.get(id);
    return e && this.isLive(e) ? e : undefined;
  }

  private isLive(e: Entry): boolean {
    return e.current && !e.ended && !e.stopping && !!e.session;
  }

  // The table entry exists exactly while its buffer does, so an append through it never meets a dropped buffer
  private holds(id: string, e: Entry): boolean {
    return e.current && this.table.get(id) === e;
  }

  private retire(id: string, e: Entry): void {
    e.current = false;
    // Before the respawn's entry takes the id, so no gate or undelivered call of this incarnation is left under it
    this.closeOpen(id);
    e.log?.close();
    e.session?.kill().catch((err: Error) => this.warn('retired_kill_failed', { session_id: id, error: err.message }));
  }

  private finish(id: string, e: Entry): void {
    // A retired entry still sits in the table while its kill runs, and must not end the buffer its replacement takes over
    if (!e.current || this.table.get(id) !== e) return;
    e.ended = true;
    this.closeOpen(id);
    this.outbox.end(id);
    this.dropIfAcked(id);
  }

  // An interrupt closes gates only: a call already relayed may have run, and its answer still settles the request
  private closeOpen(id: string): void {
    this.relay().closeSessionGates(id, 'stopped');
    this.relay().closeSessionCalls(id, 'stopped');
  }

  private dropIfAcked(id: string): void {
    const e = this.table.get(id);
    if (!e || this.outbox.has(id)) return;
    e.log?.close();
    this.table.delete(id);
    for (const [alias, spawned] of this.aliases) if (spawned === id) this.aliases.delete(alias);
  }
}

function sameSecret(want: string, got: string): boolean {
  const a = Buffer.from(want);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function hookDeny(runtime: HookRuntime, reason: string): string {
  return runtime === 'codex' ? `deny:${reason}` : cursorDeny(reason);
}
