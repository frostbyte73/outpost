import type { NextMove, OrchestratedStep } from '../work/work-types.js';

export const REVIEW_DIFF = 'code.review-diff';
// A fix loop that hasn't cleared in this many blocking passes, and whose latest pass found no
// fewer errors than an earlier one, is not converging. Majula M7's steps ran 12, 18 and 23
// passes at error counts like 20, 7, 12, 5, 7, 7, 2, 3, 3, 1, 4: each fix round's regressions
// and each fresh finder's new angle kept the count off zero, and nothing ever ended the loop.
export const REVIEW_STALL_PASSES = 4;
// Past this many blocking passes the loop is stalled whatever the trend.
export const REVIEW_MAX_BLOCKING_PASSES = 6;

export interface ReviewPass { pass: number; errors: number }

export const PASS_RE = /^\s*pass\s+(\d+)\b/i;

function errorCount(output: string | undefined): number | undefined {
  if (!output) return undefined;
  try {
    let o: unknown = JSON.parse(output);
    if (typeof o === 'string') o = JSON.parse(o);
    const issues = (o as { issues?: unknown }).issues;
    if (!Array.isArray(issues)) return undefined;
    return issues.filter((i) => (i as { severity?: unknown })?.severity === 'error').length;
  } catch {
    return undefined;
  }
}

// Since the latest replan or gate answer: the planner or the user has already weighed the
// passes before it.
export function reviewPasses(step: OrchestratedStep): ReviewPass[] {
  const replans = (step.attempts ?? []).filter((a) => a.kind === 'replan').map((a) => a.at);
  const since = Math.max(0, step.gateResolvedAt ?? 0, ...replans);
  const byPass = new Map<number, number>();
  for (const d of step.dispatches) {
    if (d.action !== REVIEW_DIFF || d.status !== 'done' || (d.startedAt ?? 0) < since) continue;
    const m = PASS_RE.exec(d.brief);
    const errors = errorCount(d.output);
    if (m && errors !== undefined) byPass.set(Number(m[1]), errors);
  }
  return [...byPass].sort(([a], [b]) => a - b).map(([pass, errors]) => ({ pass, errors }));
}

// Why the fix loop has stalled, or undefined. Only while the controller's own latest verdict is
// blocking: a pass it judged clean (every error Declined with a reason) is not a stall.
export function reviewStall(step: OrchestratedStep): string | undefined {
  if (step.controller !== 'code.orchestrate-pr') return undefined;
  if (!/^\s*pass\s+\d+\s*[—–-]+\s*blocking\b/i.test(step.artifacts?.review ?? '')) return undefined;
  const blocking = reviewPasses(step).filter((p) => p.errors > 0);
  const latest = blocking.at(-1);
  if (!latest || blocking.length < REVIEW_STALL_PASSES) return undefined;
  const best = Math.min(...blocking.slice(0, -1).map((p) => p.errors));
  if (blocking.length < REVIEW_MAX_BLOCKING_PASSES && latest.errors < best) return undefined;
  return `${blocking.length} review passes have come back blocking (errors per pass: `
    + `${blocking.map((p) => p.errors).join(', ')}), so another fix round and re-review will not converge.`;
}

// Whether this move starts a new review pass on a branch the step owns — the one move the
// measured-diff size check reads, so the only one that pays for measuring.
export function startsReviewPass(step: OrchestratedStep, move: NextMove): boolean {
  return step.controller === 'code.orchestrate-pr' && step.workspace?.kind === 'writable'
    && move.kind === 'dispatch' && move.dispatches.some((d) => d.action === REVIEW_DIFF && !d.retryOf);
}
