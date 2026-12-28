import { openScratchDb, type OutpostDb } from '../db/store.js';
import type { Trigger, What } from './types.js';

export interface ScheduleEdit {
  sessionId: string;
  status: 'editing' | 'review';
  startedAt: number;
  prompt: string;
  proposal?: { name: string; summary: string; trigger: Trigger; what: What };
}

// Edits outlive their builders across a restart, so one that is never redrafted would otherwise stay forever.
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

// In-flight meta.build-schedule drafts, keyed by the builder's session id.
export class ScheduleEditsStore {
  private readonly edits = new Map<string, ScheduleEdit>();

  constructor(private readonly db: OutpostDb = openScratchDb(), now = Date.now()) {
    const cutoff = now - STALE_MS;
    if (db.get('SELECT 1 FROM schedule_edits WHERE started_at < ?', [cutoff])) {
      db.write((tx) => tx.run('DELETE FROM schedule_edits WHERE started_at < ?', [cutoff]));
    }
    for (const row of db.all<{ doc: string }>('SELECT doc FROM schedule_edits')) {
      const edit = JSON.parse(row.doc) as ScheduleEdit;
      this.edits.set(edit.sessionId, edit);
    }
  }

  get(sessionId: string): ScheduleEdit | undefined {
    return this.edits.get(sessionId);
  }

  set(edit: ScheduleEdit): void {
    this.db.write((tx) => tx.run(
      'INSERT INTO schedule_edits (session_id, started_at, doc) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET started_at = excluded.started_at, doc = excluded.doc',
      [edit.sessionId, edit.startedAt, JSON.stringify(edit)],
    ));
    this.edits.set(edit.sessionId, edit);
  }

  delete(sessionId: string): ScheduleEdit | undefined {
    const edit = this.edits.get(sessionId);
    if (!edit) return undefined;
    this.db.write((tx) => tx.run('DELETE FROM schedule_edits WHERE session_id = ?', [sessionId]));
    this.edits.delete(sessionId);
    return edit;
  }
}
