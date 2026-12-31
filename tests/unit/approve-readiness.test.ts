import { describe, it, expect } from 'vitest';
import { approveBlocker, openResolutions, reviewedSha } from '../../src/work/approve-readiness.js';
import type { Dispatch, OrchestratedStep } from '../../src/work/work-types.js';

const HEAD = 'def4567' + '0'.repeat(33);

function step(artifacts: Record<string, string> = {}, dispatches: Partial<Dispatch>[] = []): OrchestratedStep {
  return {
    id: 's1', type: 'orchestrated', title: 'review', description: '', controller: 'code.orchestrate-review', goal: 'g',
    workspace: { kind: 'readonly', repoCwd: '/tmp/repo', ref: 'refs/pull/42/head' },
    dispatches: dispatches.map((d, i) => ({ id: `d${i}`, action: 'code.review-diff', brief: 'b', status: 'done', attempts: 1, ...d })),
    inbox: [], roundsSpent: 1, consecutiveSelfRounds: 0, state: 'running', createdAt: 0, updatedAt: 0, artifacts,
  } as OrchestratedStep;
}

describe('reviewedSha', () => {
  it('prefers the verify round, then the posted review, then the last finished review-diff', () => {
    const diff = [{ inputs: { diffRange: `origin/main...${'c'.repeat(40)}` } }];
    expect(reviewedSha(step({ resolutions: 'verified against def4567\n- a — addressed — x', postedReview: 'review: 9 (commit abcdef1)' }, diff))).toBe('def4567');
    expect(reviewedSha(step({ postedReview: 'review: 9 (commit abcdef1)' }, diff))).toBe('abcdef1');
    expect(reviewedSha(step({}, diff))).toBe('c'.repeat(40));
    expect(reviewedSha(step({}, [{ ...diff[0], status: 'failed' }]))).toBeUndefined();
  });
});

describe('approveBlocker', () => {
  const open = { state: 'OPEN', headRefOid: HEAD };

  it('clears an open PR still at the reviewed head with nothing unresolved', () => {
    expect(approveBlocker(open, step({ resolutions: 'verified against def4567\n- src/a.ts:1 — addressed — fixed' }))).toBeUndefined();
  });

  it('refuses once the head moved past the review', () => {
    expect(approveBlocker({ ...open, headRefOid: 'f'.repeat(40) }, step({ resolutions: 'verified against def4567' }))).toContain('head moved');
  });

  it('refuses an unresolved comment even when the verdict was waived', () => {
    const s = step({ resolutions: 'verified against def4567\n- src/a.ts:1 — not-addressed — still leaks\n- src/b.ts:2 — unclear — ?' });
    expect(openResolutions(s)).toBe(2);
    expect(approveBlocker(open, s)).toContain('2 posted comments are not resolved');
  });

  it('refuses a closed PR and one with no reviewed commit', () => {
    expect(approveBlocker({ ...open, state: 'MERGED' }, step({ resolutions: 'verified against def4567' }))).toContain('merged');
    expect(approveBlocker(open, step())).toContain('no reviewed commit');
  });
});
