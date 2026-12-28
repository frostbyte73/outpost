import { basename, join } from 'node:path';
import { listLegacyDir, openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';

// Per-action journal: one row per session takeaway — what happened and one short
// lesson the next run should know. recent() reads the newest by `at, rowid`, so
// imported lines sort ahead of ones written while their import was still pending.

export interface JournalEntry {
  at: number;
  jobId: string;
  stepId?: string;
  action: string;
  outcome: string;
  lesson: string;
}

const READ_LIMIT = 10;
// Tail scanned by hasEntryForStep. Wider than READ_LIMIT so a busy action's
// dedupe still sees this step's own entry.
const DEDUPE_SCAN = 50;
const MAX_LESSON_LEN = 400;
const MAX_OUTCOME_LEN = 80;
const INSERT_SQL = 'INSERT INTO journal (action, at, job_id, step_id, outcome, lesson) VALUES (?, ?, ?, ?, ?, ?)';

function sanitizeAction(name: string): string | null {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) return null;
  return name;
}

export class JournalStore {
  constructor(private readonly db: OutpostDb = openScratchDb()) {}

  append(entry: Omit<JournalEntry, 'at'> & { at?: number }): JournalEntry | null {
    if (!sanitizeAction(entry.action)) return null;
    const lesson = entry.lesson.trim().slice(0, MAX_LESSON_LEN);
    const outcome = entry.outcome.trim().slice(0, MAX_OUTCOME_LEN);
    if (!lesson || !outcome) return null;
    const row: JournalEntry = {
      at: entry.at ?? Date.now(),
      jobId: entry.jobId,
      stepId: entry.stepId,
      action: entry.action,
      outcome,
      lesson,
    };
    this.db.write((tx) => tx.run(INSERT_SQL, [row.action, row.at, row.jobId, row.stepId ?? null, row.outcome, row.lesson]));
    return row;
  }

  // True when this step already wrote a lesson. Lets the engine's failure backstop defer to
  // a session-authored lesson (any outcome word — 'blocked', an action-specific one like
  // 'unfixable', or anything else self-journaled via submit_journal) rather than duplicate
  // it. An entry from the same job with no stepId counts — nothing else in a job shares its
  // jobId.
  //
  // `opts.outcome` restricts the check to entries of exactly that outcome — used by a
  // denial's own repeat-suppression, which only cares whether IT already fired.
  // `opts.excludeOutcome` restricts it to entries NOT of that outcome — used by the failure
  // backstop, which must defer to any self-authored lesson but not to a mechanical
  // 'gated_denied' hook entry, which represents no such self-explanation and must not
  // suppress the step's real failure reason. At most one of the two is meaningful per call.
  hasEntryForStep(
    action: string, jobId: string, stepId?: string,
    opts: { outcome?: string; excludeOutcome?: string } = {},
  ): boolean {
    return this.recent(action, DEDUPE_SCAN).some((e) => {
      if (e.jobId !== jobId) return false;
      if (e.stepId && stepId && e.stepId !== stepId) return false;
      if (opts.outcome !== undefined && e.outcome !== opts.outcome) return false;
      if (opts.excludeOutcome !== undefined && e.outcome === opts.excludeOutcome) return false;
      return true;
    });
  }

  // The newest `limit` entries, oldest first.
  recent(action: string, limit: number = READ_LIMIT): JournalEntry[] {
    if (!sanitizeAction(action)) return [];
    return this.db.all<{ at: number; job_id: string; step_id: string | null; outcome: string; lesson: string }>(
      'SELECT at, job_id, step_id, outcome, lesson FROM journal WHERE action = ? ORDER BY at DESC, rowid DESC LIMIT ?',
      [action, limit],
    ).reverse().map((r) => ({
      at: r.at,
      jobId: r.job_id,
      ...(r.step_id !== null ? { stepId: r.step_id } : {}),
      action,
      outcome: r.outcome,
      lesson: r.lesson,
    }));
  }
}

const isEntry = (e: JournalEntry | null | undefined): e is JournalEntry =>
  !!e && typeof e.at === 'number' && typeof e.jobId === 'string'
  && typeof e.outcome === 'string' && typeof e.lesson === 'string';

export function journalImport(runtimeDir: string): LegacyImport<JournalEntry[]> {
  const dir = join(runtimeDir, 'journal');
  return {
    store: 'journal',
    files: () => listLegacyDir(dir)
      .filter((e) => e.isFile() && e.name.endsWith('.jsonl') && sanitizeAction(basename(e.name, '.jsonl')))
      .map((e) => join(dir, e.name)),
    skipUnreadable: true,
    // A line belongs to the file it sits in, whatever its own `action` says: that is what recent() read.
    parse: (raw) => [...raw].flatMap(([path, text]) => {
      const action = basename(path, '.jsonl');
      return text.split('\n').flatMap((line): JournalEntry[] => {
        if (!line) return [];
        let e: JournalEntry;
        try { e = JSON.parse(line) as JournalEntry; } catch { return []; }
        return isEntry(e) ? [{ ...e, action }] : [];
      });
    }),
    insert: (tx, entries) => {
      for (const e of entries) tx.run(INSERT_SQL, [e.action, e.at, e.jobId, e.stepId ?? null, e.outcome, e.lesson]);
    },
  };
}
