import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';

// Every change to an action's SKILL.md, as an append-only event log. Approve used to
// writeFileSync straight over the file, and ~/.outpost/actions is untracked — so an applied
// edit had no prior snapshot, no diff and no way back. A human clicking approve occasionally
// can live with that; a cron rewriting skills cannot.
//
// Bodies are content-addressed rows keyed by sha256: reverting to an earlier text, or
// reapplying an identical one, costs nothing. Event order is rowid order.
//
// The body-changing events for one action form a contiguous chain — each event's "before" is
// the previous chain entry's body, never a separately stored copy. applyWrite holds that
// invariant by recording a `drifted` event whenever the on-disk text doesn't match the chain
// head, which is what turns writes the daemon didn't make (a hand edit, a worktree/runtime
// desync) into visible history rather than silent holes. Bundled-action updates arrive through
// noteBundleUpdate instead.

export type ActionEventKind =
  | 'created'
  | 'applied'
  | 'reverted'
  | 'drifted'
  | 'deleted'
  | 'proposed'
  | 'rejected'
  // An improver cycle that examined the action and concluded nothing was worth
  // changing. Carries no body, so it stays out of BODY_CHANGING and off the chain.
  | 'reviewed'
  // A proposal's replay eval and its verdict (see src/eval/). Carries no body.
  | 'evaluated';

export type ActionAuthor = 'user' | 'improver' | 'external' | 'system';

export type AllowlistRuleKind = 'tool' | 'bash' | 'mcp' | 'path';

export const BODY_CHANGING: ReadonlySet<ActionEventKind> = new Set<ActionEventKind>([
  'created', 'applied', 'reverted', 'drifted', 'deleted',
]);

export interface ActionEvent {
  id: string;
  action: string;
  kind: ActionEventKind;
  at: number;
  author: ActionAuthor;
  bodySha?: string;
  bodyBytes?: number;
  rationale?: string;
  feedback?: string;
  allowlistAdds?: Array<{ kind: AllowlistRuleKind; value: string }>;
  allowlistRemoved?: Array<{ kind: string; value: string }>;
  sessionId?: string;
  runId?: string;
  revertOf?: string;
  citedRunIds?: string[];
  evalId?: string;
}

export interface RecordInput {
  action: string;
  kind: ActionEventKind;
  author: ActionAuthor;
  body?: string;
  rationale?: string;
  feedback?: string;
  allowlistAdds?: ActionEvent['allowlistAdds'];
  allowlistRemoved?: ActionEvent['allowlistRemoved'];
  sessionId?: string;
  runId?: string;
  revertOf?: string;
  citedRunIds?: string[];
  evalId?: string;
}

export interface ApplyWriteInput extends Omit<RecordInput, 'kind' | 'body'> {
  dir: string;
  body: string;
  kind?: 'applied' | 'reverted';
}

const MAX_EVENTS_PER_ACTION = 200;
const MAX_BODIES_PER_ACTION = 25;

