import { describe, expect, it } from 'vitest';
import {
  dedupCandidates, mapSeverity, matchSeen, nextPipelineStep, sameDefect,
  type Candidate, type Verdict, type VerifyItem,
} from '../../src/steps/review-pipeline.js';
import type { Dispatch, OrchestratedStep, SeenCandidate } from '../../src/work/work-types.js';

const ROOT = '/wt';

const cand = (file: string, line: number, title: string, evidence: string[] = []): Candidate =>
  ({ file, line, title, scenario: 's', evidence, introducedByDiff: true });

describe('sameDefect / dedupCandidates / matchSeen', () => {
  const title = 'settle pushes dispatch done for stage child';
  it('matches a line shift past 5 only on a strong title match', () => {
    expect(sameDefect(cand('a.ts', 10, title), cand('a.ts', 40, title), ROOT)).toBe(true);
    expect(sameDefect(
      cand('a.ts', 10, 'settle pushes dispatch done twice'),
      cand('a.ts', 40, 'settle pushes stale dispatch done'), ROOT)).toBe(false);
    expect(sameDefect(
      cand('a.ts', 10, 'settle pushes dispatch done twice'),
      cand('a.ts', 13, 'settle pushes stale dispatch done'), ROOT)).toBe(true);
  });

  it('keeps different defects on the same line apart', () => {
    expect(sameDefect(cand('a.ts', 10, 'lock never released on error'), cand('a.ts', 10, 'wrong pass number parsed'), ROOT)).toBe(false);
  });

  it('normalizes ./, relative and worktree-rooted paths', () => {
    expect(sameDefect(cand('./src/a.ts', 1, title), cand('src/a.ts', 1, title), ROOT)).toBe(true);
    expect(sameDefect(cand('/wt/src/a.ts', 1, title), cand('src/a.ts', 1, title), ROOT)).toBe(true);
    expect(sameDefect(cand('src/a.ts', 1, title), cand('src/b.ts', 1, title), ROOT)).toBe(false);
  });

  it('keeps the first angle and unions evidence', () => {
    const out = dedupCandidates([[cand('a.ts', 10, title, ['x:1'])], [cand('a.ts', 11, title, ['y:2', 'x:1'])]], ROOT);
    expect(out).toHaveLength(1);
    expect(out[0]!.line).toBe(10);
    expect(out[0]!.evidence).toEqual(['x:1', 'y:2']);
  });

  it('matches against a seen candidate whatever its verdict', () => {
    const seen: SeenCandidate[] = [{ pass: 1, file: 'a.ts', line: 10, title, verdict: 'refuted', reason: 'r' }];
    expect(matchSeen(cand('a.ts', 30, title), seen, ROOT)).toBe(0);
    expect(matchSeen(cand('b.ts', 10, title), seen, ROOT)).toBe(-1);
  });
});

describe('mapSeverity', () => {
  const item: VerifyItem = cand('a.ts', 1, 't');
  const v = (over: Partial<Verdict>): Verdict =>
    ({ index: 0, verdict: 'confirmed', introducedByDiff: true, impact: 'breaks', reason: 'r', evidence: [], ...over });
  const cases: Array<[string, VerifyItem, Verdict | undefined, number, string | undefined, string, boolean]> = [
    ['uncertain', item, v({ verdict: 'uncertain' }), 2, 'warn', 'Unverified:', false],
    ['refuted', item, v({ verdict: 'refuted' }), 1, undefined, '', false],
    ['pre-existing', item, v({ introducedByDiff: false }), 1, 'info', 'Pre-existing:', false],
    ['pass 1 breaks', item, v({}), 1, 'error', '', false],
    ['pass 1 minor', item, v({ impact: 'minor' }), 1, 'warn', '', false],
    ['pass 2 breaks, not from the fix', item, v({ kind: 'wrong-behavior' }), 2, 'warn', '', true],
    ['pass 2 breaks, from the fix', item, v({ kind: 'wrong-behavior', introducedByFix: true }), 2, 'error', '', false],
    ['pass 2 leak anywhere', item, v({ kind: 'leak' }), 2, 'error', '', false],
    ['pass 2 minor', item, v({ impact: 'minor', kind: 'cosmetic' }), 2, 'warn', '', false],
    ['recheck still present', { ...item, recheck: true }, v({ introducedByDiff: false }), 2, 'error', 'Previously confirmed, still present:', false],
    ['recheck fixed', { ...item, recheck: true }, v({ verdict: 'refuted' }), 2, undefined, '', false],
    ['recheck without a firm verdict', { ...item, recheck: true }, undefined, 2, 'error', 'Unverified, previously confirmed:', false],
  ];
  it.each(cases)('%s', (_, it_, verdict, pass, severity, prefix, movedDown) => {
    expect(mapSeverity(it_, verdict, pass)).toEqual({ severity, prefix, movedDown });
  });
});

