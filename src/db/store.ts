import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { Backend } from './backend.js';
import { openSqliteDb, sqliteBackend } from './adapters/sqlite.js';
import { BOOTSTRAP_SQL, migrationFiles } from './migrate.js';

export class LeaseLost extends Error {
  constructor(readonly holderId: string, readonly epoch: number) {
    super(`control-plane lease lost to ${holderId} (epoch ${epoch})`);
  }
}

// The one synchronous handle on outpost.db every store writes through (ADR 0007, docs/design/storage.md).
export class OutpostDb {
  private readonly stmts = new Map<string, StatementSync>();
  private inTx = false;

  constructor(private readonly db: DatabaseSync, private readonly epoch: number) {}

  all<T>(sql: string, params: SQLInputValue[] = []): T[] {
    return this.stmt(sql).all(...params) as T[];
  }

  get<T>(sql: string, params: SQLInputValue[] = []): T | undefined {
    return this.stmt(sql).get(...params) as T | undefined;
  }

  run(sql: string, params: SQLInputValue[] = []): void {
    if (!this.inTx) throw new Error('OutpostDb.run outside write()');
    this.stmt(sql).run(...params);
  }

  // Synchronous on purpose: an await inside would hold BEGIN IMMEDIATE open across the event loop.
  write<T>(fn: (tx: OutpostDb) => T): T {
    if (this.inTx) throw new Error('OutpostDb.write does not nest');
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const lease = this.get<{ holder_id: string; epoch: number }>('SELECT holder_id, epoch FROM cp_lease WHERE id = 1');
      if (!lease || Number(lease.epoch) !== this.epoch) throw new LeaseLost(String(lease?.holder_id), Number(lease?.epoch));
      const out = fn(this);
      if (out instanceof Promise) throw new Error('OutpostDb.write callback must be synchronous');
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      // SQLite may already have rolled back on FULL/IOERR; don't let "no transaction is active" replace the real error.
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }
}

// A legacy ~/.outpost JSON store, imported once. parse throws on anything it can't read whole.
export interface LegacyImport<T> {
  store: string;
  files: string[];
  parse(raw: Map<string, string>): T;
  insert(tx: OutpostDb, data: T): void;
}

export function runImports(db: OutpostDb, imports: LegacyImport<any>[]): void {
  for (const imp of imports) {
    if (db.get('SELECT 1 FROM imports WHERE store = ?', [imp.store])) continue;
    const present = imp.files.filter((f) => existsSync(f));
    try {
      const data = present.length ? imp.parse(new Map(present.map((p) => [p, readFileSync(p, 'utf8')]))) : undefined;
      db.write((tx) => {
        if (present.length) imp.insert(tx, data);
        tx.run('INSERT INTO imports (store, files, imported_at) VALUES (?, ?, ?)', [imp.store, JSON.stringify(present), Date.now()]);
      });
    } catch (err) {
      if (err instanceof LeaseLost) throw err;
      console.warn(`[store] import ${imp.store} failed: ${(err as Error).message}; files left in place, retrying next boot`);
    }
  }
}

// In memory and gone on exit: for sync constructions in tests. The daemon always passes its booted db.
export function openScratchDb(): OutpostDb {
  const db = new DatabaseSync(':memory:');
  db.exec(BOOTSTRAP_SQL);
  for (const m of migrationFiles('sqlite')) db.exec(m.sql);
  db.exec("INSERT INTO cp_lease (id, holder_id, holder_addr, epoch, acquired_at) VALUES (1, 'scratch', 'scratch', 1, 0)");
  return new OutpostDb(db, 1);
}

export function openOutpostDb(path: string): { db: DatabaseSync; backend: Backend } {
  const db = openSqliteDb(path);
  return { db, backend: sqliteBackend(db, path) };
}
