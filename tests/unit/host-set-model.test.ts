import { describe, expect, it, vi } from 'vitest';
import { Outbox } from '../../src/host/outbox.js';
import { SET_MODEL_PROTOCOL } from '../../src/host/protocol.js';
import type { HostRuntimes } from '../../src/host/runtimes.js';
import { HostSessions } from '../../src/host/sessions.js';
import { RemoteRuntimes } from '../../src/host-client/remote-runtime.js';
import type { AgentRuntime } from '../../src/runtime/types.js';

function hostWith(setModel: (m: string | undefined) => Promise<void>) {
  const rt = {
    available: true,
    start: () => ({ sendTurn: () => {}, interrupt: () => {}, kill: async () => {}, setModel }),
  } as unknown as AgentRuntime;
  const outbox = new Outbox(() => {});
  const sessions = new HostSessions(outbox, { get: () => rt } as unknown as HostRuntimes, () => {}, () => ({ closeSessionGates: () => {} }) as never);
  sessions.spawn({
    t: 'spawn', session_id: 's1', runtime: 'claude',
    start: { mode: 'new', cwd: '/tmp', env: {}, is_action: false },
    boot: { daemon_auth: 'a', hook_port: 1, daemon_host: 'h', approval_timeout_ms: 60_000, claude_projects_root: '/p' },
  });
  return { sessions, outbox };
}

describe('HostSessions.setModel', () => {
  it("switches the live session's model, and answers no_session for one it doesn't hold", () => {
    const setModel = vi.fn(async () => {});
    const { sessions } = hostWith(setModel);
    expect(sessions.setModel('s1', 'claude-mythos-5-2')).toBe(true);
    expect(setModel).toHaveBeenCalledWith('claude-mythos-5-2');
    expect(sessions.setModel('nope', 'opus')).toBe(false);
  });

  it('reports a failed switch to the daemon as a session error', async () => {
    const { sessions, outbox } = hostWith(async () => { throw new Error('process gone'); });
    sessions.setModel('s1', 'opus');
    await vi.waitFor(() => expect(outbox.unacked().map((f) => f.entry))
      .toContainEqual({ k: 'error', message: 'model switch failed: process gone' }));
  });
});

describe('RemoteRuntimes.speaks', () => {
  const runtimes = (client: { isAttached: boolean; hostProtocol?: number }) =>
    new RemoteRuntimes({ client: { ...client, bind: () => {} } } as never);

  it('needs an attached host that reports the protocol', () => {
    expect(runtimes({ isAttached: true, hostProtocol: SET_MODEL_PROTOCOL }).speaks(SET_MODEL_PROTOCOL)).toBe(true);
    expect(runtimes({ isAttached: true, hostProtocol: SET_MODEL_PROTOCOL - 1 }).speaks(SET_MODEL_PROTOCOL)).toBe(false);
    // Detached: a queued frame would go to whichever host attaches next
    expect(runtimes({ isAttached: false, hostProtocol: SET_MODEL_PROTOCOL }).speaks(SET_MODEL_PROTOCOL)).toBe(false);
  });
});
