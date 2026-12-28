import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';

// Every tool call an action session had blocked by allowlist-miss, with the rule that
// would have let it through. A denial that keeps recurring is direct evidence the
// action's permissions or its instructions are wrong, so these outlive the process
// that observed them — they used to be a Map that died with every daemon restart.

export type DenialDisposition = 'promote' | 'never' | 'fix-action';

// What we decided to do about a denial, once. `never` is why this is a stored verdict
// rather than a deletion — "we decided no" has to survive so the next improvement cycle
// does not re-propose the same grant.
export interface DenialVerdict {
  disposition: DenialDisposition;
  group?: string;                                                    // set when disposition === 'promote'
  rule?: { kind: 'tool' | 'bash' | 'mcp' | 'path'; value: string };  // ditto
  reason: string;
  decidedAt: number;
  decidedBy: 'user' | 'improver';
}

export interface ActionDenial {
  id: string;
  actionName: string;
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  // `none` is the honest answer for a call no rule could unblock (an unresolvable redirect
  // target, an unquoted expansion): `value` is then the reason, and the Allow button on that
  // row is refused by POST /api/allowlist/rules — the fix belongs in the action's command.
  suggested: { kind: 'tool' | 'bash' | 'mcp' | 'path' | 'none'; value: string };
  at: number;
  count: number;
  runId?: string;
  verdict?: DenialVerdict;
}

interface Persisted {
  byAction?: Record<string, ActionDenial[]>;
}

const DENIALS_PER_ACTION = 50;
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

// A list's order is creation order (rowid), newest first: a repeat updates its row in place.
export class DenialsStore {
  private byAction = new Map<string, ActionDenial[]>();

  constructor(
    private readonly db: OutpostDb = openScratchDb(),
    private readonly now: () => number = () => Date.now(),
  ) {
    db.write((tx) => {
      tx.run('DELETE FROM denials WHERE at < ?', [this.now() - MAX_AGE_MS]);
      tx.run(`DELETE FROM denials WHERE rowid IN (SELECT rowid FROM (
        SELECT rowid, ROW_NUMBER() OVER (PARTITION BY action ORDER BY rowid DESC) AS n FROM denials) WHERE n > ?)`, [DENIALS_PER_ACTION]);
    });
    for (const r of db.all<{ action: string; doc: string }>('SELECT action, doc FROM denials ORDER BY rowid DESC')) {
      const list = this.byAction.get(r.action) ?? [];
      list.push(JSON.parse(r.doc) as ActionDenial);
      this.byAction.set(r.action, list);
    }
  }

  record(input: Omit<ActionDenial, 'id' | 'at' | 'count'>): ActionDenial {
    const list = this.byAction.get(input.actionName) ?? [];
    const existing = list.find((d) =>
      d.toolName === input.toolName
      && d.suggested.kind === input.suggested.kind
      && d.suggested.value === input.suggested.value);
    if (existing) {
      const next: ActionDenial = {
        ...existing, count: existing.count + 1, at: this.now(), sessionId: input.sessionId,
        ...(input.runId ? { runId: input.runId } : {}),
      };
      this.db.write((tx) => tx.run('UPDATE denials SET at = ?, doc = ? WHERE id = ?', [next.at, JSON.stringify(next), next.id]));
      return Object.assign(existing, next);
    }
    const denial: ActionDenial = { ...input, id: randomUUID(), at: this.now(), count: 1 };
    this.db.write((tx) => {
      tx.run('INSERT INTO denials (id, action, at, doc) VALUES (?, ?, ?, ?)', [denial.id, denial.actionName, denial.at, JSON.stringify(denial)]);
      tx.run('DELETE FROM denials WHERE action = ? AND rowid NOT IN (SELECT rowid FROM denials WHERE action = ? ORDER BY rowid DESC LIMIT ?)',
        [denial.actionName, denial.actionName, DENIALS_PER_ACTION]);
    });
    list.unshift(denial);
    if (list.length > DENIALS_PER_ACTION) list.length = DENIALS_PER_ACTION;
    this.byAction.set(input.actionName, list);
    return denial;
  }

  list(action: string): ActionDenial[] { return this.byAction.get(action) ?? []; }

  all(): Record<string, ActionDenial[]> { return Object.fromEntries(this.byAction); }

  // Denials with no verdict yet — what an improvement cycle or the user still has to act on.
  // Keyed on verdict PRESENCE, not disposition: an applied `promote` is just as resolved as a
  // `never`, and keying on disposition would have the model re-propose a grant that already
  // exists every cycle.
  unresolved(action: string): ActionDenial[] { return this.list(action).filter((d) => !d.verdict); }

  setVerdict(action: string, id: string, verdict: DenialVerdict): boolean {
    const denial = this.byAction.get(action)?.find((d) => d.id === id);
    if (!denial) return false;
    this.db.write((tx) => tx.run('UPDATE denials SET doc = ? WHERE id = ?', [JSON.stringify({ ...denial, verdict }), id]));
    denial.verdict = verdict;
    return true;
  }
}

const isDenial = (d: ActionDenial | null | undefined): d is ActionDenial =>
  !!d && typeof d.id === 'string' && typeof d.toolName === 'string' && typeof d.at === 'number'
  && typeof d.count === 'number' && typeof d.suggested?.kind === 'string' && typeof d.suggested?.value === 'string';

export function denialsImport(runtimeDir: string): LegacyImport<ActionDenial[][]> {
  const path = join(runtimeDir, 'denials.json');
  return {
    store: 'denials',
    files: [path],
    // Fatal, and an unparseable file imports as empty (as the file loader read it): a retry after
    // a boot that recorded denials would land the legacy rows above newer ones and duplicate repeats.
    fatal: true,
    parse: (raw) => {
      let parsed: Persisted | null;
      try { parsed = JSON.parse(raw.get(path)!) as Persisted | null; } catch { return []; }
      return Object.entries(parsed?.byAction ?? {}).map(([name, list]) =>
        (Array.isArray(list) ? list : []).filter(isDenial).map((d) => ({ ...d, actionName: name })));
    },
    // The file lists newest first; inserting oldest first makes rowid order creation order.
    insert: (tx, lists) => {
      for (const list of lists) {
        for (const d of [...list].reverse()) {
          tx.run('INSERT OR IGNORE INTO denials (id, action, at, doc) VALUES (?, ?, ?, ?)', [d.id, d.actionName, d.at, JSON.stringify(d)]);
        }
      }
    },
  };
}
