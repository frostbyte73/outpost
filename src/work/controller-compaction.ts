import type { RuntimeId, TurnInput } from '../runtime/types.js';

// Inside the session reaper's 15 minutes, so the compaction always reads a warm cache
const COMPACT_AFTER_MS = 10 * 60_000;
const COMPACT_SETTLE_MS = 5 * 60_000;
const COMPACT_MIN_TOKENS = 250_000;
const COMPACT_PROMPT = '/compact Keep the current phase, what the step is waiting on, and any reasoning not yet written to memo or artifacts.';

export interface CompactorDeps {
  isParkedController: (sessionId: string) => boolean;
  mayCompact: () => boolean;
  isLive: (sessionId: string) => boolean;
  isWorking: (sessionId: string) => boolean;
  runtimeOf: (sessionId: string) => RuntimeId;
  sendTurn: (sessionId: string, turn: TurnInput) => void;
  close: (sessionId: string) => Promise<void>;
  contextTokens: (sessionId: string) => number | undefined;
  endTurn: (sessionId: string) => void;
  onSettled: (sessionId: string) => void;
}

interface Compaction {
  startedAt: number;
  fallback: NodeJS.Timeout;
  foreignTurn: boolean;
  closing: boolean;
  done: () => void;
  settled: Promise<void>;
}

// Compacts a parked controller's session while its cache is warm, without it counting as a controller round
export class ControllerCompactor {
  private readonly armed = new Map<string, NodeJS.Timeout>();
  private readonly inFlight = new Map<string, Compaction>();
  private sending?: string;

  constructor(private readonly d: CompactorDeps) {}

  noteTurnEnded(sessionId: string): void {
    clearTimeout(this.armed.get(sessionId));
    const t = setTimeout(() => {
      this.armed.delete(sessionId);
      this.fire(sessionId);
    }, COMPACT_AFTER_MS);
    t.unref?.();
    this.armed.set(sessionId, t);
  }

  // A turn queued behind /compact owns the session once /compact ends, so settling must not end it
  noteTurnStart(sessionId: string): void {
    const c = this.inFlight.get(sessionId);
    if (c && this.sending !== sessionId) c.foreignTurn = true;
  }

  idle(sessionId: string): Promise<void> {
    return this.inFlight.get(sessionId)?.settled ?? Promise.resolve();
  }

  ownsTurn(sessionId: string): boolean {
    return this.inFlight.has(sessionId);
  }

  settle(sessionId: string, why: string): void {
    const c = this.inFlight.get(sessionId);
    if (!c || c.closing) return;
    this.finish(sessionId, c);
    if (!c.foreignTurn && this.d.isWorking(sessionId)) this.d.endTurn(sessionId);
    console.log(`[compact] session=${sessionId.slice(0, 8)} settled (${why}) in ${Date.now() - c.startedAt}ms`);
    this.d.onSettled(sessionId);
  }

  abandon(sessionId: string): void {
    clearTimeout(this.armed.get(sessionId));
    this.armed.delete(sessionId);
    const c = this.inFlight.get(sessionId);
    if (c) this.finish(sessionId, c);
  }

  private finish(sessionId: string, c: Compaction): void {
    clearTimeout(c.fallback);
    this.inFlight.delete(sessionId);
    c.done();
  }

  private fire(sessionId: string): void {
    const tokens = this.d.contextTokens(sessionId) ?? 0;
    if (tokens < COMPACT_MIN_TOKENS) return;
    if (!this.d.isParkedController(sessionId) || !this.d.mayCompact() || this.d.runtimeOf(sessionId) !== 'claude'
        || !this.d.isLive(sessionId) || this.d.isWorking(sessionId)) {
      console.log(`[compact] session=${sessionId.slice(0, 8)} tokens=${tokens} skipped: not parked, idle and allowed`);
      return;
    }
    let done!: () => void;
    const settled = new Promise<void>((resolve) => { done = resolve; });
    const fallback = setTimeout(() => {
      const c = this.inFlight.get(sessionId);
      console.warn(`[compact] session=${sessionId.slice(0, 8)} reported no result; closing the session`);
      if (c) c.closing = true;
      void this.d.close(sessionId).finally(() => {
        this.abandon(sessionId);
        this.d.onSettled(sessionId);
      }).catch((e) => console.warn(`[compact] session=${sessionId.slice(0, 8)} close failed: ${(e as Error).message}`));
    }, COMPACT_SETTLE_MS);
    fallback.unref?.();
    this.inFlight.set(sessionId, { startedAt: Date.now(), fallback, foreignTurn: false, closing: false, done, settled });
    console.log(`[compact] session=${sessionId.slice(0, 8)} tokens=${tokens} started`);
    this.sending = sessionId;
    try {
      this.d.sendTurn(sessionId, { text: COMPACT_PROMPT });
    } catch (e) {
      console.warn(`[compact] session=${sessionId.slice(0, 8)} send failed: ${(e as Error).message}`);
      this.settle(sessionId, 'send-failed');
    } finally {
      this.sending = undefined;
    }
  }
}
