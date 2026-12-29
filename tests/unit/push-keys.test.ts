import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openScratchDb, runImports } from '../../src/db/store.js';
import { loadOrCreateVapid, vapidImport } from '../../src/push-keys.js';

const seeded = {
  publicKey: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
  privateKey: 'nKWi5fOlH-WbPP-NTGTQ_z71yOnyPELzMpV0Xr0w6ms',
  subject: 'mailto:custom@example.org',
};

const legacyPath = () => join(mkdtempSync(join(tmpdir(), 'vapid-')), 'vapid.json');

describe('loadOrCreateVapid', () => {
  it('generates a fresh keypair when none is stored', () => {
    const keys = loadOrCreateVapid(openScratchDb(), legacyPath());
    expect(keys.publicKey).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(keys.privateKey).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(keys.subject).toBe('mailto:outpost@localhost');
  });

  it('returns the same keys on subsequent calls (no rotation)', () => {
    const db = openScratchDb();
    const path = legacyPath();
    expect(loadOrCreateVapid(db, path)).toEqual(loadOrCreateVapid(db, path));
  });

  // Boot order: the import finds no file and the same boot generates a key; the file restored
  // before the next boot holds the key existing devices subscribed with, so it must win.
  it('replaces a generated key with a legacy file restored after that boot', () => {
    const db = openScratchDb();
    const path = legacyPath();
    runImports(db, [vapidImport(path)]);
    expect(loadOrCreateVapid(db, path)).not.toEqual(seeded);
    writeFileSync(path, JSON.stringify(seeded), { mode: 0o600 });
    expect(loadOrCreateVapid(db, path)).toEqual(seeded);
    rmSync(path);
    expect(loadOrCreateVapid(db, path)).toEqual(seeded);
  });

  it('never replaces an imported key with a different legacy file', () => {
    const db = openScratchDb();
    const path = legacyPath();
    writeFileSync(path, JSON.stringify(seeded), { mode: 0o600 });
    runImports(db, [vapidImport(path)]);
    writeFileSync(path, JSON.stringify({ ...seeded, publicKey: 'BOther', privateKey: 'other' }), { mode: 0o600 });
    expect(loadOrCreateVapid(db, path)).toEqual(seeded);
  });
});

describe('vapidImport', () => {
  // A key that changes on import orphans every subscribed device, and nothing else would notice.
  it('imports the legacy keys and subject exactly', () => {
    const db = openScratchDb();
    const path = legacyPath();
    writeFileSync(path, JSON.stringify(seeded), { mode: 0o600 });
    runImports(db, [vapidImport(path)]);
    expect(loadOrCreateVapid(db, legacyPath())).toEqual(seeded);
  });

  it('stops boot on a file without a private key, storing nothing', () => {
    const db = openScratchDb();
    const path = legacyPath();
    writeFileSync(path, JSON.stringify({ publicKey: 'BNcR' }), { mode: 0o600 });
    expect(() => runImports(db, [vapidImport(path)])).toThrow(/import vapid failed/);
    expect(db.get('SELECT 1 FROM vapid_keys')).toBeUndefined();
  });
});
