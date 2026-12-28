import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';
import type { Guard, Routing, RunOutcome, ScheduleRecord, ScheduleRun, Trigger, What } from './types.js';
import { normalizeWhat } from './types.js';

// Bounded per-schedule retention for the run log — recent runs are what the UI ("Recent runs"
// card, Runs history) needs; unbounded growth would make the table grow forever.
const MAX_RUNS_PER_SCHEDULE = 200;

interface Persisted {
  schedules?: ScheduleRecord[];
  runs?: ScheduleRun[];
}

export interface CreateScheduleInput {
  id?: string;
  name: string;
  enabled: boolean;
  trigger: Trigger;
  what: What;
  guards: Guard[];
  routing: Routing;
  preapprovals?: ScheduleRecord['preapprovals'];
  planReview?: ScheduleRecord['planReview'];
}

export type ScheduleUpdate = Partial<Pick<ScheduleRecord, 'name' | 'enabled' | 'trigger' | 'what' | 'guards' | 'routing' | 'preapprovals' | 'planReview'>>;

export interface StartRunInput {
  id?: string;
  outcome: RunOutcome;
  skipReason?: string;
  refs?: ScheduleRun['refs'];
  startedAt?: number;
}

export type RunUpdate = Partial<Omit<ScheduleRun, 'id' | 'scheduleId' | 'startedAt'>>;

export class SchedulesStore {
  private schedules = new Map<string, ScheduleRecord>();
  private runs = new Map<string, ScheduleRun>();
  // Insertion-ordered run ids per schedule, oldest first — drives MAX_RUNS_PER_SCHEDULE trim.
  private runOrder = new Map<string, string[]>();

  constructor(
    private readonly db: OutpostDb = openScratchDb(),
    private readonly newId: () => string = () => randomUUID(),
    private readonly now: () => number = () => Date.now(),
  ) {
    for (const row of db.all<{ doc: string }>('SELECT doc FROM schedules')) {
      const s = JSON.parse(row.doc) as ScheduleRecord;
      this.schedules.set(s.id, { ...s, what: normalizeWhat(s.what) });
    }
    for (const row of db.all<{ doc: string }>('SELECT doc FROM schedule_runs ORDER BY rowid')) {
      const r = JSON.parse(row.doc) as ScheduleRun;
      this.runs.set(r.id, r);
      const order = this.runOrder.get(r.scheduleId) ?? [];
      order.push(r.id);
      this.runOrder.set(r.scheduleId, order);
    }
  }

  // ── Schedules ──────────────────────────────────────────────

