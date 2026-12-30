import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { hostPaths, type HostPaths } from '../host/paths.js';
import { encodeFrame, frameStream, PROTOCOL, type HostFrame } from '../host/protocol.js';

export interface HostClientOpts {
  runtimeDir: string;
  retryMs?: number;
  log?: (msg: string) => void;
}

// The daemon's side of host.sock. Host trouble is logged once per reason and retried; it never exits or blocks the daemon.
export class HostClient {
  readonly boot = randomUUID();
  hostVersion?: string;
  private readonly paths: HostPaths;
  private readonly retryMs: number;
  private readonly log: (msg: string) => void;
  private attached?: Socket;
  private pending?: Socket;
  private replayed = false;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private readonly logged = new Set<string>();

  constructor(o: HostClientOpts) {
    this.paths = hostPaths(o.runtimeDir);
    this.retryMs = o.retryMs ?? 30_000;
    this.log = o.log ?? ((m) => console.log(`[host-client] ${m}`));
  }

  get isAttached(): boolean {
    return !!this.attached && this.replayed;
  }

  start(): void {
    if (this.closed) return;
    let secret = '';
    let reason = 'empty';
    try {
      secret = readFileSync(this.paths.secretPath, 'utf8').trim();
    } catch (e) {
      reason = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    }
    if (!secret) {
      this.once('secret', `host secret at ${this.paths.secretPath} unreadable (${reason}); retrying every ${this.retryMs / 1000}s`);
      return this.retry();
    }
    const s = createConnection(this.paths.sockPath);
    s.unref();
    this.pending = s;
    let connected = false;
    let helloSeen = false;
    let mismatch = false;
    s.on('connect', () => {
      connected = true;
      s.write(encodeFrame({ t: 'auth', secret, boot: this.boot, protocols: [PROTOCOL] }));
    });
    s.on('error', (e: NodeJS.ErrnoException) => {
      const code = e.code ?? e.message;
      this.once(`socket:${code}`, `host socket ${this.paths.sockPath} unavailable (${code}); retrying every ${this.retryMs / 1000}s`);
    });
    s.on('close', () => {
      if (this.pending === s) this.pending = undefined;
      // The host answers a wrong secret by closing without a frame
      if (connected && !helloSeen && !mismatch && !this.closed) this.once('auth', 'session host rejected our secret; retrying');
      if (this.attached === s) {
        this.attached = undefined;
        this.replayed = false;
        if (!this.closed) this.log('detached from session host');
      }
      this.retry();
    });
    frameStream(s, (raw) => {
      const f = raw as HostFrame;
      if (f.t === 'hello') {
        if (f.protocol !== PROTOCOL) {
          mismatch = true;
          this.mismatch(f.protocol);
          return void s.destroy();
        }
        helloSeen = true;
        this.attached = s;
        this.hostVersion = f.host_version;
        // A later outage is news again
        this.logged.clear();
        this.log(`attached to session host ${f.host_version} (protocol ${f.protocol}, ${f.sessions.length} sessions)`);
        return;
      }
      if (f.t === 'replay_done') {
        this.replayed = true;
        this.log('replay done');
        return;
      }
      if (f.t === 'error' && f.code === 'protocol') {
        mismatch = true;
        return this.mismatch(f.protocol);
      }
      this.once(`frame:${f.t}`, `ignoring unexpected ${f.t} frame from session host`);
    });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.pending?.destroy();
    this.attached?.destroy();
  }

  private mismatch(protocol: number): void {
    this.once('protocol', `session host speaks protocol ${protocol}; this daemon speaks ${PROTOCOL}. Restart the host; retrying every ${this.retryMs / 1000}s`);
  }

  private once(key: string, msg: string): void {
    if (this.logged.has(key)) return;
    this.logged.add(key);
    this.log(msg);
  }

  private retry(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.start(), this.retryMs);
    this.timer.unref();
  }
}
