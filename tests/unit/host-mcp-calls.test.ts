import { describe, expect, it, vi } from 'vitest';
import { openScratchDb, type OutpostDb } from '../../src/db/store.js';
import { McpCalls } from '../../src/host-client/mcp-calls.js';
import type { McpFrame, ServerFrame } from '../../src/host/protocol.js';

const NOW = 1_800_000_000_000;

function frame(call_id: string, expires_at = new Date(NOW + 60_000).toISOString()): McpFrame {
  return { t: 'mcp', call_id, session_id: 's1', tool: 'submit_step_progress', args: { n: 1 }, expires_at };
}

function setup(db: OutpostDb = openScratchDb()) {
  const sent: ServerFrame[] = [];
  let release: (v: unknown) => void = () => {};
  const state = { attached: true, hold: false, owned: true };
  const handler = vi.fn(() => (state.hold ? new Promise((r) => { release = r; }) : Promise.resolve({ ok: true })));
  const calls = new McpCalls({
    db, boot: 'b2', now: () => NOW, log: () => {},
    owns: () => state.owned,
    dispatch: () => ({ submit_step_progress: handler }),
    send: (f) => { sent.push(f); return true; },
    attached: () => state.attached,
  });
  return { calls, sent, handler, state, db, release: (v: unknown) => release(v) };
}

describe('McpCalls', () => {
  it('answers a replay after settle from the ledger without re-running', async () => {
    const t = setup();
    t.calls.onFrame(frame('c1'));
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    t.calls.onFrame(frame('c1'));
    await vi.waitFor(() => expect(t.sent).toHaveLength(2));
    expect(t.handler).toHaveBeenCalledTimes(1);
    expect(t.sent).toEqual([
      { t: 'mcp_result', call_id: 'c1', result: { ok: true } },
      { t: 'mcp_result', call_id: 'c1', result: { ok: true } },
    ]);
  });

  it('makes a duplicate that arrives while the call runs await it', async () => {
    const t = setup();
    t.state.hold = true;
    t.calls.onFrame(frame('c1'));
    t.calls.onFrame(frame('c1'));
    await Promise.resolve();
    expect(t.sent).toHaveLength(0);
    t.release({ ok: 'late' });
    await vi.waitFor(() => expect(t.sent).toHaveLength(2));
    expect(t.handler).toHaveBeenCalledTimes(1);
    expect(t.sent.every((f) => f.t === 'mcp_result' && (f.result as { ok: string }).ok === 'late')).toBe(true);
  });

  it('does not re-run a call an earlier boot left running', async () => {
    const db = openScratchDb();
    db.write((tx) => tx.run("INSERT INTO mcp_calls (call_id, session_id, tool, boot, at) VALUES ('c1', 's1', 'submit_step_progress', 'b1', ?)", [NOW]));
    const t = setup(db);
    t.calls.onFrame(frame('c1'));
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.handler).not.toHaveBeenCalled();
    expect(t.sent[0]).toMatchObject({ call_id: 'c1', error: expect.stringContaining('not re-run') });
    expect(db.get<{ done: number }>("SELECT done FROM mcp_calls WHERE call_id = 'c1'")?.done).toBe(1);
  });

  it('never runs or records a call from a session this daemon does not own', async () => {
    const t = setup();
    t.state.owned = false;
    t.calls.onFrame(frame('c1'));
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.handler).not.toHaveBeenCalled();
    expect(t.sent[0]).toMatchObject({ call_id: 'c1', error: expect.stringContaining('not owned') });
    expect(t.db.get("SELECT 1 FROM mcp_calls WHERE call_id = 'c1'")).toBeUndefined();
  });

  it('never runs an expired frame', async () => {
    const t = setup();
    t.calls.onFrame(frame('c1', new Date(NOW - 1).toISOString()));
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.handler).not.toHaveBeenCalled();
    expect(t.sent[0]).toMatchObject({ call_id: 'c1', error: expect.stringContaining('expired') });
  });

  it('holds frames until replay is done', async () => {
    const t = setup();
    t.state.attached = false;
    t.calls.onFrame(frame('c1'));
    await Promise.resolve();
    expect(t.handler).not.toHaveBeenCalled();
    t.state.attached = true;
    t.calls.onReplayDone();
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.handler).toHaveBeenCalledTimes(1);
  });
});
