import { describe, it, expect } from 'vitest';
import { runScript } from '../../src/schedules/script-runner.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('runScript', () => {
  it('returns ok on exit 0 and captures stdout', async () => {
    const r = await runScript({ script: 'echo hello', cwd: tmpdir(), env: {} });
    expect(r.outcome).toBe('ok');
    expect(r.output).toContain('hello');
  });
  it('returns error on nonzero exit and captures stderr', async () => {
    const r = await runScript({ script: 'echo boom >&2; exit 3', cwd: tmpdir(), env: {} });
    expect(r.outcome).toBe('error');
    expect(r.exitCode).toBe(3);
    expect(r.output).toContain('boom');
  });
  it('stops the processes a timed-out script started, not only bash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'script-runner-'));
    const pidFile = join(dir, 'child.pid');
    const r = await runScript({
      script: `sleep 30 & echo $! > "${pidFile}"; wait`,
      cwd: dir,
      env: {},
      timeoutMs: 500,
    });
    expect(r.timedOut).toBe(true);
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(isAlive(childPid)).toBe(false);
  });
});
