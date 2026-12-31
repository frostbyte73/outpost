import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openScratchDb, type OutpostDb } from '../../src/db/store.js';
import { HostClient } from '../../src/host-client/client.js';
import { CARD_LEAD_MS, RemoteRuntimes } from '../../src/host-client/remote-runtime.js';
import { listen } from '../../src/host/listener.js';
import { Outbox } from '../../src/host/outbox.js';
import { hostPaths } from '../../src/host/paths.js';
import type { ServerFrame } from '../../src/host/protocol.js';
import { Relay } from '../../src/host/relay.js';
import type { HostRuntimes } from '../../src/host/runtimes.js';
import { HostSessions } from '../../src/host/sessions.js';
import { ApprovalQueue } from '../../src/permissions/approvals.js';
import type {
  AgentRuntime, CanonicalEvent, GateDecision, GateRequest, RuntimeHost, RuntimeSession, StartCallbacks, StartOpts,
} from '../../src/runtime/types.js';

interface Rec { opts: StartOpts; cb: StartCallbacks; turns: string[] }

const boot = { daemon_auth: 'a', hook_port: 1, daemon_host: 'h', approval_timeout_ms: 60_000, claude_projects_root: '/p' };
const req = (sessionId: string): GateRequest => ({ sessionId, tool: 'shell', rawName: 'Bash', input: { command: 'ls' } });
const note = (taskId: string): CanonicalEvent => ({ type: 'task.notification', taskId });

