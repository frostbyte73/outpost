import { basename, join } from 'node:path';
import { listLegacyDir, openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';
import type { PermissionGroup, PermissionGroupMap } from '../actions/types.js';
import type { AllowlistConfig, RuleKind } from '../permissions/allowlist.js';

export type GroupSet = 'live' | 'seeded';

export const APPROVAL_MODES = ['ask', 'accept-edits', 'plan', 'bypass'] as const;

const INSERT_SQL = 'INSERT INTO permission_groups (kind, name, doc) VALUES (?, ?, ?)';
const RULE_INSERT = 'INSERT OR IGNORE INTO allowlist_rules (scope, kind, value) VALUES (?, ?, ?)';
const GLOBAL_SEEDED = 'global_seeded';
const KIND_FIELD = {
  tool: 'alwaysAllow', bash: 'alwaysAllowBashPatterns', mcp: 'alwaysAllowMcpPatterns', path: 'alwaysAllowPathPatterns',
} as const satisfies Record<RuleKind, keyof AllowlistConfig>;

// Keys a project the way the legacy ~/.outpost/allowlists/<name>.json files did, so an import keeps them.
export const projectRuleScope = (cwd: string): string => `project:${cwd.replace(/\//g, '-')}`;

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

  rules(scope: string): AllowlistConfig {
    const cfg: Required<AllowlistConfig> = {
      alwaysAllow: [], alwaysAllowBashPatterns: [], alwaysAllowMcpPatterns: [], alwaysAllowPathPatterns: [],
    };
    for (const r of this.db.all<{ kind: RuleKind; value: string }>(
      'SELECT kind, value FROM allowlist_rules WHERE scope = ? ORDER BY rowid', [scope],
    )) cfg[KIND_FIELD[r.kind]].push(r.value);
    return cfg;
  }

  replaceRules(scope: string, cfg: AllowlistConfig): void {
    this.db.write((tx) => {
      tx.run('DELETE FROM allowlist_rules WHERE scope = ?', [scope]);
      insertRules(tx, scope, cfg);
    });
  }

  // A marker rather than "no global rows", so revoking every global rule doesn't bring the default back.
  seedGlobalOnce(defaults: AllowlistConfig): AllowlistConfig {
    this.db.write((tx) => {
      if (tx.get('SELECT 1 FROM allowlist_meta WHERE key = ?', [GLOBAL_SEEDED])) return;
      insertRules(tx, 'global', defaults);
      markGlobalSeeded(tx);
    });
    return this.rules('global');
  }

  approvalModes(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.db.all<{ session_id: string; mode: string }>('SELECT session_id, mode FROM approval_modes')) {
      out[r.session_id] = r.mode;
    }
    return out;
  }

  setApprovalMode(sessionId: string, mode: string): void {
    this.db.write((tx) => tx.run(
      'INSERT INTO approval_modes (session_id, mode) VALUES (?, ?) ON CONFLICT (session_id) DO UPDATE SET mode = excluded.mode',
      [sessionId, mode]));
  }
}

function insertRules(tx: OutpostDb, scope: string, cfg: AllowlistConfig): void {
  for (const [kind, field] of Object.entries(KIND_FIELD)) {
    for (const value of cfg[field] ?? []) tx.run(RULE_INSERT, [scope, kind, value]);
  }
}

function markGlobalSeeded(tx: OutpostDb): void {
  tx.run('INSERT OR IGNORE INTO allowlist_meta (key, value) VALUES (?, ?)', [GLOBAL_SEEDED, '1']);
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

// Fatal: importing on a later boot would merge stale file rules over revocations made in between.
export function allowlistImport(globalPath: string, projectDir: string): LegacyImport<Map<string, AllowlistConfig>> {
  return {
    store: 'allowlists',
    files: () => [globalPath, ...listLegacyDir(projectDir)
      .filter((d) => d.isFile() && d.name.endsWith('.json'))
      .map((d) => join(projectDir, d.name))],
    fatal: true,
    parse: (raw) => {
      const out = new Map<string, AllowlistConfig>();
      for (const [path, text] of raw) {
        out.set(path === globalPath ? 'global' : `project:${basename(path, '.json')}`, parseAllowlist(text, path));
      }
      return out;
    },
    insert: (tx, data) => {
      for (const [scope, cfg] of data) insertRules(tx, scope, cfg);
      if (data.has('global')) markGlobalSeeded(tx);
    },
  };
}

export function approvalModesImport(path: string): LegacyImport<Record<string, string>> {
  return {
    store: 'approval-modes',
    files: [path],
    parse: (raw) => {
      const parsed = JSON.parse(raw.get(path)!) as unknown;
      if (!isPlainObject(parsed) || !isPlainObject(parsed.modes)) throw new Error(`${path}: not an approval-modes file`);
      const valid: ReadonlySet<unknown> = new Set(APPROVAL_MODES);
      return Object.fromEntries(Object.entries(parsed.modes).filter(([, mode]) => valid.has(mode))) as Record<string, string>;
    },
    insert: (tx, modes) => {
      for (const [id, mode] of Object.entries(modes)) {
        tx.run('INSERT OR IGNORE INTO approval_modes (session_id, mode) VALUES (?, ?)', [id, mode]);
      }
    },
  };
}

function parseAllowlist(text: string, path: string): AllowlistConfig {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (e) { throw new Error(`${path}: ${(e as Error).message}`); }
  if (!isGroup(parsed)) throw new Error(`${path}: not an allowlist`);
  const cfg = parsed as AllowlistConfig;
  // Compiled lazily on first use, so a bad pattern would otherwise surface as a gate crash, not a boot error.
  for (const p of [...(cfg.alwaysAllowBashPatterns ?? []), ...(cfg.alwaysAllowMcpPatterns ?? [])]) {
    try { new RegExp(p); } catch (e) { throw new Error(`${path}: ${(e as Error).message}`); }
  }
  return cfg;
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
