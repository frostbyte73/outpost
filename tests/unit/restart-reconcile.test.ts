import { describe, it, expect } from 'vitest';
import { DAEMON_RESTART_IDLE, HOST_RESTART_DISPATCH, HOST_RESTART_STEP, jobsLostSince, reconcileSessions, stallIdleSessions, type RestartHost } from '../../src/work/restart-reconcile.js';
import type { Dispatch, JobRecord, Step } from '../../src/work/work-types.js';

// Under the session host a restart is decided per session against the host's live list
// (I-server-host Handshake step 4); each row is a branch a reader could break believing
// the others cover it.

type Call = [string, ...unknown[]];

function host(steps: Step[], opts: { conversational?: string[]; interactive?: string[]; switched?: string[] } = {}) {
  const calls: Call[] = [];
  const job = { id: 'j', steps } as JobRecord;
  const h: RestartHost = {
    jobs: () => [job],
    mutateStep: (_j, stepId, fn) => {
      const s = steps.find((x) => x.id === stepId)!;
      calls.push(['mutate', stepId, fn(s)]);
    },
    appendEvent: (_j, evt) => { calls.push(['event', evt.kind, evt.stepId]); },
    applyPrFacts: () => {},
    failDispatch: (_j, stepId, id, failure) => { calls.push(['failDispatch', stepId, id, failure]); },
    closeSession: (sid) => { calls.push(['close', sid]); },
    onRuntimeSwitched: (sid) => { calls.push(['switched', sid]); },
    failStep: (_j, stepId, reason) => { calls.push(['failStep', stepId, reason]); },
    stall: (sid, reason) => { calls.push(['stall', sid, reason]); },
    dropReview: (jobId) => { calls.push(['dropReview', jobId]); },
    isConversational: (_j, stepId) => !!opts.conversational?.includes(stepId),
    isInteractive: (sid) => !!opts.interactive?.includes(sid),
    runtimeVersion: (sid) => opts.switched?.includes(sid) ? 'other-segment' : sid,
    stepLabel: (_j, stepId) => stepId,
    bindSession: () => {},
    stampActionSession: () => {},
    actionNameForStep: () => 'a',
    now: () => 1,
  };
  return { h, calls };
}

function action(id: string, sessionId: string, state = 'running'): Step {
  return { id, type: 'action', action: 'read.investigate', title: id, description: '', sessionId, state } as unknown as Step;
}

function controller(id: string, sessionId: string, over: Record<string, unknown> = {}): Step {
  return {
    id, type: 'orchestrated', title: id, description: '', controller: 'code.orchestrate-pr', sessionId,
    state: 'running', dispatches: [], inbox: [], ...over,
  } as unknown as Step;
}

function running(id: string, sessionId: string): Dispatch {
  return { id, action: 'code.review-diff', brief: 'b', status: 'running', attempts: 1, sessionId };
}

describe('reconcileSessions under the session host', () => {
  it('keeps a running step whose session the host still has', () => {
    const { h, calls } = host([action('s1', 'live')]);
    reconcileSessions(h, new Set(['live']));
    expect(calls).toEqual([]);
  });

  it('fails a running step whose session is gone, as resumable, without re-running it', () => {
    const { h, calls } = host([action('s1', 'gone')]);
    reconcileSessions(h, new Set());
    expect(calls).toEqual([['failStep', 's1', HOST_RESTART_STEP]]);
  });

  it('leaves a step parked on a decision alone', () => {
    const { h, calls } = host([controller('s1', 'gone', { state: 'waiting' })]);
    reconcileSessions(h, new Set());
    expect(calls).toEqual([]);
  });

  it('hands a running conversational step back to the user', () => {
    const { h, calls } = host([action('s1', 'gone')], { conversational: ['s1'] });
    reconcileSessions(h, new Set());
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('mutate');
    expect((calls[0]![2] as { state: string }).state).toBe('waiting');
  });

  it('leaves a driven step alone', () => {
    const { h, calls } = host([action('s1', 'gone')], { interactive: ['gone'] });
    reconcileSessions(h, new Set());
    expect(calls).toEqual([]);
  });

  it('leaves a queued, undelivered round to its launch', () => {
    const { h, calls } = host([controller('s1', 'gone', { pendingRound: { id: 'r' } })]);
    reconcileSessions(h, new Set());
    expect(calls).toEqual([]);
  });

  it('fails a delivered round rather than redelivering into a lost session', () => {
    const { h, calls } = host([controller('s1', 'gone', { pendingRound: { id: 'r', delivery: { id: 'd' } } })]);
    reconcileSessions(h, new Set());
    expect(calls).toEqual([['failStep', 's1', HOST_RESTART_STEP]]);
  });

  it('still resumes a switched runtime segment that was never spawned', () => {
    const { h, calls } = host([action('s1', 'gone')], { switched: ['gone'] });
    reconcileSessions(h, new Set());
    expect(calls).toEqual([['switched', 'gone']]);
  });

  it('fails only the lost dispatch under a live controller', () => {
    const { h, calls } = host([controller('s1', 'live', { state: 'waiting', dispatches: [running('d1', 'gone'), running('d2', 'live-d')] })]);
    reconcileSessions(h, new Set(['live', 'live-d']));
    expect(calls).toEqual([['failDispatch', 's1', 'd1', HOST_RESTART_DISPATCH]]);
  });

  it('fails a lost controller and closes its live dispatch, which would otherwise report into the next attempt', () => {
    const { h, calls } = host([controller('s1', 'gone', { dispatches: [running('d1', 'live-d')] })]);
    reconcileSessions(h, new Set(['live-d']));
    expect(calls).toEqual([
      ['failStep', 's1', HOST_RESTART_STEP],
      ['failDispatch', 's1', 'd1', HOST_RESTART_DISPATCH],
      ['close', 'live-d'],
    ]);
  });

  it('parks a running step whose live session sits between turns after a restart', () => {
    const { h, calls } = host([action('s1', 'live'), controller('s2', 'live-q', { pendingRound: { id: 'r' } })]);
    stallIdleSessions(h, new Set(['live', 'live-q']));
    expect(calls).toEqual([['stall', 'live', DAEMON_RESTART_IDLE]]);
  });
});

describe('jobsLostSince', () => {
  const failed = (id: string, reason: string, at: number, over: Record<string, unknown> = {}) =>
    ({ ...action(id, `sess-${id}`, 'failed'), failure: { reason, at, resumable: true }, ...over }) as unknown as Step;

  it("picks only this restart's failures, one per job", () => {
    const jobs = [
      { id: 'A', steps: [failed('a1', HOST_RESTART_STEP, 100), failed('a2', HOST_RESTART_STEP, 120)] },
      { id: 'F', steps: [failed('f0', HOST_RESTART_STEP, 60), failed('f1', HOST_RESTART_STEP, 100)] },
      { id: 'B', steps: [failed('b1', HOST_RESTART_STEP, 50)] },
      { id: 'C', steps: [failed('c1', 'boom', 100), failed('c2', HOST_RESTART_STEP, 100, { cancelled: true })] },
      { id: 'E', steps: [failed('e0', 'Session host restarted earlier', 10), failed('e1', HOST_RESTART_STEP, 100)] },
      { id: 'D', steps: [{ ...failed('d1', HOST_RESTART_STEP, 100), failure: { reason: HOST_RESTART_STEP, at: 100 } } as unknown as Step] },
    ] as JobRecord[];
    expect(jobsLostSince(jobs, 80)).toEqual([{ jobId: 'A', stepId: 'a1' }]);
  });
});