  list(): ScheduleRecord[] {
    return [...this.schedules.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): ScheduleRecord | undefined {
    return this.schedules.get(id);
  }

  create(input: CreateScheduleInput): ScheduleRecord {
    const now = this.now();
    const record: ScheduleRecord = {
      id: input.id ?? this.newId(),
      name: input.name,
      enabled: input.enabled,
      trigger: input.trigger,
      what: normalizeWhat(input.what),
      guards: input.guards,
      routing: input.routing,
      ...(input.preapprovals ? { preapprovals: input.preapprovals } : {}),
      ...(input.planReview ? { planReview: input.planReview } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.db.write((tx) => this.putSchedule(tx, record, true));
    this.schedules.set(record.id, record);
    return record;
  }

  // Seeds a builtin schedule at daemon startup. Idempotent on `record.id` so re-seeding on
  // every boot never clobbers a user's edits to timing/enabled state.
  ensureBuiltin(record: { id: string; name: string; trigger: Trigger; what: What; enabled?: boolean }): ScheduleRecord {
    const existing = this.get(record.id);
    if (existing) return existing;
    const now = this.now();
    const full: ScheduleRecord = {
      id: record.id,
      name: record.name,
      enabled: record.enabled ?? true,
      trigger: record.trigger,
      what: normalizeWhat(record.what),
      guards: [],
      routing: {},
      builtin: true,
      createdAt: now,
      updatedAt: now,
    };
    this.db.write((tx) => this.putSchedule(tx, full, true));
    this.schedules.set(full.id, full);
    return full;
  }

  update(id: string, patch: ScheduleUpdate): ScheduleRecord | null {
    const cur = this.schedules.get(id);
    if (!cur) return null;
    const next: ScheduleRecord = { ...cur, ...patch, updatedAt: this.now() };
    if (patch.what) next.what = normalizeWhat(patch.what);
    this.db.write((tx) => this.putSchedule(tx, next, false));
    this.schedules.set(id, next);
    return next;
  }

  setEnabled(id: string, enabled: boolean): ScheduleRecord | null {
    return this.update(id, { enabled });
  }

  duplicate(id: string): ScheduleRecord | null {
    const cur = this.schedules.get(id);
    if (!cur) return null;
    // Duplicated schedules start paused — two active copies of the same automation firing
    // in parallel is very likely a mistake, not intent.
    return this.create({
      name: `${cur.name} copy`,
      enabled: false,
      trigger: cur.trigger,
      what: cur.what,
      guards: cur.guards,
      routing: cur.routing,
    });
  }

  remove(id: string): boolean {
    if (!this.schedules.has(id)) return false;
    this.db.write((tx) => {
      tx.run('DELETE FROM schedule_runs WHERE schedule_id = ?', [id]);
      tx.run('DELETE FROM schedules WHERE id = ?', [id]);
    });
    this.schedules.delete(id);
    for (const runId of this.runOrder.get(id) ?? []) this.runs.delete(runId);
    this.runOrder.delete(id);
    return true;
  }

  // ── Runs ───────────────────────────────────────────────────

  startRun(scheduleId: string, input: StartRunInput): ScheduleRun | null {
    if (!this.schedules.has(scheduleId)) return null;
    const run: ScheduleRun = {
      id: input.id ?? this.newId(),
      scheduleId,
      startedAt: input.startedAt ?? this.now(),
      outcome: input.outcome,
      skipReason: input.skipReason,
      refs: input.refs,
      finishedAt: input.outcome === 'skipped' ? (input.startedAt ?? this.now()) : undefined,
    };
    const order = [...(this.runOrder.get(scheduleId) ?? []), run.id];
    const evicted = order.splice(0, Math.max(0, order.length - MAX_RUNS_PER_SCHEDULE));
    this.db.write((tx) => {
      tx.run('INSERT INTO schedule_runs (id, schedule_id, started_at, doc) VALUES (?, ?, ?, ?)',
        [run.id, scheduleId, run.startedAt, JSON.stringify(run)]);
      for (const id of evicted) tx.run('DELETE FROM schedule_runs WHERE id = ?', [id]);
    });
    this.runs.set(run.id, run);
    for (const id of evicted) this.runs.delete(id);
    this.runOrder.set(scheduleId, order);
    return run;
  }

  updateRun(runId: string, patch: RunUpdate): ScheduleRun | null {
    const cur = this.runs.get(runId);
    if (!cur) return null;
    const next: ScheduleRun = { ...cur, ...patch };
    // UPDATE, never REPLACE: a run's rowid is its place in runOrder.
    this.db.write((tx) => tx.run('UPDATE schedule_runs SET doc = ? WHERE id = ?', [JSON.stringify(next), runId]));
    this.runs.set(runId, next);
    return next;
  }

  getRun(runId: string): ScheduleRun | undefined {
    return this.runs.get(runId);
  }

  findRunByRef(ref: { jobId?: string; sessionId?: string }): ScheduleRun | undefined {
    if (!ref.jobId && !ref.sessionId) return undefined;
    for (const run of this.runs.values()) {
      if (ref.jobId && run.refs?.jobId === ref.jobId) return run;
      if (ref.sessionId && run.refs?.sessionId === ref.sessionId) return run;
    }
    return undefined;
  }

  listRuns(scheduleId: string, limit?: number): ScheduleRun[] {
    const ids = this.runOrder.get(scheduleId) ?? [];
    const runs = ids.map((id) => this.runs.get(id)).filter((r): r is ScheduleRun => !!r);
    runs.sort((a, b) => b.startedAt - a.startedAt);
    return limit ? runs.slice(0, limit) : runs;
  }

  lastRun(scheduleId: string, opts?: { excludeSkipped?: boolean }): ScheduleRun | undefined {
    const runs = this.listRuns(scheduleId);
    if (!opts?.excludeSkipped) return runs[0];
    return runs.find((r) => r.outcome !== 'skipped');
  }

  private putSchedule(tx: OutpostDb, s: ScheduleRecord, insert: boolean): void {
    if (insert) tx.run('INSERT INTO schedules (id, created_at, updated_at, doc) VALUES (?, ?, ?, ?)', [s.id, s.createdAt, s.updatedAt, JSON.stringify(s)]);
    else tx.run('UPDATE schedules SET updated_at = ?, doc = ? WHERE id = ?', [s.updatedAt, JSON.stringify(s), s.id]);
  }
}

export function schedulesImport(runtimeDir: string): LegacyImport<Required<Persisted>> {
  const path = join(runtimeDir, 'schedules', 'index.json');
  return {
    store: 'schedules',
    files: [path],
    // Fatal: a store started empty gets its builtins seeded, and this import's INSERT OR IGNORE would then keep those over the user's edited ones.
    fatal: true,
    parse: (raw) => {
      const p = JSON.parse(raw.get(path)!) as Persisted | null;
      if (!p || typeof p !== 'object' || (p.schedules !== undefined && !Array.isArray(p.schedules)) || (p.runs !== undefined && !Array.isArray(p.runs))) {
        throw new Error('schedules/index.json is not { schedules?: [], runs?: [] }');
      }
      return { schedules: p.schedules ?? [], runs: p.runs ?? [] };
    },
    insert: (tx, { schedules, runs }) => {
      for (const s of schedules) {
        tx.run('INSERT OR IGNORE INTO schedules (id, created_at, updated_at, doc) VALUES (?, ?, ?, ?)', [s.id, s.createdAt, s.updatedAt, JSON.stringify(s)]);
      }
      for (const r of runs) {
        tx.run('INSERT OR IGNORE INTO schedule_runs (id, schedule_id, started_at, doc) VALUES (?, ?, ?, ?)', [r.id, r.scheduleId, r.startedAt, JSON.stringify(r)]);
      }
    },
  };
}
