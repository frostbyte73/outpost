import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';
import type { ActionAuthor } from './action-revisions-store.js';
import type { EvalOutcome } from '../eval/eval-verdict.js';

// In-flight action edits (meta.build-action's, and meta.improve-actions' scheduled
// proposals). They used to live only in a Map, so a daemon bounce lost both the pending draft
// and any record that it had existed. The live Map stays in routes/actions.ts — this is just
// the durable half.

export interface ActionProposal {
  summary: string;
  skillMdBefore: string;
  skillMdAfter: string;
  allowlistAdds: Array<{ kind: 'tool' | 'bash' | 'mcp' | 'path'; value: string }>;
  postedAt: number;
  evidence?: string[];    // observations the proposer cited, one short line each
  netTokenDelta?: number;
  citedRunIds?: string[];
  // A deletion fixing nothing in particular; judged on no-regression alone.
  cutOnly?: boolean;
  eval?: { id?: string; outcome: EvalOutcome | 'pending'; reasons?: string[] };
}

export interface ActionEdit {
  actionName: string | null;  // null until the skill picks one (new-action flow)
  sessionId: string;
  status: 'editing' | 'review' | 'applying';
  startedAt: number;
  feedback: string;  // initial feedback that started this session
  proposal?: ActionProposal;
  // Which action authored this edit. Absent on rows written before meta.improve-actions
  // existed, and on every meta.build-action edit — see ledgerActionFor().
  authorAction?: string;
  author?: ActionAuthor;
}

const STALE_MS = 7 * 24 * 60 * 60 * 1000;

// 'applying' is dropped rather than restored: its write already happened, so reviving it would
// leave a card stuck mid-apply with nothing left for the user to do.
const DEAD = "status NOT IN ('editing', 'review') OR started_at <= ?";

export class ActionEditsStore {
  private readonly edits = new Map<string, ActionEdit>();

  constructor(private readonly db: OutpostDb = openScratchDb(), now = Date.now()) {
    const cutoff = now - STALE_MS;
    if (db.get(`SELECT 1 FROM action_edits WHERE ${DEAD}`, [cutoff])) {
      db.write((tx) => tx.run(`DELETE FROM action_edits WHERE ${DEAD}`, [cutoff]));
    }
    for (const row of db.all<{ doc: string }>('SELECT doc FROM action_edits ORDER BY started_at')) {
      const edit = JSON.parse(row.doc) as ActionEdit;
      this.edits.set(edit.sessionId, edit);
    }
  }

  live(): ActionEdit[] {
    return [...this.edits.values()];
  }

  put(edit: ActionEdit): void {
    this.db.write((tx) => tx.run(
      'INSERT INTO action_edits (session_id, status, started_at, doc) VALUES (?, ?, ?, ?) '
        + 'ON CONFLICT(session_id) DO UPDATE SET status = excluded.status, started_at = excluded.started_at, doc = excluded.doc',
      [edit.sessionId, edit.status, edit.startedAt, JSON.stringify(edit)],
    ));
    this.edits.set(edit.sessionId, edit);
  }

  forget(sessionId: string): void {
    if (!this.edits.has(sessionId)) return;
    this.db.write((tx) => tx.run('DELETE FROM action_edits WHERE session_id = ?', [sessionId]));
    this.edits.delete(sessionId);
  }
}

export function actionEditsImport(runtimeDir: string): LegacyImport<ActionEdit[]> {
  const root = join(runtimeDir, 'action-edits');
  let files: string[] = [];
  let listed = true;
  try {
    files = readdirSync(root).map((sessionId) => join(root, sessionId, 'edit.json'));
  } catch (e) {
    // Listing the dir itself makes readPresent throw, so the import retries next boot instead of recording nothing.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') { files = [root]; listed = false; }
  }
  return {
    store: 'action-edits',
    files,
    skipUnreadable: listed,
    // A file the old loader couldn't parse was treated as absent; the constructor drops stale and applying rows.
    parse: (raw) => [...raw.values()].flatMap((text) => {
      try {
        const edit = JSON.parse(text) as ActionEdit | null;
        return edit && typeof edit.sessionId === 'string' ? [edit] : [];
      } catch {
        return [];
      }
    }),
    insert: (tx, edits) => {
      for (const e of edits) {
        tx.run('INSERT OR IGNORE INTO action_edits (session_id, status, started_at, doc) VALUES (?, ?, ?, ?)',
          [e.sessionId, String(e.status), Number(e.startedAt) || 0, JSON.stringify(e)]);
      }
    },
  };
}
