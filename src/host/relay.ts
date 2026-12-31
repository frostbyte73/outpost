import { randomUUID } from 'node:crypto';
import type { FirstTurnSeed, GateDecision, GateRequest, RuntimeHost, UsageUpdate } from '../runtime/types.js';
import type { Outbox } from './outbox.js';
import { encodeFrame, FrameTooLarge, type GateCloseReason, type GateFrame, type McpFrame, type OutEntry } from './protocol.js';

const CLOSED: Record<GateCloseReason, string> = {
  expired: 'Not run: permission expired',
  interrupted: 'Not run: interrupted',
  stopped: 'Not run: interrupted',
};

// No seed when no turn is queued yet: the daemon's next turn carries one
export interface SegmentAnswer { id: string; seed?: FirstTurnSeed }

interface Pending { resolve: (s: SegmentAnswer) => void; reject: (e: Error) => void }

interface OpenGate { frame: GateFrame; owner: string; resolve: (d: GateDecision) => void; timer: NodeJS.Timeout }

// Once delivered, a daemon may run it and always answers it, so it is never told it didn't run
interface OpenCall { frame: McpFrame; delivered: boolean; resolve: (r: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

const MAY_HAVE_RUN = 'Timed out waiting for Outpost; the call may have run';

// The RuntimeHost runtimes see inside the host: callbacks become outbox entries, gates ask the attached daemon.
export class Relay implements RuntimeHost {
  private readonly pending = new Map<string, Pending>();
  private readonly gates = new Map<string, OpenGate>();
  private readonly calls = new Map<string, OpenCall>();

  constructor(
    private readonly outbox: Outbox,
    // A runtime reports under its own id after /clear; this maps it back to the spawn's
    private readonly owner: (sessionId: string) => string | undefined,
    private readonly warn: (event: string, fields: Record<string, unknown>) => void,
    private readonly budgetMs: (owner: string) => number | undefined,
    private readonly turnSettled: (owner: string) => void = () => {},
  ) {}

  // Held across a detach until decided, closed or expired; expiry is on the wall clock so a laptop that slept past it still closes
  gateToolCall(req: GateRequest): Promise<GateDecision> {
    const owner = this.owner(req.sessionId);
    const budget = owner && this.budgetMs(owner);
    if (!owner || !budget) return Promise.resolve({ allow: false, reason: 'Outpost has no session for this call' });
    // Not the toolUseId: Codex patches and ACP calls gate several files in turn under one
    const gate_id = randomUUID();
    const opened = Date.now();
    const frame: GateFrame = {
      t: 'gate', gate_id, req, opened_at: new Date(opened).toISOString(), expires_at: new Date(opened + budget).toISOString(),
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.closeGate(gate_id, 'expired'), budget);
      this.gates.set(gate_id, { frame, owner, resolve, timer });
      // While detached this sends nothing, and the next attach replays the gate
      this.outbox.live(frame);
    });
  }

  decide(gateId: string, allow: boolean, reason?: string): boolean {
    const open = this.gates.get(gateId);
    // A timer runs late after sleep, so a decide past the deadline expires the gate instead
    if (open && Date.parse(open.frame.expires_at) <= Date.now()) {
      this.closeGate(gateId, 'expired');
      return false;
    }
    const g = this.take(gateId);
    if (!g) return false;
    g.resolve(allow ? { allow: true } : { allow: false, ...(reason ? { reason } : {}) });
    return true;
  }

  closeGate(gateId: string, reason: GateCloseReason): void {
    const g = this.take(gateId);
    if (!g) return;
    this.outbox.live({ t: 'gate_expired', gate_id: gateId, session_id: g.owner, reason });
    g.resolve({ allow: false, reason: CLOSED[reason] });
  }

  closeSessionGates(owner: string, reason: GateCloseReason): void {
    for (const [id, g] of [...this.gates]) if (g.owner === owner) this.closeGate(id, reason);
  }

  openGates(): GateFrame[] {
    return [...this.gates.values()].map((g) => g.frame);
  }

  sweep(now = Date.now()): void {
    for (const [id, g] of [...this.gates]) if (Date.parse(g.frame.expires_at) <= now) this.closeGate(id, 'expired');
    for (const [id, c] of [...this.calls]) if (Date.parse(c.frame.expires_at) <= now) this.closeCall(id, 'expired');
  }

  private take(gateId: string): OpenGate | undefined {
    const g = this.gates.get(gateId);
    if (!g) return undefined;
    this.gates.delete(gateId);
    clearTimeout(g.timer);
    return g;
  }

