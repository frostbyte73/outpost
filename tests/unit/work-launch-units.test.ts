import { describe, it, expect } from 'vitest';
import { heldLaunchUnits } from '../../src/work/launch-units.js';
import type { Dispatch, JobRecord, OrchestratedStep, Step } from '../../src/work/work-types.js';

const step = (id: string, extra: Partial<Step> = {}): Step => ({
  id, title: id, description: '', type: 'action', action: 'read.investigate', goal: '',
  workspace: { kind: 'none' }, state: 'running', createdAt: 0, updatedAt: 0, ...extra,
} as Step);

const job = (id: string, state: JobRecord['state'], steps: Step[], extra: Partial<JobRecord> = {}): JobRecord =>
  ({ id, state, steps, createdAt: 0, updatedAt: 0, ...extra } as unknown as JobRecord);

const controller = (id: string, extra: Partial<OrchestratedStep> = {}): Step => ({
  id, title: id, description: '', type: 'orchestrated', controller: 'code.orchestrate-pr', goal: '',
  workspace: { kind: 'none' }, state: 'running', sessionId: `s-${id}`, dispatches: [], inbox: [],
  roundsSpent: 0, consecutiveSelfRounds: 0, createdAt: 0, updatedAt: 0, ...extra,
} as Step);

const dispatch = (status: Dispatch['status']): Dispatch =>
  ({ id: status, action: 'code.review-diff', brief: '', status, attempts: 1 } as Dispatch);

describe('heldLaunchUnits', () => {
  it('holds a controller only while it carries straight on with its own work', () => {
    const j = job('j', 'executing', [
      controller('self-round', { pendingRound: { id: 'r', action: 'code.implement', continues: true } }),
      controller('fanout', { state: 'waiting', waitingOn: { reason: 'reviewing', untilAllDispatchesDone: true }, dispatches: [dispatch('running')] }),
      controller('child-queued', { state: 'waiting', waitingOn: { reason: 'x', untilAllDispatchesDone: true }, dispatches: [dispatch('queued')] }),
      controller('ci', { state: 'waiting', waitingOn: { reason: 'CI', events: ['ci', 'review-state'] } }),
      controller('gate', { state: 'gate_pending_approval' }),
      controller('child-draft', { state: 'waiting', waitingOn: { reason: 'x', untilAllDispatchesDone: true }, dispatches: [dispatch('awaiting_approval')] }),
      controller('user-answered', { pendingRound: { id: 'r', action: 'code.orchestrate-pr' } }),
    ]);
    expect(heldLaunchUnits([j])).toEqual(['j#self-round', 'j#fanout', 'j#child-queued']);
  });

  it('a continuing round stops holding once it fires — its turn holds the slot from there', () => {
    const fired = controller('c', { pendingRound: { id: 'r', action: 'code.implement', continues: true, delivery: { id: 'd', state: 'admitted' } } });
    expect(heldLaunchUnits([job('j', 'executing', [fired])])).toEqual([]);
  });

  it('never holds for an action step between turns — it is waiting on the user', () => {
    const j = job('j', 'executing', [
      step('draft', { sessionId: 's1', state: 'gate_pending_approval' }),
      step('conversation', { sessionId: 's2', state: 'waiting' }),
      step('idle', { sessionId: 's3' }),
    ]);
    expect(heldLaunchUnits([j])).toEqual([]);
  });

  it('holds nothing for a settled step or a finished job', () => {
    expect(heldLaunchUnits([job('j', 'executing', [controller('done', { state: 'resolved', dispatches: [dispatch('running')] })])])).toEqual([]);
    expect(heldLaunchUnits([job('j', 'abandoned', [controller('c', { dispatches: [dispatch('running')] })])])).toEqual([]);
  });
});
