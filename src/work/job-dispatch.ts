import { handlerFor } from '../steps/index.js';
import type { Action, HandlerCtx } from '../steps/types.js';
import type { JobRecord, Step } from './work-types.js';

export function activeGroup(j: JobRecord): Step[] {
  const steps = j.steps;
  let i = 0;
  while (i < steps.length) {
    const groupKey = steps[i]!.parallelGroup ?? `__solo_${i}`;
    let k = i;
    while (k < steps.length && (steps[k]!.parallelGroup ?? `__solo_${k}`) === groupKey) k++;
    const members = steps.slice(i, k);
    // A failed step is NOT "done" — it blocks its group so the scan never advances
    // to a later group. (The handler's own decide() returns null for a failed step,
    // so returning it here doesn't re-dispatch it; it just stalls forward progress
    // until the user retries or edits the plan.)
    const allDone = members.every((s) => s.cancelled || handlerFor(s).isResolved(s));
    if (!allDone) return members.filter((s) => !s.cancelled);
    i = k;
  }
  return [];
}

// Returns every action ready to dispatch right now — one per unblocked member of
// the active group. Parallel-group members all launch in the same tick; a solo
// group yields at most one. (Members already dispatched return null from their
// handler's decide(), so re-running is idempotent.)
export function decide(j: JobRecord, ctx: HandlerCtx): Action[] {
  if (j.state === 'planning' || j.state === 'plan_pending_review') return [];
  if (j.state === 'done' || j.state === 'abandoned' || j.state === 'failed') return [];
  // A step-review in flight holds the plan: the orchestrator may still amend it, so
  // don't advance to the next group behind its back. The job stays `executing`.
  if (j.reviewingStepId) return [];
  const actions: Action[] = [];
  for (const s of activeGroup(j)) {
    const delay = startDelayAction(s, j, ctx);
    if (delay !== undefined) { if (delay) actions.push(delay); continue; }
    const a = handlerFor(s).decide(s, j, ctx);
    if (a) actions.push(a);
  }
  return actions;
}

// undefined: no delay holds the step. null: held, nothing to do. An Action: stamp its startAt now.
function startDelayAction(s: Step, j: JobRecord, ctx: HandlerCtx): Action | null | undefined {
  if (!s.delaySec || s.cancelled || s.failure || stepHasBegun(s)) return undefined;
  if (s.startAt == null) return { kind: 'arm-start-delay', jobId: j.id, stepId: s.id };
  return s.startAt > ctx.now() ? null : undefined;
}

// A delay only ever holds a step before entry; one already under way keeps going.
export function stepHasBegun(s: Step): boolean {
  if (s.sessionId || s.state !== handlerFor(s).initialState) return true;
  return s.type === 'action' && !!(s.manualSession || s.childJobId);
}
