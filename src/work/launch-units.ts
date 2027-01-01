import { isTerminalStep } from '../steps/index.js';
import type { JobRecord, Step } from './work-types.js';

const LIVE_DISPATCH = new Set(['queued', 'running']);

// A slot is held by a running turn (the governor tracks those itself) and, across the gap
// between turns, only by a step carrying straight on with its own work: a controller's next
// round (`pendingRound.continues`) or fan-out children still queued or running. Anything that
// waits — on the user's answer to a draft, gate or conversation, on CI, on a teammate — lets
// its slot go, and the turn that answers it queues for one again, ahead of steps not yet
// started (LaunchRequest.resuming).
function holdsSlot(s: Step): boolean {
  if (s.type !== 'orchestrated' || !s.sessionId || isTerminalStep(s)) return false;
  if (s.pendingRound?.continues && !s.pendingRound.delivery) return true;
  return s.dispatches.some((d) => LIVE_DISPATCH.has(d.status));
}

// The launch units (launchUnit in launch-governor.ts) held between turns.
export function heldLaunchUnits(jobs: Iterable<JobRecord>): string[] {
  const units: string[] = [];
  for (const j of jobs) {
    if (j.state === 'done' || j.state === 'failed' || j.state === 'abandoned') continue;
    for (const s of j.steps) if (holdsSlot(s)) units.push(`${j.id}#${s.id}`);
  }
  return units;
}
