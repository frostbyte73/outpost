import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { Backend, Lease } from './backend.js';
import { parseStoreUrl } from './open.js';
import { OutpostDb, openOutpostDb } from './store.js';

export interface BootedStore {
  backend: Backend;
  lease: Lease;
  currentEpoch(): number;
  db: OutpostDb;
}

// Opens outpost.db, takes the control-plane lease, then backs up and migrates: the daemon's boot order.
export async function bootStore(runtimeDir: string, env: NodeJS.ProcessEnv): Promise<BootedStore> {
  const url = parseStoreUrl(env.OUTPOST_STORE, runtimeDir);
  if (url.kind !== 'sqlite') throw new Error(`OUTPOST_STORE ${url.kind}: is not supported; outpost.db is SQLite only (see docs/design/storage.md)`);
  // The runtime dir holds .env and every store; a custom OUTPOST_STORE path's own dir is left alone.
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  chmodSync(runtimeDir, 0o700);
  const holderId = resolveHolderId(runtimeDir);
  const { db, backend } = openOutpostDb(url.path);
  try {
    const lease = await backend.acquireLease({ holderId, holderAddr: hostname() }, { force: env.OUTPOST_LEASE_FORCE === '1' });
    await backend.migrate();
    return { backend, lease, currentEpoch: () => lease.epoch, db: new OutpostDb(db, lease.epoch) };
  } catch (err) {
    await backend.close();
    throw err;
  }
}

// A file, not the hostname: macOS hostnames drift with the network, and a drift would read as another holder.
function resolveHolderId(runtimeDir: string): string {
  const path = join(runtimeDir, 'cp-holder-id');
  const existing = existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
  if (existing) return existing;
  const id = randomUUID();
  // Durable before it's visible: a power-loss-emptied id is a new holder, and boot fails on LeaseHeld forever.
  const tmp = openSync(`${path}.tmp`, 'w', 0o600);
  writeSync(tmp, `${id}\n`);
  fsyncSync(tmp);
  closeSync(tmp);
  renameSync(`${path}.tmp`, path);
  const dir = openSync(runtimeDir, 'r');
  fsyncSync(dir);
  closeSync(dir);
  return id;
}