function readSkillMd(dir: string): string | undefined {
  try { return readFileSync(join(dir, 'SKILL.md'), 'utf8'); } catch { return undefined; }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function isEvent(ev: ActionEvent | null | undefined): ev is ActionEvent {
  return !!ev && typeof ev.id === 'string' && !!ev.id && typeof ev.action === 'string' && !!ev.action
    && typeof ev.kind === 'string' && !!ev.kind && typeof ev.at === 'number';
}

export class ActionRevisionsStore {
  // Oldest-first per action — chain walking reads forward, listByAction reverses for the UI.
  private byAction = new Map<string, ActionEvent[]>();

  constructor(
    private readonly db: OutpostDb = openScratchDb(),
    private readonly newId: () => string = () => randomUUID(),
    private readonly now: () => number = () => Date.now(),
    private readonly maxEventsPerAction: number = MAX_EVENTS_PER_ACTION,
    private readonly maxBodiesPerAction: number = MAX_BODIES_PER_ACTION,
  ) {
    this.load();
  }

  private load(): void {
    for (const row of this.db.all<{ doc: string }>('SELECT doc FROM action_revisions ORDER BY rowid')) {
      const ev = JSON.parse(row.doc) as ActionEvent;
      if (!isEvent(ev)) continue;
      const list = this.byAction.get(ev.action);
      if (list) list.push(ev);
      else this.byAction.set(ev.action, [ev]);
    }
    const overflow: string[] = [];
    for (const [action, list] of this.byAction) {
      if (list.length <= this.maxEventsPerAction) continue;
      overflow.push(...list.slice(0, list.length - this.maxEventsPerAction).map((e) => e.id));
      this.byAction.set(action, list.slice(-this.maxEventsPerAction));
    }
    const keep = this.retainedShas();
    const staleBodies = this.db.all<{ sha: string }>('SELECT sha FROM action_revision_bodies')
      .map((r) => r.sha).filter((sha) => !keep.has(sha));
    if (overflow.length === 0 && staleBodies.length === 0) return;
    this.db.write((tx) => {
      for (const id of overflow) tx.run('DELETE FROM action_revisions WHERE id = ?', [id]);
      for (const sha of staleBodies) tx.run('DELETE FROM action_revision_bodies WHERE sha = ?', [sha]);
    });
  }

  // Bodies referenced by the newest events, with a separate quota for the chain: a burst of
  // rejected proposals must not evict the chain head, or applyWrite's drift check would see a
  // missing body and record a bogus `drifted` on the next apply.
  private retainedShas(): Set<string> {
    const keep = new Set<string>();
    for (const list of this.byAction.values()) {
      const withBody = list.filter((e) => e.bodySha);
      const chain = withBody.filter((e) => BODY_CHANGING.has(e.kind));
      for (const e of withBody.slice(-this.maxBodiesPerAction)) keep.add(e.bodySha!);
      for (const e of chain.slice(-this.maxBodiesPerAction)) keep.add(e.bodySha!);
    }
    return keep;
  }

  private chainOf(action: string): ActionEvent[] {
    return (this.byAction.get(action) ?? []).filter((e) => BODY_CHANGING.has(e.kind) && e.bodySha);
  }

  record(input: RecordInput): ActionEvent {
    const event: ActionEvent = {
      id: this.newId(),
      action: input.action,
      kind: input.kind,
      at: this.now(),
      author: input.author,
    };
    const body = input.body;
    if (body !== undefined) {
      event.bodySha = sha256(body);
      event.bodyBytes = Buffer.byteLength(body);
    }
    if (input.rationale) event.rationale = input.rationale;
    if (input.feedback) event.feedback = input.feedback;
    if (input.allowlistAdds?.length) event.allowlistAdds = input.allowlistAdds;
    if (input.allowlistRemoved?.length) event.allowlistRemoved = input.allowlistRemoved;
    if (input.sessionId) event.sessionId = input.sessionId;
    if (input.runId) event.runId = input.runId;
    if (input.revertOf) event.revertOf = input.revertOf;
    if (input.citedRunIds?.length) event.citedRunIds = input.citedRunIds;
    if (input.evalId) event.evalId = input.evalId;

    this.db.write((tx) => {
      if (body !== undefined) tx.run('INSERT OR IGNORE INTO action_revision_bodies (sha, body) VALUES (?, ?)', [event.bodySha!, body]);
      tx.run('INSERT INTO action_revisions (id, action, kind, at, doc) VALUES (?, ?, ?, ?, ?)',
        [event.id, event.action, event.kind, event.at, JSON.stringify(event)]);
    });
    const list = this.byAction.get(event.action);
    if (list) list.push(event);
    else this.byAction.set(event.action, [event]);
    return event;
  }

  // Records genesis or drift so the head matches onDisk; returns the prior head (undefined if none).
  private reconcileHead(action: string, onDisk: string | undefined): ActionEvent | undefined {
    const chain = this.chainOf(action);
    const last = chain[chain.length - 1];
    // A deleted action starts a fresh chain — recreating it is a `created`, not drift off the
    // body it had before deletion.
    const head = last && last.kind !== 'deleted' ? last : undefined;
    if (!head) {
      if (onDisk !== undefined) {
        this.record({
          action, kind: 'created', author: 'system', body: onDisk,
          rationale: 'genesis snapshot of the pre-existing SKILL.md',
        });
      }
    } else if (this.bodyFor(head.bodySha) !== onDisk) {
      this.record({ action, kind: 'drifted', author: 'external', body: onDisk ?? '' });
    }
    return head;
  }

  // The only sanctioned way to change an action's SKILL.md.
  applyWrite(input: ApplyWriteInput): ActionEvent {
    const { action, dir, body, kind, ...meta } = input;
    const onDisk = readSkillMd(dir);
    // Genesis and drift describe on-disk state already observed, so they hold whether or not
    // the write below then succeeds. A failed write leaves no phantom `applied`.
    const head = this.reconcileHead(action, onDisk);

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), body);

    const terminal: ActionEventKind = kind ?? (!head && onDisk === undefined ? 'created' : 'applied');
    return this.record({ ...meta, action, kind: terminal, body });
  }

  // A newer bundled copy was installed; `system` keeps it from reading as a user edit.
  noteBundleUpdate(input: { action: string; before: string | undefined; after: string }): ActionEvent | undefined {
    if (input.before === input.after) return undefined;
    this.reconcileHead(input.action, input.before);
    return this.record({
      action: input.action, kind: 'applied', author: 'system', body: input.after,
      rationale: 'bundled action updated from repo',
    });
  }

  noteDeleted(action: string, dir: string): ActionEvent | undefined {
    const body = readSkillMd(dir);
    if (body === undefined) return undefined;
    return this.record({ action, kind: 'deleted', author: 'user', body });
  }

  bodyFor(sha: string | undefined): string | undefined {
    if (!sha) return undefined;
    return this.db.get<{ body: string }>('SELECT body FROM action_revision_bodies WHERE sha = ?', [sha])?.body;
  }

  listByAction(action: string, opts: { limit?: number } = {}): ActionEvent[] {
    const rows = [...(this.byAction.get(action) ?? [])].reverse();
    return opts.limit !== undefined ? rows.slice(0, opts.limit) : rows;
  }

  eventById(action: string, id: string): ActionEvent | undefined {
    return (this.byAction.get(action) ?? []).find((e) => e.id === id);
  }

  previousBodyOf(action: string, eventId: string): string | undefined {
    const chain = this.chainOf(action);
    const idx = chain.findIndex((e) => e.id === eventId);
    if (idx <= 0) return undefined;
    return this.bodyFor(chain[idx - 1]!.bodySha);
  }

  chainHead(action: string): ActionEvent | undefined {
    const chain = this.chainOf(action);
    return chain[chain.length - 1];
  }

  previousChainEvent(action: string, eventId: string): ActionEvent | undefined {
    const chain = this.chainOf(action);
    const idx = chain.findIndex((e) => e.id === eventId);
    return idx > 0 ? chain[idx - 1] : undefined;
  }

  headBodyAt(action: string, at: number): string | undefined {
    const upTo = this.chainOf(action).filter((e) => e.at <= at);
    return this.bodyFor(upTo[upTo.length - 1]?.bodySha);
  }
}