  // Held across detaches like a gate; the daemon's ledger runs it once however often it is replayed
  mcpCall(owner: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const budget = this.budgetMs(owner);
    if (!budget) return Promise.reject(new Error('Outpost has no session for this call'));
    const frame: McpFrame = {
      t: 'mcp', call_id: randomUUID(), session_id: owner, tool, args, expires_at: new Date(Date.now() + budget).toISOString(),
    };
    // Measured now, so a replay can never throw on it
    try {
      encodeFrame(frame);
    } catch (e) {
      if (e instanceof FrameTooLarge) return Promise.reject(new Error('arguments too large to relay'));
      throw e;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.closeCall(frame.call_id, 'expired'), budget);
      const call: OpenCall = { frame, delivered: false, resolve, reject, timer };
      this.calls.set(frame.call_id, call);
      call.delivered = this.outbox.live(frame);
    });
  }

  // A second answer to the same call, from a replay answered twice, finds nothing
  answerMcp(callId: string, result: unknown, error?: string): void {
    const c = this.takeCall(callId);
    if (!c) return;
    if (typeof error === 'string') c.reject(new Error(error));
    else c.resolve(result);
  }

  closeCall(callId: string, reason: GateCloseReason): void {
    const c = this.takeCall(callId);
    c?.reject(new Error(c.delivered && reason === 'expired' ? MAY_HAVE_RUN : CLOSED[reason]));
  }

  // A delivered call stays open for its answer: a handler that stops its own session sends the stop first
  closeSessionCalls(owner: string, reason: GateCloseReason): void {
    for (const [id, c] of [...this.calls]) if (c.frame.session_id === owner && !c.delivered) this.closeCall(id, reason);
  }

  // The caller sends every frame returned, so each counts as delivered
  replayMcpCalls(): McpFrame[] {
    return [...this.calls.values()].map((c) => {
      c.delivered = true;
      return c.frame;
    });
  }

  private takeCall(callId: string): OpenCall | undefined {
    const c = this.calls.get(callId);
    if (!c) return undefined;
    this.calls.delete(callId);
    clearTimeout(c.timer);
    return c;
  }

  segment(sessionId: string, queuedSeed?: FirstTurnSeed): Promise<SegmentAnswer> {
    const call_id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(call_id, { resolve, reject });
      if (this.outbox.live({ t: 'segment', call_id, session_id: sessionId, ...(queuedSeed ? { queued_seed: queuedSeed } : {}) })) return;
      this.pending.delete(call_id);
      reject(new Error('Outpost daemon is not attached'));
    });
  }

  answer(callId: string, result: unknown): void {
    const p = this.pending.get(callId);
    if (!p) return;
    this.pending.delete(callId);
    const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
    const seed = r.seed === undefined ? undefined : (r.seed && typeof r.seed === 'object' ? r.seed : {}) as Record<string, unknown>;
    if (typeof r.id !== 'string' || (seed && (typeof seed.token !== 'string' || typeof seed.block !== 'string'))) {
      return p.reject(new Error(typeof r.error === 'string' ? r.error : 'malformed segment result'));
    }
    p.resolve({ id: r.id, ...(seed ? { seed: { token: seed.token as string, block: seed.block as string } } : {}) });
  }

  // A detach can't answer a segment in flight; gates stay open for the next attach
  failPending(): void {
    for (const p of this.pending.values()) p.reject(new Error('Outpost daemon detached'));
    this.pending.clear();
  }

  onToolFailed({ sessionId, ...r }: { sessionId: string; toolUseId?: string; tool: string; input: unknown; interrupted: boolean }): void {
    this.entry(sessionId, { k: 'tool_failed', ...r });
  }

  onToolCompleted({ sessionId, ...r }: { sessionId: string; tool: string; rawName: string; input: unknown; response: unknown }): void {
    this.entry(sessionId, { k: 'tool_completed', ...r });
  }

  onTurnEnded(sessionId: string): void {
    this.settle(sessionId);
    this.entry(sessionId, { k: 'turn_ended' });
  }

  onTurnFailed(sessionId: string, error: string, details?: string): void {
    this.settle(sessionId);
    this.entry(sessionId, { k: 'turn_failed', error, ...(details !== undefined ? { details } : {}) });
  }

  private settle(sessionId: string): void {
    const owner = this.owner(sessionId);
    if (owner) this.turnSettled(owner);
  }

  onUsage(sessionId: string, usage: UsageUpdate): void {
    this.entry(sessionId, { k: 'usage', usage });
  }

  entry(sessionId: string, e: OutEntry): void {
    const owner = this.owner(sessionId);
    if (owner) this.outbox.append(owner, e);
    else this.warn('relay_dropped', { session_id: sessionId, k: e.k });
  }
}
