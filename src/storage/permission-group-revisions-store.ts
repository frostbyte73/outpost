import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';
import type { PermissionGroup } from '../actions/types.js';

// Permission groups are the only thing that grants an action anything, so an edit to one
// is a security change and needs the audit trail actions already get. Groups are small
// JSON, so full before/after snapshots are cheaper than the content-addressed bodies
// action-revisions-store.ts needs — a revision is directly revertable with no chain to walk.

export type GroupAuthor = 'user' | 'improver' | 'system';

export interface GroupRevision {
  id: string;
  group: string;
  at: number;
  author: GroupAuthor;
  rationale?: string;
  before: PermissionGroup | null;
  after: PermissionGroup;
  revertOf?: string;
}

const MAX_PER_GROUP = 200;

// Rows are never deleted, so a revert can still find a revision trimmed out of byGroup.
export class PermissionGroupRevisionsStore {
  private readonly byGroup = new Map<string, GroupRevision[]>();
  private readonly byId = new Map<string, GroupRevision>();

  constructor(
    private readonly db: OutpostDb = openScratchDb(),
    private readonly now: () => number = () => Date.now(),
  ) {
    for (const row of db.all<{ doc: string }>('SELECT doc FROM permission_group_revisions ORDER BY at, rowid')) {
      this.index(JSON.parse(row.doc) as GroupRevision);
    }
  }

  record(input: Omit<GroupRevision, 'id' | 'at'>): GroupRevision {
    const rev: GroupRevision = { ...input, id: randomUUID(), at: this.now() };
    this.db.write((tx) => insertRevision(tx, rev, false));
    this.index(rev);
    return rev;
  }

  list(group: string): GroupRevision[] {
    return [...(this.byGroup.get(group) ?? [])].reverse();
  }

  get(id: string): GroupRevision | undefined {
    return this.byId.get(id);
  }

  private index(rev: GroupRevision): void {
    const list = this.byGroup.get(rev.group) ?? [];
    list.push(rev);
    if (list.length > MAX_PER_GROUP) list.splice(0, list.length - MAX_PER_GROUP);
    this.byGroup.set(rev.group, list);
    this.byId.set(rev.id, rev);
  }
}

function insertRevision(tx: OutpostDb, rev: GroupRevision, orIgnore: boolean): void {
  tx.run(`INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO permission_group_revisions (id, grp, at, doc) VALUES (?, ?, ?, ?)`,
    [rev.id, rev.group, rev.at, JSON.stringify(rev)]);
}

export function permissionGroupRevisionsImport(runtimeDir: string): LegacyImport<GroupRevision[]> {
  const path = join(runtimeDir, 'permission-group-revisions.jsonl');
  return {
    store: 'permission-group-revisions',
    files: [path],
    parse: (raw) => raw.get(path)!.split('\n').flatMap((line) => {
      if (!line.trim()) return [];
      try {
        const rev = JSON.parse(line) as GroupRevision | null;
        const valid = !!rev && typeof rev.id === 'string' && !!rev.id && typeof rev.group === 'string' && !!rev.group
          && typeof rev.at === 'number';
        return valid ? [rev] : [];
      } catch {
        return [];
      }
    }),
    insert: (tx, revs) => { for (const rev of revs) insertRevision(tx, rev, true); },
  };
}
