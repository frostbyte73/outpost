import type { ActionStep, Dispatch, InboxItem, JobEvent, JobEventKind, JobRecord, PrFacts, Step } from './work-types.js';
import { coalesceExternal, drainForDelivery } from '../steps/orchestrated-inbox.js';
import { isTerminalStep } from '../steps/index.js';

export const HOST_RESTART_STEP = 'Session host restarted, so this step stopped. Resume or Retry.';
export const HOST_RESTART_DISPATCH = 'Session host restarted, so this dispatch stopped.';
export const DAEMON_RESTART_IDLE = 'Outpost restarted while this session was between turns. Resume to continue.';

export type SessionRole =
  | { role: 'orchestrator'; jobId: string }
  | { role: 'step'; jobId: string; stepId: string }
  | { role: 'dispatch'; jobId: string; stepId: string; dispatchId: string };

// The engine's side of a restart, bound in WorkEngine.restartHost()
export interface RestartHost {
  jobs(): JobRecord[];
  mutateStep(jobId: string, stepId: string, fn: (s: Step) => Step): void;
  appendEvent(jobId: string, evt: { kind: JobEventKind; who: JobEvent['who']; stepId?: string; body?: string }): void;
  applyPrFacts(jobId: string, stepId: string, facts: Partial<PrFacts>): void;
  failDispatch(jobId: string, stepId: string, dispatchId: string, failure: string): void;
  closeSession(sessionId: string): void;
  onRuntimeSwitched(sessionId: string): void;
  // Fails the step as resumable, keeping its session
  failStep(jobId: string, stepId: string, reason: string): void;
  // Parks a step or dispatch session as a stall its Resume continues
  stall(sessionId: string, reason: string): void;
  dropReview(jobId: string): void;
  isConversational(jobId: string, stepId: string): boolean;
  isInteractive(sessionId: string): boolean;
  runtimeVersion(sessionId: string): string | undefined;
  stepLabel(jobId: string, stepId: string): string;
  bindSession(sessionId: string, role: SessionRole, action: string): void;
  stampActionSession(sessionId: string, action: string, title: string): void;
  actionNameForStep(s: Step): string;
  now(): number;
}

// Boot-only repairs that don't depend on which sessions survived.
export function reconcileBootState(h: RestartHost): void {
  for (const j of h.jobs()) {
    for (const s of j.steps) {
      if (s.cancelled || s.failure) continue;
      // An HTTP request that was opening a PR when the daemon stopped is not opening one
      // now. Left set, it silences this step's `head-moved` wakes for good.
      if (s.type === 'orchestrated' && s.pr?.isOpeningPr) {
        h.applyPrFacts(j.id, s.id, { isOpeningPr: false });
      }
      // pushInbox coalesces external items as they arrive, but only from the version that
      // does — a step parked before this daemon booted can be holding a pile of repeats it
      // would hand the controller all at once on the next delivery (one step had 76). Fold
      // the queue through the same rule so an inherited backlog collapses the way a live one
      // now can't form. Idempotent, and a no-op for an inbox that never had a repeat.
      if (s.type === 'orchestrated' && s.inbox.length > 1) {
        const compacted = s.inbox.reduce<InboxItem[]>((acc, i) => coalesceExternal(acc, i), []);
        if (compacted.length !== s.inbox.length) {
          h.mutateStep(j.id, s.id, (st) => st.type === 'orchestrated' ? { ...st, inbox: compacted } : st);
        }
      }
    }
  }
}

// The jobs a planned host restart at `since` stopped, one step each. Resuming one resumes every lost step in its
// job, so a job also holding a loss from before the restart is left for the user's own Resume.
export function jobsLostSince(jobs: JobRecord[], since: number): Array<{ jobId: string; stepId: string }> {
  const out: Array<{ jobId: string; stepId: string }> = [];
  for (const j of jobs) {
    const lost = j.steps.filter((st) => !st.cancelled && st.failure?.resumable);
    const ours = (st: Step) => st.failure!.reason === HOST_RESTART_STEP && st.failure!.at >= since;
    if (lost.length && lost.every(ours)) out.push({ jobId: j.id, stepId: lost[0]!.id });
  }
  return out;
}

