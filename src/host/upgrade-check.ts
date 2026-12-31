// install/install.sh runs this to decide what reinstalling may do to the session host: it prints start, keep, restart or refuse
import { realpathSync } from 'node:fs';
import { connect } from 'node:net';
import { hostPaths } from './paths.js';
import { encodeFrame, frameStream, HOST_VERSION } from './protocol.js';

export interface RunningHost { version: string; sessions: number }
// 'down': nothing is listening on host.sock; undefined: something is, but gave no valid status
export type Probe = RunningHost | 'down' | undefined;
export type UpgradeAction = 'start' | 'keep' | 'restart' | 'refuse';

export function decide(running: Probe, want: string, loaded: boolean, force: boolean): { action: UpgradeAction; reason: string } {
  if (!loaded) {
    if (running === 'down') return { action: 'start', reason: 'no session host running' };
    return { action: 'refuse', reason: 'a session host not started by launchd is listening on host.sock; stop it (e.g. the `npm run host` you ran) and rerun' };
  }
  if (force) return { action: 'restart', reason: '--restart-host given' };
  if (running === 'down') return { action: 'restart', reason: 'the session host agent is loaded but not listening' };
  // A host that predates `status` gives no answer and may still have sessions
  if (!running) {
    return { action: 'refuse', reason: "the running session host didn't report its version; rerun with --restart-host to restart it, which ends its sessions" };
  }
  if (running.version === want) return { action: 'keep', reason: `session host ${want} unchanged` };
  if (running.sessions > 0) {
    return {
      action: 'refuse',
      reason: `session host ${running.version} holds ${running.sessions} session(s), live or with events the daemon hasn't received; rerun with --restart-host to upgrade to ${want}, which ends them`,
    };
  }
  return { action: 'restart', reason: `session host ${running.version} -> ${want}, no sessions` };
}

export function probe(sockPath: string, timeoutMs = 2000): Promise<Probe> {
  return new Promise((resolve) => {
    const s = connect(sockPath);
    const timer = setTimeout(() => settle(undefined), timeoutMs);
    function settle(r: Probe): void {
      clearTimeout(timer);
      s.destroy();
      resolve(r);
    }
    s.once('connect', () => s.write(encodeFrame({ t: 'status' })));
    s.once('error', (e: NodeJS.ErrnoException) => settle(e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? 'down' : undefined));
    s.once('close', () => settle(undefined));
    frameStream(s, (raw) => {
      const f = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const ok = f.t === 'status' && typeof f.host_version === 'string' && Number.isInteger(f.sessions);
      settle(ok ? { version: f.host_version as string, sessions: f.sessions as number } : undefined);
    });
  });
}

// Realpaths on both sides: Node resolves the main module through symlinks, argv[1] keeps them
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) {
  const args = process.argv.slice(2);
  const d = decide(await probe(hostPaths().sockPath), HOST_VERSION, args.includes('--loaded'), args.includes('--restart-host'));
  console.error(d.reason);
  console.log(d.action);
}
