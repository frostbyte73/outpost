import { describe, expect, it } from 'vitest';
import { compare, summarize } from '../../src/eval/review-bench/report.js';
import type { BenchCase, BenchRun, CaseAttempt, ReviewIssue } from '../../src/eval/review-bench/types.js';

const bc = (id: string, repo: string) => ({ id, repo }) as BenchCase;
const err: ReviewIssue = { severity: 'error', comment: 'e' };
const info: ReviewIssue = { severity: 'info', comment: 'i' };

function ok(caseId: string, issues: ReviewIssue[], matched: number | null, attempt = 1): CaseAttempt {
  return {
    caseId, attempt, status: 'ok', issues, costUsd: 1, durationMs: 1,
    verdict: { caught: matched !== null, matchedIssueIndex: matched, reason: '' },
  };
}
const failed = (caseId: string, attempt = 1): CaseAttempt => ({ caseId, attempt, status: 'error', error: 'x', issues: [], costUsd: 1, durationMs: 1 });
const run = (attempts: CaseAttempt[]): BenchRun => ({ id: 'r', label: 'l', skillSha: 's', model: 'm', startedAt: 0, endedAt: 10, attempts });

describe('summarize', () => {
  const cases = [bc('a', 'egress'), bc('b', 'egress'), bc('c', 'livekit'), bc('d', 'livekit')];

  it('scores recall, recall at blocking, per repo and noise over ok attempts', () => {
    const s = summarize(run([ok('a', [err, info], 0), ok('b', [info, err], 0), ok('c', [err], null), failed('d')]), cases);
    expect(s.recall).toEqual({ caught: 2, total: 3 });
    expect(s.recallBlocking).toEqual({ caught: 1, total: 3 });
    expect(s.byRepo).toEqual({ egress: { caught: 2, total: 2 }, livekit: { caught: 0, total: 1 } });
    expect(s.errorAttempts).toBe(1);
    expect(s.okCases).toBe(3);
    expect(s.blockingPerDiff).toBe(1);
    expect(s.findingsPerDiff).toBeCloseTo(5 / 3);
    expect(s.costUsd).toBe(4);
    expect(s.recallSpread).toBeUndefined();
  });

  it('averages repeats into a per-case catch rate and reports the spread', () => {
    const s = summarize(run([ok('a', [err], 0, 1), ok('a', [err], null, 2), ok('b', [err], 0, 1), ok('b', [err], 0, 2)]), cases);
    expect(s.recall).toEqual({ caught: 1.5, total: 2 });
    expect(s.recallSpread).toEqual([0.5, 1]);
  });
});

describe('compare', () => {
  it('lists cases that flipped by majority', () => {
    const a = run([ok('a', [err], 0), ok('b', [err], null)]);
    const b = run([ok('a', [err], null), ok('b', [err], 0)]);
    expect(compare(a, b)).toEqual({ flippedToCaught: ['b'], flippedToMissed: ['a'] });
  });
});
