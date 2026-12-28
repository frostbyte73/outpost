import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootStore } from '../../src/db/lease.js';
import { runImports } from '../../src/db/store.js';
import { SchedulesStore, schedulesImport } from '../../src/schedules/schedules-store.js';

function runtimeWith(indexJson: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'schedules-import-'));
  mkdirSync(join(dir, 'schedules'));
  writeFileSync(join(dir, 'schedules', 'index.json'), indexJson);
  return dir;
}

const base = { enabled: true, trigger: { kind: 'cron', expr: '0 0 * * *' }, guards: [], routing: {}, createdAt: 1, updatedAt: 1 };

describe('schedulesImport', () => {
  it('imports schedules and keeps each schedule\'s run order', async () => {
    const dir = runtimeWith(JSON.stringify({
      schedules: [
        { ...base, id: 'legacy', name: 'Old', what: { skill: 'read.investigate', repos: ['acme/web'] } },
        { ...base, id: 'b', name: 'B', what: { kind: 'script', script: 'npm test', cwd: '/repo' } },
      ],
      // Same startedAt, so only insertion order can tell them apart after a reload.
      runs: [
        { id: 'r1', scheduleId: 'legacy', startedAt: 5, outcome: 'ok' },
        { id: 'r2', scheduleId: 'b', startedAt: 5, outcome: 'error' },
        { id: 'r3', scheduleId: 'legacy', startedAt: 5, outcome: 'skipped' },
      ],
    }));
    const booted = await bootStore(dir, {});
    try {
      runImports(booted.db, [schedulesImport(dir)]);
      const store = new SchedulesStore(booted.db);

      expect(store.get('legacy')?.what).toEqual({ kind: 'skill', skill: 'read.investigate', repos: ['acme/web'] });
      expect(store.get('b')?.name).toBe('B');
      expect(store.listRuns('legacy').map((r) => r.id)).toEqual(['r1', 'r3']);
      expect(store.listRuns('b').map((r) => r.id)).toEqual(['r2']);
    } finally {
      await booted.backend.close();
    }
  });

  it('stops boot on an unreadable index.json and records no import', async () => {
    const dir = runtimeWith('{not json');
    const booted = await bootStore(dir, {});
    try {
      expect(() => runImports(booted.db, [schedulesImport(dir)])).toThrow(/import schedules failed/);
      expect(booted.db.get('SELECT 1 FROM imports WHERE store = ?', ['schedules'])).toBeUndefined();
    } finally {
      await booted.backend.close();
    }
  });
});
