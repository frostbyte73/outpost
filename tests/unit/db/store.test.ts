import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { bootStore, type BootedStore } from '../../../src/db/lease.js';
import { LeaseLost, runImports } from '../../../src/db/store.js';
import { actionEditsImport } from '../../../src/storage/action-edits-store.js';
import { PreferencesStore, preferencesImport } from '../../../src/storage/preferences-store.js';
import { PermissionConfigStore, allowlistImport } from '../../../src/storage/permission-config-store.js';

const open: BootedStore[] = [];
afterEach(async () => { for (const s of open.splice(0)) await s.backend.close(); });

async function boot(dir: string): Promise<BootedStore> {
  const s = await bootStore(dir, {});
  open.push(s);
  return s;
}

describe('db file permissions', () => {
  it('tightens a world-readable runtime dir, db and wal to owner-only on boot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-perms-'));
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, 'outpost.db'), '', { mode: 0o644 });
    await boot(dir);
    const mode = (p: string) => statSync(p).mode & 0o777;
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, 'outpost.db'))).toBe(0o600);
    expect(mode(join(dir, 'outpost.db-wal'))).toBe(0o600);
  });
});

describe('runImports', () => {
  it('imports all or nothing, once, and never touches the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-import-'));
    const { db } = await boot(dir);
    const file = join(dir, 'preferences.json');

    writeFileSync(file, '{"theme": "ink", ');
    runImports(db, [preferencesImport(dir)]);
    expect(db.get('SELECT 1 FROM imports WHERE store = ?', ['preferences'])).toBeUndefined();
    expect(db.all('SELECT * FROM preferences')).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('{"theme": "ink", ');

    writeFileSync(file, '{"theme": "ink"}');
    runImports(db, [preferencesImport(dir)]);
    expect(new PreferencesStore(db).get()).toEqual({ theme: 'ink' });

    writeFileSync(file, '{"theme": "other"}');
    runImports(db, [preferencesImport(dir)]);
    expect(new PreferencesStore(db).get()).toEqual({ theme: 'ink' });
  });

  it('stops at a failed fatal import without recording it or running the imports after it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-import-fatal-'));
    const { db } = await boot(dir);
    writeFileSync(join(dir, 'fatal.json'), '{}');
    writeFileSync(join(dir, 'preferences.json'), '{"theme": "ink"}');
    const fatal = { store: 'fatal', files: [join(dir, 'fatal.json')], fatal: true,
      parse: () => { throw new Error('unreadable'); }, insert: () => {} };

    expect(() => runImports(db, [fatal, preferencesImport(dir)])).toThrow('unreadable');
    expect(db.all('SELECT store FROM imports')).toEqual([]);
  });

  it('skips a file it cannot read when skipUnreadable is set, still recording the import', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-import-skip-'));
    const { db } = await boot(dir);
    const good = join(dir, 'good.json');
    const dirNamedJson = join(dir, 'dir.json');
    writeFileSync(good, '{}');
    mkdirSync(dirNamedJson);
    let parsed: string[] = [];
    const imp = { store: 'skip', files: [good, dirNamedJson], fatal: true, skipUnreadable: true,
      parse: (raw: Map<string, string>) => { parsed = [...raw.keys()]; }, insert: () => {} };

    runImports(db, [imp]);
    expect(parsed).toEqual([good]);
    expect(db.get('SELECT files FROM imports WHERE store = ?', ['skip'])).toEqual({ files: JSON.stringify([good]) });
  });

  // Root ignores mode bits, so these can't lock it out.
  const asRoot = process.getuid?.() === 0;

  it.skipIf(asRoot)('fails a fatal import whose file sits under an unsearchable dir, recording nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-import-locked-'));
    const { db } = await boot(dir);
    const locked = join(dir, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'store.json'), '{}');
    const imp = { store: 'locked', files: [join(locked, 'store.json')], fatal: true, parse: () => ({}), insert: () => {} };
    chmodSync(locked, 0);
    try {
      expect(() => runImports(db, [imp])).toThrow(/EACCES/);
      expect(db.all('SELECT store FROM imports')).toEqual([]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it.skipIf(asRoot)('records no import when a store dir cannot be listed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-import-unlisted-'));
    const { db } = await boot(dir);
    const root = join(dir, 'action-edits');
    mkdirSync(root);
    chmodSync(root, 0);
    try {
      runImports(db, [actionEditsImport(dir)]);
      expect(db.all('SELECT store FROM imports')).toEqual([]);
    } finally {
      chmodSync(root, 0o700);
    }
  });
});

