import { chmodSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { loadEnvFile } from '../env-file.js';
import { startHookEndpoint } from './hook-endpoint.js';
import { hostServices, listen, log } from './listener.js';
import { ensureSecret, hostPaths, removeSocket } from './paths.js';
import { HOST_VERSION as version } from './protocol.js';

process.umask(0o077);
const p = hostPaths();
// Runtime binary lookups (OUTPOST_*_BIN, PATH) read the host's own env, which launchd strips like the daemon's
loadEnvFile(join(p.runtimeDir, '.env'));
const secret = ensureSecret(p);

// Only a refused or missing socket is stale; any other answer may be a live host
function hostIsLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(path);
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code !== 'ECONNREFUSED' && e.code !== 'ENOENT'));
  });
}

const socketIno = () => statSync(p.sockPath, { throwIfNoEntry: false })?.ino;

let boundIno: number | undefined;
let retried = false;
let hooks: Server | undefined;
const services = await hostServices(p.runtimeDir, log);
const server = listen({ secret, version, ...services });
server.on('listening', async () => {
  chmodSync(p.sockPath, 0o600);
  boundIno = socketIno();
  log('host_listening', { version, sock: p.sockPath });
  // Bound only once this process owns host.sock, so a duplicate host never unlinks a live host's hook socket
  try {
    hooks = await startHookEndpoint({ path: p.hookSockPath, hook: (r, c, b) => services.sessions.hook(r, c, b), warn: log });
  } catch (e) {
    log('hook_listen_failed', { sock: p.hookSockPath, error: (e as Error).message });
    process.exit(1);
  }
});
server.on('error', async (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE' && !retried) {
    retried = true;
    if (await hostIsLive(p.sockPath)) {
      log('host_already_running', { sock: p.sockPath });
      process.exit(1);
    }
    removeSocket(p.sockPath);
    server.listen(p.sockPath);
    return;
  }
  log('host_listen_failed', { sock: p.sockPath, code: e.code, error: e.message });
  process.exit(1);
});
server.listen(p.sockPath);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    // close() unlinks the socket path whatever is there now, so a host that replaced ours keeps its socket only if we skip it
    if (boundIno !== undefined && socketIno() === boundIno) {
      server.close();
      hooks?.close();
    }
    process.exit(0);
  });
}
