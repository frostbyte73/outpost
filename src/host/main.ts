import { chmodSync, readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { hostServices, listen, log } from './listener.js';
import { ensureSecret, hostPaths, removeSocket } from './paths.js';

process.umask(0o077);
const p = hostPaths();
const secret = ensureSecret(p);
const version: string = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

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
const server = listen({ secret, version, ...(await hostServices(p.runtimeDir, log)) });
server.on('listening', () => {
  chmodSync(p.sockPath, 0o600);
  boundIno = socketIno();
  log('host_listening', { version, sock: p.sockPath });
});
server.on('error', async (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE' && !retried) {
    retried = true;
    if (await hostIsLive(p.sockPath)) {
      log('host_already_running', { sock: p.sockPath });
      process.exit(1);
    }
    removeSocket(p);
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
    if (boundIno !== undefined && socketIno() === boundIno) server.close();
    process.exit(0);
  });
}
