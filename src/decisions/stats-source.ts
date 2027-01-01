import type { OutpostDb } from '../db/store.js';
import type { DecidedBy, DraftKind, ItemState, Verdict, VersionEvent } from './store.js';

export interface StatsQuery { jobId?: string; sinceMs?: number }

export interface SeqRow {
  id: string; jobId: string; stepId?: string; draftKind: DraftKind; draftRef: string; action?: string; createdAt: number;
  resolvedAt?: number; versionEvents: VersionEvent[];
}
export interface ItemRow { id: string; sequenceId: string; authorId: string; state: ItemState; stateReason?: string }
export interface VerdictRow {
  sequenceId: string; itemId?: string; authorId?: string; verdict: Verdict; note?: string; by: DecidedBy; at: number;
  sentAt?: number; shownAt?: number; pressedAt?: number; priorState?: ItemState; priorReason?: string;
}
export interface MessageRow { itemId: string; at: number }
export interface StatsSource { sequences: SeqRow[]; items: ItemRow[]; verdicts: VerdictRow[]; authorMessages: MessageRow[] }

type Row = Record<string, string | number | null>;

// A sequence settled inside the window still claims its draft, even if it was opened before it
const SCOPE = 's.job_id = COALESCE(?, s.job_id) AND COALESCE(s.resolved_at, s.created_at) >= COALESCE(?, s.created_at)';

const str = (v: string | number | null | undefined) => (v === null || v === undefined ? undefined : String(v));
const num = (v: string | number | null | undefined) => (v === null || v === undefined ? undefined : Number(v));

// Everything the stats read needs about the sequences in scope
export function loadStatsSource(db: OutpostDb, q: StatsQuery): StatsSource {
  const args = [q.jobId ?? null, q.sinceMs ?? null];
  const sequences = db.all<Row>(`SELECT s.* FROM decision_sequence s WHERE ${SCOPE} ORDER BY s.rowid`, args).map((r): SeqRow => ({
    id: String(r.id), jobId: String(r.job_id), stepId: str(r.step_id), draftKind: r.draft_kind as DraftKind, draftRef: String(r.draft_ref),
    action: str(r.action), createdAt: Number(r.created_at), resolvedAt: num(r.resolved_at), versionEvents: JSON.parse(String(r.version_events)) as VersionEvent[],
  }));
  const items = db.all<Row>(
    `SELECT i.id, i.sequence_id, i.author_id, i.state, i.state_reason FROM decision_item i
     JOIN decision_sequence s ON s.id = i.sequence_id WHERE ${SCOPE}`, args,
  ).map((r): ItemRow => ({
    id: String(r.id), sequenceId: String(r.sequence_id), authorId: String(r.author_id), state: r.state as ItemState,
    stateReason: str(r.state_reason),
  }));
  const verdicts = db.all<Row>(
    `SELECT v.*, i.author_id FROM decision_verdict v JOIN decision_sequence s ON s.id = v.sequence_id
     LEFT JOIN decision_item i ON i.id = v.item_id WHERE ${SCOPE} ORDER BY v.at, v.rowid`, args,
  ).map((r): VerdictRow => ({
    sequenceId: String(r.sequence_id), itemId: str(r.item_id), authorId: str(r.author_id), verdict: r.verdict as Verdict,
    note: str(r.note), by: r.by as DecidedBy, at: Number(r.at), sentAt: num(r.sent_at), shownAt: num(r.shown_at),
    pressedAt: num(r.pressed_at), priorState: str(r.prior_state) as ItemState | undefined, priorReason: str(r.prior_reason),
  }));
  const authorMessages = db.all<Row>(
    `SELECT m.item_id, m.at FROM decision_message m JOIN decision_item i ON i.id = m.item_id
     JOIN decision_sequence s ON s.id = i.sequence_id WHERE m.role = 'author' AND ${SCOPE} ORDER BY m.at`, args,
  ).map((r): MessageRow => ({ itemId: String(r.item_id), at: Number(r.at) }));
  return { sequences, items, verdicts, authorMessages };
}
