import type { RunGh } from '../integrations/gh-cli.js';
import type { OrchestratedStep } from './work-types.js';

const SHA = '[0-9a-f]{7,40}';

// The head the approval is a verdict on: the verify round's, else the posted review's, else the
// one the last finished review-diff read. Mirrors rung 8 of code.orchestrate-review.
export function reviewedSha(step: OrchestratedStep): string | undefined {
  const first = (name: string) => step.artifacts?.[name]?.split('\n', 1)[0] ?? '';
  const verified = first('resolutions').match(new RegExp(`^verified against (${SHA})\\b`));
  if (verified) return verified[1];
  const posted = first('postedReview').match(new RegExp(`\\(commit (${SHA})\\)`));
  if (posted) return posted[1];
  const review = [...step.dispatches].reverse()
    .find((d) => d.action === 'code.review-diff' && d.status === 'done' && typeof d.inputs?.diffRange === 'string');
  return (review?.inputs?.diffRange as string | undefined)?.match(new RegExp(`\\.\\.\\.?(${SHA})$`))?.[1];
}

// A not-addressed or unclear comment only reaches APPROVE through a waiver, which the user reads.
export function openResolutions(step: OrchestratedStep): number {
  return (step.artifacts?.resolutions ?? '').split('\n')
    .filter((l) => /^\s*-/.test(l) && /\b(not-addressed|unclear)\b/.test(l)).length;
}

export function approveBlocker(
  snap: { state?: string; headRefOid?: string }, step: OrchestratedStep,
): string | undefined {
  const open = openResolutions(step);
  if (open > 0) return `${open} posted comment${open === 1 ? ' is' : 's are'} not resolved`;
  const sha = reviewedSha(step);
  if (!sha) return 'no reviewed commit is recorded';
  if (snap.state !== 'OPEN') return `PR is ${snap.state?.toLowerCase() ?? 'in an unknown state'}`;
  if (!snap.headRefOid?.startsWith(sha)) return `head moved to ${snap.headRefOid?.slice(0, 7) ?? 'unknown'} since the review of ${sha.slice(0, 7)}`;
  return undefined;
}

export async function readApproveReadiness(
  runGh: RunGh, cwd: string, prNumber: number, step: OrchestratedStep,
): Promise<string | undefined> {
  const snap = JSON.parse(await runGh(cwd, ['pr', 'view', String(prNumber), '--json', 'state,headRefOid'])) as { state?: string; headRefOid?: string };
  return approveBlocker(snap, step);
}
