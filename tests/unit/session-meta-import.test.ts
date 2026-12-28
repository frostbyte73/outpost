import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootStore } from '../../src/db/lease.js';
import { runImports } from '../../src/db/store.js';
import { SessionMetaStore, sessionMetaImport } from '../../src/session/session-meta-store.js';

describe('sessionMetaImport', () => {
  it('maps every legacy sidecar key and skips unreadable files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-meta-import-'));
    const metaDir = join(dir, 'session-meta');
    mkdirSync(metaDir);
    const full = {
      action: 'code.orchestrate-pr', title: 'A step', customTitle: 'Mine', runtime: 'codex', nativeSessionId: 'thread-1',
      spawnEnv: { OUTPOST_ENVELOPE: '/x/envelope.json', JOB_ID: 'j1' }, systemPrompt: 'ctx',
      history: { cwd: '/repo', title: 'Chat', switchedAt: 5, segments: [
        { id: 'full', runtime: 'claude', projectDir: '/p' },
        { id: 'seg-2', runtime: 'codex', projectDir: '/q', nativeId: 'thread-1', retiredSeedTokens: ['t'] },
      ] },
    };
    writeFileSync(join(metaDir, 'full.json'), JSON.stringify(full));
    writeFileSync(join(metaDir, 'bad.json'), '{ not json');
    writeFileSync(join(metaDir, 'full.json.tmp.1.2'), JSON.stringify({ action: 'torn' }));

    const booted = await bootStore(dir, {});
    const { db } = booted;
    try {
      runImports(db, [sessionMetaImport(dir)]);

      expect(new SessionMetaStore(db).get('full')).toEqual(full);
      expect(db.all('SELECT session_id FROM session_meta')).toEqual([{ session_id: 'full' }]);
    } finally {
      await booted.backend.close();
    }
  });
});