interface RevisionsImport {
  events: ActionEvent[];
  bodies: Array<[string, string]>;
}

// A body that can't be read is left out for good: unlike the old lazy bodyFor, nothing retries it.
function readBodies(bodiesDir: string): Array<[string, string]> {
  let names: string[];
  try {
    names = readdirSync(bodiesDir).filter((n) => n.endsWith('.md'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return names.flatMap((name): Array<[string, string]> => {
    try {
      return [[basename(name, '.md'), readFileSync(join(bodiesDir, name), 'utf8')]];
    } catch (e) {
      console.warn(`[action-revisions] import: skipping body ${name}: ${(e as Error).message}`);
      return [];
    }
  });
}

export function actionRevisionsImport(runtimeDir: string): LegacyImport<RevisionsImport> {
  const dir = join(runtimeDir, 'action-revisions');
  const indexPath = join(dir, 'index.jsonl');
  const bodiesDir = join(dir, 'bodies');
  return {
    store: 'action-revisions',
    // Only the index is listed, so an unreadable one fails the import. Fatal: a store started
    // empty records a genesis `created` for each action applied or bundle-updated before the
    // import lands, and the imported chain would then land after it in rowid order.
    files: [indexPath],
    fatal: true,
    parse: (raw) => {
      const events: ActionEvent[] = [];
      for (const line of raw.get(indexPath)!.split('\n')) {
        if (!line) continue;
        let ev: ActionEvent | undefined;
        try { ev = JSON.parse(line) as ActionEvent; } catch { continue; }
        if (isEvent(ev)) events.push(ev);
      }
      return { events, bodies: readBodies(bodiesDir) };
    },
    insert: (tx, { events, bodies }) => {
      for (const [sha, body] of bodies) tx.run('INSERT OR IGNORE INTO action_revision_bodies (sha, body) VALUES (?, ?)', [sha, body]);
      for (const ev of events) {
        tx.run('INSERT OR IGNORE INTO action_revisions (id, action, kind, at, doc) VALUES (?, ?, ?, ?, ?)',
          [ev.id, ev.action, ev.kind, ev.at, JSON.stringify(ev)]);
      }
    },
  };
}
