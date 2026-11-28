import { describe, expect, it } from 'vitest';
import { visualLoop } from '../../src/steps/visual-loop.js';
import type { Dispatch, OrchestratedStep, UiSnapshot } from '../../src/work/work-types.js';

const snap = (id: string, tree = `tree-${id}`): UiSnapshot => ({ id, commit: `c-${id}`, tree, takenAt: 0, shots: [] });

const review = (snapshotId: string, total: number, extra: { verdict?: string; hardFails?: number; output?: string } = {}): Dispatch => ({
  id: `d-${snapshotId}`, action: 'code.review-visual', brief: snapshotId, status: 'done', attempts: 1, snapshotId,
  output: extra.output ?? JSON.stringify({
    total, verdict: extra.verdict ?? 'dont-ship', hardFails: Array.from({ length: extra.hardFails ?? 0 }, () => ({})),
  }),
});

// One snapshot and one review per entry, in order; `[total, opts]`.
function loopOf(passes: Array<[number, Parameters<typeof review>[2]?]>, over: Partial<OrchestratedStep> = {}) {
  const uiSnapshots = passes.map((_, i) => snap(`s${i + 1}`));
  const dispatches = passes.map(([total, extra], i) => review(`s${i + 1}`, total, extra));
  return visualLoop({
    id: 'step', type: 'orchestrated', controller: 'code.orchestrate-pr', workspace: { kind: 'none' }, goal: 'g',
    inbox: [], roundsSpent: 0, consecutiveSelfRounds: 0, state: 'running',
    inputs: { lenses: ['visual'] }, uiSnapshots, dispatches, ...over,
  } as unknown as OrchestratedStep);
}

describe('visualLoop', () => {
  it('ends after two passes that do not beat the best, a tie counting as not beating it', () => {
    const l = loopOf([[15], [15], [14]]);
    expect(l.status).toBe('exhausted');
    expect(l.best?.pass).toBe(1);
  });

  it('counts the streak only after the best pass', () => {
    expect(loopOf([[12], [15], [14]]).status).toBe('running');
    expect(loopOf([[15], [12], [11]]).status).toBe('exhausted');
  });

  it('never lets a hard-fail pass outrank a clean one', () => {
    expect(loopOf([[22, { hardFails: 1 }], [16]]).best?.pass).toBe(2);
  });

  it('keeps the shipping pass even when an earlier pass scored higher', () => {
    const l = loopOf([[20], [18, { verdict: 'ship' }]]);
    expect(l.status).toBe('shipped');
    expect(l.best?.pass).toBe(2);
    expect(l.kept).toBe(true);
  });

  it('is kept only once the latest snapshot is back on the best tree', () => {
    expect(loopOf([[15], [12], [11]]).kept).toBe(false);
    const restored = loopOf([[15], [12], [11]], {
      uiSnapshots: [snap('s1'), snap('s2'), snap('s3'), snap('s4', 'tree-s1')],
    });
    expect(restored.kept).toBe(true);
    expect(restored.passes).toHaveLength(3);
    expect(restored.unreviewedSnapshot).toBe(true);
  });

  it('does not score a review whose output does not parse, and leaves its snapshot open to a retry', () => {
    const l = loopOf([[15], [0, { output: 'not json' }]]);
    expect(l.passes).toHaveLength(1);
    expect(l.unreviewedSnapshot).toBe(true);
  });
});
