import { spawn as spawnChild } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { connect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startHookEndpoint } from '../../src/host/hook-endpoint.js';
import { listen } from '../../src/host/listener.js';
import { Outbox } from '../../src/host/outbox.js';
import { encodeFrame, FrameDecoder, PROTOCOL, type ServerFrame } from '../../src/host/protocol.js';
import { Relay } from '../../src/host/relay.js';
import type { HostRuntimes } from '../../src/host/runtimes.js';
import { HostSessions } from '../../src/host/sessions.js';
import { PRETOOL_HOOK_COMMAND } from '../../src/runtime/codex/pretool-hook.js';
import { CURSOR_ALLOW, CURSOR_HOOK_COMMAND } from '../../src/runtime/cursor/hooks.js';
import type { AgentRuntime } from '../../src/runtime/types.js';

const auth: ServerFrame = { t: 'auth', secret: 's3cret', boot: 'b1', protocols: [PROTOCOL] };
type Frame = { t: string; [k: string]: unknown };

describe('host hook socket', () => {
  let dir: string;
  let hookSock: string;
  let server: Server;
  let hooks: HttpServer;
  let sessions: HostSessions;
  let relay: Relay;
  const clients: Socket[] = [];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ohh-'));
    hookSock = join(dir, 'hook.sock');
    const rt = {
      available: true,
      start: () => ({ sendTurn: () => {}, interrupt: () => {}, kill: async () => {} }),
      handlePreToolUse: async () => {
        const d = await relay.gateToolCall({ sessionId: 's1', toolUseId: 'c1', tool: 'shell', rawName: 'Bash', input: {} });
        return d.allow ? '{"decision":"allow"}' : `deny:${d.reason}`;
      },
      handleHook: async () => CURSOR_ALLOW,
    } as unknown as AgentRuntime;
    const outbox = new Outbox(() => {});
    sessions = new HostSessions(outbox, { get: () => rt } as unknown as HostRuntimes, () => {}, () => relay);
    relay = new Relay(outbox, (id) => sessions.owner(id), () => {}, (id) => sessions.gateBudgetMs(id));
    server = listen({ secret: 's3cret', version: '0.0.0', outbox, relay, sessions });
    await new Promise<void>((resolve) => server.listen(join(dir, 'h.sock'), resolve));
    hooks = await startHookEndpoint({ path: hookSock, hook: (r, c, b) => sessions.hook(r, c, b), warn: () => {} });
    for (const [id, runtime, credential] of [['s1', 'codex', 'cred-1'], ['s2', 'cursor', 'cred-2']] as const) {
      sessions.spawn({
        t: 'spawn', session_id: id, runtime,
        start: { mode: 'new', cwd: '/tmp', env: {}, is_action: true, launch_credential: credential },
        boot: { daemon_auth: 'a', hook_port: 1, daemon_host: 'h', approval_timeout_ms: 60_000, claude_projects_root: '/p' },
      });
    }
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.destroy();
    await new Promise((resolve) => server.close(resolve));
    hooks.closeAllConnections();
    await new Promise((resolve) => hooks.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  function attach(): Promise<{ client: Socket; frames: Frame[] }> {
    return new Promise((resolve) => {
      const client = connect(join(dir, 'h.sock'));
      clients.push(client);
      const decoder = new FrameDecoder();
      const frames: Frame[] = [];
      client.on('data', (chunk: Buffer) => {
        frames.push(...(decoder.push(chunk) as Frame[]));
        if (frames.some((f) => f.t === 'replay_done')) resolve({ client, frames });
      });
      client.write(encodeFrame(auth));
    });
  }

  async function until(frames: Frame[], t: string): Promise<Frame> {
    while (!frames.some((f) => f.t === t)) await new Promise((r) => setTimeout(r, 5));
    return frames.find((f) => f.t === t)!;
  }

  function runHook(command: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawnChild('sh', ['-c', command], { env: { PATH: process.env.PATH!, ...env } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end('{"session_id":"t","tool_name":"Bash","tool_input":{},"tool_use_id":"c1"}');
    });
  }

  const sockEnv = (credential: string) => ({ OUTPOST_HOOK_SOCK: hookSock, OUTPOST_HOOK_LAUNCH: credential });

  it('exits 0 only on an allow, and on every other path exits 2 for Codex and 1 for Cursor', async () => {
    const { client, frames } = await attach();
    const allowed = runHook(PRETOOL_HOOK_COMMAND, sockEnv('cred-1'));
    client.write(encodeFrame({ t: 'decide', gate_id: (await until(frames, 'gate')).gate_id as string, allow: true }));
    expect((await allowed).code).toBe(0);

    frames.length = 0;
    const denied = runHook(PRETOOL_HOOK_COMMAND, sockEnv('cred-1'));
    client.write(encodeFrame({ t: 'decide', gate_id: (await until(frames, 'gate')).gate_id as string, allow: false, reason: 'no' }));
    expect(await denied).toMatchObject({ code: 2, stderr: 'no\n' });

    expect(await runHook(CURSOR_HOOK_COMMAND, sockEnv('cred-2'))).toMatchObject({ code: 0, stdout: `${CURSOR_ALLOW}\n` });

    const failures: Record<string, string>[] = [
      sockEnv('nope'),
      { OUTPOST_HOOK_SOCK: join(dir, 'missing.sock'), OUTPOST_HOOK_LAUNCH: 'cred-1' },
      { OUTPOST_HOOK_SOCK: hookSock },
    ];
    for (const env of failures) expect((await runHook(PRETOOL_HOOK_COMMAND, env)).code).toBe(2);
    // A credential of another runtime's session is refused too
    for (const env of [...failures, sockEnv('cred-1')]) expect((await runHook(CURSOR_HOOK_COMMAND, env)).code).toBe(1);
  });

  it('keeps a hook gate open across a daemon detach and answers it once after re-attach', async () => {
    const first = await attach();
    const hook = runHook(PRETOOL_HOOK_COMMAND, sockEnv('cred-1'));
    const gate = await until(first.frames, 'gate');
    first.client.destroy();
    await new Promise((r) => setTimeout(r, 20));

    const second = await attach();
    expect(second.frames.filter((f) => f.t === 'gate').map((f) => f.gate_id)).toEqual([gate.gate_id]);
    second.client.write(encodeFrame({ t: 'decide', gate_id: gate.gate_id as string, allow: true }));
    expect((await hook).code).toBe(0);
    second.client.write(encodeFrame({ t: 'decide', gate_id: gate.gate_id as string, allow: true }));
    expect(await until(second.frames, 'error')).toMatchObject({ code: 'gate_not_open', ref: gate.gate_id });
    expect([...first.frames, ...second.frames].some((f) => f.t === 'gate_expired')).toBe(false);
  });
});
