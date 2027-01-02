import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ControllerCompactor } from '../../src/work/controller-compaction.js';
import type { TurnInput } from '../../src/runtime/types.js';

function harness() {
  const working = new Set<string>();
  const sendTurn = vi.fn((sid: string, _turn: TurnInput) => { working.add(sid); });
  const endTurn = vi.fn((sid: string) => { working.delete(sid); });
  const onSettled = vi.fn();
  const compactor = new ControllerCompactor({
    isParkedController: () => true,
    mayCompact: () => true,
    isLive: () => true,
    isWorking: (sid) => working.has(sid),
    runtimeOf: () => 'claude',
    sendTurn,
    close: vi.fn(async () => {}),
    contextTokens: () => 300_000,
    endTurn,
    onSettled,
  });
  compactor.noteTurnEnded('s');
  vi.advanceTimersByTime(10 * 60_000);
  return { compactor, working, sendTurn, endTurn, onSettled };
}

describe('ControllerCompactor', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('holds a round requested mid-compaction until the compaction settles', async () => {
    const { compactor, sendTurn, onSettled } = harness();
    expect(sendTurn).toHaveBeenCalledOnce();
    expect(sendTurn.mock.calls[0]![1]).toMatchObject({ text: expect.stringMatching(/^\/compact/) });
    let released = false;
    const round = compactor.idle('s').then(() => { released = true; });
    await Promise.resolve();
    expect(released).toBe(false);
    compactor.settle('s', 'result');
    await round;
    expect(released).toBe(true);
    expect(onSettled).toHaveBeenCalledOnce();
  });

  it('ends the turn itself on the result, since /compact fires no Stop', () => {
    const { compactor, working, endTurn, onSettled } = harness();
    compactor.settle('s', 'result');
    expect(endTurn).toHaveBeenCalledOnce();
    expect(working.has('s')).toBe(false);
    expect(onSettled).toHaveBeenCalledOnce();
    expect(endTurn.mock.invocationCallOrder[0]).toBeLessThan(onSettled.mock.invocationCallOrder[0]!);
  });
});
