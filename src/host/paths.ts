import { randomBytes } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface HostPaths {
  runtimeDir: string;
  stateDir: string;
  sockPath: string;
  secretPath: string;
  hookSockPath: string;
}

const SECRET = /^[0-9a-f]{64}$/;

// Same default as src/config.ts, which the host must not import
export function hostPaths(runtimeDir = process.env.OUTPOST_RUNTIME_DIR ?? join(homedir(), '.outpost')): HostPaths {
  const stateDir = join(runtimeDir, 'state');
  return {
    runtimeDir, stateDir,
    sockPath: join(stateDir, 'host.sock'), secretPath: join(stateDir, 'host.secret'), hookSockPath: join(stateDir, 'hook.sock'),
  };
}

export function ensureSecret(p: HostPaths): string {
  mkdirSync(p.stateDir, { recursive: true, mode: 0o700 });
  chmodSync(p.stateDir, 0o700);
  const read = () => readFileSync(p.secretPath, 'utf8').trim();
  // Swapped in whole (linked, or renamed over a corrupt one), so a host starting alongside never reads a half-written secret
  const tmp = `${p.secretPath}.${process.pid}`;
  writeFileSync(tmp, randomBytes(32).toString('hex'), { mode: 0o600 });
  try {
    try {
      linkSync(tmp, p.secretPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (!SECRET.test(read())) renameSync(tmp, p.secretPath);
  } finally {
    rmSync(tmp, { force: true });
  }
  chmodSync(p.secretPath, 0o600);
  return read();
}

export function removeSocket(path: string): void {
  rmSync(path, { force: true });
}