describe('a session run in the host, driven by the daemon', () => {
  let dir: string;
  let server: Server;
  let sockets: Socket[];
  let started: Rec[];
  let outbox: Outbox;
  let relay: Relay;
  let sessions: HostSessions;
  let db: OutpostDb;
  let gate: ReturnType<typeof vi.fn<(r: GateRequest) => Promise<GateDecision>>>;
  let client: HostClient;
  let remote: RemoteRuntimes;
  let approvals: ApprovalQueue;
  let events: CanonicalEvent[];

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    dir = mkdtempSync(join(tmpdir(), 'ohr-'));
    const p = hostPaths(dir);
    mkdirSync(p.stateDir);
    writeFileSync(p.secretPath, 's3cret');
    started = [];
    const fakeRt = {
      available: true,
      start: (opts: StartOpts, cb: StartCallbacks): RuntimeSession => {
        const rec: Rec = { opts, cb, turns: [] };
        started.push(rec);
        return { sendTurn: (t) => { rec.turns.push(t.text); }, interrupt: () => {}, kill: async () => cb.onExit(0) };
      },
    };
    outbox = new Outbox(() => {});
    sessions = new HostSessions(outbox, { get: () => fakeRt, forHook: () => undefined } as unknown as HostRuntimes, () => {}, () => relay);
    relay = new Relay(outbox, (id) => sessions.owner(id), () => {}, (id) => sessions.gateBudgetMs(id));
    sockets = [];
    server = listen({ secret: 's3cret', version: '0.0.0', outbox, relay, sessions });
    server.on('connection', (s) => sockets.push(s));
    await new Promise<void>((resolve) => server.listen(p.sockPath, resolve));

    db = openScratchDb();
    gate = vi.fn(async () => ({ allow: true }) as GateDecision);
    const fakeHost: RuntimeHost = {
      gateToolCall: gate, onToolFailed: () => {}, onToolCompleted: () => {}, onTurnEnded: () => {}, onTurnFailed: () => {}, onUsage: () => {},
    };
    client = new HostClient({ runtimeDir: dir, db, retryMs: 200, log: () => {} });
    approvals = new ApprovalQueue({ timeoutMs: 60_000, db });
    remote = new RemoteRuntimes({
      client, host: () => fakeHost, actionBody: () => undefined, nativeId: () => null, boot, logDir: dir, queue: () => approvals,
    });
    events = [];
    client.start();
    await vi.waitFor(() => expect(client.isAttached).toBe(true));
  });

  afterEach(async () => {
    client.close();
    vi.restoreAllMocks();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const local = {
    id: 'claude', available: true, capabilities: {}, transcripts: {}, deliverActions: () => {}, contextWindowHint: () => null,
  } as unknown as AgentRuntime;

  async function start(): Promise<{ session: RuntimeSession; rec: Rec }> {
    const session = remote.wrap(local).start(
      { sessionId: 's1', mode: 'new', cwd: dir, env: {}, isAction: false },
      { onEvent: (e) => events.push(e), onError: () => {}, onExit: () => {} },
    );
    await vi.waitFor(() => expect(started).toHaveLength(1));
    return { session, rec: started[0]! };
  }

  async function dropAndReattach(): Promise<void> {
    sockets.at(-1)!.destroy();
    await vi.waitFor(() => expect(client.isAttached).toBe(false));
    await vi.waitFor(() => expect(client.isAttached).toBe(true));
  }

  const lastSeq = () => db.get<{ last_seq: number }>('SELECT last_seq FROM host_event_cursors WHERE session_id = ?', ['s1'])?.last_seq;

  it("forwards the daemon's env without the gate and hook keys it inherited, but keeps the ones the daemon set for the session", async () => {
    vi.stubEnv('DAEMON_AUTH', 'inherited');
    vi.stubEnv('OUTPOST_HOOK_SOCK', '/parent/hook.sock');
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '{}');
    vi.stubEnv('OUTPOST_MCP_HEADER_0', 'parent-token');
    vi.stubEnv('OUTPOST_API_URL', 'http://127.0.0.1:9');
    try {
      remote.wrap(local).start(
        { sessionId: 's1', mode: 'new', cwd: dir, env: { DAEMON_AUTH: 'deliberate', OUTPOST_ENVELOPE: '/e.json' }, isAction: false },
        { onEvent: () => {}, onError: () => {}, onExit: () => {} },
      );
      await vi.waitFor(() => expect(started).toHaveLength(1));
      const env = started[0]!.opts.env;
      expect(env).toMatchObject({ DAEMON_AUTH: 'deliberate', OUTPOST_ENVELOPE: '/e.json', OUTPOST_API_URL: 'http://127.0.0.1:9', PATH: process.env.PATH });
      expect(env).not.toHaveProperty('OUTPOST_HOOK_SOCK');
      expect(env).not.toHaveProperty('OPENCODE_CONFIG_CONTENT');
      expect(env).not.toHaveProperty('OUTPOST_MCP_HEADER_0');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('delivers a turn queued across a reconnect exactly once, and the host drops a resent turn_id', async () => {
    const { session, rec } = await start();
    const sent = vi.spyOn(client, 'send');
    sockets.at(-1)!.destroy();
    await vi.waitFor(() => expect(client.isAttached).toBe(false));
    session.sendTurn({ text: 'hi' });
    await vi.waitFor(() => expect(client.isAttached).toBe(true));
    await vi.waitFor(() => expect(rec.turns).toEqual(['hi']));
    const turn = sent.mock.calls.map(([f]) => f).find((f): f is Extract<ServerFrame, { t: 'turn' }> => f.t === 'turn')!;
    expect(sessions.turn(turn)).toBe(true);
    expect(rec.turns).toEqual(['hi']);
  });

  it('answers a host gate with the daemon decision, and denies a session the daemon does not own without asking it', async () => {
    await start();
    await expect(relay.gateToolCall(req('s1'))).resolves.toEqual({ allow: true });
    expect(gate).toHaveBeenCalledWith({ ...req('s1'), expiresAt: expect.any(Number) });
    await expect(relay.gateToolCall(req('nobody'))).resolves.toMatchObject({ allow: false });
    expect(gate).toHaveBeenCalledTimes(1);
  });

  it('delivers events in order and acks each only after its seq is committed', async () => {
    const { rec } = await start();
    const acked: { seq: number; committed: number | undefined }[] = [];
    const ack = sessions.ack.bind(sessions);
    sessions.ack = (id, seq) => {
      acked.push({ seq, committed: lastSeq() });
      ack(id, seq);
    };
    for (const id of ['1', '2', '3']) rec.cb.onEvent(note(id));
    await vi.waitFor(() => expect(outbox.unacked()).toEqual([]));
    expect(events).toEqual([note('1'), note('2'), note('3')]);
    expect(acked.length).toBeGreaterThan(0);
    for (const a of acked) expect(a.committed).toBeGreaterThanOrEqual(a.seq);
    expect(lastSeq()).toBe(4);
  });

  it('delivers events the host replays after a reconnect only once', async () => {
    const { rec } = await start();
    const ack = sessions.ack.bind(sessions);
    let lose = true;
    sessions.ack = (id, seq) => { if (!lose) ack(id, seq); };
    for (const id of ['1', '2', '3']) rec.cb.onEvent(note(id));
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(outbox.unacked().filter((f) => f.entry.k === 'canonical')).toHaveLength(3);
    lose = false;
    await dropAndReattach();
    await vi.waitFor(() => expect(outbox.unacked()).toEqual([]));
    expect(events).toEqual([note('1'), note('2'), note('3')]);
    expect(lastSeq()).toBe(4);
  });

  it('keeps an earlier incarnation replayed on attach away from a respawn queued while detached, and numbers the respawn past it', async () => {
    const { session, rec } = await start();
    sockets.at(-1)!.destroy();
    await vi.waitFor(() => expect(client.isAttached).toBe(false));
    rec.cb.onEvent(note('old'));
    rec.cb.onExit(0);
    await session.kill();
    const fresh: CanonicalEvent[] = [];
    const exits: (number | null)[] = [];
    remote.wrap(local).start(
      { sessionId: 's1', mode: 'resume', cwd: dir, env: {}, isAction: false },
      { onEvent: (e) => fresh.push(e), onError: () => {}, onExit: (c) => exits.push(c) },
    );
    await vi.waitFor(() => expect(started).toHaveLength(2));
    started[1]!.cb.onEvent(note('new'));
    await vi.waitFor(() => expect(fresh).toEqual([note('new')]));
    expect(exits).toEqual([]);
    expect(events).toEqual([]);
  });

  it('keeps a still-running incarnation\'s live entry, numbered at the respawn\'s first_seq, away from the respawn', async () => {
    const { session, rec } = await start();
    sockets.at(-1)!.destroy();
    await vi.waitFor(() => expect(client.isAttached).toBe(false));
    await session.kill();
    const spawn = sessions.spawn.bind(sessions);
    sessions.spawn = (f) => {
      rec.cb.onEvent(note('late'));
      spawn(f);
    };
    const fresh: CanonicalEvent[] = [];
    remote.wrap(local).start(
      { sessionId: 's1', mode: 'resume', cwd: dir, env: {}, isAction: false },
      { onEvent: (e) => fresh.push(e), onError: () => {}, onExit: () => {} },
    );
    await vi.waitFor(() => expect(started).toHaveLength(2));
    started[1]!.cb.onEvent(note('new'));
    await vi.waitFor(() => expect(fresh).toEqual([note('new')]));
  });

  it('holds a gate across a reconnect and decides it once, including one raised while detached', async () => {
    await start();
    let answer!: (d: GateDecision) => void;
    gate.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const pending = relay.gateToolCall(req('s1'));
    await vi.waitFor(() => expect(gate).toHaveBeenCalledTimes(1));
    sockets.at(-1)!.destroy();
    await vi.waitFor(() => expect(client.isAttached).toBe(false));
    const raisedDetached = relay.gateToolCall(req('s1'));
    await vi.waitFor(() => expect(client.isAttached).toBe(true));
    await expect(raisedDetached).resolves.toEqual({ allow: true });
    expect(gate).toHaveBeenCalledTimes(2);
    answer({ allow: true });
    await expect(pending).resolves.toEqual({ allow: true });
    expect(gate).toHaveBeenCalledTimes(2);
  });

  it('answers a restored card through the replayed gate, with no second card, grant or retry turn', async () => {
    await start();
    void new ApprovalQueue({ timeoutMs: 60_000, db }).enqueue({ sessionId: 's1', tool: 'shell', toolName: 'Bash', toolInput: { command: 'ls' }, toolUseId: 'tu1' });
    approvals = new ApprovalQueue({ timeoutMs: 60_000, db });
    const restoredTurn = vi.fn();
    approvals.onRestoredDecision = restoredTurn;
    const [card] = approvals.listPending();
    expect(card).toMatchObject({ restored: true });

    const decision = relay.gateToolCall({ ...req('s1'), toolUseId: 'tu1' });
    await vi.waitFor(() => expect(approvals.listPending()[0]?.restored).toBeUndefined());
    approvals.decide(card!.id, { allow: true });

    await expect(decision).resolves.toEqual({ allow: true });
    expect(gate).not.toHaveBeenCalled();
    expect(approvals.listPending()).toEqual([]);
    expect(db.all('SELECT id FROM approval_grants')).toEqual([]);
    expect(restoredTurn).not.toHaveBeenCalled();
  });

  it('stamps the card deadline from the host gate, and a restart past it leaves nothing to decide', async () => {
    await start();
    let captured: GateRequest | undefined;
    gate.mockImplementation((r) => { captured = r; return new Promise(() => {}); });
    const budget = sessions.gateBudgetMs('s1')!;
    const before = Date.now();
    void relay.gateToolCall({ ...req('s1'), toolUseId: 'tu9' });
    await vi.waitFor(() => expect(captured).toBeDefined());
    const expiresAt = captured!.expiresAt!;
    expect(expiresAt).toBeGreaterThanOrEqual(before + budget - CARD_LEAD_MS);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + budget - CARD_LEAD_MS);

    void new ApprovalQueue({ timeoutMs: budget * 10, db })
      .enqueue({ sessionId: 's1', tool: 'shell', toolName: 'Bash', toolInput: { command: 'ls' }, toolUseId: 'tu9', expiresAt });
    const after = new ApprovalQueue({ timeoutMs: budget * 10, db, now: () => expiresAt + 1 });
    const resolved = vi.fn();
    const restoredTurn = vi.fn();
    after.onResolve = resolved;
    after.onRestoredDecision = restoredTurn;
    const [card] = after.listPending();
    after.decide(card!.id, { allow: true });

    expect(resolved).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ allow: false, reason: expect.stringMatching(/^Approval timed out/) }));
    expect(restoredTurn).not.toHaveBeenCalled();
    expect(after.listPending()).toEqual([]);
    expect(db.all('SELECT id FROM approval_grants')).toEqual([]);
  });
});
