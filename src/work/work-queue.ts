import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { JobEvent, JobRecord } from './work-types.js';
import { migrateJob } from '../storage/jobs-migrate.js';
import { listLegacyDir, openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';
import { deleteJobDecisions } from '../decisions/store.js';

export type QueueEvent =
  | { kind: 'upsert'; jobId: string; job: JobRecord }
  | { kind: 'delete'; jobId: string };

const EVENT_KIND_RENAMES: Record<string, string> = {
  planner_started: 'orchestrator_started',
  planner_reopened: 'orchestrator_reopened',
};

// One-time migration of legacy planner-named fields to their orchestrator
// equivalents. Idempotent — already-migrated records are returned unchanged
// with `changed: false` so callers can skip the re-persist/re-index work.
export function migrateJobRecord(raw: any): { job: JobRecord; changed: boolean } {
  let changed = false;
  const job = { ...raw };

  if (job.plannerSessionId !== undefined) {
    changed = true;
    if (job.orchestratorSessionId === undefined) job.orchestratorSessionId = job.plannerSessionId;
    delete job.plannerSessionId;
  }

  if (job.plannerAction !== undefined) {
    changed = true;
    if (job.orchestratorAction === undefined) job.orchestratorAction = job.plannerAction;
    delete job.plannerAction;
  }
  if (job.orchestratorAction === 'meta.plan-job') {
    job.orchestratorAction = 'meta.orchestrate';
    changed = true;
  }

  if (job.autoReplanCount !== undefined) {
    delete job.autoReplanCount;
    changed = true;
  }

  if (Array.isArray(job.events)) {
    const migratedEvents = job.events.map((ev: any) => {
      const renamedKind = EVENT_KIND_RENAMES[ev?.kind];
      const renamedWho = ev?.who === 'planner' ? 'orchestrator' : ev?.who;
      if (renamedKind === undefined && renamedWho === ev?.who) return ev;
      changed = true;
      return { ...ev, ...(renamedKind !== undefined ? { kind: renamedKind } : {}), who: renamedWho };
    });
    job.events = migratedEvents;
  }

  return { job: job as JobRecord, changed };
}

const UPSERT_JOB = `INSERT INTO jobs (id, state, source, created_at, updated_at, doc) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET state = excluded.state, source = excluded.source,
    created_at = excluded.created_at, updated_at = excluded.updated_at, doc = excluded.doc`;

function jobParams(job: JobRecord) {
  return [job.id, job.state, job.source, job.createdAt, job.updatedAt, JSON.stringify(job)];
}

// job_events keeps every event; the record keeps only the newest.
function insertEvent(tx: OutpostDb, jobId: string, ev: JobEvent): void {
  tx.run('INSERT OR IGNORE INTO job_events (job_id, event_id, at, event) VALUES (?, ?, ?, ?)',
    [jobId, ev.id, ev.at, JSON.stringify(ev)]);
}

export class JobQueue {
  private readonly dir: string;
  private readonly index = new Map<string, JobRecord>();
  private readonly subscribers = new Set<(ev: QueueEvent) => void>();
  private _lastLinearSyncAt: number | undefined;

  constructor(rootDir: string, private readonly db: OutpostDb = openScratchDb()) {
    this.dir = join(rootDir, 'jobs');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const row of db.all<{ id: string; doc: string }>('SELECT id, doc FROM jobs')) {
      try {
        const { job } = migrateJobRecord(JSON.parse(row.doc));
        this.migrateEnvelopeDir(job.id);
        // In memory only, until a normal write naturally rewrites the record.
        this.index.set(job.id, migrateJob(job));
      } catch (e) {
        console.warn(`[work] skipping unreadable job row ${row.id}: ${(e as Error).message}`);
      }
    }
    const meta = db.get<{ last_linear_sync_at: number | bigint | null }>('SELECT last_linear_sync_at FROM jobs_meta WHERE id = 1');
    if (meta?.last_linear_sync_at != null) this._lastLinearSyncAt = Number(meta.last_linear_sync_at);
  }

  // A spawn-time snapshot next to the orchestrator envelope (writeJobSnapshot); the record itself lives in outpost.db.
  jobFile(id: string) { return join(this.dir, id, 'orchestrator', 'job.json'); }

  // Legacy on-disk envelope dirs were named `planner/`; best-effort rename to
  // `orchestrator/` so new spawns and this record agree on the layout.
  private migrateEnvelopeDir(jobId: string): void {
    const legacy = join(this.dir, jobId, 'planner');
    const current = join(this.dir, jobId, 'orchestrator');
    if (!existsSync(legacy) || existsSync(current)) return;
    try {
      renameSync(legacy, current);
    } catch (e) {
      console.warn(`[work] could not migrate envelope dir for job ${jobId}: ${(e as Error).message}`);
    }
  }

  get(id: string): JobRecord | undefined { return this.index.get(id); }

  list(): JobRecord[] {
    return [...this.index.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  upsert(job: JobRecord): JobRecord {
    const seen = new Set((this.index.get(job.id)?.events ?? []).map((e) => e.id));
    this.db.write((tx) => {
      tx.run(UPSERT_JOB, jobParams(job));
      for (const ev of job.events ?? []) if (!seen.has(ev.id)) insertEvent(tx, job.id, ev);
    });
    this.index.set(job.id, job);
    for (const cb of this.subscribers) cb({ kind: 'upsert', jobId: job.id, job });
    return job;
  }

  // Atomic read-modify-write. Returns the new job (or undefined if not found).
  // Bumps updatedAt automatically; the mutator may override it explicitly.
  mutate(jobId: string, fn: (j: JobRecord) => JobRecord): JobRecord | undefined {
    const cur = this.index.get(jobId);
    if (!cur) return undefined;
    let next = fn(cur);
    if (next.dismissedAt !== undefined && next.state !== 'done' && next.state !== 'failed') {
      const { dismissedAt: _, ...rest } = next;
      next = rest;
    }
    return this.upsert({ ...next, updatedAt: next.updatedAt === cur.updatedAt ? Date.now() : next.updatedAt });
  }

  delete(id: string): void {
    if (!this.index.has(id)) return;
    this.db.write((tx) => {
      tx.run('DELETE FROM jobs WHERE id = ?', [id]);
      tx.run('DELETE FROM job_events WHERE job_id = ?', [id]);
      deleteJobDecisions(tx, id);
    });
    try { rmSync(join(this.dir, id), { recursive: true, force: true }); }
    catch (e) { console.warn(`[work] delete envelopes ${id.slice(0, 8)}: ${(e as Error).message}`); }
    this.index.delete(id);
    for (const cb of this.subscribers) cb({ kind: 'delete', jobId: id });
  }

  readEvents(jobId: string, limit: number): JobEvent[] {
    return this.db.all<{ event: string }>('SELECT event FROM job_events WHERE job_id = ? ORDER BY seq DESC LIMIT ?', [jobId, limit])
      .reverse()
      .map((r) => JSON.parse(r.event) as JobEvent);
  }

  subscribe(cb: (ev: QueueEvent) => void): () => void {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  }

  get lastLinearSyncAt(): number | undefined { return this._lastLinearSyncAt; }

  recordLinearSync(at: number = Date.now()): void {
    this.db.write((tx) => tx.run(
      'INSERT INTO jobs_meta (id, last_linear_sync_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_linear_sync_at = excluded.last_linear_sync_at',
      [at],
    ));
    this._lastLinearSyncAt = at;
  }
}

interface JobsLegacy { jobs: JobRecord[]; events: Map<string, JobEvent[]>; lastLinearSyncAt?: number }

const isEvent = (ev: any): ev is JobEvent => typeof ev?.id === 'string' && typeof ev?.at === 'number';

function legacyJob(raw: unknown): JobRecord {
  const { job } = migrateJobRecord(raw);
  for (const k of ['id', 'state', 'source'] as const) if (typeof job?.[k] !== 'string') throw new Error(`no ${k}`);
  for (const k of ['createdAt', 'updatedAt'] as const) if (typeof job[k] !== 'number') throw new Error(`no ${k}`);
  if (job.events !== undefined) job.events = Array.isArray(job.events) ? job.events.filter(isEvent) : [];
  return job;
}

// Unreadable job files and log lines are skipped, not thrown: the file-backed queue
// never loaded them either, and one bad file mustn't keep every other job out.
export function jobsImport(runtimeDir: string): LegacyImport<JobsLegacy> {
  const dir = join(runtimeDir, 'jobs');
  const metaPath = join(dir, 'meta.json');
  const files = () => {
    const entries = listLegacyDir(dir);
    return [
      ...entries.filter((e) => e.isFile() && e.name.endsWith('.json') && e.name !== 'meta.json').map((e) => join(dir, e.name)),
      metaPath,
      ...entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name, 'events.jsonl')),
    ];
  };
  return {
    store: 'jobs',
    files,
    parse: (raw) => {
      const out: JobsLegacy = { jobs: [], events: new Map() };
      for (const [path, body] of raw) {
        try {
          if (path === metaPath) {
            const at = (JSON.parse(body) as { lastLinearSyncAt?: unknown })?.lastLinearSyncAt;
            if (typeof at === 'number') out.lastLinearSyncAt = at;
          } else if (basename(path) === 'events.jsonl') {
            const events: JobEvent[] = [];
            for (const line of body.split('\n')) {
              if (!line) continue;
              try {
                const ev = JSON.parse(line);
                if (isEvent(ev)) events.push(ev);
              } catch { /* torn or corrupt line */ }
            }
            out.events.set(basename(dirname(path)), events);
          } else {
            out.jobs.push(legacyJob(JSON.parse(body)));
          }
        } catch (e) {
          console.warn(`[store] jobs import: skipping ${path}: ${(e as Error).message}`);
        }
      }
      return out;
    },
    insert: (tx, data) => {
      for (const job of data.jobs) {
        tx.run('INSERT OR IGNORE INTO jobs (id, state, source, created_at, updated_at, doc) VALUES (?, ?, ?, ?, ?, ?)', jobParams(job));
        const logged = data.events.get(job.id) ?? [];
        const inLog = new Set(logged.map((ev) => ev.id));
        // Events only the record holds ('created', and anything from before the log existed) are the oldest.
        for (const ev of job.events ?? []) if (!inLog.has(ev.id)) insertEvent(tx, job.id, ev);
        for (const ev of logged) insertEvent(tx, job.id, ev);
      }
      if (data.lastLinearSyncAt !== undefined) {
        tx.run('INSERT OR IGNORE INTO jobs_meta (id, last_linear_sync_at) VALUES (1, ?)', [data.lastLinearSyncAt]);
      }
    },
  };
}
