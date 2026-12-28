import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootStore } from '../../src/db/lease.js';
import { runImports } from '../../src/db/store.js';
import { DenialsStore, denialsImport } from '../../src/storage/denials-store.js';
import { ProjectRegistry, projectsImport } from '../../src/storage/project-registry.js';

describe('denials and project registry imports', () => {
  it('merges registry entries that differ only by a trailing slash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dp-import-'));
    writeFileSync(join(dir, 'projects.json'), JSON.stringify({
      projects: [
        { cwd: '/tmp/m', addedAt: 2000 },
        { cwd: '/tmp/m/', addedAt: 1000, projectKey: 'github.com/o/m' },
        { cwd: '/tmp/n/', addedAt: 3000 },
      ],
    }));

    const booted = await bootStore(dir, {});
    try {
      runImports(booted.db, [projectsImport(dir)]);
      expect(new ProjectRegistry(booted.db).list()).toEqual([
        { cwd: '/tmp/m', addedAt: 1000, projectKey: 'github.com/o/m' },
        { cwd: '/tmp/n', addedAt: 3000 },
      ]);
    } finally {
      await booted.backend.close();
    }
  });

  it('keeps the file\'s newest-first order, dropping stale entries and the overflow past 50', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dp-import-'));
    const now = Date.now();
    const list = Array.from({ length: 52 }, (_, i) => ({
      id: `d${i}`, actionName: 'x', sessionId: 's', toolName: 'Bash', toolInput: {},
      suggested: { kind: 'bash', value: `^v${i} ` }, count: 1,
      at: i === 3 ? now - 91 * 24 * 60 * 60 * 1000 : now - i,
    }));
    writeFileSync(join(dir, 'denials.json'), JSON.stringify({ byAction: { x: list } }));

    const booted = await bootStore(dir, {});
    try {
      runImports(booted.db, [denialsImport(dir)]);
      const ids = new DenialsStore(booted.db).list('x').map((d) => d.id);
      expect(ids).toEqual(list.map((d) => d.id).filter((id) => id !== 'd3').slice(0, 50));
    } finally {
      await booted.backend.close();
    }
  });
});
