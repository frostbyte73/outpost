import { randomUUID } from 'node:crypto';
import type { OutpostDb } from '../db/store.js';
import type { Alternative, CheckedDecision } from './check.js';
import { loadStatsSource, type StatsQuery, type StatsSource } from './stats-source.js';

// Decision sequences, their items, verdicts and Ask threads, written only inside OutpostDb.write (storage.md D15)

export type DraftKind = 'author_draft' | 'gate' | 'plan' | 'write_draft';
export type ItemState = 'open' | 'accepted' | 'rejected' | 'reopened' | 'updated' | 'reworded' | 'dropped';
export type ItemRenderAs = 'text' | 'map' | 'plan' | 'mockup' | 'call' | 'pr_comment' | 'review_comment';
export type Verdict = 'accept' | 'reject' | 'ask' | 'decline' | 'undo';
export type DecidedBy = 'user' | 'session';
export type MessageRole = 'you' | 'author' | 'system';

export interface DraftKey { jobId: string; stepId?: string; draftKind: DraftKind; draftRef: string }

// session: the authoring session that saved it, which a Retry replaces
export interface VersionEvent { version: number; at: number; draftVersion?: number; session?: string }

// The plan a plan sequence decides: the posted plan or a pending amendment, by when it was posted
export interface PlanTarget { kind: 'initial' | 'reconciliation'; at: number }

export interface DecisionSequence extends DraftKey {
  id: string;
  version: number;
  draftVersion?: number;
  stage: boolean;
  planTarget?: PlanTarget;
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
  background?: string;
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
  sentAt?: number;
  // The item's state when this verdict was given, which an undo of it restores
  priorState?: ItemState;
}

export interface DecisionMessage { id: string; itemId: string; role: MessageRole; text: string; verdictId?: string; at: number }

export type SavedItem = CheckedDecision & { state?: ItemState; stateReason?: string; wasChoice?: string | null; bump?: boolean };
export type SequenceWithItems = DecisionSequence & { items: DecisionItem[] };

// How long an Accept that completes a sequence can be undone before the draft is approved (storage.md D15)
export const UNDO_MS = 5000;

// What a user's plan edit does to an open plan sequence
export interface PlanRebase { rewrites: { authorId: string; refs: CheckedDecision['refs'] }[]; drops: string[] }

export const STEP_REMOVED = 'Its step was removed from the plan';

export type UserVerdict = 'accept' | 'reject' | 'ask' | 'undo';

export interface QueuedVerdict { id: string; verdict: 'reject' | 'ask'; note: string; itemId: string }

export type ThreadMessage = DecisionMessage & { status?: 'sent' | 'queued' | 'withdrawn' };

// newest unresolved sequence for (job, step, kind); draftRef narrows it where a step holds several
export interface OpenQuery { jobId: string; stepId?: string; draftKind: DraftKind; draftRef?: string }

export interface VerdictInput { itemId: string; verdict: UserVerdict; version: number; note?: string; shownAt?: number; pressedAt?: number }

export type Decided = { ok: true; verdict: DecisionVerdict; sequence: SequenceWithItems } | { ok: false; reason: string };

type Row = Record<string, string | number | null>;

type ItemNow = { sequence_id: string; state: ItemState; state_reason: string | null; resolved_at: number | null; seq_version: number };

const isAccepted = (s: ItemState) => s === 'accepted' || s === 'reworded';
const SESSION_ACCEPTS: ReadonlySet<ItemState> = new Set<ItemState>(['open', 'reopened', 'updated']);

// Unsent Rejects and Asks with what their liveness turns on
const UNSENT = `SELECT v.id, v.verdict, v.note, v.item_id, v.item_version, v.sequence_id, v.at, i.version AS i_version, i.state AS i_state
  FROM decision_verdict v JOIN decision_item i ON i.id = v.item_id
  WHERE v.sent_at IS NULL AND v.verdict IN ('reject','ask')`;

type UnsentRow = { id: string; verdict: 'reject' | 'ask'; note: string | null; item_id: string; item_version: number; sequence_id: string;
  at: number; i_version: number; i_state: ItemState };

