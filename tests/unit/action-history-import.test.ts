import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootStore } from '../../src/db/lease.js';
import { runImports } from '../../src/db/store.js';
import { ActionRevisionsStore, actionRevisionsImport } from '../../src/storage/action-revisions-store.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('actionRevisionsImport', () => {
  it('keeps the chain in file order and leaves the files as they were', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'revisions-import-'));
    const revDir = join(dir, 'action-revisions');
    mkdirSync(join(revDir, 'bodies'), { recursive: true });
    const ev = (id: string, kind: string, body: string) => {
      writeFileSync(join(revDir, 'bodies', `${sha(body)}.md`), body);
      // Same `at` everywhere, so only insertion order can tell the chain apart.
      return JSON.stringify({ id, action: 'read.investigate', kind, at: 5, author: 'user', bodySha: sha(body) });
    };
    const index = [ev('c', 'created', 'v1\n'), 'not json', ev('a', 'applied', 'v2\n'), ev('d', 'drifted', 'v3\n')].join('\n') + '\n';
    writeFileSync(join(revDir, 'index.jsonl'), index);

    const booted = await bootStore(dir, {});
    try {
      runImports(booted.db, [actionRevisionsImport(dir)]);
      const store = new ActionRevisionsStore(booted.db);

      expect(store.chainHead('read.investigate')?.id).toBe('d');
      expect(store.previousBodyOf('read.investigate', 'a')).toBe('v1\n');
      expect(store.previousBodyOf('read.investigate', 'd')).toBe('v2\n');
      expect(readFileSync(join(revDir, 'index.jsonl'), 'utf8')).toBe(index);
      expect(readFileSync(join(revDir, 'bodies', `${sha('v3\n')}.md`), 'utf8')).toBe('v3\n');
    } finally {
      await booted.backend.close();
    }
  });

  it('skips a body it cannot read and imports the rest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'revisions-import-'));
    const revDir = join(dir, 'action-revisions');
    mkdirSync(join(revDir, 'bodies', `${sha('gone\n')}.md`), { recursive: true });
    writeFileSync(join(revDir, 'bodies', `${sha('v1\n')}.md`), 'v1\n');
    writeFileSync(join(revDir, 'index.jsonl'), JSON.stringify({ id: 'c', action: 'a', kind: 'created', at: 1, author: 'user', bodySha: sha('v1\n') }) + '\n');

    const booted = await bootStore(dir, {});
    try {
      runImports(booted.db, [actionRevisionsImport(dir)]);
      expect(new ActionRevisionsStore(booted.db).bodyFor(sha('v1\n'))).toBe('v1\n');
    } finally {
      await booted.backend.close();
    }
  });

  it('stops boot on an unreadable index and records no import', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'revisions-import-'));
    mkdirSync(join(dir, 'action-revisions', 'index.jsonl'), { recursive: true });

    const booted = await bootStore(dir, {});
    try {
      expect(() => runImports(booted.db, [actionRevisionsImport(dir)])).toThrow(/import action-revisions failed/);
      expect(booted.db.get('SELECT 1 FROM imports WHERE store = ?', ['action-revisions'])).toBeUndefined();
    } finally {
      await booted.backend.close();
    }
  });
});
