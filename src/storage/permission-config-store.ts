import { openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';
import type { PermissionGroup, PermissionGroupMap } from '../actions/types.js';

export type GroupSet = 'live' | 'seeded';

const INSERT_SQL = 'INSERT INTO permission_groups (kind, name, doc) VALUES (?, ?, ?)';

// A set comes back in rowid order: an upsert keeps a group's place and a new group appends.
export class PermissionConfigStore {
  constructor(private readonly db: OutpostDb = openScratchDb()) {}

  groups(kind: GroupSet): PermissionGroupMap {
    const out: PermissionGroupMap = {};
    for (const r of this.db.all<{ name: string; doc: string }>(
      'SELECT name, doc FROM permission_groups WHERE kind = ? ORDER BY rowid', [kind],
    )) out[r.name] = JSON.parse(r.doc) as PermissionGroup;
    return out;
  }

  setGroup(name: string, group: PermissionGroup): void {
    this.db.write((tx) => tx.run(
      `${INSERT_SQL} ON CONFLICT (kind, name) DO UPDATE SET doc = excluded.doc`, ['live', name, JSON.stringify(group)]));
  }

  // One write, so the live set and the snapshot it was reconciled against never disagree.
  replaceGroups(live: PermissionGroupMap, seeded: PermissionGroupMap): void {
    this.db.write((tx) => {
      tx.run('DELETE FROM permission_groups');
      insertSet(tx, INSERT_SQL, 'live', live);
      insertSet(tx, INSERT_SQL, 'seeded', seeded);
    });
  }
}

function insertSet(tx: OutpostDb, sql: string, kind: GroupSet, map: PermissionGroupMap): void {
  for (const [name, group] of Object.entries(map)) tx.run(sql, [kind, name, JSON.stringify(group)]);
}

// Fatal, so a hand-edit typo stops boot naming the file instead of booting on the default.
export function permissionGroupsImport(
  livePath: string, seededPath: string,
): LegacyImport<Partial<Record<GroupSet, PermissionGroupMap>>> {
  return {
    store: 'permission-groups',
    files: [livePath, seededPath],
    fatal: true,
    parse: (raw) => ({
      ...(raw.has(livePath) ? { live: parseGroupMap(raw.get(livePath)!, livePath) } : {}),
      ...(raw.has(seededPath) ? { seeded: parseGroupMap(raw.get(seededPath)!, seededPath) } : {}),
    }),
    insert: (tx, data) => {
      if (!data.live) return;
      const sql = INSERT_SQL.replace('INSERT', 'INSERT OR IGNORE');
      insertSet(tx, sql, 'live', data.live);
      if (data.seeded) insertSet(tx, sql, 'seeded', data.seeded);
    },
  };
}

const RULE_FIELDS = ['alwaysAllow', 'alwaysAllowBashPatterns', 'alwaysAllowMcpPatterns', 'alwaysAllowPathPatterns'] as const;

function parseGroupMap(text: string, path: string): PermissionGroupMap {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (e) { throw new Error(`${path}: ${(e as Error).message}`); }
  if (!isPlainObject(parsed) || !Object.values(parsed).every(isGroup)) {
    throw new Error(`${path}: not a map of permission groups`);
  }
  return parsed as PermissionGroupMap;
}

const isGroup = (v: unknown): boolean => isPlainObject(v) && RULE_FIELDS.every((f) =>
  v[f] === undefined || (Array.isArray(v[f]) && (v[f] as unknown[]).every((r) => typeof r === 'string')));

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