const isLost = (s: Step) => !s.cancelled && !!s.failure?.resumable && !!s.sessionId;

// The job after a Resume, or null when the step is already resuming. Every resumable-failed step
// clears together, and any other failure refuses it: a failure left behind flips the job back to
// failed, where nothing wakes the resumed steps.
export function resumeLostSteps(j: JobRecord | undefined, stepId: string, now: number, newId: () => string): { job: JobRecord; steps: Step[] } | null {
  const target = j?.steps.find((x) => x.id === stepId);
  if (j && target && !target.failure && target.sessionId && !isTerminalStep(target)) return null;
  if (!j || !target || !isLost(target) || j.state === 'abandoned' || j.state === 'done') throw new Error("This step can't be resumed; use Retry.");
  const blocker = j.steps.find((s) => !s.cancelled && s.failure && !isLost(s));
  if (blocker) throw new Error(`Retry the step that failed first (${blocker.title}); then Resume.`);
  const lost = j.steps.filter(isLost);
  const sessions = new Set(lost.map((s) => s.sessionId));
  const steps = j.steps.map((s): Step => {
    if (!lost.includes(s)) return s;
    if (s.type !== 'orchestrated') return { ...s, failure: undefined, updatedAt: now };
    const base = { ...s, failure: undefined, updatedAt: now, state: 'running' as const };
    if (!s.inbox.length) return base;
    const { step, items } = drainForDelivery(base);
    const round = s.pendingRound ?? { id: newId(), action: s.boundAction ?? s.controller };
    return { ...step, pendingRound: { ...round, delivered: [...(round.delivered ?? []), ...items] } };
  });
  return {
    job: { ...j, steps, state: j.state === 'failed' ? 'executing' : j.state, stalls: j.stalls?.filter((st) => !sessions.has(st.sessionId)) },
    steps: steps.filter((s) => sessions.has(s.sessionId)),
  };
}

