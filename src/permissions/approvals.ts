import { randomUUID } from 'node:crypto';
import type { OutpostDb } from '../db/store.js';

export interface ApprovalRequest {
  sessionId: string;
  // Canonical tool name; the PWA keys behavior on it and shows `toolName`, the runtime's own.
  tool: string;
  toolName: string;
  toolInput: unknown;
  // Lets an Approve decision be linked to the tool_call item it gated
  toolUseId?: string;
  // Set for a subagent's call; routes the approval into the agents feed
  agentId?: string;
  agentType?: string;
  // A decision after this would reach a host gate that has already denied the call.
  expiresAt?: number;
}

export interface Decision {
  allow: boolean;
  reason?: string;
}

export interface PendingApproval extends ApprovalRequest {
  id: string;
  enqueuedAt: number;
  // Loaded at boot: the hook call that raised it died with the previous daemon.
  restored?: boolean;
}

interface PendingInternal {
  request: PendingApproval;
  // Absent for a restored approval: nothing is waiting on the answer any more.
  resolve?: (d: Decision) => void;
  timer: NodeJS.Timeout;
}

const TIMEOUT_REASON = 'Approval timed out — re-prompt to retry';
const SUPERSEDED_REASON = 'Superseded by a new approval for the same call';
const GRANT_TTL_MS = 24 * 60 * 60 * 1000;

// The exact input minus Bash's `description`, which a retry rewrites; elsewhere it can be the payload.
function inputKey(tool: string, input: unknown): string {
  const decisive = tool === 'shell' && input && typeof input === 'object' && !Array.isArray(input)
    ? Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'description'))
    : input;
  return JSON.stringify(decisive ?? null, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
    : v));
}

// The turn that carries a user's decision on a restored approval to its session, if it needs one.
export function restoredDecisionTurn(a: PendingApproval, d: Decision): string | undefined {
  const answer = (a.tool === 'ask_user' || a.tool === 'exit_plan_mode') && typeof d.reason === 'string' && d.reason.trim()
    ? d.reason : undefined;
  const whose = a.agentId ? `A ${a.agentType ?? 'subagent'} subagent's ${a.toolName} call` : `Your ${a.toolName} call`;
  if (answer) return `${whose} was waiting on the user when the daemon restarted. Their answer: ${answer}`;
  if (!d.allow) return undefined;
  return `${whose} was awaiting approval when the daemon restarted. It is now approved — ${a.agentId ? 're-run that step' : 'retry that exact call'}.`;
}

export class ApprovalQueue {
  private pending = new Map<string, PendingInternal>();
  // Resolved rows whose delete failed: a survivor would be restored at boot for a call that already ran.
  private undeleted = new Set<string>();
  private readonly timeoutMs: number;
  private readonly db: OutpostDb;
  private readonly now: () => number;
  onEnqueue: (a: PendingApproval) => void = () => {};
  // Fires for every resolution — user decide AND server timeout. Receives the full
  // approval so the daemon can notify clients about subagent approvals (agentId), surface
  // the correct sessionId, etc., even though the queue has already removed the entry.
  onResolve: (a: PendingApproval, d: Decision) => void = () => {};
  // A user's decision on a restored approval, after any grant it leaves is stored.
  onRestoredDecision: (a: PendingApproval, d: Decision) => void = () => {};

  constructor(opts: { timeoutMs: number; db: OutpostDb; now?: () => number }) {
    this.timeoutMs = opts.timeoutMs;
    this.db = opts.db;
    this.now = opts.now ?? Date.now;
    for (const r of this.db.all<{ id: string; doc: string }>('SELECT id, doc FROM pending_approvals ORDER BY enqueued_at')) {
      let approval: PendingApproval;
      try {
        approval = { ...(JSON.parse(r.doc) as PendingApproval), restored: true };
      } catch {
        console.warn(`[approvals] dropping unreadable pending approval ${r.id}`);
        this.db.write((tx) => tx.run('DELETE FROM pending_approvals WHERE id = ?', [r.id]));
        continue;
      }
      this.arm(approval, undefined);
    }
  }

  // A restored card for the same call is retired here: approving both would run it twice.
  enqueue(req: ApprovalRequest): Promise<Decision> {
    return new Promise<Decision>((resolve) => {
      const approval: PendingApproval = { id: randomUUID(), enqueuedAt: this.now(), ...req };
      const key = inputKey(req.tool, req.toolInput);
      const superseded = [...this.pending.values()].filter((p) => !p.resolve
        && p.request.sessionId === req.sessionId && p.request.tool === req.tool
        && inputKey(p.request.tool, p.request.toolInput) === key);
      this.write((tx) => {
        tx.run('INSERT INTO pending_approvals (id, session_id, enqueued_at, doc) VALUES (?, ?, ?, ?)',
          [approval.id, approval.sessionId, approval.enqueuedAt, JSON.stringify(approval)]);
        for (const p of superseded) tx.run('DELETE FROM pending_approvals WHERE id = ?', [p.request.id]);
      });
      for (const p of superseded) {
        clearTimeout(p.timer);
        this.pending.delete(p.request.id);
        this.onResolve(p.request, { allow: false, reason: SUPERSEDED_REASON });
      }
      this.arm(approval, resolve);
      this.onEnqueue(approval);
    });
  }

