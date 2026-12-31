import { randomUUID } from 'node:crypto';
import type { OutpostDb } from '../db/store.js';
import type { Alternative, CheckedDecision } from './check.js';

// Decision sequences, their items, verdicts and Ask threads, written only inside OutpostDb.write (storage.md D15)

export type DraftKind = 'author_draft' | 'gate' | 'plan' | 'write_draft';
export type ItemState = 'open' | 'accepted' | 'rejected' | 'reopened' | 'updated' | 'reworded' | 'dropped';
export type ItemRenderAs = 'text' | 'map' | 'plan' | 'mockup' | 'call' | 'pr_comment' | 'review_comment';
export type Verdict = 'accept' | 'reject' | 'ask' | 'decline' | 'undo';
export type DecidedBy = 'user' | 'session';
export type MessageRole = 'you' | 'author' | 'system';

export interface DraftKey { jobId: string; stepId?: string; draftKind: DraftKind; draftRef: string }

export interface VersionEvent { version: number; at: number; draftVersion?: number }

export interface DecisionSequence extends DraftKey {
  id: string;
  version: number;
  draftVersion?: number;
  stage: boolean;
  createdAt: number;
  resolvedAt?: number;
  versionEvents: VersionEvent[];
}

export interface DecisionItem {
  id: string;
  sequenceId: string;
  authorId: string;
  position: number;
  version: number;
  draftVersion: number;
  title: string;
  choice: string;
  alternatives?: Alternative[];
  noAlternative?: string;
  reasoning: string;
  refs: CheckedDecision['refs'];
  dependsOn: string[];
  renderAs: ItemRenderAs;
  state: ItemState;
  stateReason?: string;
  wasChoice?: string;
  shownAt?: number;
  decidedAt?: number;
  decidedBy?: DecidedBy;
  createdAt: number;
}

export interface DecisionVerdict {
  id: string;
  sequenceId: string;
  itemId?: string;
  verdict: Verdict;
  note?: string;
  itemVersion?: number;
  sequenceVersion: number;
  by: DecidedBy;
  shownAt?: number;
  pressedAt?: number;
  at: number;
}

export interface DecisionMessage { id: string; itemId: string; role: MessageRole; text: string; verdictId?: string; at: number }

export type SavedItem = CheckedDecision & { state?: ItemState; stateReason?: string; wasChoice?: string | null; bump?: boolean };
export type SequenceWithItems = DecisionSequence & { items: DecisionItem[] };

// How long an Accept that completes a sequence can be undone before the draft is approved (storage.md D15)
export const UNDO_MS = 5000;

export type UserVerdict = 'accept' | 'reject' | 'undo';

// newest unresolved sequence for (job, step, kind); draftRef narrows it where a step holds several
export interface OpenQuery { jobId: string; stepId?: string; draftKind: DraftKind; draftRef?: string }

export interface VerdictInput { itemId: string; verdict: UserVerdict; version: number; note?: string; shownAt?: number; pressedAt?: number }

export type Decided = { ok: true; verdict: DecisionVerdict; sequence: SequenceWithItems } | { ok: false; reason: string };

type Row = Record<string, string | number | null>;

type ItemNow = { sequence_id: string; state: ItemState; state_reason: string | null; resolved_at: number | null; seq_version: number };

const isAccepted = (s: ItemState) => s === 'accepted' || s === 'reworded';

export class DecisionStore {
  constructor(private readonly db: OutpostDb) {}

