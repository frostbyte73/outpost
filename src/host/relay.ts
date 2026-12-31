import { randomUUID } from 'node:crypto';
import type { FirstTurnSeed, GateDecision, GateRequest, RuntimeHost, UsageUpdate } from '../runtime/types.js';
import type { Outbox } from './outbox.js';
import type { OutEntry } from './protocol.js';

const DETACHED: GateDecision = { allow: false, reason: 'Outpost daemon is not attached' };

// No seed when no turn is queued yet: the daemon's next turn carries one
export interface SegmentAnswer { id: string; seed?: FirstTurnSeed }

type Pending =
  | { kind: 'gate'; resolve: (d: GateDecision) => void }
  | { kind: 'segment'; resolve: (s: SegmentAnswer) => void; reject: (e: Error) => void };

// The RuntimeHost runtimes see inside the host: callbacks become outbox entries, gates ask the attached daemon.
export class Relay implements RuntimeHost {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly outbox: Outbox,
    // A runtime reports under its own id after /clear; this maps it back to the spawn's
    private readonly owner: (sessionId: string) => string | undefined,
    private readonly warn: (event: string, fields: Record<string, unknown>) => void,
  ) {}

  gateToolCall(req: GateRequest): Promise<GateDecision> {
    const call_id = randomUUID();
    return new Promise((resolve) => {
      this.pending.set(call_id, { kind: 'gate', resolve });
      if (this.outbox.live({ t: 'gate', call_id, req })) return;
      this.pending.delete(call_id);
      resolve(DETACHED);
    });
  }

  segment(sessionId: string, queuedSeed?: FirstTurnSeed): Promise<SegmentAnswer> {
    const call_id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(call_id, { kind: 'segment', resolve, reject });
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
    if (p.kind === 'gate') {
      return p.resolve(r.allow === true ? { allow: true } : { allow: false, ...(typeof r.reason === 'string' ? { reason: r.reason } : {}) });
    }
    const seed = r.seed === undefined ? undefined : (r.seed && typeof r.seed === 'object' ? r.seed : {}) as Record<string, unknown>;
    if (typeof r.id !== 'string' || (seed && (typeof seed.token !== 'string' || typeof seed.block !== 'string'))) {
      return p.reject(new Error(typeof r.error === 'string' ? r.error : 'malformed segment result'));
    }
    p.resolve({ id: r.id, ...(seed ? { seed: { token: seed.token as string, block: seed.block as string } } : {}) });
  }

  // A detach can never answer what's in flight, so every gate denies
  failPending(): void {
    for (const p of this.pending.values()) {
      if (p.kind === 'gate') p.resolve(DETACHED);
      else p.reject(new Error('Outpost daemon detached'));
    }
    this.pending.clear();
  }

  onToolFailed({ sessionId, ...r }: { sessionId: string; toolUseId?: string; tool: string; input: unknown; interrupted: boolean }): void {
    this.entry(sessionId, { k: 'tool_failed', ...r });
  }

  onToolCompleted({ sessionId, ...r }: { sessionId: string; tool: string; rawName: string; input: unknown; response: unknown }): void {
    this.entry(sessionId, { k: 'tool_completed', ...r });
  }

  onTurnEnded(sessionId: string): void {
    this.entry(sessionId, { k: 'turn_ended' });
  }

  onTurnFailed(sessionId: string, error: string, details?: string): void {
    this.entry(sessionId, { k: 'turn_failed', error, ...(details !== undefined ? { details } : {}) });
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