// A step still in its in-flight state with a sessionId set may be orphaned. Without the session
// host, it always is — the previous daemon died with its child session mid-turn (a routine
// `kickstart -k` bounce kills every spawned Claude process). Without this, decide() keeps
// returning null for such a step (state is in-flight, but sessionId is already set) and the
// job hangs forever. Action steps are read-only and single-turn: clear the sessionId so decide()
// re-spawns a fresh session on the next tick, reusing the stepId-keyed worktree.
//
// An orchestrated step in `running` is owed nothing by anyone — no inbox item is queued and
// no timer is armed — so it gets the same treatment: clearing sessionId cold-spawns a fresh
// controller, which reads phase/memo/artifacts/pr off its envelope and picks up where the
// dead round left off. A `waiting` controller is NOT touched: whatever it parked on (a
// watcher event, a dispatch, the user, a legacy `resumeAt` re-armed by reconcileStartDelays) resumes it,
// and sendOrResume respawns the dead session with --resume rather than losing it.
//
// Under the session host, a running step whose session is not in `live` fails as resumable rather than
// re-running: a host that lost it may have lost a decided call.
export function reconcileSessions(h: RestartHost, live?: ReadonlySet<string>): void {
  for (const j of h.jobs()) {
    // A step-review that never launched or whose session is gone can never answer, and its gate blocks every dispatch
    if (live && j.reviewingStepId && !(reviewLaunched(j) && j.orchestratorSessionId && live.has(j.orchestratorSessionId))) h.dropReview(j.id);
    for (const s of j.steps) {
      if (s.cancelled || s.failure) continue;
      const kept = !!live && !!s.sessionId && live.has(s.sessionId);
      let lost = false;
      // Same spirit as a driven step below: the conversation is the state, and the user's next
      // message resumes it through sendOrResume.
      if (!kept && s.sessionId && s.state === 'running' && h.isConversational(j.id, s.id)) {
        handBack(h, j.id, s.id);
        continue;
      }
      // Clear the dead session BEFORE settling any dispatch below: a settle that delivers to
      // a still-`running` parent would resume the session we are about to drop, leaving two
      // controller sessions on one step.
      // A driven step keeps its session across the restart: the conversation is the state,
      // the flag persisted alongside it, and the user's next composer message resumes the
      // subprocess through sendOrResume. Clearing it here would cold-respawn the action and
      // discard everything they had agreed.
      if (!kept && s.sessionId && s.state === 'running' && !h.isInteractive(s.sessionId)) {
        const runtimeVersion = h.runtimeVersion(s.sessionId);
        if (s.type === 'orchestrated' && s.pendingRound && !s.pendingRound.delivery) continue;
        // A delivered round under the host was mid-turn in the session it lost
        const redeliver = !live && s.type === 'orchestrated' && !!s.pendingRound?.delivery;
        if (redeliver || (runtimeVersion && runtimeVersion !== s.sessionId)) {
          h.onRuntimeSwitched(s.sessionId);
          continue;
        }
        if (live) {
          h.failStep(j.id, s.id, HOST_RESTART_STEP);
          lost = true;
        } else {
          const label = h.stepLabel(j.id, s.id);
          h.mutateStep(j.id, s.id, (st) => ({
            ...st, sessionId: undefined, updatedAt: h.now(),
            // A cold respawn always rebinds to `st.controller` (see spawnStepSession), never to
            // a persisted boundAction — so a controller that died mid a self-round bound to a
            // sub-action must not keep reporting that stale binding after the restart.
            ...(st.type === 'orchestrated' ? { boundAction: undefined } : {}),
          }));
          h.appendEvent(j.id, {
            kind: 'step_retried', who: 'system', stepId: s.id,
            body: `${label} — session interrupted by daemon restart; re-running`,
          });
        }
      }
      // A dispatch child is a one-shot action session — nothing resumes it, and left
      // `running` it holds its parent's untilAllDispatchesDone wait open forever. Fail it so
      // the controller sees the gap and can retry it (settleDispatch pushes the done marker,
      // which is what wakes the parent).
      if (s.type !== 'orchestrated') continue;
      for (const d of s.dispatches) {
        // A review pipeline has no session to lose; its stage children are reconciled one by one
        if (d.status !== 'running' || d.pipeline) continue;
        const alive = !!live && !!d.sessionId && live.has(d.sessionId);
        if (alive && !lost) continue;
        h.failDispatch(j.id, s.id, d.id, live ? HOST_RESTART_DISPATCH : 'session interrupted by daemon restart');
        // Under a parent the host lost, a surviving child would report into whatever attempt runs next
        if (alive) h.closeSession(d.sessionId!);
      }
    }
  }
}

// Live sessions that sat between turns across the restart: whatever was due to move their step on died with
// the previous daemon. Only parks, so sessions launched since the attach are never failed by it.
export function stallIdleSessions(h: RestartHost, idle: ReadonlySet<string>): void {
  for (const j of h.jobs()) {
    for (const s of j.steps) {
      if (s.cancelled || s.failure) continue;
      if (s.sessionId && idle.has(s.sessionId) && s.state === 'running') {
        if (h.isConversational(j.id, s.id)) handBack(h, j.id, s.id);
        else if (!h.isInteractive(s.sessionId) && !(s.type === 'orchestrated' && s.pendingRound && !s.pendingRound.delivery)) {
          h.stall(s.sessionId, DAEMON_RESTART_IDLE);
        }
      }
      if (s.type !== 'orchestrated') continue;
      for (const d of s.dispatches) if (d.status === 'running' && d.sessionId && idle.has(d.sessionId)) h.stall(d.sessionId, DAEMON_RESTART_IDLE);
    }
  }
}

// Waiting on the user makes it theirs: a self-approval the lost turn end never applied is dropped.
function handBack(h: RestartHost, jobId: string, stepId: string): void {
  h.mutateStep(jobId, stepId, (st) => {
    const next = { ...st, state: 'waiting', updatedAt: h.now(), userEngaged: true } as ActionStep;
    delete next.selfApprove;
    return next;
  });
}

// Each clears reviewingStepId, so a gate set after one belongs to a later review or a wave's fetch
const REVIEW_ENDED = new Set<JobEventKind>([
  'orchestrator_reviewed', 'plan_posted', 'plan_rejected', 'orchestrator_reopened', 'step_replan_requested', 'step_retried',
]);

