import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startDaemon, type DaemonHandle } from '../e2e/harness/daemon.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURE = join(REPO, 'tests', 'e2e', 'fixtures', 'simple-text-response.jsonl');
const GATE_ID = 'toolu_fake_gate';

interface Approval { approvalId: string; sessionId: string; toolUseId?: string; restored?: boolean }
interface Frame { type?: string; item?: { rawName?: string } }

let root: string;
let rt: string;
let home: string;
let fake: string;
let repo: string;
let host: ChildProcess | undefined;
let hostOut = '';
let daemons: DaemonHandle[] = [];
let daemonOut: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'osk-'));
  rt = join(root, 'rt');
  home = join(root, 'home');
  fake = join(root, 'fake');
  repo = join(root, 'repo');
  for (const d of [rt, home, fake, repo]) mkdirSync(d);
  writeFileSync(join(fake, 'marker'), randomUUID());
  execFileSync('git', ['init', '-q', repo]);
  host = undefined;
  hostOut = '';
  daemons = [];
  daemonOut = [];
});

afterEach(async () => {
  for (const p of [host, ...daemons.map((d) => d.process)]) {
    if (!p || p.exitCode !== null || p.signalCode !== null) continue;
    const exited = new Promise((r) => p.once('exit', r));
    p.kill('SIGKILL');
    await exited;
  }
  rmSync(root, { recursive: true, force: true });
});