describe('allowlist import and seed', () => {
  const EMPTY = { alwaysAllow: [], alwaysAllowBashPatterns: [], alwaysAllowMcpPatterns: [] };
  const DEFAULTS = { ...EMPTY, alwaysAllow: ['Grep'], alwaysAllowBashPatterns: ['^ls(\\s|$)'] };

  it('seeds the default once, and a revoke-everything sticks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-allowlist-seed-'));
    const { db } = await boot(dir);
    const store = new PermissionConfigStore(db);
    runImports(db, [allowlistImport(join(dir, 'allowlist.json'), join(dir, 'allowlists'))]);

    expect(store.seedGlobalOnce(DEFAULTS)).toMatchObject(DEFAULTS);
    store.replaceRules('global', EMPTY);
    expect(store.seedGlobalOnce(DEFAULTS)).toMatchObject(EMPTY);
  });

  it('never adds the default on top of an imported legacy allowlist', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-allowlist-legacy-'));
    const { db } = await boot(dir);
    const globalPath = join(dir, 'allowlist.json');
    writeFileSync(globalPath, JSON.stringify({ ...EMPTY, alwaysAllow: ['Read'] }));
    runImports(db, [allowlistImport(globalPath, join(dir, 'allowlists'))]);

    expect(new PermissionConfigStore(db).seedGlobalOnce(DEFAULTS)).toMatchObject({ ...EMPTY, alwaysAllow: ['Read'] });
  });

  it('stops boot on one malformed project file and inserts nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-allowlist-bad-'));
    const { db } = await boot(dir);
    const globalPath = join(dir, 'allowlist.json');
    const projectDir = join(dir, 'allowlists');
    writeFileSync(globalPath, JSON.stringify({ ...EMPTY, alwaysAllow: ['Read'] }));
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, '-tmp-p.json'), JSON.stringify({ alwaysAllow: [1] }));

    expect(() => runImports(db, [allowlistImport(globalPath, projectDir)]))
      .toThrow(/import allowlists failed.*-tmp-p\.json/);
    expect(db.get('SELECT count(*) AS n FROM allowlist_rules')).toEqual({ n: 0 });
    expect(db.get("SELECT 1 FROM imports WHERE store = 'allowlists'")).toBeUndefined();
  });
});

describe('migration backup', () => {
  it('copies the db before a pending migration, and not on a fresh db', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-backup-'));
    const first = await boot(dir);
    expect(readdirSync(dir).filter((f) => f.includes('.bak-'))).toEqual([]);

    first.db.write((tx) => {
      tx.run('DELETE FROM schema_migrations WHERE version >= 2');
      for (const t of ['imports', 'preferences', 'session_seen', 'session_seen_meta', 'jobs', 'job_events', 'jobs_meta', 'session_meta', 'interactive_sessions', 'schedules', 'schedule_runs', 'schedule_edits',
        'action_configs', 'action_revisions', 'action_revision_bodies', 'action_edits', 'permission_group_revisions', 'blobs',
        'runs', 'action_runs', 'journal', 'denials', 'projects', 'permission_groups',
        'allowlist_rules', 'allowlist_meta', 'approval_modes', 'usage_entries', 'usage_last_seen', 'push_subscriptions',
        'vapid_keys', 'integration_snapshots', 'evals', 'eval_baselines', 'pending_approvals', 'approval_grants', 'host_event_cursors', 'mcp_calls', 'permission_requests',
        'decision_message', 'decision_verdict', 'decision_item', 'decision_sequence']) tx.run(`DROP TABLE ${t}`);
    });
    await first.backend.close();
    open.splice(0);

    const second = await boot(dir);
    const bak = new DatabaseSync(join(dir, 'outpost.db.bak-1'));
    expect(bak.prepare('SELECT max(version) AS v FROM schema_migrations').get()).toEqual({ v: 1 });
    expect(bak.prepare("SELECT 1 FROM sqlite_master WHERE name = 'preferences'").get()).toBeUndefined();
    bak.close();
    expect(second.db.get('SELECT max(version) AS v FROM schema_migrations')).toEqual({ v: 20 });
  });
});

describe('OutpostDb.write', () => {
  it('refuses to write once another holder has forced the lease', async () => {
    const store = await boot(mkdtempSync(join(tmpdir(), 'store-fence-')));
    await store.backend.acquireLease({ holderId: 'other', holderAddr: 'x' }, { force: true });
    expect(() => store.db.write((tx) => tx.run("INSERT INTO preferences (key, value) VALUES ('k', '1')"))).toThrow(LeaseLost);
    expect(store.db.get('SELECT 1 FROM preferences WHERE key = ?', ['k'])).toBeUndefined();
  });
});