// reviewingStepId is set before the review's launch replaces orchestratorSessionId, and around a wave's fetch with no session at all
function reviewLaunched(j: JobRecord): boolean {
  for (let i = (j.events?.length ?? 0) - 1; i >= 0; i--) {
    const e = j.events![i]!;
    if (e.kind === 'orchestrator_started') return e.body === 'step-review';
    if (REVIEW_ENDED.has(e.kind)) return false;
  }
  return false;
}

// roleBySession/actionBySession are in-memory only, but orchestratorSessionId and
// step.sessionId are persisted on the job. On daemon restart the maps come back
// empty while those ids survive, so any resumed session (orchestrator reopen, step
// continuation) would miss its action binding — the tool gate then treats it
// as an interactive session and enqueues approval cards instead of auto-allowing
// its action's reads. Rebind every persisted session at boot so the maps reflect
// what's on disk, mirroring what the spawn paths set. Call once at startup.
export function rehydrateSessionBindings(h: RestartHost): void {
  for (const j of h.jobs()) {
    if (j.orchestratorSessionId) {
      h.bindSession(j.orchestratorSessionId, { role: 'orchestrator', jobId: j.id }, j.orchestratorAction ?? 'meta.orchestrate');
    }
    for (const s of j.steps) {
      // Manual sessions opened before they were stamped would otherwise list as the user's own
      // sessions, showing up in the cockpit a second time beside their job.
      if (s.type === 'action' && s.manualSession) h.stampActionSession(s.manualSession.id, s.action, s.title || 'Step');
      if (s.sessionId) {
        // `s.boundAction`, not just `actionNameForStep(s)` (== `s.controller` for an
        // orchestrated step): a controller parked at `gate_pending_approval` mid a self-round
        // rebind survives a restart with `sessionId` untouched (only a `running` step's
        // session is cleared — see reconcileSessions), so the in-memory actionBySession
        // map has to be rehydrated with the SAME identity actionForStep/pinFor now use, not
        // the controller's own name.
        h.bindSession(s.sessionId, { role: 'step', jobId: j.id, stepId: s.id },
          s.type === 'orchestrated' ? (s.boundAction ?? s.controller) : h.actionNameForStep(s));
      }
      // A still-running dispatch's session is persisted on the Dispatch record, but its
      // role is not. Without rebinding it, its submit_step_output falls through the
      // dispatch branch of onStepResolved and resolves the PARENT step on the child's
      // behalf — see findDispatchStepId. `awaiting_approval` is included too: that's the
      // boot-time status of a dispatch parked on a draft the user hasn't ruled on yet, and
      // nothing else ever rebinds it later (acceptDraft/reviseDraft flip the status but
      // don't touch roleBySession) — without this a restart during the approval window
      // strands pinFor and leaves the eventual submit_step_output unrouted.
      if (s.type !== 'orchestrated') continue;
      for (const d of s.dispatches) {
        if ((d.status !== 'running' && d.status !== 'awaiting_approval') || !d.sessionId) continue;
        h.bindSession(d.sessionId, { role: 'dispatch', jobId: j.id, stepId: s.id, dispatchId: d.id }, d.action);
      }
    }
  }
}

// A review stage owns no worktree: it runs in the tree it reviews
export function stageTreeOf(d: Dispatch): string | undefined {
  return d.parentDispatchId && typeof d.inputs?.worktreePath === 'string' ? d.inputs.worktreePath : undefined;
}

// Sessions a restart must adopt rather than stop, with the worktree key each runs in or the cwd of a tree it doesn't own
export function ownedSessionIds(jobs: JobRecord[]): Map<string, { key?: string; cwd?: string }> {
  const ids = new Map<string, { key?: string; cwd?: string }>();
  for (const j of jobs) {
    if (j.orchestratorSessionId) ids.set(j.orchestratorSessionId, {});
    for (const s of j.steps) {
      if (s.sessionId && !isTerminalStep(s)) ids.set(s.sessionId, { key: s.id });
      if (s.type !== 'orchestrated') continue;
      for (const d of s.dispatches) {
        if ((d.status === 'running' || d.status === 'awaiting_approval') && d.sessionId) ids.set(d.sessionId, { key: d.id, cwd: stageTreeOf(d) });
      }
    }
  }
  return ids;
}