function diag(): string {
  const tail = (s: string) => s.slice(-4000);
  const log = existsSync(join(fake, 'log.ndjson')) ? readFileSync(join(fake, 'log.ndjson'), 'utf8') : '(none)';
  return `\nfake log:\n${log}\nhost:\n${tail(hostOut)}\n${daemonOut.map((o, i) => `daemon boot ${i + 1}:\n${tail(o)}`).join('\n')}`;
}

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, what: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v !== undefined && v !== false) return v;
    } catch (e) {
      last = `\nlast error: ${(e as Error).message}`;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}${last}${diag()}`);
}

function fakeLog(): Record<string, unknown>[] {
  const path = join(fake, 'log.ndjson');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

const logged = (k: string) => fakeLog().filter((e) => e.k === k);

function startHost(): Promise<void> {
  host = spawn(process.execPath, ['--import', 'tsx', 'src/host/main.ts'], {
    cwd: REPO,
    env: { ...process.env, OUTPOST_RUNTIME_DIR: rt, HOME: home, OUTPOST_HOST_FAKE_RUNTIME: fake },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  host.stderr!.on('data', (c: Buffer) => { hostOut += c.toString(); });
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`session host did not start${diag()}`)), 10_000);
    host!.once('exit', (code) => fail(new Error(`session host exited (${code})${diag()}`)));
    host!.stdout!.on('data', (c: Buffer) => {
      hostOut += c.toString();
      if (!hostOut.includes('"event":"host_listening"')) return;
      clearTimeout(timer);
      ok();
    });
  });
}

async function boot(): Promise<DaemonHandle> {
  const i = daemonOut.push('') - 1;
  const d = await startDaemon({
    fixturePath: FIXTURE, localhostOnly: true, runtimeDir: rt, extraEnv: { OUTPOST_SESSION_HOST: '1', HOME: home },
    onOutput: (c) => { daemonOut[i] += c; },
  });
  daemons.push(d);
  return d;
}

const wsUrl = (d: DaemonHandle, path: string) => `${d.baseUrl.replace(/^http/, 'ws')}${path}`;

function snapshot(d: DaemonHandle): Promise<Approval[]> {
  return new Promise((ok, fail) => {
    const ws = new WebSocket(wsUrl(d, '/ws/notifications'));
    const timer = setTimeout(() => {
      ws.terminate();
      fail(new Error('no notifications_snapshot within 5 s'));
    }, 5_000);
    ws.on('error', (e) => {
      clearTimeout(timer);
      fail(e);
    });
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as { type: string; approvals?: Approval[] };
      if (f.type !== 'notifications_snapshot') return;
      clearTimeout(timer);
      ws.close();
      ok(f.approvals ?? []);
    });
  });
}

function sessionSocket(d: DaemonHandle, id: string, query: string): Promise<{ ws: WebSocket; frames: Frame[] }> {
  const ws = new WebSocket(wsUrl(d, `/ws/sessions/${id}?${query}`));
  const frames: Frame[] = [];
  ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
  return new Promise((ok, fail) => {
    ws.once('open', () => ok({ ws, frames }));
    ws.once('error', fail);
  });
}

function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(rt, 'outpost.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const count = (db: DatabaseSync, sql: string, ...params: string[]) => Number((db.prepare(sql).get(...params) as { n: number }).n);

describe('a daemon SIGKILLed under the session host', () => {
  it('answers an open gate and an in-flight MCP call exactly once after it restarts', async () => {
    const marker = readFileSync(join(fake, 'marker'), 'utf8');
    const ours = (as: Approval[], id: string) => as.filter((a) => a.sessionId === id && a.toolUseId === GATE_ID);

    await startHost();
    let d = await boot();
    const id = randomUUID();
    const s1 = await sessionSocket(d, id, `cwd=${encodeURIComponent(repo)}&spawn=shared`);
    s1.ws.send(JSON.stringify({ type: 'user_message', content: 'go' }));

    await waitFor(() => logged('gate_opened').length > 0, 'the fake to open its gate');
    const [card] = await waitFor(async () => {
      const mine = ours(await snapshot(d), id);
      return mine.length === 1 ? mine : undefined;
    }, 'the permission card');

    // Frozen, boot 1 still holds the socket, so the host relays the call to a daemon that never reads it
    process.kill(d.process.pid!, 'SIGSTOP');
    writeFileSync(join(fake, 'mcp.go'), '');
    await waitFor(() => logged('mcp_sent').length > 0, 'the fake to send its MCP call');
    await sleep(500);
    await d.kill();
    s1.ws.terminate();

    withDb((db) => {
      expect(count(db, 'SELECT count(*) AS n FROM mcp_calls')).toBe(0);
      expect(count(db, 'SELECT count(*) AS n FROM journal WHERE lesson = ?', marker)).toBe(0);
      expect(count(db, 'SELECT count(*) AS n FROM pending_approvals')).toBe(1);
    });

    d = await boot();
    // `restored` clears once the replayed gate binds to the restored card, so the decision reaches the live gate
    await waitFor(async () => {
      const mine = ours(await snapshot(d), id);
      return mine.length === 1 && mine[0]!.approvalId === card!.approvalId && !mine[0]!.restored;
    }, 'the replayed gate to adopt the restored card');
    const s2 = await sessionSocket(d, id, 'since=0');
    const notes = new WebSocket(wsUrl(d, '/ws/notifications'));
    await new Promise((ok, fail) => { notes.once('open', ok); notes.once('error', fail); });
    notes.send(JSON.stringify({ type: 'approval_decide', approvalId: card!.approvalId, decision: 'allow' }));

    await waitFor(() => logged('gate_decided').length > 0 && logged('mcp_result').length > 0, 'the fake to get both answers');
    await waitFor(() => s2.frames.some((f) => f.type === 'turn.completed'), 'the turn to complete');
    expect(ours(await snapshot(d), id)).toEqual([]);
    notes.close();
    s2.ws.close();
    await d.stop();
    const hostExited = new Promise((r) => host!.once('exit', r));
    host!.kill('SIGTERM');
    await hostExited;

    expect(logged('turn')).toHaveLength(1);
    expect(logged('gate_opened')).toHaveLength(1);
    expect(logged('gate_decided')).toEqual([{ k: 'gate_decided', allow: true }]);
    expect(logged('mcp_sent')).toHaveLength(1);
    expect(logged('mcp_result')).toMatchObject([{ k: 'mcp_result', ok: true }]);

    withDb((db) => {
      expect(count(db, 'SELECT count(*) AS n FROM pending_approvals')).toBe(0);
      expect(count(db, 'SELECT count(*) AS n FROM approval_grants')).toBe(0);
      expect(db.prepare('SELECT tool, done, error FROM mcp_calls WHERE session_id = ?').all(id))
        .toEqual([{ tool: 'submit_journal', done: 1, error: null }]);
      expect(count(db, 'SELECT count(*) AS n FROM journal WHERE lesson = ?', marker)).toBe(1);
    });

    const frames = [...s1.frames, ...s2.frames];
    for (const rawName of ['Bash', 'mcp__outpost__submit_journal']) {
      for (const type of ['item.started', 'item.completed']) {
        expect(frames.filter((f) => f.type === type && f.item?.rawName === rawName), `${type} ${rawName}`).toHaveLength(1);
      }
    }
    expect(frames.filter((f) => f.type === 'turn.completed')).toHaveLength(1);
    for (const out of daemonOut) {
      expect(out).toContain('[host-client] replay done');
      expect(out).not.toMatch(/skipped from seq|dropping entries for unowned session/);
    }
  }, 120_000);
});
