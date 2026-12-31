import type { OutpostDb } from '../db/store.js';

export type PermissionOutcome = 'open' | 'granted-once' | 'denied' | 'external-write' | 'expired';

export interface PermissionRequestRow {
  id: string;
  sessionId: string;
  toolUseId?: string;
  action: string;
  stepId?: string;
  tool: string;
  input: unknown;
  reason?: string;
  cwd?: string;
  outcome: PermissionOutcome;
  verdictSource?: string;
  verdictReason?: string;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
}

interface Row {
  id: string; session_id: string; tool_use_id: string | null; action: string; step_id: string | null;
  tool: string; input: string; reason: string | null; cwd: string | null; outcome: PermissionOutcome;
  verdict_source: string | null; verdict_reason: string | null;
  created_at: number; expires_at: number; decided_at: number | null;
}

const COLUMNS = 'id, session_id, tool_use_id, action, step_id, tool, input, reason, cwd, outcome, verdict_source, verdict_reason, created_at, expires_at, decided_at';

// One row per action allowlist miss the gate turned into a request (or denied outright as an external write).
export class PermissionRequestsStore {
  constructor(private readonly db: OutpostDb) {}

  insert(r: PermissionRequestRow): void {
    this.db.write((tx) => tx.run(
      `INSERT INTO permission_requests (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [r.id, r.sessionId, r.toolUseId ?? null, r.action, r.stepId ?? null, r.tool, JSON.stringify(r.input ?? null),
        r.reason ?? null, r.cwd ?? null, r.outcome, r.verdictSource ?? null, r.verdictReason ?? null,
        r.createdAt, r.expiresAt, r.decidedAt ?? null],
    ));
  }

  findByCall(sessionId: string, toolUseId: string): PermissionRequestRow | undefined {
    const row = this.db.get<Row>(`SELECT ${COLUMNS} FROM permission_requests WHERE session_id = ? AND tool_use_id = ?`, [sessionId, toolUseId]);
    return row && fromRow(row);
  }

  listOpen(): PermissionRequestRow[] {
    return this.db.all<Row>(`SELECT ${COLUMNS} FROM permission_requests WHERE outcome = 'open'`).map(fromRow);
  }

  // Only an open row takes a verdict, so a request is decided at most once.
  decide(id: string, outcome: Exclude<PermissionOutcome, 'open'>, source: string, reason: string | undefined, at: number): void {
    this.db.write((tx) => tx.run(
      "UPDATE permission_requests SET outcome = ?, verdict_source = ?, verdict_reason = ?, decided_at = ? WHERE id = ? AND outcome = 'open'",
      [outcome, source, reason ?? null, at, id],
    ));
  }

  prune(before: number): void {
    this.db.write((tx) => tx.run("DELETE FROM permission_requests WHERE outcome != 'open' AND decided_at < ?", [before]));
  }
}

function fromRow(r: Row): PermissionRequestRow {
  return {
    id: r.id,
    sessionId: r.session_id,
    toolUseId: r.tool_use_id ?? undefined,
    action: r.action,
    stepId: r.step_id ?? undefined,
    tool: r.tool,
    input: JSON.parse(r.input),
    reason: r.reason ?? undefined,
    cwd: r.cwd ?? undefined,
    outcome: r.outcome,
    verdictSource: r.verdict_source ?? undefined,
    verdictReason: r.verdict_reason ?? undefined,
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
    decidedAt: r.decided_at === null ? undefined : Number(r.decided_at),
  };
}
