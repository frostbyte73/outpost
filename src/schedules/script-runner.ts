import { spawn } from 'node:child_process';

export interface ScriptRunResult {
  outcome: 'ok' | 'error';
  output: string;
  exitCode: number | null;
  timedOut?: boolean;
}

// How long a script runs when its schedule sets no `timeoutSec`.
export const DEFAULT_SCRIPT_TIMEOUT_MS = 120_000;

// Upper bound for a schedule's `timeoutSec`: a day.
export const MAX_SCRIPT_TIMEOUT_SEC = 86_400;

// After SIGTERM, how long a timed-out script's processes get before SIGKILL.
const KILL_GRACE_MS = 5_000;

const live = new Map<number, () => void>();
let shuttingDown = false;

// SIGTERMs every running script's process group and refuses new runs, for daemon shutdown
export function killScripts(): number {
  shuttingDown = true;
  const n = live.size;
  for (const [pid, markStopped] of live) {
    try {
      process.kill(-pid, 'SIGTERM');
      markStopped();
    } catch { /* the group has already exited */ }
  }
  live.clear();
  return n;
}

// A schedule's `timeoutSec` as the runner's `timeoutMs`; undefined keeps the default.
export function scriptTimeoutMs(timeoutSec: number | undefined): number | undefined {
  return timeoutSec === undefined ? undefined : timeoutSec * 1000;
}

// Runs a script in its own process group so a timeout stops everything it started
export function runScript(opts: {
  script: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
}): Promise<ScriptRunResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
  if (shuttingDown) {
    return Promise.resolve({ outcome: 'error', output: 'Daemon is shutting down; script not started.', exitCode: null });
  }
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', opts.script], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      detached: true,
    });
    let output = '';
    let timedOut = false;
    let stopped = false;
    const pid = child.pid;
    if (pid !== undefined) live.set(pid, () => { stopped = true; });
    const cap = (b: Buffer) => { output += b.toString(); if (output.length > 64_000) output = output.slice(-64_000); };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);

    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, signal); } catch { /* the group has already exited */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS).unref();
    }, timeoutMs);

    child.on('error', (e) => {
      clearTimeout(timer);
      if (pid !== undefined) live.delete(pid);
      resolve({ outcome: 'error', output: output + `\n${e.message}`, exitCode: null });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (pid !== undefined) live.delete(pid);
      if (timedOut) {
        resolve({
          outcome: 'error',
          output: output + `\nScript timed out after ${timeoutMs / 1000}s and was stopped.`,
          exitCode: code,
          timedOut: true,
        });
        return;
      }
      if (stopped) {
        resolve({ outcome: 'error', output: output + '\nScript was stopped because the daemon shut down.', exitCode: code });
        return;
      }
      resolve({ outcome: code === 0 ? 'ok' : 'error', output, exitCode: code });
    });
  });
}