// The newest whole-draft verdict is a Decline no Undo has taken back
const DECLINED = (seq: string) => `COALESCE((SELECT d.verdict FROM decision_verdict d WHERE d.sequence_id = ${seq} AND d.item_id IS NULL
  ORDER BY d.at DESC, d.rowid DESC LIMIT 1), '') = 'decline'`;

const DECLINE_STANDS = 'Undo the Decline first';

// A stage has no Approve to fall back on, so a resubmit that kept every item accepted comes due on the accepts it already has
const AT_VERSION = (v: string) => `(s.stage = 1 OR ${v}.sequence_version = s.version)`;

export class DecisionStore {
  // Told after every write that touches a sequence, outside its transaction
  onChange?: (jobId: string) => void;

  constructor(private readonly db: OutpostDb) {}

  private changed(sequenceId: string | undefined): void {
    const row = sequenceId === undefined ? undefined : this.db.get<{ job_id: string }>('SELECT job_id FROM decision_sequence WHERE id = ?', [sequenceId]);
    if (!row) return;
    try { this.onChange?.(row.job_id); } catch { /* a listener never fails the write it heard about */ }
  }

  // A resubmit revises the newest unresolved sequence for the draft; items it omits stay as they were unless listed in dropped
  save(
    input: DraftKey & {
      action?: string; draftVersion?: number; session?: string; stage?: boolean; planTarget?: PlanTarget; items: SavedItem[]; dropped?: string[];
    },
    now = Date.now(),
  ): SequenceWithItems {
    const draftVersion = input.draftVersion ?? null;
    const stage = input.stage ? 1 : 0;
    const planTarget = input.planTarget ? JSON.stringify(input.planTarget) : null;
    this.db.write((tx) => {
      const cur = latest(tx, input);
      let seqId: string;
      let version: number;
      if (!cur || cur.resolved_at !== null) {
        seqId = randomUUID();
        version = 1;
        tx.run(
          `INSERT INTO decision_sequence (id, job_id, step_id, draft_kind, draft_ref, version, draft_version, stage, created_at, version_events,
             plan_target, action)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
          [seqId, input.jobId, input.stepId ?? null, input.draftKind, input.draftRef, draftVersion, stage, now,
            JSON.stringify([event(1, now, draftVersion, input.session)]), planTarget, input.action ?? null],
        );
      } else {
        seqId = String(cur.id);
        version = Number(cur.version) + 1;
        const events = [...JSON.parse(String(cur.version_events)) as VersionEvent[], event(version, now, draftVersion, input.session)];
        tx.run(
          `UPDATE decision_sequence SET version = ?, draft_version = ?, stage = ?, version_events = ?, plan_target = COALESCE(?, plan_target),
             action = COALESCE(?, action) WHERE id = ?`,
          [version, draftVersion, stage, JSON.stringify(events), planTarget, input.action ?? null, seqId],
        );
      }
      for (const item of input.items) upsertItem(tx, seqId, version, item, now);
      for (const authorId of input.dropped ?? []) {
        tx.run("UPDATE decision_item SET state = 'dropped', state_reason = NULL, version = version + 1 WHERE sequence_id = ? AND author_id = ?",
          [seqId, authorId]);
      }
    });
    const saved = this.current(input)!;
    this.changed(saved.id);
    return saved;
  }

  // A drop that leaves every decision accepted moves the sequence version, so the applier can't approve on the user's cancel
  rebase(sequenceId: string, r: PlanRebase, now = Date.now()): void {
    this.db.write((tx) => {
      for (const w of r.rewrites) {
        const item = tx.get<{ id: string; version: number }>('SELECT id, version FROM decision_item WHERE sequence_id = ? AND author_id = ?', [sequenceId, w.authorId]);
        if (!item) continue;
        tx.run('UPDATE decision_item SET refs = ?, version = version + 1 WHERE id = ?', [JSON.stringify(w.refs), item.id]);
        // Same words under new refs: a queued verdict stays live, while a card's detail cached by version reloads
        tx.run('UPDATE decision_verdict SET item_version = item_version + 1 WHERE item_id = ? AND sent_at IS NULL AND item_version = ?', [item.id, item.version]);
      }
      for (const authorId of r.drops) {
        tx.run("UPDATE decision_item SET state = 'dropped', state_reason = ?, version = version + 1 WHERE sequence_id = ? AND author_id = ? AND state <> 'dropped'",
          [STEP_REMOVED, sequenceId, authorId]);
      }
      if (!r.drops.length) return;
      const left = tx.all<{ state: ItemState }>("SELECT state FROM decision_item WHERE sequence_id = ? AND state <> 'dropped'", [sequenceId]);
      if (!left.length || !left.every((i) => isAccepted(i.state))) return;
      const s = tx.get<Row>('SELECT version, version_events, draft_version FROM decision_sequence WHERE id = ?', [sequenceId])!;
      const version = Number(s.version) + 1;
      const events = [...JSON.parse(String(s.version_events)) as VersionEvent[], event(version, now, s.draft_version === null ? null : Number(s.draft_version))];
      tx.run('UPDATE decision_sequence SET version = ?, version_events = ? WHERE id = ?', [version, JSON.stringify(events), sequenceId]);
      // A Decline standing on the replaced version still applies, and its Undo leaves no accept here; a stale one stays stale
      tx.run(
        `UPDATE decision_verdict SET sequence_version = ? WHERE verdict = 'decline' AND sequence_version = ? AND id = (
           SELECT d.id FROM decision_verdict d WHERE d.sequence_id = ? AND d.item_id IS NULL ORDER BY d.at DESC, d.rowid DESC LIMIT 1)`,
        [version, Number(s.version), sequenceId],
      );
    });
    this.changed(sequenceId);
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
    return seq && this.decides(seq) ? seq : undefined;
  }

  // A sequence whose every decision dropped decides nothing, unless a Decline on it still stands
  private decides(seq: SequenceWithItems): boolean {
    return seq.items.some((i) => i.state !== 'dropped') || this.declined(seq.id);
  }

  // The newest sequence for the query, resolved or not
  lastFor(q: OpenQuery): SequenceWithItems | undefined {
    const byRef = q.draftRef === undefined ? '' : ' AND draft_ref = ?';
    const row = this.db.get<Row>(
      `SELECT * FROM decision_sequence WHERE job_id = ? AND step_id IS ? AND draft_kind = ?${byRef} ORDER BY rowid DESC LIMIT 1`,
      [q.jobId, q.stepId ?? null, q.draftKind, ...(q.draftRef === undefined ? [] : [q.draftRef])],
    );
    return row && this.withItems(row);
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
      if (v.verdict === 'ask') {
        tx.run("INSERT INTO decision_message (id, item_id, role, text, verdict_id, at) VALUES (?, ?, 'you', ?, ?, ?)",
          [randomUUID(), v.itemId, v.note ?? '', id, now]);
        return;
      }
      tx.run(
        `UPDATE decision_item SET state = ?, state_reason = ?, decided_at = ?, decided_by = 'user', shown_at = COALESCE(?, shown_at) WHERE id = ?`,
        [v.verdict === 'accept' ? 'accepted' : 'rejected', v.verdict === 'reject' ? v.note ?? null : cur.state_reason, now, v.shownAt ?? null, v.itemId],
      );
    });
    if (refusal) return { ok: false, reason: refusal };
    this.changed(sequenceId);
    const verdict = toVerdict(this.db.get<Row>('SELECT * FROM decision_verdict WHERE id = ?', [id])!);
    return { ok: true, verdict, sequence: this.withItems(this.db.get<Row>('SELECT * FROM decision_sequence WHERE id = ?', [sequenceId])!) };
  }

  // Takes back a verdict whose turn couldn't be sent, so the item reads as it did before and can be decided again
  retract(itemId: string, note: string, now = Date.now()): void {
    let sequenceId = '';
    this.db.write((tx) => {
      const cur = itemNow(tx, itemId);
      sequenceId = cur.sequence_id;
      undoLast(tx, itemId, randomUUID(), cur, 'session', now, note);
    });
    this.changed(sequenceId);
  }

  // Unlike retract, always lands reopened: restoring what the verdict found could be an Accept the user since took back
  reopen(itemIds: string[], note: string, now = Date.now()): void {
    if (!itemIds.length) return;
    let sequenceId = '';
    this.db.write((tx) => {
      for (const itemId of itemIds) {
        const cur = itemNow(tx, itemId);
        sequenceId = cur.sequence_id;
        insertVerdict(tx, randomUUID(), { sequenceId, itemId, verdict: 'undo', by: 'session', note, prior: cur }, now);
        tx.run("UPDATE decision_item SET state = 'reopened', state_reason = ?, decided_at = NULL, decided_by = NULL WHERE id = ?", [note, itemId]);
      }
    });
    this.changed(sequenceId);
  }

  // A plan the daemon approved itself: every undecided item is accepted by session, the note saying why; one the user rejected stays rejected
  acceptAll(sequenceId: string, note: string, now = Date.now()): void {
    this.db.write((tx) => {
      const rows = tx.all<{ id: string; state: ItemState; state_reason: string | null }>(
        "SELECT id, state, state_reason FROM decision_item WHERE sequence_id = ? AND state NOT IN ('accepted', 'reworded', 'dropped', 'rejected')",
        [sequenceId]);
      for (const r of rows) {
        insertVerdict(tx, randomUUID(), { sequenceId, itemId: r.id, verdict: 'accept', note, by: 'session', prior: r }, now);
        tx.run("UPDATE decision_item SET state = 'accepted', decided_at = ?, decided_by = 'session' WHERE id = ?", [now, r.id]);
      }
    });
    this.changed(sequenceId);
  }

  // All non-dropped items accepted, a user accept at this version (any version on a stage) and after the newest Ask, and past the undo window
  due(now = Date.now(), id?: string): SequenceWithItems[] {
    const rows = this.db.all<Row>(
      `SELECT s.* FROM decision_sequence s WHERE s.resolved_at IS NULL${id === undefined ? '' : ' AND s.id = ?'}
         AND EXISTS (SELECT 1 FROM decision_item i WHERE i.sequence_id = s.id AND i.state <> 'dropped')
         AND NOT EXISTS (SELECT 1 FROM decision_item i WHERE i.sequence_id = s.id AND i.state NOT IN ('accepted', 'reworded', 'dropped'))
         AND EXISTS (SELECT 1 FROM decision_verdict v WHERE v.sequence_id = s.id AND v.by = 'user' AND v.verdict = 'accept'
           AND ${AT_VERSION('v')})
         AND NOT ${DECLINED('s.id')}
         AND NOT EXISTS (SELECT 1 FROM decision_verdict a WHERE a.sequence_id = s.id AND a.verdict = 'ask'
           AND a.at > (SELECT MAX(u.at) FROM decision_verdict u WHERE u.sequence_id = s.id AND u.by = 'user' AND u.verdict = 'accept'
             AND ${AT_VERSION('u')}))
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
    if (!resolved) return undefined;
    const seq = this.current(key)!;
    this.changed(seq.id);
    return seq;
  }

  // A self-approved draft: what the user never decided is recorded as the session's, in the write that resolves it
  acceptOpenAndResolve(key: DraftKey, now = Date.now()): { ok: true } | { ok: false; reason: string } {
    let reason: string | undefined;
    let seqId: string | undefined;
    this.db.write((tx) => {
      const cur = latest(tx, key);
      if (!cur || cur.resolved_at !== null) return;
      const id = String(cur.id);
      const items = tx.all<{ id: string; state: ItemState; state_reason: string | null }>(
        "SELECT id, state, state_reason FROM decision_item WHERE sequence_id = ? AND state <> 'dropped'", [id]);
      if (items.some((i) => i.state === 'rejected') || heldByReject(tx, id)) {
        reason = 'a decision the user rejected is still waiting on the author';
        return;
      }
      if (this.standingDeclineAt(tx, id) !== undefined) { reason = 'the user declined this draft'; return; }
      // Resolving drops an unsent Ask or Reject: queuedSequenceIds only sweeps open sequences
      if (this.queued(id).length) { reason = 'a verdict is still on its way to the author'; return; }
      for (const i of items) {
        if (!SESSION_ACCEPTS.has(i.state)) continue;
        insertVerdict(tx, randomUUID(), { sequenceId: id, itemId: i.id, verdict: 'accept', by: 'session', prior: i }, now);
        tx.run("UPDATE decision_item SET state = 'accepted', decided_at = ?, decided_by = 'session' WHERE id = ?", [now, i.id]);
      }
      tx.run('UPDATE decision_sequence SET resolved_at = ? WHERE id = ?', [now, id]);
      seqId = id;
    });
    if (reason) return { ok: false, reason };
    this.changed(seqId);
    return { ok: true };
  }

  recordVerdict(v: NewVerdict, now = Date.now()): DecisionVerdict {
    const id = randomUUID();
    this.db.write((tx) => insertVerdict(tx, id, v, now));
    this.changed(v.sequenceId);
    return toVerdict(this.db.get<Row>('SELECT * FROM decision_verdict WHERE id = ?', [id])!);
  }

  appendMessage(m: { itemId: string; role: MessageRole; text: string; verdictId?: string }, now = Date.now()): DecisionMessage {
    const id = randomUUID();
    this.db.write((tx) => tx.run('INSERT INTO decision_message (id, item_id, role, text, verdict_id, at) VALUES (?, ?, ?, ?, ?, ?)',
      [id, m.itemId, m.role, m.text, m.verdictId ?? null, now]));
    this.changed(this.db.get<{ sequence_id: string }>('SELECT sequence_id FROM decision_item WHERE id = ?', [m.itemId])?.sequence_id);
    return toMessage(this.db.get<Row>('SELECT * FROM decision_message WHERE id = ?', [id])!);
  }

  thread(itemId: string): DecisionMessage[] {
    return this.db.all<Row>('SELECT * FROM decision_message WHERE item_id = ? ORDER BY at, rowid', [itemId]).map(toMessage);
  }

  heldByReject(sequenceId: string): boolean {
    return heldByReject(this.db, sequenceId);
  }

  verdicts(sequenceId: string): DecisionVerdict[] {
    return this.db.all<Row>('SELECT * FROM decision_verdict WHERE sequence_id = ? ORDER BY at, rowid', [sequenceId]).map(toVerdict);
  }

  verdict(id: string): DecisionVerdict | undefined {
    const row = this.db.get<Row>('SELECT * FROM decision_verdict WHERE id = ?', [id]);
    return row && toVerdict(row);
  }

  statsSource(q: StatsQuery): StatsSource {
    return loadStatsSource(this.db, q);
  }

  sequence(id: string): SequenceWithItems | undefined {
    const row = this.db.get<Row>('SELECT * FROM decision_sequence WHERE id = ?', [id]);
    return row && this.withItems(row);
  }

  markSent(verdictId: string, now = Date.now()): void {
    this.db.write((tx) => tx.run('UPDATE decision_verdict SET sent_at = ? WHERE id = ? AND sent_at IS NULL', [now, verdictId]));
    this.changed(this.verdict(verdictId)?.sequenceId);
  }

  // An Ask whose turn couldn't be sent never reached anyone, so it goes rather than staying behind as a question nobody saw
  dropAsk(verdictId: string): void {
    const sequenceId = this.verdict(verdictId)?.sequenceId;
    this.db.write((tx) => {
      tx.run('DELETE FROM decision_message WHERE verdict_id = ?', [verdictId]);
      tx.run("DELETE FROM decision_verdict WHERE id = ? AND verdict = 'ask' AND sent_at IS NULL", [verdictId]);
    });
    this.changed(sequenceId);
  }

  // The oldest Reject or Ask still waiting for its author to be idle; none goes out while a Decline stands
  nextQueued(sequenceId: string): QueuedVerdict | undefined {
    return this.queued(sequenceId)[0];
  }

  queued(sequenceId: string): QueuedVerdict[] {
    if (this.declined(sequenceId)) return [];
    return this.db.all<UnsentRow>(`${UNSENT} AND v.sequence_id = ? ORDER BY v.at, v.rowid`, [sequenceId]).filter((r) => this.isLive(r))
      .map((row) => ({ id: row.id, verdict: row.verdict, note: row.note ?? '', itemId: row.item_id }));
  }

  openIds(kind: DraftKind): string[] {
    return this.db.all<{ id: string }>('SELECT id FROM decision_sequence WHERE draft_kind = ? AND resolved_at IS NULL ORDER BY rowid', [kind]).map((r) => String(r.id));
  }

  openForJob(jobId: string): SequenceWithItems[] {
    return this.db.all<Row>('SELECT * FROM decision_sequence WHERE job_id = ? AND resolved_at IS NULL ORDER BY rowid', [jobId])
      .map((r) => this.withItems(r)).filter((s) => this.decides(s));
  }

  lastMessageAt(sequenceId: string): Map<string, number> {
    const rows = this.db.all<{ item_id: string; at: number }>(
      'SELECT m.item_id, MAX(m.at) AS at FROM decision_message m JOIN decision_item i ON i.id = m.item_id WHERE i.sequence_id = ? GROUP BY m.item_id',
      [sequenceId]);
    return new Map(rows.map((r) => [r.item_id, Number(r.at)]));
  }

  declined(sequenceId: string): boolean {
    return !!this.db.get(`SELECT 1 AS x WHERE ${DECLINED('?')}`, [sequenceId]);
  }

  queuedSequenceIds(): string[] {
    const rows = this.db.all<UnsentRow>(
      `${UNSENT} AND v.sequence_id IN (SELECT s.id FROM decision_sequence s WHERE s.resolved_at IS NULL AND NOT ${DECLINED('s.id')})
       ORDER BY v.sequence_id`,
    );
    return [...new Set(rows.filter((r) => this.isLive(r)).map((r) => r.sequence_id))];
  }

  // A Reject is live while it is its item's standing verdict, an Ask until a later Accept stands; new words kill both
  private isLive(r: UnsentRow): boolean {
    if (r.i_version !== r.item_version || r.i_state === 'dropped') return false;
    const standing = standingVerdict(this.db, r.item_id);
    if (r.verdict === 'reject') return r.i_state === 'rejected' && standing?.id === r.id;
    return !(standing?.verdict === 'accept' && Number(standing.at) >= r.at);
  }

  // Author ids of rejected items whose newest Reject has reached the author: the ones a resubmit answers
  sentRejectIds(sequenceId: string): Set<string> {
    return new Set(this.db.all<{ author_id: string }>(
      `SELECT i.author_id FROM decision_item i WHERE i.sequence_id = ? AND i.state = 'rejected'
         AND (SELECT v.sent_at FROM decision_verdict v WHERE v.item_id = i.id AND v.verdict = 'reject'
              ORDER BY v.at DESC, v.rowid DESC LIMIT 1) IS NOT NULL`,
      [sequenceId],
    ).map((r) => r.author_id));
  }

  decline(sequenceId: string, version: number, reason: string, now = Date.now()): Decided {
    return this.sequenceVerdict(sequenceId, now, (tx, s) => {
      if (s.resolved_at !== null) return 'already decided';
      if (version !== Number(s.version)) return 'the draft changed — reload it and decide again';
      if (tx.get(`SELECT 1 AS x WHERE ${DECLINED('?')}`, [sequenceId])) return 'already declined';
      return { verdict: 'decline', note: reason };
    });
  }

  undoDecline(sequenceId: string, now = Date.now()): Decided {
    return this.sequenceVerdict(sequenceId, now, (tx, s) => {
      const at = this.standingDeclineAt(tx, sequenceId);
      if (s.resolved_at !== null || at === undefined || now - at > UNDO_MS) return 'too late to undo';
      return { verdict: 'undo' };
    });
  }

  // Unresolved sequences whose Decline has outlived its undo window, with the version it was given on
  dueDeclines(now = Date.now()): Array<{ sequence: SequenceWithItems; reason: string; version: number }> {
    const rows = this.db.all<Row>(`SELECT s.* FROM decision_sequence s WHERE s.resolved_at IS NULL AND ${DECLINED('s.id')} ORDER BY s.rowid`);
    return rows.flatMap((r) => {
      const d = this.db.get<Row>(
        'SELECT note, at, sequence_version FROM decision_verdict WHERE sequence_id = ? AND item_id IS NULL ORDER BY at DESC, rowid DESC LIMIT 1',
        [String(r.id)]);
      return d && now - Number(d.at) > UNDO_MS
        ? [{ sequence: this.withItems(r), reason: String(d.note ?? ''), version: Number(d.sequence_version) }] : [];
    });
  }

  // A Decline given on a version the draft has since moved past isn't the user's verdict on the new one
  dropDecline(sequenceId: string, note: string, now = Date.now()): void {
    this.db.write((tx) => insertVerdict(tx, randomUUID(), { sequenceId, verdict: 'undo', note, by: 'session' }, now));
    this.changed(sequenceId);
  }

  // Each of your messages says whether its turn went out, still waits for the author, or never will
  threadView(itemId: string): ThreadMessage[] {
    const live = new Set(this.db.all<UnsentRow>(`${UNSENT} AND v.item_id = ?`, [itemId]).filter((r) => this.isLive(r)).map((r) => r.id));
    return this.db.all<Row>(
      'SELECT m.*, v.sent_at AS v_sent FROM decision_message m LEFT JOIN decision_verdict v ON v.id = m.verdict_id WHERE m.item_id = ? ORDER BY m.at, m.rowid',
      [itemId],
    ).map((r) => {
      const m = toMessage(r);
      if (m.role !== 'you' || !m.verdictId) return m;
      return { ...m, status: r.v_sent !== null ? 'sent' : live.has(m.verdictId) ? 'queued' : 'withdrawn' };
    });
  }

  private standingDeclineAt(tx: OutpostDb, sequenceId: string): number | undefined {
    const d = tx.get<{ verdict: string; at: number }>(
      'SELECT verdict, at FROM decision_verdict WHERE sequence_id = ? AND item_id IS NULL ORDER BY at DESC, rowid DESC LIMIT 1', [sequenceId]);
    return d?.verdict === 'decline' ? Number(d.at) : undefined;
  }

  private sequenceVerdict(
    sequenceId: string, now: number,
    check: (tx: OutpostDb, s: Row) => string | { verdict: 'decline' | 'undo'; note?: string },
  ): Decided {
    let refusal: string | undefined;
    const id = randomUUID();
    this.db.write((tx) => {
      const s = tx.get<Row>('SELECT * FROM decision_sequence WHERE id = ?', [sequenceId]);
      if (!s) { refusal = 'not found'; return; }
      const r = check(tx, s);
      if (typeof r === 'string') { refusal = r; return; }
      insertVerdict(tx, id, { sequenceId, verdict: r.verdict, note: r.note }, now);
    });
    if (refusal) return { ok: false, reason: refusal };
    this.changed(sequenceId);
    return { ok: true, verdict: this.verdict(id)!, sequence: this.sequence(sequenceId)! };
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

// A user Reject no later user Accept answers, whatever the item's state now: a redraft that keeps the call reopens it
function heldByReject(db: OutpostDb, sequenceId: string): boolean {
  const rows = db.all<{ item_id: string; verdict: Verdict }>(
    `SELECT v.item_id, v.verdict FROM decision_verdict v JOIN decision_item i ON i.id = v.item_id
      WHERE v.sequence_id = ? AND v.by = 'user' AND i.state <> 'dropped' AND v.verdict IN ('accept', 'reject', 'undo') ORDER BY v.at, v.rowid`,
    [sequenceId]);
  const given = new Map<string, Verdict[]>();
  for (const r of rows) {
    const stack = given.get(r.item_id) ?? [];
    // An undo takes back the verdict before it
    if (r.verdict === 'undo') stack.pop();
    else stack.push(r.verdict);
    given.set(r.item_id, stack);
  }
  return [...given.values()].some((s) => s.at(-1) === 'reject');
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
  if (v.verdict !== 'undo' && tx.get(`SELECT 1 AS x WHERE ${DECLINED('?')}`, [cur.sequence_id])) return DECLINE_STANDS;
  if (v.verdict === 'ask') return undefined;
  if (v.verdict === 'accept') return isAccepted(cur.state) ? 'already accepted' : undefined;
  if (v.verdict === 'reject') return cur.state === 'rejected' ? 'already rejected' : undefined;
  const last = standingVerdict(tx, v.itemId);
  return cur.state === 'accepted' && last?.verdict === 'accept' && now - Number(last.at) <= UNDO_MS ? undefined : 'too late to undo';
}

const standingVerdict = (tx: OutpostDb, itemId: string): Row | undefined =>
  standingOf(tx.all<Row>("SELECT * FROM decision_verdict WHERE item_id = ? AND verdict <> 'ask' ORDER BY at DESC, rowid DESC", [itemId]));

// The newest verdict no later undo took back, from an item's non-Ask verdicts newest first: each undo cancels the newest still standing before it
export function standingOf<R extends { verdict?: unknown }>(rows: R[]): R | undefined {
  let cancelled = 0;
  for (const row of rows) {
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

const event = (version: number, at: number, draftVersion: number | null, session?: string): VersionEvent =>
  ({ version, at, ...(draftVersion === null ? {} : { draftVersion }), ...(session === undefined ? {} : { session }) });

function upsertItem(tx: OutpostDb, sequenceId: string, version: number, item: SavedItem, now: number): void {
  const authored = [
    item.position, version, item.title, item.choice,
    item.alternatives ? JSON.stringify(item.alternatives) : null, item.noAlternative ?? null,
    item.reasoning, JSON.stringify(item.refs), JSON.stringify(item.dependsOn), item.renderAs ?? 'text', item.background ?? null,
  ];
  const old = tx.get<{ id: string; version: number; choice: string; state: ItemState; state_reason: string | null; was_choice: string | null }>(
    'SELECT id, version, choice, state, state_reason, was_choice FROM decision_item WHERE sequence_id = ? AND author_id = ?',
    [sequenceId, item.authorId],
  );
  if (!old) {
    tx.run(
      `INSERT INTO decision_item (id, sequence_id, author_id, position, draft_version, title, choice, alternatives, no_alternative,
         reasoning, refs, depends_on, render_as, background, state, state_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [randomUUID(), sequenceId, item.authorId, ...authored, item.state ?? 'open', item.stateReason ?? null, now],
    );
    return;
  }
  const wasChoice = item.wasChoice !== undefined ? item.wasChoice : old.choice !== item.choice ? old.choice : old.was_choice;
  const [state, reason] = item.state ? [item.state, item.stateReason ?? null] : [old.state, old.state_reason];
  tx.run(
    `UPDATE decision_item SET position = ?, draft_version = ?, title = ?, choice = ?, alternatives = ?, no_alternative = ?,
       reasoning = ?, refs = ?, depends_on = ?, render_as = ?, background = ?, version = ?, was_choice = ?, state = ?, state_reason = ?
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
    ...(r.plan_target != null ? { planTarget: JSON.parse(String(r.plan_target)) as PlanTarget } : {}),
  };
}

function toItem(r: Row): DecisionItem {
  return {
    id: String(r.id), sequenceId: String(r.sequence_id), authorId: String(r.author_id), position: Number(r.position),
    version: Number(r.version), draftVersion: Number(r.draft_version), title: String(r.title), choice: String(r.choice),
    alternatives: r.alternatives === null ? undefined : JSON.parse(String(r.alternatives)), noAlternative: opt(r.no_alternative),
    reasoning: String(r.reasoning), background: opt(r.background), refs: JSON.parse(String(r.refs)), dependsOn: JSON.parse(String(r.depends_on)),
    renderAs: r.render_as as ItemRenderAs, state: r.state as ItemState, stateReason: opt(r.state_reason), wasChoice: opt(r.was_choice),
    shownAt: opt(r.shown_at), decidedAt: opt(r.decided_at), decidedBy: opt(r.decided_by), createdAt: Number(r.created_at),
  };
}

function toVerdict(r: Row): DecisionVerdict {
  return {
    id: String(r.id), sequenceId: String(r.sequence_id), itemId: opt(r.item_id), verdict: r.verdict as Verdict, note: opt(r.note),
    itemVersion: opt(r.item_version), sequenceVersion: Number(r.sequence_version), by: r.by as DecidedBy,
    shownAt: opt(r.shown_at), pressedAt: opt(r.pressed_at), at: Number(r.at), sentAt: opt(r.sent_at), priorState: opt(r.prior_state),
  };
}

function toMessage(r: Row): DecisionMessage {
  return { id: String(r.id), itemId: String(r.item_id), role: r.role as MessageRole, text: String(r.text), verdictId: opt(r.verdict_id), at: Number(r.at) };
}
