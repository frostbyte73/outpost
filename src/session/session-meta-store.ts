import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import type { LegacyImport, OutpostDb } from '../db/store.js';
import type { RuntimeId } from '../runtime/types.js';

export interface TranscriptSegment {
  id: string;
  runtime: RuntimeId;
  projectDir: string;
  nativeId?: string;
  seedPending?: boolean;
  seedToken?: string;
  seedAttempt?: 'admitted' | 'accepted' | 'rejected';
  retiredSeedTokens?: string[];
}

export interface SegmentedHistory {
  cwd: string;
  title: string;
  switchedAt: number;
  segments: TranscriptSegment[];
}

// What the daemon records about a session it spawned; `title` is the action stamp's, not the user's.
export interface SessionMeta {
  action?: string;
  title?: string;
  customTitle?: string;
  runtime?: string;
  nativeSessionId?: string;
  spawnEnv?: Record<string, string>;
  systemPrompt?: string;
  history?: SegmentedHistory;
}

type MetaKey = keyof SessionMeta;

const COLUMNS: Record<MetaKey, string> = {
  action: 'action', title: 'action_title', customTitle: 'custom_title', runtime: 'runtime',
  nativeSessionId: 'native_session_id', spawnEnv: 'spawn_env', systemPrompt: 'system_prompt', history: 'history',
};
const KEYS = Object.keys(COLUMNS) as MetaKey[];
const JSON_KEYS = new Set<MetaKey>(['spawnEnv', 'history']);

function toValue(key: MetaKey, value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  return JSON_KEYS.has(key) ? JSON.stringify(value) : value as string;
}

function fromRow(row: Record<string, unknown>): SessionMeta {
  const meta: Record<string, unknown> = {};
  for (const key of KEYS) {
    const value = row[COLUMNS[key]];
    if (typeof value === 'string') meta[key] = JSON_KEYS.has(key) ? JSON.parse(value) : value;
  }
  return meta as SessionMeta;
}

// Per-session metadata in outpost.db's session_meta, cached whole (docs/design/storage.md D6).
export class SessionMetaStore {
  private readonly cache = new Map<string, SessionMeta>();

  constructor(private readonly db: OutpostDb) {
    for (const row of db.all<Record<string, unknown>>('SELECT * FROM session_meta')) {
      this.cache.set(String(row.session_id), fromRow(row));
    }
  }

  get(id: string): SessionMeta | undefined {
    return this.cache.get(id);
  }

  // Writes only the keys present in `fields`; a key set to undefined clears its column.
  patch(id: string, fields: Partial<SessionMeta>): void {
    const keys = KEYS.filter((k) => k in fields);
    if (!keys.length) return;
    const cols = keys.map((k) => COLUMNS[k]);
    const sql = `INSERT INTO session_meta (session_id, updated_at, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})
      ON CONFLICT(session_id) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}, updated_at = excluded.updated_at`;
    this.db.write((tx) => tx.run(sql, [id, Date.now(), ...keys.map((k) => toValue(k, fields[k]))]));
    const next: Record<string, unknown> = { ...this.cache.get(id) };
    for (const k of keys) {
      if (fields[k] === undefined || fields[k] === null) delete next[k];
      else next[k] = fields[k];
    }
    this.cache.set(id, next as SessionMeta);
  }

  delete(id: string): void {
    if (!this.cache.has(id)) return;
    this.db.write((tx) => tx.run('DELETE FROM session_meta WHERE session_id = ?', [id]));
    this.cache.delete(id);
  }

  histories(): [string, SegmentedHistory][] {
    return [...this.cache].flatMap(([id, meta]) => meta.history ? [[id, meta.history] as [string, SegmentedHistory]] : []);
  }
}

function legacyMeta(parsed: Record<string, unknown>): SessionMeta {
  const meta: Record<string, unknown> = {};
  for (const key of KEYS) {
    const value = parsed[key];
    if (key === 'spawnEnv') {
      if (value && typeof value === 'object' && !Array.isArray(value)) meta[key] = value;
    } else if (key === 'history') {
      if (value && typeof value === 'object' && Array.isArray((value as SegmentedHistory).segments)) meta[key] = value;
    } else if (typeof value === 'string') {
      meta[key] = value;
    }
  }
  return meta as SessionMeta;
}

export function sessionMetaImport(runtimeDir: string): LegacyImport<[string, SessionMeta][]> {
  const dir = join(runtimeDir, 'session-meta');
  const files = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && /^[\w-]+\.json$/.test(e.name)).map((e) => join(dir, e.name))
    : [];
  return {
    store: 'session-meta',
    files,
    // A daemon serving sessions before this lands would write rows the late import can't reconcile with the files.
    fatal: true,
    skipUnreadable: true,
    // Skips an unreadable sidecar like jobsImport: the file store read it as absent, and one bad file shouldn't hold back the rest.
    parse: (raw) => [...raw].flatMap(([path, body]) => {
      try {
        const parsed = JSON.parse(body) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        return [[basename(path, '.json'), legacyMeta(parsed as Record<string, unknown>)] as [string, SessionMeta]];
      } catch (e) {
        console.warn(`[store] session-meta import: skipping ${path}: ${(e as Error).message}`);
        return [];
      }
    }),
    insert: (tx, rows) => {
      const cols = KEYS.map((k) => COLUMNS[k]);
      const sql = `INSERT OR IGNORE INTO session_meta (session_id, updated_at, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})`;
      const at = Date.now();
      for (const [id, meta] of rows) tx.run(sql, [id, at, ...KEYS.map((k) => toValue(k, meta[k]))]);
    },
  };
}
