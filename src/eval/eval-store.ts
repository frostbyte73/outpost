import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { listLegacyDir, type LegacyImport, type OutpostDb } from '../db/store.js';
import type { ActionProposal } from '../storage/action-edits-store.js';
import type { Comparison, EvalOutcome } from './eval-verdict.js';
import type { RunOutput } from './run-output.js';

export type UserVerdict = 'approved' | 'rejected';

export interface EvalReplayRecord {
  runId: string;
  kind: 'target' | 'regression';
  valid: boolean;
  misses: number;
  costUsd: number;
  // The current-body side came from an earlier eval of the same body instead of being replayed.
  baselineCached?: boolean;
  result?: Comparison;
  judgeReasons?: string[];
  error?: string;
}

export type EvalProposal = Pick<ActionProposal, 'skillMdBefore' | 'skillMdAfter' | 'citedRunIds' | 'cutOnly' | 'postedAt'>;

export interface EvalRecord {
  id: string;
  action: string;
  editSessionId: string;
  postedAt: number;
  // Kept so an eval interrupted by a restart can resume after its review card is gone.
  proposal: EvalProposal;
  startedAt: number;
  endedAt?: number;
  outcome?: EvalOutcome;
  reasons: string[];
  spentUsd: number;
  tokensBefore: number;
  tokensAfter: number;
  replays: EvalReplayRecord[];
  // Shadow mode: did the eval agree with the user who reviewed the same proposal?
  userVerdict?: UserVerdict;
  agreed?: boolean;
}

function scored(r: EvalRecord): EvalRecord {
  if (!r.outcome || !r.userVerdict) return r;
  return { ...r, agreed: (r.outcome === 'pass') === (r.userVerdict === 'approved') };
}

export class EvalStore {
  private readonly byId = new Map<string, EvalRecord>();

  constructor(private readonly db: OutpostDb) {
    for (const r of db.all<{ doc: string }>('SELECT doc FROM evals')) {
      const rec = JSON.parse(r.doc) as EvalRecord;
      this.byId.set(rec.id, rec);
    }
  }

  // The user's verdict is only ever written by noteUserVerdict, so a caller's stale copy can't drop it.
  save(record: EvalRecord): EvalRecord {
    const userVerdict = record.userVerdict ?? this.byId.get(record.id)?.userVerdict;
    const next = scored(userVerdict ? { ...record, userVerdict } : record);
    this.db.write((tx) => insertEval(tx, next, 'ON CONFLICT(id) DO UPDATE SET doc = excluded.doc'));
    this.byId.set(next.id, next);
    return next;
  }

  get(id: string): EvalRecord | undefined { return this.byId.get(id); }

  forEdit(editSessionId: string, postedAt: number): EvalRecord | undefined {
    return [...this.byId.values()].find((r) => r.editSessionId === editSessionId && r.postedAt === postedAt);
  }

  noteUserVerdict(editSessionId: string, postedAt: number, verdict: UserVerdict): EvalRecord | undefined {
    const r = this.forEdit(editSessionId, postedAt);
    return r ? this.save({ ...r, userVerdict: verdict }) : undefined;
  }

  pending(): EvalRecord[] {
    return [...this.byId.values()].filter((r) => !r.outcome);
  }

  all(): EvalRecord[] {
    return [...this.byId.values()];
  }

  list(action: string): EvalRecord[] {
    return [...this.byId.values()].filter((r) => r.action === action).sort((a, b) => b.startedAt - a.startedAt);
  }
}

function insertEval(tx: OutpostDb, r: EvalRecord, onConflict: string): void {
  tx.run(`INSERT INTO evals (id, action, edit_session_id, posted_at, started_at, doc) VALUES (?, ?, ?, ?, ?, ?) ${onConflict}`,
    [r.id, r.action, r.editSessionId, r.postedAt, r.startedAt, JSON.stringify(r)]);
}

const hasKeyColumns = (r: EvalRecord | null): r is EvalRecord => typeof r?.id === 'string'
  && typeof r.action === 'string' && typeof r.editSessionId === 'string'
  && typeof r.postedAt === 'number' && typeof r.startedAt === 'number';

// A torn file is one lost eval; otherwise fatal, since a later import would duplicate evals re-run meanwhile.
export function evalsImport(runtimeDir: string): LegacyImport<EvalRecord[]> {
  const dir = join(runtimeDir, 'evals');
  return {
    store: 'evals',
    fatal: true,
    skipUnreadable: true,
    files: () => listLegacyDir(dir).filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => join(dir, e.name)),
    parse: (raw) => {
      const records: EvalRecord[] = [];
      for (const [path, text] of raw) {
        try {
          const r = JSON.parse(text) as EvalRecord | null;
          if (hasKeyColumns(r)) { records.push(r); continue; }
        } catch { /* skipped below */ }
        console.warn(`[store] import evals: skipping ${path}`);
      }
      return records;
    },
    insert: (tx, records) => { for (const r of records) insertEval(tx, r, 'ON CONFLICT(id) DO NOTHING'); },
  };
}

const BASELINE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// A run replayed under the current SKILL.md, kept so the next proposal over the same body doesn't pay for it again.
export class BaselineCache {
  constructor(private readonly db: OutpostDb, now: number = Date.now()) {
    db.write((tx) => tx.run('DELETE FROM eval_baselines WHERE created_at < ?', [now - BASELINE_TTL_MS]));
  }

  static key(runId: string, skillMd: string, model: string | undefined): string {
    return createHash('sha256').update(`${runId}\0${model ?? ''}\0${skillMd}`).digest('hex');
  }

  get(key: string): RunOutput[] | undefined {
    const row = this.db.get<{ output: string }>('SELECT output FROM eval_baselines WHERE key = ?', [key]);
    if (!row) return undefined;
    const parsed: unknown = JSON.parse(row.output);
    return Array.isArray(parsed) ? parsed as RunOutput[] : undefined;
  }

  put(key: string, output: RunOutput[]): void {
    this.db.write((tx) => tx.run(
      'INSERT INTO eval_baselines (key, output, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET output = excluded.output, created_at = excluded.created_at',
      [key, JSON.stringify(output), Date.now()]));
  }
}
