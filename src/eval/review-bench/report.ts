import type { BenchCase, BenchRun, CaseAttempt } from './types.js';

export interface Ratio { caught: number; total: number }

export interface Summary {
  okCases: number;
  errorAttempts: number;
  recall: Ratio;
  recallBlocking: Ratio;
  byRepo: Record<string, Ratio>;
  blockingPerDiff: number;
  findingsPerDiff: number;
  recallSpread?: [number, number];
  costUsd: number;
  wallMs: number;
}

const caught = (a: CaseAttempt) => a.verdict?.caught === true;
const caughtBlocking = (a: CaseAttempt) =>
  caught(a) && a.verdict!.matchedIssueIndex !== null && a.issues[a.verdict!.matchedIssueIndex]?.severity === 'error';

function okByCase(run: BenchRun): Map<string, CaseAttempt[]> {
  const by = new Map<string, CaseAttempt[]>();
  for (const a of run.attempts) if (a.status === 'ok') by.set(a.caseId, [...(by.get(a.caseId) ?? []), a]);
  return by;
}

const rate = (attempts: CaseAttempt[], pred: (a: CaseAttempt) => boolean) => attempts.filter(pred).length / attempts.length;
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

export function summarize(run: BenchRun, cases: BenchCase[]): Summary {
  const repoOf = new Map(cases.map((c) => [c.id, c.repo]));
  const by = okByCase(run);
  const recall: Ratio = { caught: 0, total: 0 };
  const recallBlocking: Ratio = { caught: 0, total: 0 };
  const byRepo: Record<string, Ratio> = {};
  for (const [id, attempts] of by) {
    const r = rate(attempts, caught);
    recall.caught += r;
    recall.total += 1;
    recallBlocking.caught += rate(attempts, caughtBlocking);
    recallBlocking.total += 1;
    const repo = byRepo[repoOf.get(id) ?? '?'] ??= { caught: 0, total: 0 };
    repo.caught += r;
    repo.total += 1;
  }
  const ok = run.attempts.filter((a) => a.status === 'ok');
  const indices = [...new Set(ok.map((a) => a.attempt))];
  const perRepeat = indices.map((i) => rate(ok.filter((a) => a.attempt === i), caught));
  return {
    okCases: by.size,
    errorAttempts: run.attempts.length - ok.length,
    recall,
    recallBlocking,
    byRepo,
    blockingPerDiff: mean(ok.map((a) => a.issues.filter((i) => i.severity === 'error').length)),
    findingsPerDiff: mean(ok.map((a) => a.issues.length)),
    ...(indices.length > 1 ? { recallSpread: [Math.min(...perRepeat), Math.max(...perRepeat)] as [number, number] } : {}),
    costUsd: run.attempts.reduce((s, a) => s + a.costUsd, 0),
    wallMs: (run.endedAt ?? Date.now()) - run.startedAt,
  };
}

export function compare(a: BenchRun, b: BenchRun): { flippedToCaught: string[]; flippedToMissed: string[] } {
  const byA = okByCase(a);
  const byB = okByCase(b);
  const flippedToCaught: string[] = [];
  const flippedToMissed: string[] = [];
  for (const [id, attemptsA] of byA) {
    const attemptsB = byB.get(id);
    if (!attemptsB) continue;
    const inA = rate(attemptsA, caught) > 0.5;
    const inB = rate(attemptsB, caught) > 0.5;
    if (!inA && inB) flippedToCaught.push(id);
    if (inA && !inB) flippedToMissed.push(id);
  }
  return { flippedToCaught, flippedToMissed };
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const pct = (r: Ratio) => `${fmt(r.caught)}/${r.total}  ${r.total ? Math.round((100 * r.caught) / r.total) : 0}%`;

export function formatSummary(run: BenchRun, s: Summary): string {
  const repos = Object.entries(s.byRepo).sort((x, y) => y[1].total - x[1].total)
    .map(([repo, r]) => `${repo} ${fmt(r.caught)}/${r.total}`).join('  ');
  const spread = s.recallSpread ? `   spread ${Math.round(s.recallSpread[0] * 100)}–${Math.round(s.recallSpread[1] * 100)}%` : '';
  return [
    `label: ${run.label}   skill: ${run.skillSha.slice(0, 8)}   model: ${run.model}   cases: ${s.okCases} ok / ${s.errorAttempts} error attempts`,
    `recall          ${pct(s.recall)}   ${repos}${spread}`,
    `recall@blocking ${pct(s.recallBlocking)}   (caught by an error-severity finding — would have blocked the PR)`,
    `blocking/diff   ${s.blockingPerDiff.toFixed(1)}          (all findings/diff ${s.findingsPerDiff.toFixed(1)})`,
    `cost $${s.costUsd.toFixed(2)}   wall ${Math.round(s.wallMs / 60000)}m`,
  ].join('\n');
}
