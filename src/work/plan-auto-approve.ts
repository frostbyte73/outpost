import { reconcile } from './reconcile.js';
import type { ProposedStep, Step } from './work-types.js';

// The Settings-level plan approvals the user has turned on. Absent reads as gated.
export interface PlanAutoApprove {
  singlePr: boolean;
  prSplit: boolean;
}

const SINGLE_CONTROLLERS = new Set(['code.orchestrate-pr', 'code.orchestrate-review']);

// A plan that is one PR or one review: approving it says nothing the step's own gates won't ask again.
export function isSingleControllerPlan(steps: ReadonlyArray<Step | ProposedStep>): boolean {
  if (steps.length !== 1) return false;
  const s = steps[0]!;
  return s.type === 'orchestrated' && SINGLE_CONTROLLERS.has(s.controller);
}

// Both say the step is too much for one PR: too big to review, or too tangled for review to converge.
const SPLIT_REASONS = ['oversized:', 'review-stalled:'];
const isSplitRequest = (s: Step) => s.state === 'replan_requested' && SPLIT_REASONS.some((r) => !!s.replanRequest?.reason.startsWith(r));

// An amendment that only answers oversized or review-stalled requests by cutting each into more PR steps.
// Every other step is restated untouched; anything beyond the split goes to the user.
export function isPrSplit(current: Step[], proposed: ProposedStep[], drops: string[]): boolean {
  const live = current.filter((s) => !s.cancelled);
  const requesting = live.filter((s) => s.state === 'replan_requested');
  if (!requesting.length || !requesting.every(isSplitRequest)) return false;
  const splitIds = new Set(requesting.map((s) => s.id));
  if (drops.some((id) => !splitIds.has(id))) return false;

  const byId = new Map(live.map((s) => [s.id, s]));
  const recon = reconcile(current, proposed, drops);
  for (const k of recon.kept) {
    if (splitIds.has(k.stepId)) continue;
    if (Object.keys(k.patch).length) return false;
  }
  for (const p of proposed) {
    const cur = p.keepId ? byId.get(p.keepId) : undefined;
    if (cur && cur.type !== p.type) return false;
    if (cur && splitIds.has(cur.id) && !(p.type === 'orchestrated' && p.controller === 'code.orchestrate-pr')) return false;
  }
  if (!recon.added.every((p) => p.type === 'orchestrated' && p.controller === 'code.orchestrate-pr')) return false;
  const keptSplit = recon.kept.filter((k) => splitIds.has(k.stepId)).length;
  return keptSplit + recon.added.length >= splitIds.size + 1;
}