  // `system` marks a decision no user made (a runtime switch), which never reaches onRestoredDecision.
  decide(id: string, decision: Decision, by: 'user' | 'system' = 'user'): void {
    const entry = this.pending.get(id);
    // A timer stalls through a laptop sleep, and a decision past the deadline would answer a gate the host already denied.
    if (entry && this.now() >= this.deadline(entry.request)) {
      return this.resolveInternal(id, { allow: false, reason: TIMEOUT_REASON }, false);
    }
    this.resolveInternal(id, decision, by === 'user');
  }

  deadline(a: PendingApproval): number {
    const own = a.enqueuedAt + this.timeoutMs;
    return Number.isFinite(a.expiresAt) ? Math.min(own, a.expiresAt!) : own;
  }

  // Nothing approved after this may reach the session.
  retireSession(sessionId: string, reason: string): void {
    for (const p of [...this.pending.values()]) {
      if (p.request.sessionId === sessionId) this.resolveInternal(p.request.id, { allow: false, reason }, false);
    }
    try {
      this.write((tx) => tx.run('DELETE FROM approval_grants WHERE session_id = ?', [sessionId]));
    } catch (e) {
      console.warn(`[approvals] could not drop the grants of ${sessionId.slice(0, 8)}: ${(e as Error).message}`);
    }
  }

  // A replayed gate answering a restored card: the decision now reaches the live call, so no grant and no retry turn
  adopt(sessionId: string, toolUseId: string, expiresAt?: number): Promise<Decision> | undefined {
    const p = this.find(sessionId, toolUseId);
    if (!p || p.resolve) return undefined;
    delete p.request.restored;
    if (expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt < this.deadline(p.request)) {
      p.request.expiresAt = expiresAt;
      clearTimeout(p.timer);
      p.timer = this.timer(p.request);
      try {
        this.write((tx) => tx.run('UPDATE pending_approvals SET doc = ? WHERE id = ?', [JSON.stringify(p.request), p.request.id]));
      } catch (e) {
        console.warn(`[approvals] could not record the deadline of ${p.request.id}: ${(e as Error).message}`);
      }
    }
    return new Promise((resolve) => { p.resolve = resolve; });
  }

  retireCall(sessionId: string, toolUseId: string, reason: string): void {
    const p = this.find(sessionId, toolUseId);
    if (p) this.resolveInternal(p.request.id, { allow: false, reason }, false);
  }

  private find(sessionId: string, toolUseId: string): PendingInternal | undefined {
    return [...this.pending.values()].find((p) => p.request.sessionId === sessionId && p.request.toolUseId === toolUseId);
  }

  listPending(): PendingApproval[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  // Spends the grant an Approve on a restored approval left for this exact call.
  consumeGrant(sessionId: string, tool: string, input: unknown): boolean {
    const now = this.now();
    const key = inputKey(tool, input);
    return this.write((tx) => {
      tx.run('DELETE FROM approval_grants WHERE expires_at <= ?', [now]);
      const row = tx.get<{ id: string }>(
        'SELECT id FROM approval_grants WHERE session_id = ? AND tool = ? AND input_key = ? LIMIT 1', [sessionId, tool, key]);
      if (row) tx.run('DELETE FROM approval_grants WHERE id = ?', [row.id]);
      return !!row;
    });
  }

  private write<T>(fn: (tx: OutpostDb) => T): T {
    const out = this.db.write((tx) => {
      for (const id of this.undeleted) tx.run('DELETE FROM pending_approvals WHERE id = ?', [id]);
      return fn(tx);
    });
    this.undeleted.clear();
    return out;
  }

  private arm(approval: PendingApproval, resolve: ((d: Decision) => void) | undefined): void {
    this.pending.set(approval.id, { request: approval, resolve, timer: this.timer(approval) });
  }

  private timer(approval: PendingApproval): NodeJS.Timeout {
    return setTimeout(() => this.resolveInternal(approval.id, { allow: false, reason: TIMEOUT_REASON }, false),
      Math.max(0, this.deadline(approval) - this.now()));
  }

  // In memory first: this runs from a timer and from WS handlers, where a db throw would take the daemon down.
  private resolveInternal(id: string, decision: Decision, byUser: boolean): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    const approval = entry.request;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve?.(decision);
    const grant = !entry.resolve && decision.allow;
    let recorded = true;
    try {
      this.write((tx) => {
        tx.run('DELETE FROM pending_approvals WHERE id = ?', [id]);
        if (grant) {
          tx.run('INSERT INTO approval_grants (id, session_id, tool, input_key, expires_at) VALUES (?, ?, ?, ?, ?)',
            [randomUUID(), approval.sessionId, approval.tool, inputKey(approval.tool, approval.toolInput), this.now() + GRANT_TTL_MS]);
        }
      });
    } catch (e) {
      recorded = false;
      this.undeleted.add(id);
      console.warn(`[approvals] could not record the resolution of ${id}: ${(e as Error).message}`);
    }
    this.onResolve(approval, decision);
    // Without its grant, a restored approval's retry would only raise a new card.
    if (!entry.resolve && byUser && (recorded || !grant)) this.onRestoredDecision(approval, decision);
  }
}
