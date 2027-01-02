import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export interface HostRestarterDeps {
  // This daemon's HOST_VERSION
  expected: string;
  supervised: boolean;
  busyCount: () => number;
  // Host sessions reported mid-turn at the last hello; 0 when the host can't be attached at all
  hostBusy: () => number;
  getPaused: () => boolean;
  setPaused: (on: boolean) => void;
  getPlanned: () => { version: string; at: number } | undefined;
  setPlanned: (v: { version: string; at: number } | undefined) => void;
  kickstart: () => Promise<void>;
  onChange: () => void;
  log: (msg: string) => void;
  now?: () => number;
  pollMs?: number;
}

export type HelloOutcome = { kind: 'current' } | { kind: 'restarted'; since: number } | { kind: 'stale' };

// Restarts a session host older than this daemon once nothing is mid-turn. The queue stays paused
// meanwhile so the wait ends: without it, new turns keep starting and "idle" may never come.
export class HostRestarter {
  lastError: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  // Whether idleness can be seen. A host too old to attach hides its sessions, so its restart never auto-resumes.
  private verified = true;
  // A failed kickstart stands until the host turns up current: a mismatch retrying every 2s would re-pause forever.
  private gaveUp = false;

  constructor(private readonly deps: HostRestarterDeps) {}

  onHello(hostVersion: string | undefined): HelloOutcome {
    if (hostVersion === this.deps.expected) {
      const planned = this.deps.getPlanned();
      if (planned?.version === this.deps.expected) return { kind: 'restarted', since: planned.at };
      this.gaveUp = false;
      this.lastError = null;
      if (this.deps.getPaused()) this.finishRestart();
      return { kind: 'current' };
    }
    this.arm(true);
    return { kind: 'stale' };
  }

  // Too old to attach: its sessions are unreachable from here anyway.
  onProtocolMismatch(): void {
    this.verified = false;
    this.arm(false);
  }

  // The old daemon just pulled a host bump; the new daemon's first hello arms the restart itself.
  markBump(): void {
    if (!this.deps.supervised) return;
    this.pause();
  }

  finishRestart(): void {
    this.disarm();
    this.deps.setPlanned(undefined);
    this.deps.setPaused(false);
    this.deps.onChange();
  }

  pending(): { waitingOn: number } | null {
    return this.deps.getPaused() ? { waitingOn: this.deps.busyCount() + this.deps.hostBusy() } : null;
  }

  stop(): void {
    this.disarm();
  }

  private pause(): void {
    if (this.deps.getPaused()) return;
    this.lastError = null;
    this.deps.setPaused(true);
    this.deps.onChange();
  }

  private arm(verified: boolean): void {
    if (!this.deps.supervised || this.timer || this.gaveUp) return;
    this.verified = verified;
    this.pause();
    this.deps.log('session host is older than this daemon; queue paused until it can restart');
    this.timer = setInterval(() => this.tick(), this.deps.pollMs ?? 30_000);
    this.timer.unref?.();
  }

  private disarm(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    if (this.deps.busyCount() + this.deps.hostBusy() > 0) {
      this.deps.onChange();
      return;
    }
    this.disarm();
    if (this.verified) this.deps.setPlanned({ version: this.deps.expected, at: this.deps.now?.() ?? Date.now() });
    this.deps.log('restarting the session host');
    this.deps.kickstart().catch((e: Error) => {
      this.gaveUp = true;
      this.lastError = `host restart failed: ${e.message}`;
      this.deps.log(this.lastError);
      this.finishRestart();
    });
  }
}

export async function kickstartHost(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const label = env.OUTPOST_HOST_PLIST_LABEL ?? `local.outpost.host.${userInfo().username}`;
  await execFileP('launchctl', ['kickstart', '-k', `gui/${process.getuid!()}/${label}`], { timeout: 30_000 });
}
