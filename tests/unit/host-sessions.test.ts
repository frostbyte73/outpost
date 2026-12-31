import { afterEach, describe, expect, it, vi } from 'vitest';
import { Outbox } from '../../src/host/outbox.js';
import type { HostFrame, SpawnFrame } from '../../src/host/protocol.js';
import { Relay } from '../../src/host/relay.js';
import type { HostRuntimes } from '../../src/host/runtimes.js';
import { HostSessions } from '../../src/host/sessions.js';
import type { AgentRuntime, StartCallbacks } from '../../src/runtime/types.js';

interface Fake { cb: StartCallbacks; finishKill: () => void }

function setup() {
  const started: Fake[] = [];
  const rt = {
    available: true,
    start: (_opts: unknown, cb: StartCallbacks) => {
      let finishKill = () => {};
      const killed = new Promise<void>((r) => { finishKill = r; });
      const kill = () => killed;
      const fake: Fake = { cb, finishKill: () => finishKill() };
      started.push(fake);
      return { sendTurn: () => {}, interrupt: () => {}, kill };
    },
  } as unknown as AgentRuntime;
  const outbox = new Outbox(() => {});
  const live: HostFrame[] = [];
  outbox.attach((f) => live.push(f));
  const sessions: HostSessions = new HostSessions(outbox, { get: () => rt } as unknown as HostRuntimes, () => {}, () => relay);
  const relay: Relay = new Relay(outbox, (id) => sessions.owner(id), () => {}, (id) => sessions.gateBudgetMs(id));
  const spawn = () => sessions.spawn({
    t: 'spawn', session_id: 's1', runtime: 'claude',
    start: { mode: 'new', cwd: '/tmp', env: {}, is_action: false },
    boot: { daemon_auth: 'a', hook_port: 1, daemon_host: 'h', approval_timeout_ms: BUDGET, claude_projects_root: '/p' },
  } satisfies SpawnFrame);
  const kinds = () => outbox.unacked().map((f) => `${f.seq}:${f.entry.k}`);
  return { started, outbox, sessions, relay, live, spawn, kinds };
}

const BUDGET = 60_000;
const gateReq = { sessionId: 's1', tool: 'shell', rawName: 'Bash', input: { command: 'ls' }, toolUseId: 'tu1' };

const turn = { t: 'turn', session_id: 's1', turn_id: 't1', text: 'hi' } as const;

describe('host sessions lifecycle', () => {
  it('keeps a session that exited on its own delivering its trailing callbacks, without counting it live', () => {
    const { started, sessions, spawn, kinds } = setup();
    spawn();
    started[0]!.cb.onExit(1);
    started[0]!.cb.onError('[codex] session refused: boom');
    expect(kinds()).toEqual(['1:spawned', '2:exit', '3:error']);
    expect(sessions.liveIds()).toEqual([]);
    expect(sessions.turn(turn)).toBe(false);
  });

  it('forgets an ended session once acked, and a later callback is dropped rather than thrown', () => {
    const { started, sessions, spawn, kinds } = setup();
    spawn();
    started[0]!.cb.onExit(0);
    sessions.ack('s1', 2);
    expect(sessions.owner('s1')).toBeUndefined();
    expect(() => started[0]!.cb.onError('late')).not.toThrow();
    expect(kinds()).toEqual([]);
  });

  it('appends `stopped` once and then treats the session as gone', async () => {
    const { started, sessions, spawn, kinds } = setup();
    spawn();
    const stopping = sessions.stop('s1');
    started[0]!.cb.onExit(0);
    started[0]!.finishKill();
    expect(await stopping).toBe(true);
    expect(kinds()).toEqual(['1:spawned', '2:exit', '3:stopped']);
    expect(sessions.turn(turn)).toBe(false);
    expect(await sessions.stop('s1')).toBe(false);
  });

  it('lets a respawn during a stop take the id over without a `stopped` from the old one', async () => {
    const { started, sessions, spawn, kinds } = setup();
    spawn();
    started[0]!.cb.onError('first');
    const stopping = sessions.stop('s1');
    spawn();
    started[0]!.finishKill();
    await stopping;
    started[1]!.cb.onError('second');
    expect(kinds()).toEqual(['1:spawned', '2:error', '3:spawned', '4:error']);
    expect(sessions.liveIds()).toEqual(['s1']);
  });
});

describe('host gates', () => {
  afterEach(() => vi.useRealTimers());

  it('denies gates past their budget on the wall clock, by the sweep or at a late decide, and tells the daemon', async () => {
    vi.useFakeTimers();
    const { relay, live, spawn } = setup();
    spawn();
    const swept = relay.gateToolCall(gateReq);
    const decidedLate = relay.gateToolCall(gateReq);
    const [a, b] = relay.openGates().map((g) => g.gate_id);
    expect(a).not.toBe(b);
    // A machine that slept past the deadline: wall clock moved, no timer fired
    vi.setSystemTime(Date.now() + BUDGET);
    expect(relay.decide(b!, true)).toBe(false);
    relay.sweep();
    await expect(swept).resolves.toEqual({ allow: false, reason: 'Not run: permission expired' });
    await expect(decidedLate).resolves.toEqual({ allow: false, reason: 'Not run: permission expired' });
    expect(live).toContainEqual({ t: 'gate_expired', gate_id: a, session_id: 's1', reason: 'expired' });
    expect(live).toContainEqual({ t: 'gate_expired', gate_id: b, session_id: 's1', reason: 'expired' });
  });

  it('closes a session\'s open gates on interrupt', async () => {
    const { relay, sessions, live, spawn } = setup();
    spawn();
    const decision = relay.gateToolCall(gateReq);
    const [id] = relay.openGates().map((g) => g.gate_id);
    expect(sessions.interrupt('s1')).toBe(true);
    await expect(decision).resolves.toMatchObject({ allow: false });
    expect(live).toContainEqual({ t: 'gate_expired', gate_id: id, session_id: 's1', reason: 'interrupted' });
  });
});
