import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { AdapterOptions, Backend } from '../backend.js';
import { BOOTSTRAP_SQL } from '../migrate.js';
import { serialize, sqlBackend, type SqlConn, type SqlDialect, type SqlTx } from './sql.js';

const PRAGMAS: Array<[name: string, set: string, want: string | number]> = [
  ['journal_mode', 'WAL', 'wal'],
  ['synchronous', 'FULL', 2],
  ['fullfsync', 'ON', 1],
  ['checkpoint_fullfsync', 'ON', 1],
  ['busy_timeout', '5000', 5000],
];

const DIALECT: SqlDialect = {
  kind: 'sqlite',
  migrations: 'sqlite',
  migrationMode: 'tx',
  beginMigration: 'BEGIN IMMEDIATE',
  beginCommit: 'BEGIN IMMEDIATE',
  beginRead: 'BEGIN',
  fenceSql: 'SELECT * FROM cp_lease WHERE id = 1',
  leaseLockSql: 'SELECT * FROM cp_lease WHERE id = 1',
  jsonCast: '',
  parseJson: (v) => JSON.parse(String(v)),
  async insertMany(tx, table, cols, rows, onConflict = '') {
    const sql = `INSERT INTO ${table} (${cols.map(([c]) => c).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ${onConflict}`;
    for (const row of rows) await tx.query(sql, row);
  },
};

// Opens (creating if needed) a sqlite store at `path`, or an in-memory one for ':memory:'.
export async function openSqlite(path: string, opts?: AdapterOptions): Promise<Backend> {
  return sqliteBackend(openSqliteDb(path), path, opts);
}

export function sqliteBackend(db: DatabaseSync, path: string, opts?: AdapterOptions): Backend {
  return sqlBackend(sqliteConn(db), { ...DIALECT, backup: async (v) => backupDb(db, path, v) }, opts);
}

export function openSqliteDb(path: string): DatabaseSync {
  if (path !== ':memory:') ownerOnly(path);
  const db = new DatabaseSync(path);
  for (const [name, set, want] of PRAGMAS) {
    db.exec(`PRAGMA ${name} = ${set}`);
    if (name === 'journal_mode' && path === ':memory:') continue;
    const got = Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
    if (got !== want) {
      db.close();
      throw new Error(`sqlite pragma ${name} is ${String(got)}, want ${String(want)}`);
    }
  }
  db.exec(BOOTSTRAP_SQL);
  return db;
}

// SQLite gives -wal/-shm the db file's mode, so only files from a looser install need chmodding.
function ownerOnly(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, 'a', 0o600));
  for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
}

// An existing .bak-<v> is the pre-migration copy from an earlier failed boot; overwriting it could save a half-migrated db.
// Written via .tmp + rename so a killed VACUUM never leaves a partial file under the real name.
function backupDb(db: DatabaseSync, path: string, v: number): void {
  if (path === ':memory:') return;
  const target = `${path}.bak-${v}`;
  if (existsSync(target)) return;
  const tmp = `${target}.tmp`;
  rmSync(tmp, { force: true });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
}

function sqliteConn(db: DatabaseSync): SqlConn {
  const statements = new Map<string, StatementSync>();
  const tx: SqlTx = {
    async query(sql, params = []) {
      let stmt = statements.get(sql);
      if (!stmt) {
        stmt = db.prepare(sql.replace(/\$(\d+)/g, '?$1'));
        statements.set(sql, stmt);
      }
      // Node 23's node:sqlite refuses positional args for ?N placeholders; bind by position number instead.
      const bound: Record<string, SQLInputValue> = {};
      for (let i = 0; i < params.length; i++) bound[String(i + 1)] = (params[i] ?? null) as SQLInputValue;
      return stmt.all(bound);
    },
    async exec(sql) { db.exec(sql); },
  };
  const locked = serialize();
  return {
    query: (sql, params) => locked(() => tx.query(sql, params)),
    exec: (sql) => locked(() => tx.exec(sql)),
    withTx: (begin, fn) => locked(async () => {
      db.exec(begin);
      try {
        const result = await fn(tx);
        db.exec('COMMIT');
        return result;
      } catch (err) {
        // isTransaction is undefined on Node 23; there, roll back and ignore "no transaction is active".
        if (db.isTransaction !== false) {
          try { db.exec('ROLLBACK'); } catch {}
        }
        throw err;
      }
    }),
    close: async () => locked(async () => db.close()),
  };
}