  // A resubmit revises the newest unresolved sequence for the draft; items it omits stay as they were unless listed in dropped
  save(input: DraftKey & { draftVersion?: number; stage?: boolean; items: SavedItem[]; dropped?: string[] }, now = Date.now()): SequenceWithItems {
    const draftVersion = input.draftVersion ?? null;
    const stage = input.stage ? 1 : 0;
    this.db.write((tx) => {
      const cur = latest(tx, input);
      let seqId: string;
      let version: number;
      if (!cur || cur.resolved_at !== null) {
        seqId = randomUUID();
        version = 1;
        tx.run(
          `INSERT INTO decision_sequence (id, job_id, step_id, draft_kind, draft_ref, version, draft_version, stage, created_at, version_events)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
          [seqId, input.jobId, input.stepId ?? null, input.draftKind, input.draftRef, draftVersion, stage, now,
            JSON.stringify([event(1, now, draftVersion)])],
        );
      } else {
        seqId = String(cur.id);
        version = Number(cur.version) + 1;
        const events = [...JSON.parse(String(cur.version_events)) as VersionEvent[], event(version, now, draftVersion)];
        tx.run('UPDATE decision_sequence SET version = ?, draft_version = ?, stage = ?, version_events = ? WHERE id = ?',
          [version, draftVersion, stage, JSON.stringify(events), seqId]);
      }
      for (const item of input.items) upsertItem(tx, seqId, version, item, now);
      for (const authorId of input.dropped ?? []) {
        tx.run("UPDATE decision_item SET state = 'dropped', state_reason = NULL, version = version + 1 WHERE sequence_id = ? AND author_id = ?",
          [seqId, authorId]);
      }
    });
    return this.current(input)!;
  }

  current(key: DraftKey): SequenceWithItems | undefined {
    const row = latest(this.db, key);
    return row ? this.withItems(row) : undefined;
  }

  openFor(q: OpenQuery): SequenceWithItems | undefined {
    const byRef = q.draftRef === undefined ? '' : ' AND draft_ref = ?';
    const row = this.db.get<Row>(
      `SELECT * FROM decision_sequence WHERE job_id = ? AND step_id IS ? AND draft_kind = ?${byRef} AND resolved_at IS NULL
       ORDER BY rowid DESC LIMIT 1`,
      [q.jobId, q.stepId ?? null, q.draftKind, ...(q.draftRef === undefined ? [] : [q.draftRef])],
    );
    const seq = row && this.withItems(row);
    return seq && seq.items.some((i) => i.state !== 'dropped') ? seq : undefined;
  }

  item(itemId: string): { item: DecisionItem; sequence: SequenceWithItems } | undefined {
    const row = this.db.get<Row>('SELECT * FROM decision_item WHERE id = ?', [itemId]);
    if (!row) return undefined;
    const sequence = this.withItems(this.db.get<Row>('SELECT * FROM decision_sequence WHERE id = ?', [String(row.sequence_id)])!);
    return { item: toItem(row), sequence };
  }

  // The undo window runs from the newest verdict or revision, whichever came last
  lastEventAt(seq: DecisionSequence): number {
    const v = this.db.get<{ at: number | null }>('SELECT MAX(at) AS at FROM decision_verdict WHERE sequence_id = ?', [seq.id]);
    return Math.max(seq.versionEvents.at(-1)?.at ?? seq.createdAt, v?.at ?? 0);
  }

  // Every check runs inside the write, so two verdicts racing on one item can't both pass
  decide(v: VerdictInput, now = Date.now()): Decided {
    let refusal: string | undefined;
    let sequenceId = '';
    const id = randomUUID();
    this.db.write((tx) => {
      const cur = itemNow(tx, v.itemId);
      sequenceId = cur.sequence_id;
      refusal = verdictRefusal(tx, cur, v, now);
      if (refusal) return;
      if (v.verdict === 'undo') { undoLast(tx, v.itemId, id, cur, 'user', now); return; }
      insertVerdict(tx, id, { ...v, sequenceId, by: 'user', prior: cur }, now);
      tx.run(
        `UPDATE decision_item SET state = ?, state_reason = ?, decided_at = ?, decided_by = 'user', shown_at = COALESCE(?, shown_at) WHERE id = ?`,
        [v.verdict === 'accept' ? 'accepted' : 'rejected', v.verdict === 'reject' ? v.note ?? null : cur.state_reason, now, v.shownAt ?? null, v.itemId],
      );
    });
    if (refusal) return { ok: false, reason: refusal };
    const verdict = toVerdict(this.db.get<Row>('SELECT * FROM decision_verdict WHERE id = ?', [id])!);
    return { ok: true, verdict, sequence: this.withItems(this.db.get<Row>('SELECT * FROM decision_sequence WHERE id = ?', [sequenceId])!) };
  }

  // Takes back a verdict whose turn couldn't be sent, so the item reads as it did before and can be decided again
  retract(itemId: string, note: string, now = Date.now()): void {
    this.db.write((tx) => undoLast(tx, itemId, randomUUID(), itemNow(tx, itemId), 'session', now, note));
  }

  // All non-dropped items accepted, a user accept at this version so no revision applies unseen, and past the undo window
  due(now = Date.now(), id?: string): SequenceWithItems[] {
    const rows = this.db.all<Row>(
      `SELECT s.* FROM decision_sequence s WHERE s.resolved_at IS NULL${id === undefined ? '' : ' AND s.id = ?'}
         AND EXISTS (SELECT 1 FROM decision_item i WHERE i.sequence_id = s.id AND i.state <> 'dropped')
         AND NOT EXISTS (SELECT 1 FROM decision_item i WHERE i.sequence_id = s.id AND i.state NOT IN ('accepted', 'reworded', 'dropped'))
         AND EXISTS (SELECT 1 FROM decision_verdict v WHERE v.sequence_id = s.id AND v.by = 'user' AND v.verdict = 'accept'
           AND v.sequence_version = s.version)
       ORDER BY s.rowid`,
      id === undefined ? [] : [id],
    );
    return rows.filter((r) => now - this.lastEventAt(toSequence(r)) > UNDO_MS).map((r) => this.withItems(r));
  }

  private withItems(row: Row): SequenceWithItems {
    const items = this.db.all<Row>('SELECT * FROM decision_item WHERE sequence_id = ? ORDER BY position', [String(row.id)]);
    return { ...toSequence(row), items: items.map(toItem) };
  }

  // The next save after this starts version 1 of a new sequence
  resolve(key: DraftKey, now = Date.now()): SequenceWithItems | undefined {
    let resolved = false;
    this.db.write((tx) => {
      const cur = latest(tx, key);
      if (!cur || cur.resolved_at !== null) return;
      tx.run('UPDATE decision_sequence SET resolved_at = ? WHERE id = ?', [now, String(cur.id)]);
      resolved = true;
    });
    return resolved ? this.current(key) : undefined;
  }

  recordVerdict(v: NewVerdict, now = Date.now()): DecisionVerdict {
    const id = randomUUID();
    this.db.write((tx) => insertVerdict(tx, id, v, now));
    return toVerdict(this.db.get<Row>('SELECT * FROM decision_verdict WHERE id = ?', [id])!);
  }

  appendMessage(m: { itemId: string; role: MessageRole; text: string; verdictId?: string }, now = Date.now()): DecisionMessage {
    const id = randomUUID();
    this.db.write((tx) => tx.run('INSERT INTO decision_message (id, item_id, role, text, verdict_id, at) VALUES (?, ?, ?, ?, ?, ?)',
      [id, m.itemId, m.role, m.text, m.verdictId ?? null, now]));
    return toMessage(this.db.get<Row>('SELECT * FROM decision_message WHERE id = ?', [id])!);
  }

  thread(itemId: string): DecisionMessage[] {
    return this.db.all<Row>('SELECT * FROM decision_message WHERE item_id = ? ORDER BY at, rowid', [itemId]).map(toMessage);
  }

  verdicts(sequenceId: string): DecisionVerdict[] {
    return this.db.all<Row>('SELECT * FROM decision_verdict WHERE sequence_id = ? ORDER BY at, rowid', [sequenceId]).map(toVerdict);
  }
}

// Children first: node:sqlite enforces the decision_* foreign keys
export function deleteJobDecisions(tx: OutpostDb, jobId: string): void {
  const seqs = 'SELECT id FROM decision_sequence WHERE job_id = ?';
  tx.run(`DELETE FROM decision_message WHERE item_id IN (SELECT id FROM decision_item WHERE sequence_id IN (${seqs}))`, [jobId]);
  tx.run(`DELETE FROM decision_verdict WHERE sequence_id IN (${seqs})`, [jobId]);
  tx.run(`DELETE FROM decision_item WHERE sequence_id IN (${seqs})`, [jobId]);
  tx.run('DELETE FROM decision_sequence WHERE job_id = ?', [jobId]);
}

function latest(db: OutpostDb, key: DraftKey): Row | undefined {
  return db.get<Row>(
    'SELECT * FROM decision_sequence WHERE job_id = ? AND step_id IS ? AND draft_kind = ? AND draft_ref = ? ORDER BY rowid DESC LIMIT 1',
    [key.jobId, key.stepId ?? null, key.draftKind, key.draftRef],
  );
}

type NewVerdict = {
  sequenceId: string; itemId?: string; verdict: Verdict; note?: string; by?: DecidedBy; shownAt?: number; pressedAt?: number;
  prior?: { state: ItemState; state_reason: string | null };
};

function insertVerdict(tx: OutpostDb, id: string, v: NewVerdict, now: number): void {
  const seq = tx.get<{ version: number }>('SELECT version FROM decision_sequence WHERE id = ?', [v.sequenceId]);
  if (!seq) throw new Error(`no decision sequence ${v.sequenceId}`);
  const item = v.itemId === undefined ? undefined : tx.get<{ version: number }>('SELECT version FROM decision_item WHERE id = ?', [v.itemId]);
  tx.run(
    `INSERT INTO decision_verdict (id, sequence_id, item_id, verdict, note, item_version, sequence_version, by, shown_at, pressed_at, at,
       prior_state, prior_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, v.sequenceId, v.itemId ?? null, v.verdict, v.note ?? null, item?.version ?? null, seq.version, v.by ?? 'user',
      v.shownAt ?? null, v.pressedAt ?? null, now, v.prior?.state ?? null, v.prior?.state_reason ?? null],
  );
}

function itemNow(tx: OutpostDb, itemId: string): ItemNow {
  const cur = tx.get<ItemNow>(
    `SELECT i.sequence_id, i.state, i.state_reason, s.resolved_at, s.version AS seq_version
     FROM decision_item i JOIN decision_sequence s ON s.id = i.sequence_id WHERE i.id = ?`,
    [itemId],
  );
  if (!cur) throw new Error(`no decision item ${itemId}`);
  return cur;
}

function verdictRefusal(tx: OutpostDb, cur: ItemNow, v: VerdictInput, now: number): string | undefined {
  if (cur.resolved_at !== null) return 'already decided';
  if (cur.state === 'dropped') return 'this decision was dropped';
  if (v.version !== cur.seq_version) return 'the draft changed — reload it and decide again';
  if (v.verdict === 'accept') return isAccepted(cur.state) ? 'already accepted' : undefined;
  if (v.verdict === 'reject') return cur.state === 'rejected' ? 'already rejected' : undefined;
  const last = standingVerdict(tx, v.itemId);
  return cur.state === 'accepted' && last?.verdict === 'accept' && now - Number(last.at) <= UNDO_MS ? undefined : 'too late to undo';
}

// The newest verdict no later undo took back: each undo cancels the newest verdict still standing before it
function standingVerdict(tx: OutpostDb, itemId: string): Row | undefined {
  let cancelled = 0;
  for (const row of tx.all<Row>('SELECT * FROM decision_verdict WHERE item_id = ? ORDER BY at DESC, rowid DESC', [itemId])) {
    if (row.verdict === 'undo') cancelled++;
    else if (cancelled > 0) cancelled--;
    else return row;
  }
  return undefined;
}

// Restores the state the standing verdict found the item in
function undoLast(tx: OutpostDb, itemId: string, id: string, cur: ItemNow, by: DecidedBy, now: number, note?: string): void {
  const last = standingVerdict(tx, itemId);
  insertVerdict(tx, id, { sequenceId: cur.sequence_id, itemId, verdict: 'undo', by, note, prior: cur }, now);
  tx.run('UPDATE decision_item SET state = ?, state_reason = ?, decided_at = NULL, decided_by = NULL WHERE id = ?',
    [String(last?.prior_state ?? 'open'), last?.prior_reason ?? null, itemId]);
}

const event = (version: number, at: number, draftVersion: number | null): VersionEvent =>
  draftVersion === null ? { version, at } : { version, at, draftVersion };

function upsertItem(tx: OutpostDb, sequenceId: string, version: number, item: SavedItem, now: number): void {
  const authored = [
    item.position, version, item.title, item.choice,
    item.alternatives ? JSON.stringify(item.alternatives) : null, item.noAlternative ?? null,
    item.reasoning, JSON.stringify(item.refs), JSON.stringify(item.dependsOn), item.renderAs ?? 'text',
  ];
  const old = tx.get<{ id: string; version: number; choice: string; state: ItemState; state_reason: string | null; was_choice: string | null }>(
    'SELECT id, version, choice, state, state_reason, was_choice FROM decision_item WHERE sequence_id = ? AND author_id = ?',
    [sequenceId, item.authorId],
  );
  if (!old) {
    tx.run(
      `INSERT INTO decision_item (id, sequence_id, author_id, position, draft_version, title, choice, alternatives, no_alternative,
         reasoning, refs, depends_on, render_as, state, state_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [randomUUID(), sequenceId, item.authorId, ...authored, item.state ?? 'open', item.stateReason ?? null, now],
    );
    return;
  }
  const wasChoice = item.wasChoice !== undefined ? item.wasChoice : old.choice !== item.choice ? old.choice : old.was_choice;
  const [state, reason] = item.state ? [item.state, item.stateReason ?? null] : [old.state, old.state_reason];
  tx.run(
    `UPDATE decision_item SET position = ?, draft_version = ?, title = ?, choice = ?, alternatives = ?, no_alternative = ?,
       reasoning = ?, refs = ?, depends_on = ?, render_as = ?, version = ?, was_choice = ?, state = ?, state_reason = ?
     WHERE id = ?`,
    [...authored, old.version + (item.bump === false ? 0 : 1), wasChoice, state, reason, old.id],
  );
}

const opt = <T>(v: string | number | null | undefined): T | undefined => (v === null || v === undefined ? undefined : v as T);

function toSequence(r: Row): DecisionSequence {
  return {
    id: String(r.id), jobId: String(r.job_id), stepId: opt(r.step_id), draftKind: r.draft_kind as DraftKind, draftRef: String(r.draft_ref),
    version: Number(r.version), draftVersion: opt(r.draft_version), stage: r.stage === 1, createdAt: Number(r.created_at),
    resolvedAt: opt(r.resolved_at), versionEvents: JSON.parse(String(r.version_events)),
  };
}

function toItem(r: Row): DecisionItem {
  return {
    id: String(r.id), sequenceId: String(r.sequence_id), authorId: String(r.author_id), position: Number(r.position),
    version: Number(r.version), draftVersion: Number(r.draft_version), title: String(r.title), choice: String(r.choice),
    alternatives: r.alternatives === null ? undefined : JSON.parse(String(r.alternatives)), noAlternative: opt(r.no_alternative),
    reasoning: String(r.reasoning), refs: JSON.parse(String(r.refs)), dependsOn: JSON.parse(String(r.depends_on)),
    renderAs: r.render_as as ItemRenderAs, state: r.state as ItemState, stateReason: opt(r.state_reason), wasChoice: opt(r.was_choice),
    shownAt: opt(r.shown_at), decidedAt: opt(r.decided_at), decidedBy: opt(r.decided_by), createdAt: Number(r.created_at),
  };
}

function toVerdict(r: Row): DecisionVerdict {
  return {
    id: String(r.id), sequenceId: String(r.sequence_id), itemId: opt(r.item_id), verdict: r.verdict as Verdict, note: opt(r.note),
    itemVersion: opt(r.item_version), sequenceVersion: Number(r.sequence_version), by: r.by as DecidedBy,
    shownAt: opt(r.shown_at), pressedAt: opt(r.pressed_at), at: Number(r.at),
  };
}

function toMessage(r: Row): DecisionMessage {
  return { id: String(r.id), itemId: String(r.item_id), role: r.role as MessageRole, text: String(r.text), verdictId: opt(r.verdict_id), at: Number(r.at) };
}
