import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostRestarter, type HostRestarterDeps } from '../../src/update/host-restart.js';

const POLL = 30_000;

function make(over: Partial<HostRestarterDeps> = {}) {
  let paused = false;
  let planned: { version: string; at: number } | undefined;
  let busy = 0;
  let hostBusy = 0;
  const deps: HostRestarterDeps = {
    expected: '5',
    supervised: true,
    busyCount: () => busy,
    hostBusy: () => hostBusy,
    getPaused: () => paused,
    setPaused: vi.fn((on: boolean) => { paused = on; }),
    getPlanned: () => planned,
    setPlanned: vi.fn((v) => { planned = v; }),
    kickstart: vi.fn(async () => {}),
    onChange: vi.fn(),
    log: () => {},
    now: () => 1000,
    pollMs: POLL,
    ...over,
  };
  const r = new HostRestarter(deps);
  return {
    r, deps,
    setBusy: (n: number) => { busy = n; },
    setHostBusy: (n: number) => { hostBusy = n; },
    paused: () => paused,
    planned: () => planned,
    setPlanned: (v: typeof planned) => { planned = v; },
    setPausedRaw: (v: boolean) => { paused = v; },
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('HostRestarter', () => {
  it('current host without a marker is a no-op', () => {
    const { r, deps } = make();
    expect(r.onHello('5')).toEqual({ kind: 'current' });
    expect(deps.setPaused).not.toHaveBeenCalled();
    expect(r.pending()).toBeNull();
  });

  it('stale host pauses and kickstarts once idle', async () => {
    const { r, deps, setBusy, paused } = make();
    setBusy(1);
    expect(r.onHello('4')).toEqual({ kind: 'stale' });
    expect(paused()).toBe(true);
    expect(r.pending()).toEqual({ waitingOn: 1 });
    await vi.advanceTimersByTimeAsync(POLL);
    expect(deps.kickstart).not.toHaveBeenCalled();
    setBusy(0);
    await vi.advanceTimersByTimeAsync(POLL);
    expect(deps.kickstart).toHaveBeenCalledTimes(1);
    expect(deps.setPlanned).toHaveBeenCalledWith({ version: '5', at: 1000 });
    await vi.advanceTimersByTimeAsync(POLL * 3);
    expect(deps.kickstart).toHaveBeenCalledTimes(1);
  });

  it('counts the host\'s busy sessions as well as the daemon\'s', async () => {
    const { r, deps, setHostBusy } = make();
    setHostBusy(2);
    r.onHello('4');
    expect(r.pending()).toEqual({ waitingOn: 2 });
    await vi.advanceTimersByTimeAsync(POLL);
    expect(deps.kickstart).not.toHaveBeenCalled();
  });

  it('the next hello after a planned restart reports restarted', () => {
    const { r, deps, setPlanned, setPausedRaw, paused, planned } = make();
    setPausedRaw(true);
    setPlanned({ version: '5', at: 900 });
    expect(r.onHello('5')).toEqual({ kind: 'restarted', since: 900 });
    r.finishRestart();
    expect(paused()).toBe(false);
    expect(planned()).toBeUndefined();
    expect(deps.onChange).toHaveBeenCalled();
    expect(r.pending()).toBeNull();
  });

  it('kickstart failure clears the pause and reports', async () => {
    const { r, paused, planned } = make({ kickstart: vi.fn(async () => { throw new Error('boom'); }) });
    r.onHello('4');
    await vi.advanceTimersByTimeAsync(POLL);
    expect(r.lastError).toMatch(/host restart failed: boom/);
    expect(paused()).toBe(false);
    expect(planned()).toBeUndefined();
  });

  it('a failed kickstart after a mismatch gives up until the host is current', async () => {
    const { r, deps, paused } = make({ kickstart: vi.fn(async () => { throw new Error('service not found'); }) });
    r.onProtocolMismatch();
    await vi.advanceTimersByTimeAsync(POLL);
    r.onProtocolMismatch();
    await vi.advanceTimersByTimeAsync(POLL * 3);
    expect(deps.kickstart).toHaveBeenCalledTimes(1);
    expect(paused()).toBe(false);
    expect(r.lastError).toMatch(/service not found/);
    expect(r.onHello('5')).toEqual({ kind: 'current' });
    expect(r.lastError).toBeNull();
  });

  it('protocol mismatch arms the restart but never claims it was idle', async () => {
    const { r, deps, paused, planned } = make();
    r.onProtocolMismatch();
    r.onProtocolMismatch();
    expect(paused()).toBe(true);
    await vi.advanceTimersByTimeAsync(POLL);
    expect(deps.kickstart).toHaveBeenCalledTimes(1);
    expect(planned()).toBeUndefined();
    expect(r.onHello('5')).toEqual({ kind: 'current' });
    expect(paused()).toBe(false);
  });

  it('unsupervised never pauses or kickstarts', async () => {
    const { r, deps } = make({ supervised: false });
    expect(r.onHello('4')).toEqual({ kind: 'stale' });
    r.markBump();
    r.onProtocolMismatch();
    await vi.advanceTimersByTimeAsync(POLL * 2);
    expect(deps.setPaused).not.toHaveBeenCalled();
    expect(deps.kickstart).not.toHaveBeenCalled();
  });

  it('markBump only pauses', async () => {
    const { r, deps, paused } = make();
    r.markBump();
    expect(paused()).toBe(true);
    expect(r.pending()).toEqual({ waitingOn: 0 });
    await vi.advanceTimersByTimeAsync(POLL * 2);
    expect(deps.kickstart).not.toHaveBeenCalled();
  });

  it('a leftover pause with a current host clears', () => {
    const { r, setPausedRaw, paused } = make();
    setPausedRaw(true);
    expect(r.onHello('5')).toEqual({ kind: 'current' });
    expect(paused()).toBe(false);
  });

  it('stop cancels a pending restart', async () => {
    const { r, deps } = make();
    r.onHello('4');
    r.stop();
    await vi.advanceTimersByTimeAsync(POLL * 2);
    expect(deps.kickstart).not.toHaveBeenCalled();
  });
});