describe('nextPipelineStep', () => {
  const parent = (pass = 1): Dispatch => ({
    id: `p${pass}`, action: 'code.review-diff', brief: `pass ${pass} — review`, status: 'running', attempts: 1,
    pipeline: { pass, worktreePath: ROOT, base: 'HEAD' },
  });
  let n = 0;
  const child = (p: Dispatch, stage: Dispatch['stage'], status: Dispatch['status'], output?: unknown, extra: Record<string, unknown> = {}, attempts = 1): Dispatch => ({
    id: `c${n++}`, action: 'code.review-stage', brief: 'b', status, attempts, parentDispatchId: p.id, stage,
    inputs: { stage, ...extra }, ...(output !== undefined ? { output: JSON.stringify(output) } : {}),
  });
  const stepOf = (dispatches: Dispatch[], reviewSeen?: SeenCandidate[]) => ({
    id: 's', type: 'orchestrated', dispatches, reviewSeen, state: 'waiting',
  }) as unknown as OrchestratedStep;
  const map = (files = ['a.ts']) => ({ empty: false, files, map: 'm' });
  const finder = (p: Dispatch, angle: string, status: Dispatch['status'] = 'done', out: unknown = [], attempts = 1) =>
    child(p, 'finder', status, status === 'done' ? out : undefined, { angle }, attempts);
  const hygiene = (p: Dispatch) => child(p, 'hygiene', 'done', { issues: [] });

  it('spawns nothing new for a stage whose children already exist', () => {
    const p = parent();
    expect(nextPipelineStep(stepOf([p]), p)).toMatchObject({ kind: 'spawn', children: [{ stage: 'map' }] });
    expect(nextPipelineStep(stepOf([p, child(p, 'map', 'queued')]), p)).toEqual({ kind: 'wait' });
  });

  it('fails on an empty diff', () => {
    const p = parent();
    expect(nextPipelineStep(stepOf([p, child(p, 'map', 'done', { empty: true, files: [], map: '' })]), p).kind).toBe('fail');
  });

  it('retries a failed finder once, then counts it spent', () => {
    const p = parent();
    const failed = finder(p, 'state', 'failed');
    const base = [p, child(p, 'map', 'done', map()), failed, finder(p, 'callers'), finder(p, 'spec'), hygiene(p)];
    expect(nextPipelineStep(stepOf(base), p)).toMatchObject({
      kind: 'spawn', children: [{ stage: 'finder', attempts: 2, retryOf: failed.id }],
    });
    const spent = nextPipelineStep(stepOf([...base, finder(p, 'state', 'failed', [], 2)]), p);
    expect(spent.kind).toBe('finish');
    expect(JSON.parse((spent as { output: string }).output).summary).toContain('missing angle: State, lifecycle & concurrency');
  });

  it('fails pass 1 when fewer than 2 of 3 finders come back', () => {
    const p = parent();
    const r = nextPipelineStep(stepOf([p, child(p, 'map', 'done', map()),
      finder(p, 'state', 'failed', [], 2), finder(p, 'callers', 'failed', [], 2), finder(p, 'spec'), hygiene(p)]), p);
    expect(r).toMatchObject({ kind: 'fail' });
    expect((r as { reason: string }).reason).toContain('Callers & contracts');
  });

  it('scopes pass 2 to two finders unless the fix round reached a new file', () => {
    const p1 = { ...parent(1), status: 'done' as const };
    const prior = [p1, child(p1, 'map', 'done', map(['a.ts']))];
    const angles = (files: string[]) => {
      const p2 = parent(2);
      const r = nextPipelineStep(stepOf([...prior, p2, child(p2, 'map', 'done', map(files))]), p2);
      return (r as { children: Array<{ inputs: { angle?: string } }> }).children.map((c) => c.inputs.angle).filter(Boolean);
    };
    expect(angles(['a.ts'])).toEqual(['state', 'callers']);
    expect(angles(['a.ts', 'b.ts'])).toEqual(['state', 'callers', 'spec']);
  });

  it('holds the in-flight cap at 4', () => {
    const p = parent();
    const many = Array.from({ length: 60 }, (_, i) => cand('a.ts', i * 100, `distinct defect number${i} word${i}`));
    const r = nextPipelineStep(stepOf([p, child(p, 'map', 'done', map()),
      finder(p, 'state', 'done', many), finder(p, 'callers'), finder(p, 'spec'), hygiene(p)]), p);
    expect((r as { children: unknown[] }).children).toHaveLength(4);
  });

  it('re-checks a seen confirmed error on a later pass instead of re-raising it', () => {
    const title = 'stage child wakes the controller';
    const seen: SeenCandidate[] = [{ pass: 1, file: 'a.ts', line: 5, title, verdict: 'confirmed', severity: 'error', reason: 'r' }];
    const p = parent(2);
    const r = nextPipelineStep(stepOf([p, child(p, 'map', 'done', map()),
      finder(p, 'state', 'done', [cand('a.ts', 5, title)]), finder(p, 'callers'), finder(p, 'spec'), hygiene(p)], seen), p);
    const candidates = (r as unknown as { children: Array<{ inputs: { candidates: VerifyItem[] } }> }).children[0]!.inputs.candidates;
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.recheck).toBe(true);
  });

  const verified = (p: Dispatch, items: VerifyItem[], verdicts: unknown[], seen: SeenCandidate[]) => {
    const withSnapshot = { ...p, pipeline: { ...p.pipeline!, verify: { items, alreadyJudged: 0 } } };
    const r = nextPipelineStep(stepOf([withSnapshot, child(p, 'map', 'done', map()), finder(p, 'state'), finder(p, 'callers'),
      finder(p, 'spec'), hygiene(p), child(p, 'verifier', 'done', verdicts, { batch: 0 })], seen), withSnapshot);
    return r as { kind: string; seen: SeenCandidate[]; output: string };
  };

  it('keeps a confirmed error blocking when its recheck comes back without a firm verdict', () => {
    const title = 'stage child wakes the controller';
    const seen: SeenCandidate[] = [{ pass: 1, file: 'a.ts', line: 5, title, verdict: 'confirmed', severity: 'error', reason: 'r' }];
    const r = verified(parent(2), [{ ...cand('a.ts', 5, title), recheck: true }], [{ index: 0, verdict: 'uncertain' }], seen);
    expect(r.kind).toBe('finish');
    expect(r.seen[0]).toEqual(seen[0]);
  });

  it('joins verdicts onto the items fixed at verification, not a reviewSeen another pipeline rewrote', () => {
    const item = cand('a.ts', 5, 'lock never released on error');
    const rewritten: SeenCandidate[] = [{ pass: 1, file: 'a.ts', line: 5, title: item.title, verdict: 'refuted', reason: 'r' }];
    const r = verified(parent(1), [item], [{ index: 0, verdict: 'confirmed', introducedByDiff: true, impact: 'breaks' }], rewritten);
    expect(JSON.parse(r.output).issues).toMatchObject([{ severity: 'error', file: 'a.ts', line: 5 }]);
  });
});
