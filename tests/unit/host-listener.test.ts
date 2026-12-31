import { mkdtempSync, rmSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { connect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostServices, listen } from '../../src/host/listener.js';
import { startMcpEndpoint } from '../../src/host/mcp-endpoint.js';
import { Outbox } from '../../src/host/outbox.js';
import { encodeFrame, FrameDecoder, PROTOCOL, type ServerFrame } from '../../src/host/protocol.js';
import { Relay } from '../../src/host/relay.js';
import type { HostRuntimes } from '../../src/host/runtimes.js';
import { HostSessions } from '../../src/host/sessions.js';
import type { AgentRuntime } from '../../src/runtime/types.js';

const auth: ServerFrame = { t: 'auth', secret: 's3cret', boot: 'b1', protocols: [PROTOCOL] };

describe('host listener handshake', () => {
  let dir: string;
  let sock: string;
  let server: Server;
  let mcp: HttpServer;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'oh-'));
    sock = join(dir, 'h.sock');
    const services = await hostServices(dir, () => {});
    mcp = services.mcp;
    server = listen({ secret: 's3cret', version: '0.0.0', ...services });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mcp.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  function exchange(frame: ServerFrame): Promise<{ frames: unknown[]; bytes: number }> {
    return new Promise((resolve) => {
      const client = connect(sock);
      const decoder = new FrameDecoder();
      const frames: unknown[] = [];
      let bytes = 0;
      client.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        frames.push(...decoder.push(chunk));
        if (frames.some((f) => (f as { t: string }).t === 'replay_done')) client.destroy();
      });
      client.on('close', () => resolve({ frames, bytes }));
      client.write(encodeFrame(frame));
    });
  }

  it('answers a correct auth with hello then replay_done', async () => {
    const { frames } = await exchange(auth);
    expect(frames).toEqual([{ t: 'hello', host_version: '0.0.0', protocol: PROTOCOL, sessions: [], busy: [] }, { t: 'replay_done' }]);
  });

  it('answers status before auth without displacing the attached daemon', async () => {
    const daemon = connect(sock);
    const decoder = new FrameDecoder();
    let closed = false;
    daemon.on('close', () => { closed = true; });
    await new Promise<void>((resolve) => {
      daemon.on('data', (c: Buffer) => {
        if (decoder.push(c).some((f) => (f as { t: string }).t === 'replay_done')) resolve();
      });
      daemon.write(encodeFrame(auth));
    });
    const { frames } = await exchange({ t: 'status' });
    expect(frames).toEqual([{ t: 'status', host_version: '0.0.0', sessions: 0 }]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    daemon.destroy();
  });

  it('closes a wrong secret without replying', async () => {
    expect((await exchange({ ...auth, secret: 'nope' })).bytes).toBe(0);
  });
});

describe('host mcp relay', () => {
  let dir: string;
  let sock: string;
  let server: Server;
  let mcp: HttpServer;
  let url: string;
  let sessions: HostSessions;
  let relay: Relay;
  let relayed: Promise<void>;
  const clients: Socket[] = [];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ohm-'));
    sock = join(dir, 'h.sock');
    const rt = {
      available: true,
      start: () => ({ sendTurn: () => {}, interrupt: () => {}, kill: async () => {} }),
    } as unknown as AgentRuntime;
    const outbox = new Outbox(() => {});
    sessions = new HostSessions(outbox, { get: () => rt } as unknown as HostRuntimes, () => {}, () => relay);
    relay = new Relay(outbox, (id) => sessions.owner(id), () => {}, (id) => sessions.gateBudgetMs(id));
    let called = () => {};
    relayed = new Promise((r) => { called = r; });
    ({ server: mcp, url } = await startMcpEndpoint({
      owner: (c) => sessions.ownerForCredential(c),
      call: (o, t, a) => {
        const p = relay.mcpCall(o, t, a);
        called();
        return p;
      },
      warn: () => {},
    }));
    server = listen({ secret: 's3cret', version: '0.0.0', outbox, relay, sessions });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.destroy();
    await new Promise((resolve) => server.close(resolve));
    mcp.closeAllConnections();
    await new Promise((resolve) => mcp.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  function spawn(budgetMs: number): void {
    sessions.spawn({
      t: 'spawn', session_id: 's1', runtime: 'claude',
      start: { mode: 'new', cwd: '/tmp', env: {}, is_action: true, launch_credential: 'cred-1' },
      boot: { daemon_auth: 'a', hook_port: 1, daemon_host: 'h', approval_timeout_ms: budgetMs, claude_projects_root: '/p' },
    });
  }

  function callTool(credential: string): Promise<Response> {
    return fetch(url, {
      method: 'POST',
      headers: { 'X-Outpost-Launch': credential, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'submit_journal', arguments: { action: 'a', jobId: 'j', outcome: 'x', lesson: 'l' } } }),
    });
  }

  // Resolves with every frame up to replay_done; the socket stays open to answer on
  function attach(): Promise<{ client: Socket; frames: { t: string; [k: string]: unknown }[] }> {
    return new Promise((resolve) => {
      const client = connect(sock);
      clients.push(client);
      const decoder = new FrameDecoder();
      const frames: { t: string; [k: string]: unknown }[] = [];
      client.on('data', (chunk: Buffer) => {
        frames.push(...(decoder.push(chunk) as typeof frames));
        if (frames.some((f) => f.t === 'replay_done')) resolve({ client, frames });
      });
      client.write(encodeFrame(auth));
    });
  }

  it('replays a call made while detached after the open gates, and answers the agent from mcp_result', async () => {
    spawn(60_000);
    const response = callTool('cred-1');
    void relay.gateToolCall({ sessionId: 's1', tool: 'shell', rawName: 'Bash', input: { command: 'ls' }, toolUseId: 'tu1' });
    await relayed;
    const { client, frames } = await attach();
    expect(frames.map((f) => f.t)).toEqual(['hello', 'gate', 'mcp', 'event', 'replay_done']);
    const call = frames.find((f) => f.t === 'mcp')!;
    expect(call).toMatchObject({ session_id: 's1', tool: 'submit_journal' });
    client.write(encodeFrame({ t: 'mcp_result', call_id: call.call_id as string, result: { ok: true } }));
    const body = await (await response).json();
    expect(body.result).toEqual({ content: [{ type: 'text', text: '{"ok":true}' }] });
  });

  it('keeps a delivered call open across a stop of its session, so the answer the daemon sends after the stop reaches the agent', async () => {
    spawn(60_000);
    const { client, frames } = await attach();
    const response = callTool('cred-1');
    while (!frames.some((f) => f.t === 'mcp')) await new Promise((r) => setTimeout(r, 5));
    const call = frames.find((f) => f.t === 'mcp')!;
    await sessions.stop('s1');
    client.write(encodeFrame({ t: 'mcp_result', call_id: call.call_id as string, result: { ok: true } }));
    const body = await (await response).json();
    expect(body.result).toEqual({ content: [{ type: 'text', text: '{"ok":true}' }] });
  });

  it('answers an expired call with an error and never replays it', async () => {
    spawn(100);
    const body = await (await callTool('cred-1')).json();
    expect(body.result).toEqual({ isError: true, content: [{ type: 'text', text: 'Not run: permission expired' }] });
    const { frames } = await attach();
    expect(frames.some((f) => f.t === 'mcp')).toBe(false);
  });

  it('refuses a credential no live session holds', async () => {
    spawn(60_000);
    expect((await callTool('nope')).status).toBe(401);
  });
});
