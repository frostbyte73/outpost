import { randomUUID } from 'node:crypto';
import { actionMissReason } from './gate.js';
import type { GateDecision, GateRequest } from '../runtime/types.js';
import type { PermissionOutcome, PermissionRequestRow, PermissionRequestsStore } from '../storage/permission-requests-store.js';

export type PermissionVerdict = { allow: boolean; reason?: string; source: string };
export type PermissionResolver = (r: PermissionRequestRow) => Promise<PermissionVerdict>;
export interface RequestContext { action: string; stepId?: string; cwd?: string }

export interface PermissionRequestsDeps {
  store: PermissionRequestsStore;
  resolver: PermissionResolver;
  timeoutMs: number;
  // Keeps the improvement loop's evidence when the store can't hold the request.
  recordDenial: (req: GateRequest, ctx: RequestContext) => void;
  now?: () => number;
  log?: (msg: string) => void;
}

const RETAIN_MS = 30 * 24 * 3600_000;
export const EXPIRED_REASON = 'Permission request expired before it was decided.';

type Verdict = { outcome: Exclude<PermissionOutcome, 'open'>; source: string; reason?: string };
const EXPIRED: Verdict = { outcome: 'expired', source: 'deadline', reason: EXPIRED_REASON };

// Keyed on (session, toolUseId), so a host gate replayed after a daemon restart adopts its request instead of opening another.
export class PermissionRequests {
  // Also holds a settled decision whose commit failed, until its deadline, so this boot never decides it twice.
  private readonly live = new Map<string, Promise<GateDecision>>();
  // Open rows left by a previous boot, expired at their deadline unless a replayed gate adopts them first.
  private readonly orphans = new Map<string, NodeJS.Timeout>();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  constructor(private readonly d: PermissionRequestsDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? ((m) => console.warn(`[permission-requests] ${m}`));
    try {
      d.store.prune(this.now() - RETAIN_MS);
    } catch (e) {
      this.log(`prune failed: ${(e as Error).message}`);
    }
    try {
      for (const row of d.store.listOpen()) this.sweep(row);
    } catch (e) {
      this.log(`boot sweep failed: ${(e as Error).message}`);
    }
  }

  // Synchronous up to the live entry, so a duplicate call in the same tick finds it.
  open(req: GateRequest, ctx: RequestContext): Promise<GateDecision> {
    const key = req.toolUseId ? `${req.sessionId}\u0000${req.toolUseId}` : undefined;
    const live = key ? this.live.get(key) : undefined;
    if (live) return live;
    let row: PermissionRequestRow;
    try {
      const found = req.toolUseId ? this.d.store.findByCall(req.sessionId, req.toolUseId) : undefined;
      if (found && found.outcome !== 'open') return Promise.resolve(toDecision(found.outcome, found.verdictReason));
      if (found) {
        clearTimeout(this.orphans.get(found.id));
        this.orphans.delete(found.id);
        row = found;
      } else {
        row = this.newRow(req, ctx, 'open');
        this.d.store.insert(row);
      }
    } catch (e) {
      this.log(`could not open a request for ${req.rawName}: ${(e as Error).message}`);
      try {
        this.d.recordDenial(req, ctx);
      } catch (e2) {
        this.log(`could not record the denial for ${req.rawName}: ${(e2 as Error).message}`);
      }
      return Promise.resolve({ allow: false, reason: actionMissReason(ctx.action) });
    }
    const settled = this.settle(row);
    const p = settled.then((s) => s.decision);
    if (key) {
      this.live.set(key, p);
      void settled.then((s) => {
        if (s.committed) this.live.delete(key);
        else setTimeout(() => this.live.delete(key), Math.max(0, row.expiresAt - this.now())).unref();
      });
    }
    return p;
  }

  // A deterministic external write is denied without ever being open; the row is its evidence.
  recordExternalWrite(req: GateRequest, ctx: RequestContext, reason: string): void {
    try {
      if (req.toolUseId && this.d.store.findByCall(req.sessionId, req.toolUseId)) return;
      this.d.store.insert({
        ...this.newRow(req, ctx, 'external-write'),
        verdictSource: 'classifier', verdictReason: reason, decidedAt: this.now(),
      });
    } catch (e) {
      this.log(`could not record an external write for ${req.rawName}: ${(e as Error).message}`);
    }
  }

  private sweep(row: PermissionRequestRow): void {
    const wait = row.expiresAt - this.now();
    if (wait <= 0) {
      this.commit(row.id, EXPIRED);
      return;
    }
    const timer = setTimeout(() => {
      this.orphans.delete(row.id);
      this.commit(row.id, EXPIRED);
    }, wait).unref();
    this.orphans.set(row.id, timer);
  }

  // Never rejects: a resolver throw is a deny with today's reason, and the denial is not recorded a second time.
  private async settle(row: PermissionRequestRow): Promise<{ decision: GateDecision; committed: boolean }> {
    const wait = row.expiresAt - this.now();
    let verdict = EXPIRED;
    if (wait > 0) {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), wait).unref();
      });
      try {
        const v = await Promise.race([this.d.resolver(row), deadline]);
        if (v) verdict = { outcome: v.allow ? 'granted-once' : 'denied', source: v.source, reason: v.reason };
      } catch (e) {
        this.log(`resolver failed on ${row.id}: ${(e as Error).message}`);
        verdict = { outcome: 'denied', source: 'error', reason: actionMissReason(row.action) };
      } finally {
        clearTimeout(timer);
      }
    }
    return { decision: toDecision(verdict.outcome, verdict.reason), committed: this.commit(row.id, verdict) };
  }

  private commit(id: string, v: Verdict): boolean {
    try {
      this.d.store.decide(id, v.outcome, v.source, v.reason, this.now());
      return true;
    } catch (e) {
      this.log(`could not record the verdict on ${id}: ${(e as Error).message}`);
      return false;
    }
  }

  private newRow(req: GateRequest, ctx: RequestContext, outcome: PermissionOutcome): PermissionRequestRow {
    const now = this.now();
    const own = now + this.d.timeoutMs;
    const description = (req.input as { description?: unknown } | null)?.description;
    return {
      id: randomUUID(),
      sessionId: req.sessionId,
      toolUseId: req.toolUseId,
      action: ctx.action,
      stepId: ctx.stepId,
      tool: req.rawName,
      input: req.input,
      reason: typeof description === 'string' ? description : undefined,
      cwd: ctx.cwd,
      outcome,
      createdAt: now,
      expiresAt: Number.isFinite(req.expiresAt) ? Math.min(own, req.expiresAt!) : own,
    };
  }
}

function toDecision(outcome: PermissionOutcome, reason?: string): GateDecision {
  return outcome === 'granted-once' ? { allow: true } : { allow: false, ...(reason ? { reason } : {}) };
}
