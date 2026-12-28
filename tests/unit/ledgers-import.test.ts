import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootStore } from '../../src/db/lease.js';
import { runImports } from '../../src/db/store.js';
import { ActionRunsStore, actionRunsImport } from '../../src/storage/action-runs-store.js';
import { JournalStore, journalImport } from '../../src/storage/journal-store.js';
import { runsImport } from '../../src/storage/runs-store.js';

const lines = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

describe('ledger imports', () => {
  it('folds action-run patches onto their run and drops an orphan patch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledgers-import-'));
    const now = Date.now();
    writeFileSync(join(dir, 'action-runs.jsonl'), lines(
      { t: 'run', id: 'r1', action: 'code.spec', round: 'spec', attempt: 1, jobId: 'j', startedAt: now },
      { t: 'patch', id: 'r1', outcome: 'submitted', durationMs: 10 },
      { t: 'patch', id: 'ghost', outcome: 'accepted' },
      { t: 'patch', id: 'r1', outcome: 'accepted' },
    ));

    const booted = await bootStore(dir, {});
    try {
      runImports(booted.db, [actionRunsImport(dir)]);
      const store = new ActionRunsStore(booted.db);
      expect(store.get('r1')).toMatchObject({ outcome: 'accepted', durationMs: 10 });
      expect(store.get('ghost')).toBeUndefined();
    } finally {
      await booted.backend.close();
    }
  });

  it('stops boot when runs.jsonl cannot be read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledgers-import-'));
    mkdirSync(join(dir, 'runs.jsonl'));

    const booted = await bootStore(dir, {});
    try {
      expect(() => runImports(booted.db, [runsImport(dir)])).toThrow(/import runs failed/);
    } finally {
      await booted.backend.close();
    }
  });

  it('orders imported and later journal lines by at, newest N returned oldest-first', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledgers-import-'));
    mkdirSync(join(dir, 'journal'));
    writeFileSync(join(dir, 'journal', 'x.jsonl'), lines(
      { at: 10, jobId: 'j', action: 'x', outcome: 'ok', lesson: 'ten' },
      { at: 30, jobId: 'j', action: 'x', outcome: 'ok', lesson: 'thirty' },
    ));

    const booted = await bootStore(dir, {});
    try {
      runImports(booted.db, [journalImport(dir)]);
      const store = new JournalStore(booted.db);
      store.append({ action: 'x', at: 20, jobId: 'j', outcome: 'ok', lesson: 'twenty' });
      expect(store.recent('x', 2).map((e) => e.at)).toEqual([20, 30]);
      expect(store.recent('x').map((e) => e.at)).toEqual([10, 20, 30]);
    } finally {
      await booted.backend.close();
    }
  });
});
