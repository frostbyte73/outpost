import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { JobQueue } from './work-queue.js';
import type { DraftVerdictDetail } from './draft-verdict.js';
import { binds } from '../decisions/drafts.js';
import { TRIAGE_ACTION, type DecisionArgs, type DecisionIntake } from '../decisions/intake.js';
import type { DecisionItem } from '../decisions/store.js';
import { approveTriageGate as approveTriageGateImpl } from '../decisions/triage.js';
import type { SessionManager, SessionExit } from '../session/session-manager.js';
import type { WorktreeManager, WorktreeRecord } from '../git/worktree-manager.js';
import type { LinearWriter } from '../integrations/linear-writer.js';
import type {
  ActionStep,
  Dispatch,
  Finding,
  InboxItem,
  IterationRecord,
  JobEvent,
  JobEventKind,
  JobRecord,
  OrchestratedStep,
  PlanIteration,
  PlanReviewMode,
  PrFacts,
  Preapprovals,
  ProposedStep,
  Step,
  StepAttempt,
  StepEvent,
  StepEventKind,
  WorkspaceRef,
  SessionStall,
} from './work-types.js';
import { augmentEnvelopeWithLessons, buildActionCatalog, planStepView, replanRequestView, updateEnvelopeCatalog, repointEnvelopeJobFile, writeEnvelope, writeJobSnapshot, STEP_TYPE_CATALOG, type OrchestratorEnvelope, type ActionCatalogEntry, type CatalogScope } from './envelope.js';
import { readonlyView, sameWorkspace, sessionWorkspaceError, workspaceError } from './workspace.js';
import { waitSessionContext } from './wait-session-context.js';
import {
  jobsLostSince, ownedSessionIds, reconcileBootState as reconcileBoot, reconcileSessions, resumeLostSteps, rehydrateSessionBindings as rehydrateBindings, stageTreeOf, stallIdleSessions as stallIdle,
  type RestartHost, type SessionRole,
} from './restart-reconcile.js';
import { hasUserSession, type SessionReport } from './work-launch.js';
import { expectRepoOf, parsePrUrl, PR_URL_RE } from './pr-url.js';
import type { ActionRegistry } from '../actions/index.js';
import type { ActionDef } from '../actions/types.js';
import { resolveRuntime, type RuntimeRegistry } from '../runtime/registry.js';
import type { RuntimeId } from '../runtime/types.js';
import { handlerFor, initialStateForType, isTerminalStep } from '../steps/index.js';
import { orchestratedHandler } from '../steps/orchestrated.js';
import type { Action, HandlerCtx } from '../steps/types.js';
import {
  applyMove, deliverInbox, gateKey, pushInbox, resolveGate, takeGate,
  type NewItem, type OrchestratedHost, type ProgressPayload,
} from './orchestrated-runner.js';
import { deliverImmediate } from '../steps/orchestrated-inbox.js';
import { ControllerCompactor } from './controller-compaction.js';
import { estimateMiss, handWrittenSize, planSize, type Size } from '../steps/plan-size.js';
import { REVIEW_DIFF, startsReviewPass } from '../steps/review-convergence.js';
import { advanceReviewPipeline, liveSessions, runsApprovedWrite, startReviewPipeline, stopLiveDispatches, stopReviews, type ReviewPipelineHost } from './review-pipeline-host.js';
import { reconcile, validateDispositions } from './reconcile.js';
import { decideJobTransitions, owesStepReview, linearIssueRef, type JobTransition } from '../jobs/lifecycle.js';
import { AUTH_STOP_ERRORS, currentStalls } from './job-liveness.js';
import type { ActionsStore } from '../storage/actions-store.js';
import type { ApprovalModeStore } from '../permissions/approval-mode.js';
import type { InteractiveStore } from '../session/interactive-store.js';
import type { JournalStore } from '../storage/journal-store.js';
import type { LaunchGovernor, LaunchState, LaunchPriority, LaunchQueueSummary } from './launch-governor.js';
import {
  acceptDraft as acceptDraftImpl, denyDraft as denyDraftImpl, reviseDraft as reviseDraftImpl,
  submitDraft, type DraftDecisionResult, type DraftHost, type SubmitDraftResult,
} from './write-draft-runner.js';
import { handBackRevisedDraft } from './draft-revise.js';
import { readMergeReadiness } from './merge-readiness.js';
import { readApproveReadiness } from './approve-readiness.js';
import { isPrSplit, isSingleControllerPlan, type PlanAutoApprove } from './plan-auto-approve.js';
import { readRerunReadiness } from './rerun-readiness.js';
import { clampToCeiling, describePreapprovals, effectivePreapprovals, preapprovedLocalGit, type EffectivePreapprovals } from './preapprovals.js';
import type { AllowlistConfig } from '../permissions/allowlist.js';
import { runGh as defaultRunGh, type RunGh } from '../integrations/gh-cli.js';
import { gitHasUnpushedWork, gitMergingFromBase, gitUncommittedAdditions } from '../git/git-ops.js';
import { deleteSnapshotRefs } from '../git/worktree-snapshot.js';
import { renderVisualScores, UI_IMPLEMENT, VISUAL_REVIEW, visualLensOn, visualLoop } from '../steps/visual-loop.js';
import { CONVERSATIONAL_OUTPUT_REFUSAL } from './author-draft.js';
import { approvedEntityFiles, fetchBase, overlayEarlierOutputs, readFolderAtBase, remoteBaseRef } from '../projects/project-base.js';
import { computeTriggers, type Trigger } from '../projects/triggers.js';
import { parseProjectOutput } from '../projects/project-draft.js';
import { appendProjectWave, projectLandingSlug } from '../projects/wave-runner.js';
import { legacySeed } from '../projects/legacy.js';
import { headlessProjectOutput, projectTarget, queryProjectStep, type ProjectBase } from '../projects/project-step.js';
import { parseMapQuery } from '../projects/map-query.js';
import {
  approveAuthorDraft, attemptsCarryingDraft, conversationalStepFor, conversationalTurnEnded, conversationalUserMessage, isConversational,
  requestSelfApproval, submitAuthorDraft,
  type DraftReceipt, type DraftSubmission,
  type ApproveResult, type ConversationalHost, type SelfApprovalResult,
} from '../steps/conversational.js';
import { takeUiSnapshot } from './ui-snapshots.js';
import { delaySecError, formatDelay, waitDurationError, waitDurationSec } from './step-delay.js';
import { activeGroup, decide, stepHasBegun } from './job-dispatch.js';
import { proposableFields, stepToProposed, withoutAdrConflict, withoutOversizedPlan, withUserPreapprovals } from './step-proposal.js';
import { reviewersForCwd } from '../git/pr-reviewers.js';
import {
  currentDraftForRaiser, matchPinnedCall, writeGateFor,
  type DraftRaisedBy, type PinnedCall, type WriteDraft,
} from './write-draft.js';

const MAX_EVENTS_PER_JOB = 50;
const MAX_STEP_EVENTS = 40;

// How long a step session must stay completely silent after ending its turn before the
// "never submitted" failure lands. Sized for the quiet stretch between a parent yielding
// to background subagents and the next tool call on the session — generous, because the
// only cost of waiting is a later failure report, while firing early kills a live round.
const UNRESOLVED_GRACE_MS = 5 * 60_000;

// createExternalJob threads dedupeKey through as the job id, which becomes a filesystem
// path component (see createExternalJob) — same path-traversal / argv-flag-smuggling
// concern as worktree-manager.ts's SESSION_ID_RE/BRANCH_NAME_RE.
const DEDUPE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Fields the plan editor may PATCH onto an existing step. `action` only applies to action
// steps — editStepManually picks the applicable subset by the step's own `type`.
export interface StepEditPatch {
  title?: string;
  description?: string;
  goal?: string;
  inputs?: Record<string, unknown>;
  action?: string;
  workspace?: WorkspaceRef;
}

// Rounds that continue an already-open PR (CI red, merge conflict, review comment/edit).
// These launch immediately — they resume an in-flight unit of work rather than starting a
// new one, so the token-headroom + concurrency gate that throttles fresh launches doesn't
// apply. A controller's self-round rebound to one of these (the common shape of the reactive
// workflow) is included by design: submitLaunch reads the BOUND action, so the round that
// actually fixes the red CI jumps the queue. An unbound self-round routes as `queued` and
// continues in the slot its step already holds (heldLaunchUnits) — only the budget or a pause parks it.
// Every other resume (an approved draft, a gate answer, a wake) queues for a slot, ahead of new steps.
const REACTIVE_ACTIONS = new Set([
  'code.fix-ci', 'code.resolve-conflicts', 'code.fix-pr-comment', 'code.triage-pr-comments',
]);
export function isReactiveAction(action: string): boolean {
  return REACTIVE_ACTIONS.has(action);
}

export function actionNameForStep(s: Step): string {
  return s.type === 'orchestrated' ? s.controller : s.action;
}

// A step accepts plan-editor patches before it starts, and again once it has FAILED. `sessionId`
// alone can't be the gate: it is set on the first spawn and never cleared outside onStepRetry, so
// a controller that validates its inputs and fails on turn 1 (code.orchestrate-review on a bad
// prUrl) would be frozen with its bad inputs forever — Retry being the only enabled control, and
// Retry re-spawns exactly what failed. A failure is terminal for dispatch (decide() returns null
// for it, settleOrchestratedStep already closed its session), so nothing is racing the patch. A
// live session with NO failure is mid-turn: it has already read the envelope a patch would
// rewrite, so it stays locked.
function stepAcceptsEdits(s: Step): boolean {
  return !s.sessionId || !!s.failure || s.state === 'replan_requested';
}

// Appended to the `/action` spawn prompt on a retry, and only then. A retried step cold-spawns
// (see onStepRetry) with no transcript, so the envelope's previousAttempts is the sole record
// that the work has been tried before — and no SKILL.md tells its action to look for a field
// that is absent on every first run. Without this line the field is invisible.
function retryPreamble(s: Step): string {
  const n = s.attempts?.length ?? 0;
  if (!n) return '';
  const corrected = s.attempts!.some((a) => a.note);
  return `\n\nAttempt ${n + 1}: ${n === 1 ? 'the previous attempt' : `all ${n} previous attempts`} at this step failed.`
    + ` Read \`previousAttempts\` in your envelope before you start — it has what each one failed at${corrected ? " and the user's correction" : ''}.`;
}

// The PR a workspace is checked out at, when it names one. `refs/pull/<N>/head` is the only
// spelling a planner may author — WorktreeManager rewrites it to its own `refs/outpost/pr-<N>`.
const WORKSPACE_PR_REF_RE = /^refs\/pull\/(\d+)\/head$/;
function workspacePrNumber(ws: WorkspaceRef | undefined): string | undefined {
  const ref = ws?.kind === 'readonly' ? ws.ref : undefined;
  return ref ? WORKSPACE_PR_REF_RE.exec(ref)?.[1] : undefined;
}

// A meta.wait reopens the same manualSession after a reset; a meta.session's next entry starts a new one.
function sessionsDroppedByReset(s: Step): Array<string | undefined> {
  return [s.sessionId, s.type === 'action' && s.action === 'meta.session' ? s.manualSession?.id : undefined];
}

export interface WorkEngineOpts {
  queue: JobQueue;
  sessionManager: SessionManager;
  worktreeManager: WorktreeManager;
  linearWriter: LinearWriter;
  jobsDir: string;
  newId?: () => string;
  now?: () => number;
  actionsStore?: ActionsStore;
  modes?: ApprovalModeStore;
  // Which sessions the user has taken the wheel on. Optional so the unit harnesses can omit
  // it — an absent store reads as "everything is on autopilot", which is the pre-existing
  // behaviour for every gate that consults it.
  interactive?: InteractiveStore;
  journalStore?: JournalStore;
  actionRegistry?: ActionRegistry;
  // Absent in unit harnesses: every session runs on Claude and nothing is refused for its runtime.
  runtimes?: RuntimeRegistry;
  // Token-aware launch queue. Every autonomous launch routes through it via submitLaunch;
  // reactive rounds and high-priority jobs fire immediately, everything else waits for token
  // headroom + a free concurrency slot. Optional so the unit harnesses (which omit it) keep
  // firing launches synchronously — the daemon always wires it.
  governor?: LaunchGovernor;
  // Persists a durable {action, title} marker for a spawned action session so the PWA
  // sessions list can label + title it without loading the transcript. Wired to
  // SessionStore.writeActionMeta in the daemon.
  writeActionMeta?: (sessionId: string, meta: { action: string; title: string }) => void;
  // Persists the context a wait-step session is spawned with. Wired to SessionStore.writeSystemPrompt.
  writeSystemPrompt?: (sessionId: string, text: string) => void;
  // Overrides UNRESOLVED_GRACE_MS (tests).
  unresolvedGraceMs?: number;
  runGh?: RunGh;
  preapprovalDefaults?: () => Preapprovals | undefined;
  planAutoApprove?: () => PlanAutoApprove;
  prReviewers?: () => string[];
  onDraftVerdict?: (jobId: string, stepId: string, detail: DraftVerdictDetail) => void;
  // A session the engine is done with; closeSessions reports its whole batch before closing any of it.
  onSessionsRetired?: (sessionIds: string[]) => void;
  decisions?: DecisionIntake;
  // The last main-thread call's context size; absent, no controller is ever compacted.
  contextTokensFor?: (sessionId: string) => number | undefined;
  endTurn?: (sessionId: string) => void;
  // False while an older session host is attached, whose sessions never stop reading busy after /compact.
  hostCompacts?: () => boolean;
}

export class WaitSessionError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}

export class WorkEngine {
  private readonly ctx: HandlerCtx;
  private readonly roleBySession = new Map<string, SessionRole>();
  private readonly parentTicks = new Set<string>();
  private readonly actionBySession = new Map<string, string>();
  // Per (long-lived, cross-round) step session: count of Stop hooks owed by turns that
  // were already superseded by a queued resume. When a round is dispatched onto a session
  // that's still mid-turn (e.g. a fast spec approval resumes /code.plan before the spec
  // turn's Stop has landed), the trailing Stop belongs to that old round — not the new one.
  // consumeStaleTurnStop() lets the Stop handler drop it instead of failing the live step.
  private readonly owedStaleStops = new Map<string, number>();
  private readonly uiSnapshotChain = new Map<string, Promise<void>>();
  private readonly waitSessionOpens = new Map<string, Promise<{ sessionId: string; cwd: string }>>();
  // Start-delay and legacy controller `resumeAt` wakes, re-armed at boot by reconcileStartDelays.
  private readonly startDelayTimers = new Map<string, NodeJS.Timeout>();
  // Per orchestrated step: the pending re-check that ends an external quiet period. Same
  // restart story as startDelayTimers — see scheduleDelivery.
  private readonly deliveryTimers = new Map<string, NodeJS.Timeout>();
  // Per step session: a pending "ended without submitting" check, armed at the Stop hook
  // and cancelled by further activity on the session. A turn boundary is not proof the
  // round is over — a session that yields while background subagents run gets re-invoked
  // by the harness once they report, and their tool calls keep arriving on the PreToolUse
  // hook meanwhile. Failing on the Stop edge killed spec rounds that went on to submit
  // minutes later, so the check now waits for the session to actually fall silent.
  private readonly unresolvedTimers = new Map<string, NodeJS.Timeout>();
  // Sessions already sent this round's one "call your submit tool" reminder; the next silence fails the step
  private readonly remindedSessions = new Set<string>();
  private readonly linearInFlight = new Set<string>();
  private readonly compactor: ControllerCompactor;

  actionForSession(sessionId: string): string | undefined {
    return this.actionBySession.get(sessionId);
  }

  // Liveness for the PWA Tracked bucketing: is this session actively mid-turn?
  // (Not merely "subprocess alive" — see SessionManager.isWorking.)
  isSessionWorking(sessionId?: string): boolean {
    return !!sessionId && this.opts.sessionManager.isWorking(sessionId);
  }

  // Reverse lookup: which job (if any) owns this session. Covers orchestrator and
  // step sessions (both are registered in roleBySession on spawn and at boot).
  jobIdForSession(sessionId: string): string | undefined {
    return this.roleBySession.get(sessionId)?.jobId;
  }

  // The job/step a session may be driven on, or undefined if the user can't take the wheel:
  // the session isn't one of ours, or its step already settled and nothing will resume it.
  // An orchestrator session has no step, and that's an eligible shape, not a miss.
  interactiveTarget(sessionId: string): { jobId: string; stepId?: string } | undefined {
    const role = this.roleBySession.get(sessionId);
    if (!role) return undefined;
    if (role.role === 'orchestrator') return { jobId: role.jobId };
    const step = this.opts.queue.get(role.jobId)?.steps.find((s) => s.id === role.stepId);
    if (!step || isTerminalStep(step)) return undefined;
    return { jobId: role.jobId, stepId: role.stepId };
  }

  sessionSwitchRefusal(sessionId: string, target: RuntimeId): string | undefined {
    const role = this.roleBySession.get(sessionId);
    if (!role) return this.actionForSession(sessionId) ? 'This session cannot switch runtimes' : undefined;
    if (role.role !== 'step') return 'This session cannot switch runtimes';
    const step = this.opts.queue.get(role.jobId)?.steps.find((s) => s.id === role.stepId);
    if (!step || isTerminalStep(step) || step.sessionId !== sessionId) return 'This step session cannot switch runtimes';
    if (this.isConversationalStep(role.jobId, role.stepId)) return 'A conversational step runs on Claude only';
    if (this.acceptingDrafts.has(sessionId)) return 'Wait for the draft decision to finish';
    const launchRefusal = this.sessionRuntimeRefusal(sessionId, target);
    if (launchRefusal) return launchRefusal;
    const pending = step.type === 'orchestrated' ? step.pendingRound?.action : undefined;
    const action = this.pendingBindings.get(sessionId) ?? pending;
    const refusal = action && this.runtimeRefusal(action, target);
    if (refusal) return refusal;
    const draft = this.draftForSession(sessionId);
    if (draft?.approvedAt && (this.opts.sessionManager.isWorking(sessionId) || draft.calls.some((c) => !c.consumedAt))) {
      return 'Finish the approved write draft before switching runtimes';
    }
    return undefined;
  }

  sessionRuntimeRefusal(sessionId: string, target: RuntimeId): string | undefined {
    const role = this.roleBySession.get(sessionId);
    const step = role?.role === 'step' ? this.opts.queue.get(role.jobId)?.steps.find((s) => s.id === role.stepId) : undefined;
    const action = step ? actionNameForStep(step) : undefined;
    for (const name of new Set([action, this.actionForSession(sessionId)])) {
      const refusal = name && this.runtimeRefusal(name, target);
      if (refusal) return refusal;
    }
    return undefined;
  }

  onRuntimeSwitched(sessionId: string, interrupted: boolean): void {
    this.compactor.abandon(sessionId);
    const role = this.roleBySession.get(sessionId);
    if (role?.role !== 'step' || this.pendingBindings.has(sessionId) || this.opts.sessionManager.isWorking(sessionId)) return;
    const step = this.opts.queue.get(role.jobId)?.steps.find((s) => s.id === role.stepId);
    if (step?.sessionId !== sessionId) return;
    if (step.state === 'running') {
      if (interrupted) this.onApiStop(sessionId, 'Runtime stopped. Resume to continue this step.');
      return;
    }
    this.redeliverAtTurnEnd(sessionId);
  }

  // The message a submit_* tool answers with while the user is driving. Deliberately tells the
  // model not to retry: a retry loop against a gate only the user can open burns the round
  // budget and buries the conversation in tool errors.
  interactiveRefusal(jobId: string, stepId?: string): string | undefined {
    const j = this.opts.queue.get(jobId);
    const sessionId = stepId
      ? j?.steps.find((s) => s.id === stepId)?.sessionId
      : j?.orchestratorSessionId;
    if (!this.opts.interactive?.isInteractive(sessionId)) return undefined;
    return 'The user has taken the wheel on this session — autopilot is paused and this call is '
      + 'refused while they are driving. Do not retry it. Answer them and wait; you will be told '
      + 'when control is handed back, and you should report your move then.';
  }

  // Resolves the worktree path for a spawned step session. Worktree records are
  // keyed by stepId (see WorktreeManager.provision), but step sessions run under a
  // freshly-minted sessionId — so a direct `worktreeManager.get(sessionId)` misses.
  // Route through roleBySession → stepId → worktree record.
  worktreePathForSession(sessionId: string): string | undefined {
    const role = this.roleBySession.get(sessionId);
    if (!role || role.role !== 'step') return undefined;
    const rec = this.opts.worktreeManager.get(role.stepId);
    return rec && !rec.archivedAt ? rec.worktreePath : undefined;
  }

  // Only the controller's own live session: a dispatched child or a superseded session gets nothing.
  preapprovedRulesFor(sessionId: string): AllowlistConfig | undefined {
    const role = this.roleBySession.get(sessionId);
    if (!role || role.role !== 'step') return undefined;
    const j = this.opts.queue.get(role.jobId);
    const s = j?.steps.find((x) => x.id === role.stepId);
    if (s?.type !== 'orchestrated' || s.sessionId !== sessionId) return undefined;
    const pre = effectivePreapprovals(this.opts.preapprovalDefaults?.(), j?.preapprovals, s.preapprovals);
    const bash = preapprovedLocalGit(pre, s.baseBranch);
    return bash.length ? { alwaysAllow: [], alwaysAllowBashPatterns: bash, alwaysAllowMcpPatterns: [] } : undefined;
  }

  // Same stepId indirection as worktreePathForSession, but returns the whole
  // record so callers (git/status) can surface branch/base metadata. Without
  // this, a direct worktreeManager.get(sessionId) misses and the PWA never
  // learns the session is worktree-backed — hiding the merge/squash/discard UI.
  worktreeRecordForSession(sessionId: string): WorktreeRecord | undefined {
    const role = this.roleBySession.get(sessionId);
    if (!role || role.role !== 'step') return undefined;
    return this.opts.worktreeManager.get(role.stepId);
  }

  // `artifacts.commitMessage` is a round's proposed message for work that is still UNCOMMITTED,
  // so committing consumes it. Every other artifact accumulates for the step's whole life; this
  // one must not, or the diff viewer drafts the last round's message over the next round's diff —
  // exactly the staleness it was added to fix. Called from the commit route, which is the single
  // funnel: squash-to-branch and merge-to-base both commit a dirty tree through it first.
  consumeCommitMessageDraft(sessionId: string): void {
    const role = this.roleBySession.get(sessionId);
    if (!role || role.role !== 'step') return;
    const step = this.opts.queue.get(role.jobId)?.steps.find((s) => s.id === role.stepId);
    if (step?.type !== 'orchestrated' || !step.artifacts?.commitMessage) return;
    this.mutateStep(role.jobId, role.stepId, (s) => {
      if (s.type !== 'orchestrated' || !s.artifacts) return s;
      const { commitMessage: _drafted, ...rest } = s.artifacts;
      return { ...s, artifacts: rest };
    });
  }

  // Binds a spawned session to an action name. The tool gate reads this binding
  // and enforces deny-on-allowlist-miss for the session — no per-action mode.
  // Public so the daemon can bind sessions it spawns directly (e.g. action-builder
  // edits) without routing through a step handler.
  bindAction(sessionId: string, actionName: string): void {
    if (!this.opts.actionsStore) return;
    this.actionBySession.set(sessionId, actionName);
  }

  // Test seam: register a session against a step exactly as a spawn would, without running
  // the spawn path (which needs a launch governor and a real worktree). Nothing in the
  // daemon calls this.
  adoptStepSessionForTest(jobId: string, stepId: string, sessionId: string): void {
    this.roleBySession.set(sessionId, { role: 'step', jobId, stepId });
    this.mutateStep(jobId, stepId, (s) => ({ ...s, sessionId }));
  }

  // Durably marks a freshly-spawned session as an action (name + readable title) for
  // the PWA sessions list. Unlike bindAction (in-memory, for the permission hook), this
  // persists — so a finished orchestrator/step/edit session still reads as an action
  // with a readable title after a daemon restart. Public so the actions route can stamp
  // the action-builder edit sessions it spawns directly.
  stampActionSession(sessionId: string, action: string, title: string): void {
    this.opts.writeActionMeta?.(sessionId, { action, title });
  }

  // A Stop hook fired for `sessionId`. Returns true iff this Stop is owed to a round that
  // was already superseded by a queued resume (see spawnStepSession) — the caller must
  // then ignore it (skip armUnresolvedCheck / onSessionTurnEnded), because the step is
  // actively running its next round and the real turn-end Stop is still to come.
  consumeStaleTurnStop(sessionId: string): boolean {
    const n = this.owedStaleStops.get(sessionId) ?? 0;
    if (n <= 0) return false;
    if (n === 1) this.owedStaleStops.delete(sessionId);
    else this.owedStaleStops.set(sessionId, n - 1);
    return true;
  }

  // Called from the Stop hook when a spawned step session ends its turn. Every step is
  // expected to resolve via `mcp__outpost__submit_step_output` (or a role-specific
  // submit_* tool); if it never does, the step would sit in its initial state forever and
  // hang the orchestrator. But a Stop only marks a *turn* boundary, not the end of the
  // round: a session that dispatches background subagents and yields until they report
  // gets re-invoked by the harness. So arm the failure instead of applying it, and let
  // any further activity on the session (noteSessionActivity) call it off; the first
  // expiry in a round reminds the session to submit, and only a second one fails. Returns
  // true iff a check was armed. Idempotent for already-resolved / failed / cancelled steps.
  armUnresolvedCheck(sessionId: string, reason: string): boolean {
    const handBack = (apply: boolean) => handBackRevisedDraft(this.draftHost(), this.roleBySession.get(sessionId), sessionId, apply);
    if (!this.unresolvedFailable(sessionId) && !handBack(false)) return false;
    this.cancelUnresolvedCheck(sessionId);
    const t = setTimeout(() => {
      this.unresolvedTimers.delete(sessionId);
      if (handBack(true)) return;
      const target = this.unresolvedFailable(sessionId);
      if (!target) return;
      const sm = this.opts.sessionManager;
      const live = sm.isLive(sessionId);
      if (live && (sm.isWorking(sessionId) || this.resumeQueued(sessionId))) {
        this.armUnresolvedCheck(sessionId, reason);
      } else if (this.remindedSessions.has(sessionId)) {
        this.onStepFailed(target.jobId, target.stepId, `${reason}, again after a reminder to call ${this.submitToolFor(sessionId).primary}`);
      } else if (!live) {
        this.onStepFailed(target.jobId, target.stepId, reason);
      } else if (!this.remindSession(sessionId, reason)) {
        this.onStepFailed(target.jobId, target.stepId, reason);
      }
    }, this.opts.unresolvedGraceMs ?? UNRESOLVED_GRACE_MS);
    t.unref?.();
    this.unresolvedTimers.set(sessionId, t);
    return true;
  }

  private submitToolFor(sessionId: string): { primary: string; fallback: string } {
    const role = this.roleBySession.get(sessionId);
    const step = role && role.role !== 'orchestrator'
      ? this.opts.queue.get(role.jobId)?.steps.find((s) => s.id === role.stepId) : undefined;
    if (role?.role === 'step' && step?.type === 'orchestrated') {
      return { primary: 'mcp__outpost__submit_step_progress', fallback: 'mcp__outpost__submit_write_draft if the turn is raising a write' };
    }
    const action = this.actionBySession.get(sessionId);
    const drafts = action && this.opts.actionRegistry?.getAction(action)?.frontmatter.outpost.side_effects === 'external-write';
    const raiser: DraftRaisedBy = role?.role === 'dispatch' ? { kind: 'dispatch', dispatchId: role.dispatchId } : { kind: 'step' };
    // submit_step_output settles a write action without its write ever running
    if (drafts && !(step && currentDraftForRaiser(step, raiser)?.approvedAt)) {
      return { primary: 'mcp__outpost__submit_write_draft', fallback: 'mcp__outpost__submit_step_failed if the work cannot be finished' };
    }
    return { primary: 'mcp__outpost__submit_step_output', fallback: 'mcp__outpost__submit_step_failed if the work cannot be finished' };
  }

  // A round queued but not yet delivered will wake the session; a reminder or a failure would only race it
  private resumeQueued(sessionId: string): boolean {
    const role = this.roleBySession.get(sessionId);
    if (!role || role.role === 'orchestrator') return false;
    if (role.role === 'step') {
      const step = this.opts.queue.get(role.jobId)?.steps.find((s) => s.id === role.stepId);
      if (step?.type === 'orchestrated' && step.pendingRound && !step.pendingRound.delivery) return true;
    }
    return this.launchPending(role.role === 'dispatch' ? `${role.jobId}#${role.stepId}#${role.dispatchId}` : `${role.jobId}#${role.stepId}`);
  }

  private launchPending(key: string): boolean {
    return this.opts.governor?.describe(key).state === 'queued';
  }

  // Sends the round's one submit reminder as the step's next resume; false when none can be sent
  private remindSession(sessionId: string, reason: string): boolean {
    const role = this.roleBySession.get(sessionId);
    if (!role || role.role === 'orchestrator') return false;
    const step = this.opts.queue.get(role.jobId)?.steps.find((s) => s.id === role.stepId);
    if (!step) return false;
    const tool = this.submitToolFor(sessionId);
    const reminder = `Your turn ended without calling ${tool.primary} (or ${tool.fallback}). The step is waiting on it. `
      + 'Call it now with what this round produced. Ending the turn again without it fails the step.';
    const fail = (id: string) => (e: unknown) => {
      console.warn(`[work] submit reminder to ${sessionId.slice(0, 8)} failed: ${(e as Error).message ?? e}`);
      this.onStepFailed(role.jobId, id, reason);
    };
    if (role.role === 'dispatch') {
      void this.dispatchResume(role.jobId, role.stepId, role.dispatchId, reminder).catch(fail(role.dispatchId));
    } else if (step.type === 'orchestrated') {
      // Re-drive the silent round itself, so its own late submit is still accepted
      const round = step.pendingRound ?? {
        id: randomUUID(), action: step.boundAction ?? step.controller, delivered: step.lastDelivered,
        delivery: { id: randomUUID(), state: 'accepted' as const },
      };
      if (!step.pendingRound) this.mutateStep(role.jobId, role.stepId, (st) => st.type === 'orchestrated' ? { ...st, pendingRound: round } : st);
      void this.resumeControllerRound(role.jobId, role.stepId, round.action, round.note, round.id, true, reminder)
        .catch(fail(role.stepId));
    } else {
      void this.dispatchActionResume(role.jobId, role.stepId, false, reminder).catch(fail(role.stepId));
    }
    return true;
  }

  private reminderStale(sessionId: string): boolean {
    return !this.unresolvedFailable(sessionId) || this.opts.sessionManager.isWorking(sessionId);
  }

  private noteReminded(sessionId: string, action: string, jobId: string, stepId: string): void {
    this.remindedSessions.add(sessionId);
    this.opts.journalStore?.append({
      action, jobId, stepId, outcome: 'reprompted',
      lesson: `Ended a turn without ${this.submitToolFor(sessionId).primary}; the daemon had to remind it.`,
      at: this.ctx.now(),
    });
  }

  // Any tool call on the session proves it is still working, so a Stop that preceded it
  // did not end the round. Subagent calls count: they carry the parent's session id on the
  // PreToolUse hook, and while background agents run they are the *only* signal the parent
  // is still alive — its own stdout stays quiet (see SessionManager.startIdleTimer).
  noteSessionActivity(sessionId: string): void {
    this.cancelUnresolvedCheck(sessionId);
  }

  private cancelUnresolvedCheck(sessionId: string): void {
    const t = this.unresolvedTimers.get(sessionId);
    if (t) { clearTimeout(t); this.unresolvedTimers.delete(sessionId); }
  }

  // StopFailure: an API error ended this session's turn. Claude Code fires it INSTEAD of Stop,
  // so before this was wired the session stayed `working` and its job read Running forever.
  // Parks the session rather than failing its step — the turn died on credentials or capacity,
  // not on the work, and the session's context is what a resume continues from. Returns false
  // for a session that isn't a job's. Never arms the unresolved check, and cancels one a
  // preceding Stop armed: that check would fail the step as "ended without submitting output".
  onApiStop(sessionId: string, error: string): boolean {
    this.cancelUnresolvedCheck(sessionId);
    const role = this.roleBySession.get(sessionId);
    if (!role) return false;
    const stall: SessionStall = {
      sessionId, error, at: this.ctx.now(),
      ...(role.role !== 'orchestrator' ? { stepId: role.stepId } : {}),
      ...(role.role === 'dispatch' ? { dispatchId: role.dispatchId } : {}),
    };
    this.mutate(role.jobId, (j) => this.appendEvent(
      { ...j, stalls: [...currentStalls(j).filter((x) => x.sessionId !== sessionId), stall] },
      { kind: 'session_stalled', who: 'session', stepId: stall.stepId, body: error },
    ));
    return true;
  }

  // A real turn end on a stalled session means somebody (usually the user, typing into it)
  // already moved it on, so the stall no longer describes it.
  clearStall(sessionId: string): void {
    const jobId = this.roleBySession.get(sessionId)?.jobId;
    const j = jobId ? this.opts.queue.get(jobId) : undefined;
    if (!j?.stalls?.some((x) => x.sessionId === sessionId)) return;
    this.mutate(j.id, (jj) => ({ ...jj, stalls: currentStalls(jj).filter((x) => x.sessionId !== sessionId) }));
  }

  // Continues each stalled session where it stopped, through the same warm resume its role
  // already uses (a draft accept, a controller wake-up, a replan) — never a cold retry, which
  // would throw the session's context away. `only` narrows which stalls; the rest stay parked.
  // Returns how many resumed.
  resumeStalls(jobId: string, only?: (st: SessionStall) => boolean, who: JobEvent['who'] = 'user'): number {
    const j = this.opts.queue.get(jobId);
    if (!j) return 0;
    const live = currentStalls(j);
    const picked = live.filter((stall) => {
      const step = j.steps.find((s) => s.id === stall.stepId);
      return (!only || only(stall)) && (who === 'user' || step?.type !== 'orchestrated' || !step.pendingRound?.delivery);
    });
    if (!picked.length) {
      if ((j.stalls?.length ?? 0) !== live.length) this.mutate(jobId, (jj) => ({ ...jj, stalls: live }));
      return 0;
    }
    this.mutate(jobId, (jj) => this.appendEvent(
      { ...jj, stalls: live.filter((x) => !picked.includes(x)) },
      { kind: 'session_resumed', who, body: [...new Set(picked.map((x) => x.error))].join(', ') },
    ));
    for (const st of picked) {
      const resumed = !st.stepId ? this.resumeOrchestratorSession(jobId, st.sessionId, who === 'user')
        : st.dispatchId ? this.dispatchResume(jobId, st.stepId, st.dispatchId)
        : this.resumeStepSession(jobId, st.stepId, who === 'user');
      void resumed.catch((e) => console.warn(`[work] resuming stalled session ${st.sessionId.slice(0, 8)} failed: ${(e as Error).message}`));
    }
    return picked.length;
  }

  private resumeStepSession(jobId: string, stepId: string, userInitiated: boolean): Promise<void> {
    const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    return s?.type === 'orchestrated'
      ? this.resumeControllerRound(jobId, stepId, s.pendingRound?.action ?? s.boundAction, s.pendingRound?.note, s.pendingRound?.id, userInitiated)
      : this.dispatchActionResume(jobId, stepId, userInitiated);
  }

  // After a sign-in: every job's auth stalls resume on their own, which is what the sign-in
  // card has always promised ("running sessions were reloaded") and nothing actually did.
  resumeAuthStalls(): number {
    let n = 0;
    for (const j of this.opts.queue.list()) n += this.resumeStalls(j.id, (st) => AUTH_STOP_ERRORS.has(st.error), 'system');
    return n;
  }

  // The orchestrator's envelope is still on disk at its fixed path, so re-invoking the action
  // re-reads the same mode it was planning in. Rebinds role/action like replan does: both maps
  // are in-memory and don't survive a daemon restart.
  // Through the governor like every other daemon-started turn, so an automatic resume (after a
  // sign-in) waits out a paused queue; the user's own Resume click fires regardless.
  private async resumeOrchestratorSession(jobId: string, sessionId: string, userInitiated: boolean): Promise<void> {
    const actionName = this.opts.queue.get(jobId)?.orchestratorAction ?? 'meta.orchestrate';
    this.submitLaunch({
      key: `${jobId}#orchestrator`, jobId, sessionId, action: actionName, label: 'resume',
      ...(userInitiated ? { userInitiated: true } : {}),
      run: () => {
        this.roleBySession.set(sessionId, { role: 'orchestrator', jobId });
        this.bindAction(sessionId, actionName);
        const envelopePath = join(this.ctx.jobsDir, jobId, 'orchestrator', 'envelope.json');
        const job = this.opts.queue.get(jobId);
        if (job) writeJobSnapshot(this.ctx.jobsDir, job);
        // An envelope written before jobs moved to SQLite still names the frozen jobs/<id>.json.
        repointEnvelopeJobFile(envelopePath, this.opts.queue.jobFile(jobId));
        this.opts.sessionManager.sendOrResume(
          sessionId,
          this.orchestratorCwd(),
          { text: `/${actionName}` },
          { OUTPOST_ENVELOPE: envelopePath, JOB_ID: jobId },
        );
        return true;
      },
    });
  }

  // The step behind `sessionId`, when a turn ending without a submit_* call would be a
  // genuine hang. Undefined when the session isn't a step's, or when ending the turn is
  // legitimate for the state it's in.
  private unresolvedFailable(sessionId: string): { jobId: string; stepId: string } | undefined {
    if (this.opts.sessionManager.runtimeSwitchPending?.(sessionId)) return undefined;
    // The user is driving: a turn ending without a submit is a reply waiting on their next
    // message, not a hang. It can't disarm itself the way autopilot does either —
    // noteSessionActivity fires on tool calls, and a conversational reply makes none.
    if (this.opts.interactive?.isInteractive(sessionId)) return undefined;
    const role = this.roleBySession.get(sessionId);
    if (!role) return undefined;
    if (role.role === 'dispatch') {
      const j = this.opts.queue.get(role.jobId);
      const step = j?.steps.find((s) => s.id === role.stepId);
      if (step?.type !== 'orchestrated') return undefined;
      const d = step.dispatches.find((x) => x.id === role.dispatchId);
      if (!d || d.sessionId !== sessionId || d.status !== 'running') return undefined;
      // Route to the dispatch, not the parent step: onStepFailed checks a dispatchId
      // against every orchestrated step's dispatches before falling back to a plain
      // step lookup (see findDispatch/settleDispatch) — the parent step must not fail
      // just because one of its children hung.
      return { jobId: role.jobId, stepId: role.dispatchId };
    }
    if (role.role !== 'step') return undefined;
    const j = this.opts.queue.get(role.jobId);
    if (!j) return undefined;
    const step = j.steps.find((s) => s.id === role.stepId);
    if (!step) return undefined;
    // Deferring the check opens a window the edge-triggered version didn't have: the step
    // can be retried (fresh session, state reset to speccing) while a check armed by the
    // old session is still pending. That check is owed by a round that no longer exists.
    if (step.sessionId !== sessionId) return undefined;
    // A Stop on a conversational step is the user's turn, not a hang.
    if (this.isConversationalStep(role.jobId, step.id)) return undefined;
    // A pending (unapproved) draft is always a legitimate turn end, whichever raiser and
    // whichever top-level state it leaves the step in — the raiser is waiting on the user,
    // not hung.
    if (step.drafts?.some((d) => !d.approvedAt)) return undefined;
    // A write-draft action's draft turn ends by submitting a draft and parking for approval
    // (submit_write_draft → gate_pending_approval). That's a legitimate turn end, not a
    // hang — don't fail it. The commit/redraft turns run when the user acts.
    if (step.type === 'action' && step.state === 'gate_pending_approval') return undefined;
    // A parked controller (waiting on an event, or on the user's gate decision) legitimately
    // ends its turn without submitting again until deliverInbox/resolveStepGate resumes it.
    if (step.type === 'orchestrated' && (step.state === 'waiting' || step.state === 'gate_pending_approval')) return undefined;
    if (isTerminalStep(step)) return undefined;
    return { jobId: role.jobId, stepId: role.stepId };
  }

  constructor(private readonly opts: WorkEngineOpts) {
    this.conversationalHost.decisions = opts.decisions;
    this.ctx = {
      jobsDir: opts.jobsDir,
      newId: opts.newId ?? (() => randomUUID()),
      now: opts.now ?? (() => Date.now()),
      actionRegistry: opts.actionRegistry,
      isInteractive: (id) => opts.interactive?.isInteractive(id) ?? false,
      preapprovalDefaults: opts.preapprovalDefaults,
      prReviewers: opts.prReviewers,
    };
    this.compactor = new ControllerCompactor({
      isParkedController: (sid) => this.isParkedController(sid),
      mayCompact: () => {
        if (opts.hostCompacts?.() === false) return false;
        const g = opts.governor?.summary();
        return !g || (!g.paused && (!g.blocker || g.ignoreBudgetUntil !== null));
      },
      isLive: (sid) => opts.sessionManager.isLive(sid),
      isWorking: (sid) => opts.sessionManager.isWorking(sid),
      runtimeOf: (sid) => opts.sessionManager.runtimeOf?.(sid) ?? 'claude',
      sendTurn: (sid, turn) => opts.sessionManager.sendTurn(sid, turn),
      close: (sid) => opts.sessionManager.close(sid, 'idle'),
      contextTokens: (sid) => opts.contextTokensFor?.(sid),
      endTurn: (sid) => opts.endTurn?.(sid),
      // A round awaiting the compaction already owns the next turn; delivering too would race it
      onSettled: (sid) => { if (!this.hasPendingRound(sid)) this.redeliverAtTurnEnd(sid); },
    });
    // A child job's every change may settle its parent's meta.job step.
    opts.queue.subscribe((ev) => {
      if (ev.kind === 'upsert' && ev.job.parentRef) this.tickParentSoon(ev.job.parentRef.jobId);
    });
  }

  async tick(jobId?: string): Promise<void> {
    if (jobId) { await this.tickSafe(jobId); return; }
    for (const j of this.opts.queue.list()) await this.tickSafe(j.id);
  }

  // Boot and session-host attach reconciliation lives in restart-reconcile.ts; these bind it to the engine.
  reconcileInterruptedSteps(): void {
    reconcileBoot(this.restartHost());
    reconcileSessions(this.restartHost());
  }

  reconcileBootState(): void {
    reconcileBoot(this.restartHost());
  }

  reconcileHostSessions(live: ReadonlySet<string>): void {
    reconcileSessions(this.restartHost(), live);
  }

  stallIdleSessions(idle: ReadonlySet<string>): void {
    stallIdle(this.restartHost(), idle);
  }

  // A restart the daemon chose, at a moment nothing was mid-turn, left no call half-decided — so unlike a crash it resumes itself.
  resumeLostSince(since: number): number {
    let n = 0;
    for (const { jobId, stepId } of jobsLostSince(this.opts.queue.list(), since)) {
      try {
        this.onStepResume(jobId, stepId, 'system');
        n++;
      } catch {
        // Another failure in the job blocks Resume; the user settles it.
      }
    }
    return n;
  }

  rehydrateSessionBindings(): void {
    rehydrateBindings(this.restartHost());
  }

  ownedSessionIds(): Map<string, { key?: string; cwd?: string }> {
    return ownedSessionIds(this.opts.queue.list());
  }

  private restartHost(): RestartHost {
    return {
      jobs: () => this.opts.queue.list(),
      mutateStep: (jobId, stepId, fn) => this.mutateStep(jobId, stepId, fn),
      appendEvent: (jobId, evt) => { this.mutate(jobId, (j) => this.appendEvent(j, evt)); },
      applyPrFacts: (jobId, stepId, facts) => this.applyPrFacts(jobId, stepId, facts),
      failDispatch: (jobId, stepId, dispatchId, failure) => this.settleDispatch(jobId, stepId, dispatchId, 'failed', { failure }),
      closeSession: (sessionId) => { void this.closeSessions([sessionId]); },
      onRuntimeSwitched: (sessionId) => this.onRuntimeSwitched(sessionId, true),
      failStep: (jobId, stepId, reason) => this.onStepFailed(jobId, stepId, reason, { journal: false, resumable: true }),
      stall: (sessionId, reason) => { this.onApiStop(sessionId, reason); },
      dropReview: (jobId) => { this.mutate(jobId, (j) => ({ ...j, reviewingStepId: undefined })); },
      isConversational: (jobId, stepId) => this.isConversationalStep(jobId, stepId),
      isInteractive: (sessionId) => !!this.opts.interactive?.isInteractive(sessionId),
      runtimeVersion: (sessionId) => this.opts.sessionManager.runtimeVersion?.(sessionId),
      stepLabel: (jobId, stepId) => this.stepLabel(jobId, stepId),
      bindSession: (sessionId, role, action) => { this.roleBySession.set(sessionId, role); this.bindAction(sessionId, action); },
      stampActionSession: (sessionId, action, title) => this.stampActionSession(sessionId, action, title),
      actionNameForStep,
      now: () => this.ctx.now(),
    };
  }

  // Linear writes run off the tick. The writer retries a transient failure for up to an hour and
  // a half, and an awaited write held this job's own reaping — and, on the startup tick, which
  // walks the queue one job at a time, every job behind it — for that long. `linearInFlight`
  // keeps a tick that lands mid-retry from starting the same write twice. Nothing is marked until
  // a write lands, so one that finally fails is simply re-emitted by a later tick.
  private syncLinear(jobId: string, issue: string, t: Extract<JobTransition, { kind: 'mark-linear-state' | 'link-linear-pr' }>): void {
    const key = `${jobId}:${t.kind === 'link-linear-pr' ? t.prUrl : t.state}`;
    if (this.linearInFlight.has(key)) return;
    this.linearInFlight.add(key);
    const write = t.kind === 'link-linear-pr'
      ? this.opts.linearWriter.linkPr(issue, t.prUrl).then(() => this.mutate(jobId, (jj) =>
        (jj.linearLinkedPrs ?? []).includes(t.prUrl) ? jj : { ...jj, linearLinkedPrs: [...(jj.linearLinkedPrs ?? []), t.prUrl] }))
      : this.opts.linearWriter.setState(issue, t.state).then(() => this.mutate(jobId, (jj) =>
        ({ ...jj, linearStateMarked: { ...jj.linearStateMarked, [t.state]: true } })));
    void write
      .catch((e) => console.warn(`[work] Linear ${t.kind}(${jobId}, ${t.kind === 'link-linear-pr' ? t.prUrl : t.state}) failed; a later tick retries: ${(e as Error).message}`))
      .finally(() => this.linearInFlight.delete(key));
  }

  // Never let a per-job tick failure bubble to `void orchestrator.tick()` —
  // Node treats an unhandled rejection as fatal and launchd will crashloop.
  private async tickSafe(jobId: string): Promise<void> {
    try {
      await this.tickOne(jobId);
    } catch (e) {
      console.error(`[work] tickOne(${jobId}) threw: ${(e as Error).stack ?? e}`);
    }
  }

  // A crash fires no Stop hook, so without this a step whose subprocess died stays `running` forever.
  // Returns true when the exit handed a live conversational step back to the user: the caller
  // owes them the same "needs you" push a Stop would have sent.
  onSessionExit(sessionId: string, code: number | null, exit: SessionExit): boolean {
    this.compactor.abandon(sessionId);
    if (!exit.expected) this.remindedSessions.delete(sessionId);
    if (exit.expected === 'runtime-switch' || !exit.expected) this.owedStaleStops.delete(sessionId);
    if (exit.expected) return false;
    // Left `running`, the card says Claude is replying and Approve stays disabled forever; the
    // user's next message resumes the conversation through sendOrResume.
    if (this.onConversationalTurnEnded(sessionId)) return true;
    if (handBackRevisedDraft(this.draftHost(), this.roleBySession.get(sessionId), sessionId)) this.cancelUnresolvedCheck(sessionId);
    const target = this.unresolvedFailable(sessionId);
    if (!target) return false;
    this.cancelUnresolvedCheck(sessionId);
    const tail = exit.stderrTail.trim().split('\n').slice(-5).join('\n');
    this.onStepFailed(target.jobId, target.stepId,
      `session exited unexpectedly (code ${code ?? 'none'})${tail ? `: ${tail}` : ''}`, { journal: false });
    return false;
  }

  private async tickOne(jobId: string): Promise<void> {
    if (!this.opts.queue.get(jobId)) return;
    this.syncChildSteps(jobId);
    let j = this.opts.queue.get(jobId)!;

    // A `failed` job is a halt, not a grave. `failed` is set the moment any step
    // carries a failure (decideJobTransitions), so once every failure has cleared —
    // the failing step was retried, merged, or otherwise recovered — lift the halt
    // and let the plan settle to done/executing. Retry paths flip this explicitly;
    // this catches recoveries that don't (squash-to-base, PR-watcher merge).
    if (j.state === 'failed' && !j.steps.some((s) => !s.cancelled && s.failure)) {
      this.mutate(jobId, (jj) => this.appendEvent({ ...jj, state: 'executing' }, {
        kind: 'state_changed', who: 'orchestrator', body: 'resumed: failing step recovered',
      }));
      j = this.opts.queue.get(jobId) ?? j;
    }

    // Per-step review: once a group has fully settled, run the orchestrator once
    // (via a step-review session) before advancing or marking done. Entry-agnostic
    // — fires no matter which path settled the step (action resolve, PR merge,
    // watcher). The spawn flips state to 'planning', so a re-entrant tick before
    // the orchestrator answers is a no-op here (owesStepReview requires executing).
    const reviewStepId = owesStepReview(j);
    if (reviewStepId) {
      const owed = j.steps.find((s) => s.id === reviewStepId);
      if (owed && projectLandingSlug(owed)) this.startProjectWave(jobId, reviewStepId);
      else this.spawnStepReviewSession(jobId, reviewStepId);
      return;
    }

    const transitions = decideJobTransitions(j);
    let markedDone = false;
    let markedFailed = false;
    for (const t of transitions) {
      if (t.kind === 'mark-done') {
        this.mutate(jobId, (jj) => this.appendEvent(
          { ...jj, state: 'done', steps: this.stopJobDispatches(jj.steps, 'job marked done') },
          { kind: 'state_changed', who: 'orchestrator', body: 'all steps resolved' },
        ));
        markedDone = true;
      } else if (t.kind === 'mark-failed') {
        this.mutate(jobId, (jj) => this.appendEvent({ ...jj, state: 'failed' }, { kind: 'state_changed', who: 'orchestrator', body: 'halted: a step failed' }));
        markedFailed = true;
      } else {
        const issue = linearIssueRef(j);
        if (issue) this.syncLinear(jobId, issue, t);
      }
    }
    // A job that completes on its own reaps what the manual paths (markJobDone / abandon /
    // delete / reset) already reap. Without this, organic completion strands every worktree
    // whose step didn't exit through the controller's `resolve` move — an action step never
    // archives per-step at all, and a PR step ending `merged` doesn't either.
    // `mark-failed` is deliberately excluded: a failed job is a halt, not a grave (see the
    // recovery branch at the top of this method), and its worktrees are what a retry resumes into.
    if (markedDone) {
      const done = this.opts.queue.get(jobId);
      if (done) {
        try { await this.terminateJobResources(done); }
        catch (e) { console.error(`[work] reap ${jobId}: ${(e as Error).message}`); }
      }
    }
    if (markedDone || markedFailed) return;

    const actions = decide(this.opts.queue.get(jobId) ?? j, this.ctx);
    for (const action of actions) await this.execute(action);
  }

  private async execute(a: Action): Promise<void> {
    switch (a.kind) {
      case 'spawn-session':
        await this.spawnStepSession(a.jobId, a.stepId, a.envelopePath);
        break;
      case 'spawn-orchestrator':
        await this.spawnOrchestratorSession(a.jobId, a.mode, a.envelopePath, 'meta.orchestrate');
        break;
      case 'arm-start-delay':
        this.armStartDelay(a.jobId, a.stepId);
        break;
      case 'enter-wait':
        this.enterWait(a.jobId, a.stepId);
        break;
      case 'resolve-wait':
        this.resolveWaitTimer(a.jobId, a.stepId);
        break;
      case 'start-session':
        await this.startSessionStep(a.jobId, a.stepId);
        break;
      case 'start-child-job':
        this.startChildJob(a.jobId, a.stepId);
        break;
      case 'deliver-inbox':
        deliverInbox(this.orchestratedHost(), a.jobId, a.stepId);
        this.syncOrchestratedWake(a.jobId, a.stepId);
        break;
      case 'write-linear-in-progress':
      case 'write-linear-in-review':
      case 'write-linear-done':
        // Linear writes are handled by tickOne directly.
        break;
    }
  }

  // ─────────────────────────────────────────────────────────
  // Public entry points (called by Linear poller, hook server,
  // PWA server, pr-watcher).
  // ─────────────────────────────────────────────────────────

  createJob(input: {
    source: JobRecord['source'];
    title: string;
    description: string;
    externalRef?: JobRecord['externalRef'];
    dedupeKey?: string;
    id?: string;
    autoPlan?: boolean;
    highPriority?: boolean;
    preapprovals?: Preapprovals;
    planReview?: PlanReviewMode;
    runtime?: RuntimeId;
    parentRef?: JobRecord['parentRef'];
  }): JobRecord {
    const id = input.id ?? this.ctx.newId();
    const now = this.ctx.now();
    const j: JobRecord = {
      id,
      source: input.source,
      dedupeKey: input.dedupeKey,
      title: input.title,
      description: input.description,
      externalRef: input.externalRef,
      ...(input.highPriority ? { highPriority: true } : {}),
      ...(input.preapprovals ? { preapprovals: input.preapprovals } : {}),
      ...(input.planReview ? { planReview: input.planReview } : {}),
      ...(input.runtime ? { runtime: input.runtime } : {}),
      ...(input.parentRef ? { parentRef: input.parentRef } : {}),
      specGateMigrated: true,
      dismissMigrated: true,
      state: 'planning',
      steps: [],
      events: [{ id: this.ctx.newId(), at: now, kind: 'created', who: input.source === 'linear' ? 'linear-poller' : 'user' }],
      createdAt: now,
      updatedAt: now,
    };
    this.opts.queue.upsert(j);
    if (input.autoPlan) void this.spawnInitialOrchestrator(j, 'meta.orchestrate');
    return j;
  }

  // Single entry point for externally-sourced jobs (Linear script, other job-source scripts,
  // native watchers). Idempotent on dedupeKey: a key that already maps to a job no-ops and
  // returns that job (issue triaged once → never re-enqueued, even after it's done), rather
  // than spawning a duplicate on the next poll tick.
  createExternalJob(input: {
    source: string;
    title: string;
    body?: string;
    dedupeKey?: string;
    externalRef?: JobRecord['externalRef'];
    autoPlan?: boolean;
    highPriority?: boolean;
  }): { jobId: string; created: boolean } {
    // dedupeKey doubles as the job id below, which becomes a filesystem path component
    // (jobFile in work-queue.ts, writeEnvelope's jobsDir/jobId dir) — reject anything that
    // could traverse out of jobsDir, mirroring worktree-manager.ts's sessionId/branch guards.
    if (input.dedupeKey !== undefined) {
      if (!DEDUPE_KEY_RE.test(input.dedupeKey) || input.dedupeKey.includes('..')) {
        throw new Error(`invalid dedupeKey: must be a path-safe token (alphanumeric, dot, dash, underscore; no "..")`);
      }
    }
    if (input.dedupeKey) {
      const existing = this.opts.queue.get(input.dedupeKey);
      if (existing) return { jobId: existing.id, created: false };
    }
    const job = this.createJob({
      source: input.source,
      id: input.dedupeKey,               // dedupeKey doubles as the deterministic job id (as Linear does today)
      dedupeKey: input.dedupeKey,
      title: input.title,
      description: input.body ?? '',
      externalRef: input.externalRef,
      autoPlan: input.autoPlan ?? true,
      ...(input.highPriority ? { highPriority: true } : {}),
    });
    return { jobId: job.id, created: true };
  }

  // Explicit launcher — user clicks "Launch orchestrator" on a job that has no plan yet.
  async launchOrchestrator(jobId: string, context?: string): Promise<void> {
    const j = this.opts.queue.get(jobId);
    if (!j) return;
    if (j.steps.length > 0) return; // use reopenOrchestrator for amendments
    await this.spawnInitialOrchestrator(j, 'meta.orchestrate', context, { userInitiated: true });
  }

  // ─────────────────────────────────────────────────────────
  // Token-launch queue (LaunchGovernor) integration.
  // ─────────────────────────────────────────────────────────

  // Routes an autonomous launch through the governor. The actual spawn/send AND the
  // mutation that records the session id live in `run` — a parked (queued, not yet fired)
  // launch must leave the job/step looking un-started (orchestratorSessionId / step.sessionId
  // unset) so decide() + reconcilePendingLaunches recreate it after a daemon restart.
  private readonly pendingBindings = new Map<string, string>();
  private readonly terminatingJobs = new Set<string>();
  private readonly acceptingDrafts = new Set<string>();
  private readonly postingReplies = new Set<string>();

  private submitLaunch(o: {
    key: string; jobId: string; stepId?: string; sessionId: string;
    action: string; label?: string; run: () => boolean;
    // Explicit user action (Launch orchestrator / replan / redraft). Fires immediately,
    // bypassing the headroom + concurrency gate — a manual run must always start.
    userInitiated?: boolean;
  }): void {
    this.pendingBindings.set(o.sessionId, o.action);
    const run = () => {
      const switching = this.opts.sessionManager.runtimeSwitchPending?.(o.sessionId);
      if (switching) {
        void switching.catch(() => {}).then(() => this.submitLaunch(o));
        return false;
      }
      this.pendingBindings.delete(o.sessionId);
      return o.run();
    };
    const gov = this.opts.governor;
    if (!gov) { run(); return; }  // no governor wired (unit harnesses) → fire synchronously
    const job = this.opts.queue.get(o.jobId);
    const priority: LaunchPriority = o.userInitiated ? 'user'
      : (job?.highPriority || isReactiveAction(o.action)) ? 'immediate' : 'queued';
    const jobInProgress = !!job && job.steps.some((s) => !!s.sessionId || handlerFor(s).isResolved(s));
    const resuming = o.stepId
      ? !!job?.steps.find((s) => s.id === o.stepId)?.sessionId
      : !!job?.orchestratorSessionId;
    gov.submit({
      key: o.key, jobId: o.jobId, stepId: o.stepId, sessionId: o.sessionId,
      priority, enqueuedAt: this.ctx.now(), jobInProgress, resuming,
      ...(o.label ? { label: o.label } : {}),
      run,
    });
  }

  // Force-fires the specific parked launch for a job's orchestrator (no stepId) or a step
  // (stepId given), bypassing the headroom/slot gate. False if nothing was parked there.
  launchQueueSummary(): LaunchQueueSummary {
    return this.opts.governor?.summary() ?? { paused: false, updatePaused: false, parked: 0, reason: null, opensAt: null, active: 0, slots: 0, blocker: null, ignoreBudgetUntil: null };
  }

  setLaunchQueuePaused(paused: boolean): void {
    this.opts.governor?.setPaused(paused);
  }

  ignoreLaunchBudget(ms: number): void {
    this.opts.governor?.ignoreBudget(ms);
  }

  launchAllQueued(): number {
    return this.opts.governor?.forceFireAll() ?? 0;
  }

  launchNow(jobId: string, stepId?: string): boolean {
    return this.opts.governor?.forceFire(stepId ? `${jobId}#${stepId}` : `${jobId}#orchestrator`) ?? false;
  }

  // Toggles a job's high-priority flag. Turning it on fires any of the job's parked launches
  // immediately (they were queued behind token headroom / a busy slot).
  setHighPriority(jobId: string, value: boolean): void {
    const j = this.opts.queue.get(jobId);
    if (!j || (j.highPriority ?? false) === value) return;
    this.mutate(jobId, (jj) => this.appendEvent({ ...jj, highPriority: value }, {
      kind: 'state_changed', who: 'user',
      body: value ? 'marked high-priority — launches bypass the token queue' : 'cleared high-priority',
    }));
    if (value) this.opts.governor?.forceFireJob(jobId);
  }

  hasProjectSteps(jobId: string): boolean {
    const j = this.opts.queue.get(jobId);
    return !!j?.steps.some((s) => s.type === 'action' && this.conversationalHost.projectSpec(s.action));
  }

  // Asks the next project spec step to pause for the user even when nothing else would stop it.
  setSteer(jobId: string, on: boolean): boolean {
    if (!this.opts.queue.get(jobId)) return false;
    this.mutate(jobId, (j) => {
      const next: JobRecord = { ...j };
      if (on) next.steerNext = true; else delete next.steerNext;
      return this.appendEvent(next, { kind: 'state_changed', who: 'user', body: on ? 'steer armed' : 'steer cleared' });
    });
    return true;
  }

  // Launch-queue status for a job's orchestrator and each of its steps (PWA consumes this).
  // A step's own key covers a launch of the controller itself; a fan-out child is parked under
  // `${jobId}#${stepId}#${dispatchId}`, which nothing used to ask about — so the one step whose
  // work was sitting behind a busy slot rendered as idle, while its card went on quoting the
  // `waitingOn.reason` written when the fan-out began. Fold the children in so the step reports
  // the queue it is actually in. Its own launch wins: that is the controller, not a child of it.
  launchStatusFor(job: JobRecord): { job: LaunchState; steps: Record<string, LaunchState> } {
    const gov = this.opts.governor;
    const idle: LaunchState = { state: 'idle' };
    const steps: Record<string, LaunchState> = {};
    for (const s of job.steps) {
      let state = gov ? gov.describe(`${job.id}#${s.id}`) : idle;
      if (gov && state.state === 'idle' && s.type === 'orchestrated') {
        for (const d of s.dispatches) {
          const child = gov.describe(`${job.id}#${s.id}#${d.id}`);
          if (child.state !== 'idle') { state = child; break; }
        }
      }
      steps[s.id] = state;
    }
    return { job: gov ? gov.describe(`${job.id}#orchestrator`) : idle, steps };
  }

  // Frees the governor slot a finished turn held, then drains any launch it unblocked.
  // Called UNCONDITIONALLY from the daemon Stop hook — deliberately NOT from onSessionTurnEnded,
  // which early-returns for orchestrator sessions (leaking their slot) and is skipped entirely
  // on a stale/superseded Stop (deadlocking a queued follow-up round behind the un-freed slot).
  releaseLaunchSlot(sessionId: string): void {
    this.opts.governor?.turnEnded(sessionId);
  }

  // A quiet PR pushes nothing, so a held batch whose one-shot timer was lost would otherwise sit forever
  redeliverParked(): void {
    for (const j of this.opts.queue.list()) {
      if (!this.jobAcceptsStepWork(j.id)) continue;
      for (const s of j.steps) {
        if (s.type !== 'orchestrated' || s.cancelled || s.failure || s.state !== 'waiting' || !s.inbox.length) continue;
        if (s.sessionId && this.opts.interactive?.isInteractive(s.sessionId)) continue;
        deliverInbox(this.orchestratedHost(), j.id, s.id);
      }
    }
  }

  // Re-runs delivery at a controller's turn end: deliverInbox neither delivers nor arms a hold mid-turn
  onControllerTurnEnded(sessionId: string): void {
    if (this.redeliverAtTurnEnd(sessionId)) this.compactor.noteTurnEnded(sessionId);
  }

  compactionOwnsTurn(sessionId: string): boolean {
    return this.compactor.ownsTurn(sessionId);
  }

  settleCompaction(sessionId: string, why: string): void {
    this.compactor.settle(sessionId, why);
  }

  noteTurnStart(sessionId: string): void {
    this.compactor.noteTurnStart(sessionId);
  }

  private redeliverAtTurnEnd(sessionId: string): boolean {
    const role = this.roleBySession.get(sessionId);
    if (role?.role !== 'step' || !this.jobAcceptsStepWork(role.jobId)) return false;
    const s = this.orchestratedHost().getStep(role.jobId, role.stepId);
    if (!s || s.sessionId !== sessionId || s.state === 'running') return false;
    deliverInbox(this.orchestratedHost(), role.jobId, role.stepId);
    this.syncOrchestratedWake(role.jobId, role.stepId);
    return true;
  }

  private hasPendingRound(sessionId: string): boolean {
    const role = this.roleBySession.get(sessionId);
    return role?.role === 'step' && !!this.orchestratedHost().getStep(role.jobId, role.stepId)?.pendingRound;
  }

  private isParkedController(sessionId: string): boolean {
    const role = this.roleBySession.get(sessionId);
    if (role?.role !== 'step' || !this.jobAcceptsStepWork(role.jobId)) return false;
    const s = this.orchestratedHost().getStep(role.jobId, role.stepId);
    if (!s || s.sessionId !== sessionId || isTerminalStep(s) || s.pendingRound) return false;
    if (s.state !== 'waiting' && s.state !== 'gate_pending_approval') return false;
    if (s.dispatches.some((d) => d.status === 'queued' || d.status === 'running' || d.status === 'awaiting_approval')) return false;
    return !this.opts.interactive?.isInteractive(sessionId);
  }

  // Startup recovery: re-submit the initial orchestrator for any job stuck in `planning` with
  // no orchestrator session — its launch was parked (never fired) when the daemon stopped.
  // Executing jobs recover via the daemon's existing tick()/decide() re-emit for sessionless
  // active-group steps, which now route through submitLaunch — no duplication needed here.
  //
  // A step-review is the exception that needs clearing rather than re-launching: its session
  // died with the previous process, so the gate would block every dispatch forever. Drop it
  // and let owesStepReview re-fire on the next tick, which spawns a fresh review. Under the
  // session host it may have survived (`keepReviews`), and the attach drops it only if it didn't.
  //
  // A `queued` dispatch is the case decide() cannot cover, because a dispatch is not a step:
  // its parent controller is parked in `waiting`, so decide() correctly leaves the step alone
  // and nothing re-emits the child. `queued` means only that its launch closure sat in the
  // governor's in-memory map when the process ended — the flip to `running` happens inside that
  // closure — so it strands in a state no one re-drives while untilAllDispatchesDone holds the
  // controller open forever. One review step waited 44 days that way. Re-driven rather than
  // failed (reconcileInterruptedSteps' treatment for the `running` orphan): this one never ran,
  // so there is nothing to recover from and no reason to spend one of its attempts.
  reconcilePendingLaunches(keepReviews = false): void {
    for (const j of this.opts.queue.list()) {
      if (j.reviewingStepId && !keepReviews) {
        this.mutate(j.id, (jj) => ({ ...jj, reviewingStepId: undefined }));
      }
      if (j.state === 'planning' && !j.orchestratorSessionId) {
        void this.spawnInitialOrchestrator(j, j.orchestratorAction ?? 'meta.orchestrate');
      }
      if (j.state === 'done' || j.state === 'abandoned') continue;
      for (const s of j.steps) {
        if (s.type !== 'orchestrated' || isTerminalStep(s)) continue;
        const round = s.pendingRound;
        // Driven sessions too: a round never delivered refuses every move after hand-back
        if (s.sessionId && s.state === 'running' && round && !round.delivery) {
          const sessionId = s.sessionId;
          void this.resumeControllerRound(j.id, s.id, round.action, round.note, round.id)
            .catch((error) => this.onApiStop(sessionId, (error as Error).message));
        }
        for (const d of s.dispatches) {
          if (d.status === 'running' && d.pipeline) advanceReviewPipeline(this.reviewPipelineHost(), j.id, s.id, d.id);
          if (d.status !== 'queued') continue;
          void this.spawnDispatchSession(j.id, s.id, d).catch((e) =>
            console.error(`[work] re-driving dispatch ${d.id} on ${j.id}: ${(e as Error).message}`));
        }
      }
    }
  }

  dismissJob(jobId: string): 'ok' | 'not-found' | 'not-finished' {
    const j = this.opts.queue.get(jobId);
    if (!j) return 'not-found';
    if (j.state !== 'done' && j.state !== 'failed') return 'not-finished';
    this.mutate(jobId, (jj) => ({ ...jj, dismissedAt: this.ctx.now() }));
    return 'ok';
  }

  async abandonJob(jobId: string): Promise<void> {
    const j = this.opts.queue.get(jobId);
    if (!j) return;
    await this.terminateJobResources(j);
    this.mutate(jobId, (jj) => this.appendEvent(
      { ...jj, state: 'abandoned', steps: this.stopJobDispatches(jj.steps, 'job abandoned') },
      { kind: 'abandoned', who: 'user' },
    ));
    await this.releaseChildren(j);
  }

  // terminateJobResources closes these sessions; only the records would be left claiming to run
  private stopJobDispatches(steps: Step[], reason: string): Step[] {
    return steps.map((s) => s.type === 'orchestrated' ? this.stopStepDispatches(s, reason) : s);
  }

  // Nobody is left to approve a pending draft once its step or job stopped
  private stopStepDispatches(s: OrchestratedStep, reason: string, spare?: (d: Dispatch) => boolean): OrchestratedStep {
    return {
      ...s,
      dispatches: stopLiveDispatches(s.dispatches, this.ctx.now(), reason, spare),
      drafts: (s.drafts ?? []).filter((d) => !!d.approvedAt),
    };
  }

  private spareApprovedWrites(drafts: WriteDraft[] | undefined): (d: Dispatch) => boolean {
    return runsApprovedWrite(drafts, (id) => this.opts.sessionManager.isWorking(id));
  }

  // Settle a job as done by hand — the work finished outside Outpost (CI fixed manually,
  // PR merged by someone else, the task turned out to be a no-op). Unfinished steps are
  // cancelled rather than left frozen so a `done` job never contains a step still claiming
  // to be mid-flight. That also makes allStepsResolved() true, so the Linear done-write
  // rides the same mark-linear-state transition organic completion uses — hence the tick
  // rather than a second setState call here.
  async markJobDone(
    jobId: string,
    by: { who: 'user' | 'system'; body: string } = { who: 'user', body: 'marked done by user' },
  ): Promise<void> {
    const j = this.opts.queue.get(jobId);
    if (!j) return;
    if (j.state === 'done') return;
    await this.terminateJobResources(j);
    const now = this.ctx.now();
    this.mutate(jobId, (jj) => this.appendEvent({
      ...jj,
      state: 'done',
      steps: this.stopJobDispatches(jj.steps, 'job marked done').map((s) => (s.cancelled || handlerFor(s).isResolved(s)
        ? s
        : ({ ...s, cancelled: true, updatedAt: now } as Step))),
    }, { kind: 'state_changed', ...by }));
    await this.releaseChildren(j);
    void this.tickOne(jobId);
  }

  async deleteJob(jobId: string): Promise<void> {
    const j = this.opts.queue.get(jobId);
    if (!j) return;
    if (j.source !== 'manual') throw new Error('only manual jobs can be deleted');
    this.terminatingJobs.add(j.id);
    try {
      await this.releaseChildren(j);
      await this.terminateJobResources(j);
    } finally { this.terminatingJobs.delete(j.id); }
    this.opts.queue.delete(jobId);
    if (j.parentRef) this.tickParentSoon(j.parentRef.jobId);
  }

  // Close any live sessions bound to this job and archive every worktree it owns.
  // Archive (not remove) so JSONL transcripts survive for review.
  private async terminateJobResources(j: JobRecord): Promise<void> {
    // A review stage settling during teardown's awaits would otherwise spawn sessions nothing closes
    this.terminatingJobs.add(j.id);
    try { await this.releaseJobResources(j); } finally { this.terminatingJobs.delete(j.id); }
  }

  private async releaseJobResources(j: JobRecord): Promise<void> {
    // Drop any parked launches for this job so a later drain can't resurrect it after
    // abandon/delete/reset. Live sessions are closed below.
    this.opts.governor?.cancel(j.id);
    const sessionIds = new Set<string>();
    if (j.orchestratorSessionId) sessionIds.add(j.orchestratorSessionId);
    for (const s of j.steps) {
      if (s.sessionId) sessionIds.add(s.sessionId);
      // Its readonly worktree is archived below; a session left running would sit in a deleted cwd.
      if (s.type === 'action' && s.manualSession) sessionIds.add(s.manualSession.id);
      // Dispatch children aren't in job.steps and don't carry a top-level sessionId —
      // without this a job abandoned/deleted mid-dispatch would leak their live sessions.
      if (s.type === 'orchestrated') {
        for (const d of s.dispatches) if (d.sessionId) sessionIds.add(d.sessionId);
      }
    }
    // Free any governor slots these live sessions hold. closeSessions SIGTERMs them, and a
    // SIGTERM fires no Stop hook — so release here rather than waiting on the async proc exit
    // (which does the same via onSessionExit; turnEnded is idempotent).
    for (const sid of sessionIds) this.opts.governor?.turnEnded(sid);
    await this.closeSessions(sessionIds);
    for (const s of j.steps) this.clearStartTimer(j.id, s.id);
    // Worktrees are keyed by stepId (see worktreePathForSession comment). Reap every
    // step's — readonly/detached steps own worktrees too, and skipping them was the
    // original orphan source; archiveWorktreeFor no-ops when there is none. A dispatch's
    // worktree is keyed by its own id (see spawnDispatchSession), so it needs its own
    // pass or it outlives the job that spawned it.
    for (const s of j.steps) {
      await this.dropUiSnapshotRefs(s);
      await this.archiveWorktreeFor(s.id);
      if (s.type === 'orchestrated') {
        for (const d of s.dispatches) await this.archiveWorktreeFor(d.id);
      }
    }
  }

  private async closeSessions(sessionIds: Iterable<string>): Promise<void> {
    const ids = [...sessionIds];
    this.retireSessions(ids);
    for (const sid of ids) {
      try { await this.opts.sessionManager.close(sid); }
      catch (e) { console.error(`[work] close session ${sid.slice(0,8)}: ${(e as Error).message}`); }
      this.roleBySession.delete(sid);
      this.actionBySession.delete(sid);
      this.owedStaleStops.delete(sid);
      this.remindedSessions.delete(sid);
    }
  }

  private retireSessions(ids: ReadonlyArray<string | undefined>): void {
    const retired = [...ids].filter((id): id is string => !!id);
    if (!retired.length) return;
    try { this.opts.onSessionsRetired?.(retired); }
    catch (e) { console.error(`[work] retire sessions: ${(e as Error).message}`); }
  }

  // Refs live in the shared repo, so the project checkout reaches them once the worktree is gone.
  private async dropUiSnapshotRefs(step: Step): Promise<void> {
    if (step.type !== 'orchestrated' || !step.uiSnapshots?.length) return;
    const rec = this.opts.worktreeManager.get(step.id);
    if (!rec) return;
    try { await deleteSnapshotRefs(rec.archivedAt ? rec.projectCwd : rec.worktreePath, step.id); }
    catch (e) { console.error(`[work] drop ui snapshots ${step.id.slice(0, 8)}: ${(e as Error).message}`); }
  }

  // Keyed by the worktree's own key, which is a stepId for a step and a dispatchId for a
  // dispatch child.
  private async archiveWorktreeFor(key: string): Promise<void> {
    const rec = this.opts.worktreeManager.get(key);
    if (!rec || rec.archivedAt) return;
    try { await this.opts.worktreeManager.archive(key, rec.projectCwd); }
    catch (e) { console.error(`[work] archive worktree ${key.slice(0,8)}: ${(e as Error).message}`); }
  }

  // A step that reached a terminal state no longer needs its session or worktree;
  // archive both so they don't linger until job teardown.
  private async archiveStepResources(jobId: string, stepId: string): Promise<void> {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (!step) return;
    await this.closeSessions(step.sessionId ? [step.sessionId] : []);
    await this.archiveWorktreeFor(step.id);
  }

  onPlanReady(jobId: string, mode: 'initial' | 'replan', proposed: ProposedStep[], drops?: string[], feedback?: string, findings?: Finding): void {
    const j = this.opts.queue.get(jobId);
    if (!j) throw new Error(`unknown jobId: ${jobId}`);
    // Reject a malformed workspace here, where the throw becomes a JSON-RPC error the planner
    // can act on. Past the plan boundary it is unrecoverable: the step materializes, then fails
    // at provision on every dispatch and retry.
    // Only daemon code sets childPlanReview; a plan from a session must not pick its child's review mode.
    proposed = proposed.map((p) => {
      if (p.type !== 'action' || p.childPlanReview === undefined) return p;
      const { childPlanReview: _, ...rest } = p;
      return rest;
    });
    proposed.forEach((p, i) => {
      const err = workspaceError(p.workspace)
        ?? sessionWorkspaceError(p.type === 'action' ? p.action : undefined, p.workspace)
        ?? waitDurationError(p.type === 'action' ? p.action : undefined, p.type === 'action' ? p.inputs : undefined)
        ?? delaySecError(p.delaySec);
      if (err) throw new Error(`step ${i + 1} ("${p.title}"): ${err}`);
    });
    // The summary is the plan's one always-visible line in the PWA. Checked here because the MCP
    // schema's length bounds are advice to the model, not something any layer enforces.
    if (findings) {
      const n = typeof findings.summary === 'string' ? findings.summary.trim().length : 0;
      if (n < 50 || n > 200) throw new Error(`findings.summary must be 50-200 characters (got ${n}): an exec summary of the plan, shown above the folded investigation`);
    }
    const activeSteps = j.steps.filter((s) => !s.cancelled);
    // Wholesale-replace path: no active steps to reconcile against, or the
    // orchestrator explicitly declared this as an initial plan (e.g. after a
    // rejection wiped the steps). `drops` is meaningless here.
    if (mode === 'initial' || activeSteps.length === 0) {
      const steps = proposed.map((p) => this.materialize(p, j));
      this.mutate(jobId, (jj) => this.appendEvent({
        ...jj,
        state: 'plan_pending_review',
        reviewingStepId: undefined,
        plan: {
          postedAt: this.ctx.now(),
          iterationsRejected: jj.plan?.iterationsRejected ?? [],
          ...(findings ? { findings } : jj.plan?.findings ? { findings: jj.plan.findings } : {}),
        },
        steps,
      }, { kind: 'plan_posted', who: 'orchestrator', body: `${steps.length} steps proposed` }));
      // 'auto-initial' covers only a job's first plan: a wholesale replace later (mode omitted, or every step cancelled) is an amendment.
      const neverApproved = !(j.events ?? []).some((e) => e.kind === 'plan_approved' || e.kind === 'plan_reconciled');
      const neverRejected = !(j.plan?.iterationsRejected.length);
      const singlePr = !!this.opts.planAutoApprove?.().singlePr && neverApproved && neverRejected && isSingleControllerPlan(steps);
      if (j.planReview === 'auto' || (j.planReview === 'auto-initial' && neverApproved) || singlePr) {
        this.mutate(jobId, (jj) => ({ ...jj, steps: jj.steps.map((s) => this.autoApprovedPreapprovals(jj, s)) }));
        this.onPlanApproved(jobId, undefined, 'system', singlePr && j.planReview !== 'auto' ? 'auto-approved: a single PR or review' : undefined);
      }
      return;
    }
    // Amendment path: every non-cancelled step needs a disposition. The check
    // throws (caught by the MCP dispatcher and surfaced as a JSON-RPC error)
    // rather than silently applying a partial reconciliation.
    const check = validateDispositions(j.steps, proposed, drops ?? []);
    if (!check.ok) throw new Error(check.error);
    this.mutate(jobId, (jj) => this.appendEvent({
      ...jj,
      state: 'plan_pending_review',
      reviewingStepId: undefined,
      plan: {
        postedAt: jj.plan?.postedAt ?? this.ctx.now(),
        iterationsRejected: jj.plan?.iterationsRejected ?? [],
        ...(findings ? { findings } : jj.plan?.findings ? { findings: jj.plan.findings } : {}),
      },
      pendingReconciliation: { proposed, drops: drops ?? [], feedback: feedback ?? '', proposedAt: this.ctx.now() },
    }, { kind: 'plan_posted', who: 'orchestrator', body: 'amendment proposed' }));
    if (j.planReview === 'auto') this.onReconciliationApproved(jobId, undefined, { auto: true });
    else if (this.opts.planAutoApprove?.().prSplit && isPrSplit(j.steps, proposed, drops ?? [])) {
      this.onReconciliationApproved(jobId, undefined, { auto: true, why: 'auto-approved: splits a PR too big or stalled in review' });
    }
  }

  // With nobody to approve the plan, a proposal may only tighten what the step already has.
  private autoApprovedPreapprovals(job: JobRecord, s: Step): Step {
    if (s.type !== 'orchestrated' || !s.proposedPreapprovals) return s;
    const ceiling = effectivePreapprovals(this.opts.preapprovalDefaults?.(), job.preapprovals, s.preapprovals);
    return { ...s, preapprovals: { ...s.preapprovals, ...clampToCeiling(s.proposedPreapprovals, ceiling) } };
  }

  onPlanApproved(jobId: string, stepPreapprovals?: Record<string, Preapprovals>, who: 'user' | 'system' = 'user', why?: string): void {
    this.mutate(jobId, (j) => this.appendEvent({
      ...j,
      state: 'executing',
      steps: stepPreapprovals ? j.steps.map((s) => withUserPreapprovals(s, stepPreapprovals[s.id])) : j.steps,
    }, { kind: 'plan_approved', who, ...(why ? { body: why } : {}) }));
    void this.tickOne(jobId);
  }

  onPlanRejected(jobId: string, feedback: string): void {
    const j = this.opts.queue.get(jobId);
    if (!j) return;
    const trimmed = feedback.trim();
    if (!trimmed) return;
    const iter: PlanIteration = {
      id: this.ctx.newId(),
      steps: j.steps.map((s) => stepToProposed(s)),
      feedback: trimmed,
      rejectedAt: this.ctx.now(),
      ...(j.plan?.findings ? { findings: j.plan.findings } : {}),
    };
    this.mutate(jobId, (jj) => this.appendEvent({
      ...jj,
      state: 'planning',
      steps: [],
      reviewingStepId: undefined,
      plan: {
        postedAt: jj.plan?.postedAt ?? this.ctx.now(),
        iterationsRejected: [...(jj.plan?.iterationsRejected ?? []), iter],
      },
    }, { kind: 'plan_rejected', who: 'user', body: trimmed }));

    const after = this.opts.queue.get(jobId);
    if (!after) return;
    const actionName = after.orchestratorAction ?? 'meta.orchestrate';
    const env: OrchestratorEnvelope = {
      kind: 'orchestrator',
      mode: 'replan',
      jobId,
      job: { source: after.source, title: after.title, description: after.description, externalRef: after.externalRef },
      stepTypeCatalog: STEP_TYPE_CATALOG,
      actionCatalog: this.buildActionCatalog({ kind: 'plannable' }, after),
      userFeedback: trimmed,
      rejectedIterations: after.plan?.iterationsRejected,
      recentLessons: this.opts.journalStore?.recent(actionName) ?? [],
    };
    const path = writeEnvelope(this.ctx.jobsDir, jobId, null, env);
    void this.spawnOrchestratorSession(jobId, 'replan', path, actionName, { userInitiated: true });
  }

  reopenOrchestrator(jobId: string, feedback: string): void {
    this.routeReplan(
      jobId,
      { userFeedback: feedback },
      (jj) => this.appendEvent({ ...jj, state: 'planning', reviewingStepId: undefined }, { kind: 'orchestrator_reopened', who: 'user', body: feedback }),
      `User reopened the orchestrator with this feedback:\n\n${feedback}\n\nRe-read $OUTPOST_ENVELOPE (now in mode=replan, with currentSteps and userFeedback). Post an amended plan via submit_plan with mode=replan.`,
      { userInitiated: true },
    );
  }

  private routeReplan(
    jobId: string, extra: { userFeedback?: string }, toPlanning: (j: JobRecord) => JobRecord,
    followup: string, opts?: { userInitiated?: boolean },
  ): void {
    const j = this.opts.queue.get(jobId);
    if (!j) return;
    const actionName = j.orchestratorAction ?? 'meta.orchestrate';
    const replanRequest = replanRequestView(j);
    const env: OrchestratorEnvelope = {
      kind: 'orchestrator',
      mode: 'replan',
      jobId,
      job: { source: j.source, title: j.title, description: j.description, externalRef: j.externalRef },
      stepTypeCatalog: STEP_TYPE_CATALOG,
      actionCatalog: this.buildActionCatalog({ kind: 'plannable' }, j),
      currentSteps: j.steps.map(planStepView),
      jobFile: this.opts.queue.jobFile(jobId),
      ...extra,
      ...(replanRequest ? { replanRequest } : {}),
      rejectedIterations: j.plan?.iterationsRejected,
      recentLessons: this.opts.journalStore?.recent(actionName) ?? [],
    };
    writeJobSnapshot(this.ctx.jobsDir, j);
    const envelopePath = writeEnvelope(this.ctx.jobsDir, jobId, null, env);
    const midTurn = j.orchestratorSessionId && this.opts.sessionManager.isWorking(j.orchestratorSessionId)
      ? j.orchestratorSessionId : undefined;
    this.mutate(jobId, toPlanning);

    // Resuming an idle planner drags every earlier round of the job along (CS-2041's reached
    // 361k tokens); only one that's mid-turn is resumed, since a second would race it to submit_plan.
    if (midTurn) {
      const current = this.opts.queue.get(jobId);
      const catalog = this.buildActionCatalog({ kind: 'plannable' }, current);
      if (catalog) updateEnvelopeCatalog(envelopePath, catalog);
      this.opts.sessionManager.sendOrResume(
        midTurn,
        this.orchestratorCwd(),
        { text: followup },
        { OUTPOST_ENVELOPE: envelopePath, JOB_ID: jobId },
      );
      return;
    }
    void this.spawnOrchestratorSession(jobId, 'replan', envelopePath, actionName, opts);
  }

  onReconciliationApproved(
    jobId: string, stepPreapprovals?: Record<string, Preapprovals>, opts: { auto?: boolean; why?: string } = {},
  ): void {
    const j = this.opts.queue.get(jobId);
    if (!j || !j.pendingReconciliation) return;
    const recon = reconcile(j.steps, j.pendingReconciliation.proposed, j.pendingReconciliation.drops);
    const byId = new Map(j.steps.map((s) => [s.id, s]));
    const cancelledSet = new Set(recon.cancelled);

    // Join on keepId, never on index: recon.kept is compacted to the proposals that
    // matched, so kept[i] slides off the proposal at i as soon as one added step sits
    // ahead of it — which sank every insertion to the end of the plan.
    const keptById = new Map(recon.kept.map((k) => [k.stepId, k]));
    const retired: Array<string | undefined> = [];
    const stoppedSessions: string[] = [];
    const resetGates: string[] = [];
    const proposedOrdered: Step[] = j.pendingReconciliation.proposed.map((p, i) => {
      const kept = p.keepId ? keptById.get(p.keepId) : undefined;
      if (kept) {
        const cur = byId.get(kept.stepId)!;
        // validateDispositions refuses a patch or a drop against a completed step, but a
        // reconciliation proposed before that guard existed can still be sitting on disk.
        if (cur.state === 'resolved') return cur;
        // Kept, patched or not, means re-run: the request's reason reaches it as an attempt.
        // A failed step kept by an amendment the user approved re-runs too (its failure becomes
        // the attempt) — left failed, the job halts again the moment the amendment lands.
        const cleared = () => withoutOversizedPlan(withoutAdrConflict(cur));
        const base = cur.state === 'replan_requested' ? this.resetStep(cleared(), this.replanAttempt(cur))
          : cur.failure ? this.resetStep(cleared(), { at: this.ctx.now(), failure: cur.failure.reason })
          : cur;
        if (base !== cur) {
          retired.push(...sessionsDroppedByReset(cur));
          if (cur.type === 'orchestrated') {
            stoppedSessions.push(...liveSessions(cur.dispatches, this.spareApprovedWrites(cur.drafts)));
            resetGates.push(cur.id);
          }
        }
        const patched = { ...base, ...kept.patch, updatedAt: this.ctx.now() } as Step;
        // A new delay on a step that hasn't started re-stamps when it is next.
        if ('delaySec' in kept.patch && !stepHasBegun(base) && (base.startAt == null || base.startAt > this.ctx.now())) {
          patched.startAt = undefined;
          this.clearStartTimer(jobId, cur.id);
        }
        const proposal = p.type === 'orchestrated' ? p.proposedPreapprovals : undefined;
        const withProposal = proposal && patched.type === 'orchestrated' ? { ...patched, proposedPreapprovals: proposal } : patched;
        return opts.auto ? this.autoApprovedPreapprovals(j, withProposal) : withUserPreapprovals(withProposal, stepPreapprovals?.[cur.id]);
      }
      const fresh = this.materialize(p, j);
      return opts.auto ? this.autoApprovedPreapprovals(j, fresh) : withUserPreapprovals(fresh, stepPreapprovals?.[`#${i}`]);
    });

    const cancelledTail: Step[] = j.steps
      .filter((s) => cancelledSet.has(s.id) && s.state !== 'resolved')
      .map((s) => {
        if (s.type !== 'orchestrated') return { ...s, cancelled: true, updatedAt: this.ctx.now() } as Step;
        const spare = this.spareApprovedWrites(s.drafts);
        stoppedSessions.push(...liveSessions(s.dispatches, spare));
        return { ...this.stopStepDispatches(s, 'step dropped from the plan', spare), cancelled: true, updatedAt: this.ctx.now() };
      });
    // A completed step the stale reconciliation dropped survives in place rather than
    // vanishing from the plan — it is history, and the timeline is the record of it.
    const strandedResolved: Step[] = j.steps.filter((s) => cancelledSet.has(s.id) && s.state === 'resolved');

    // Mark currently-settled non-cancelled steps reviewed (mirrors onOrchestratorContinue)
    // so owesStepReview doesn't spawn a redundant re-review of the step that already
    // triggered this reconciliation.
    const steps: Step[] = [...strandedResolved, ...proposedOrdered, ...cancelledTail].map((s) =>
      !s.cancelled && handlerFor(s).isResolved(s) ? ({ ...s, reviewed: true } as Step) : s);

    this.mutate(jobId, (jj) => this.appendEvent({
      ...jj,
      steps,
      pendingReconciliation: undefined,
      state: 'executing',
    }, { kind: 'plan_reconciled', who: opts.auto ? 'system' : 'user', ...(opts.why ? { body: opts.why } : {}) }));
    this.retireSessions(retired);
    for (const id of resetGates) this.opts.decisions?.settle(gateKey(jobId, id));
    void this.closeSessions(stoppedSessions).catch((e) => console.error(`[work] closing dropped steps' dispatches: ${(e as Error).message}`));
    this.detachCancelledChildren(jobId);
    void this.tickOne(jobId);
  }

  // A bare discard drops the amendment and resumes the plan that was already running. With a
  // reason, the amendment is recorded as a rejected iteration and handed back to the
  // orchestrator, so it re-amends against what the user actually objected to instead of
  // learning nothing — and `rejectedIterations` in the envelope stops it reproposing the same
  // plan. The record is written before reopenOrchestrator so its envelope carries it.
  onReconciliationDiscarded(jobId: string, feedback?: string): void {
    const j = this.opts.queue.get(jobId);
    // A repeat Discard, or one aimed at an amendment a replan request already superseded, must
    // not pull the job out from under a planner that is still working.
    if (!j?.pendingReconciliation) return;
    const reason = (feedback ?? '').trim();
    const iter: PlanIteration | null = reason && j.pendingReconciliation
      ? {
        id: this.ctx.newId(),
        steps: j.pendingReconciliation.proposed,
        feedback: reason,
        rejectedAt: this.ctx.now(),
        ...(j.plan?.findings ? { findings: j.plan.findings } : {}),
      }
      : null;

    this.mutate(jobId, (jj) => {
      const next: JobRecord = {
        ...jj,
        pendingReconciliation: undefined,
        state: 'executing',
        steps: jj.steps.map((s) =>
          !s.cancelled && handlerFor(s).isResolved(s) ? ({ ...s, reviewed: true } as Step) : s),
        ...(iter ? {
          plan: {
            postedAt: jj.plan?.postedAt ?? this.ctx.now(),
            iterationsRejected: [...(jj.plan?.iterationsRejected ?? []), iter],
            ...(jj.plan?.findings ? { findings: jj.plan.findings } : {}),
          },
        } : {}),
      };
      return iter ? this.appendEvent(next, { kind: 'plan_rejected', who: 'user', body: reason }) : next;
    });

    // `iter`, not `reason`: with no amendment on the job there is nothing to reject, and a
    // double-clicked Discard would otherwise send the same session a second followup.
    if (iter) { this.reopenOrchestrator(jobId, reason); return; }
    this.failUntakenReplans(jobId, 'replan request not taken: the amendment was discarded');
    void this.tickOne(jobId);
  }

  // Dispatch children are never in job.steps — they live in an orchestrated step's
  // `dispatches`, keyed by their own id (which a dispatch session is given as `stepId`;
  // see spawnDispatchSession). Finds the orchestrated step that owns `dispatchId`, if any.
  private findDispatchStepId(jobId: string, dispatchId: string): string | undefined {
    const j = this.opts.queue.get(jobId);
    const step = j?.steps.find((s) => s.type === 'orchestrated' && s.dispatches.some((d) => d.id === dispatchId));
    return step?.id;
  }

  private settleDispatch(
    jobId: string, stepId: string, dispatchId: string, status: 'done' | 'failed' | 'cancelled',
    result: { output?: string; failure?: string },
  ): void {
    // A child whose session outlived its settle (a restart failed it while the host kept it) can still submit
    const cur = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    const record = cur?.type === 'orchestrated' ? cur.dispatches.find((d) => d.id === dispatchId) : undefined;
    const prior = record?.status;
    if (prior === 'done' || prior === 'failed' || prior === 'cancelled') return;
    this.mutateStep(jobId, stepId, (s) => {
      if (s.type !== 'orchestrated') return s;
      const next: OrchestratedStep = {
        ...s,
        dispatches: s.dispatches.map((d) => d.id === dispatchId ? {
          ...d, status, finishedAt: this.ctx.now(),
          ...(result.output !== undefined ? { output: result.output } : {}),
          ...(result.failure !== undefined ? { failure: result.failure } : {}),
        } : d),
      };
      // Daemon-written, like the ledger it renders: the controller never authors its own scores.
      const visual = next.dispatches.find((d) => d.id === dispatchId)?.action === VISUAL_REVIEW && visualLensOn(next);
      return visual
        ? { ...next, artifacts: { ...(next.artifacts ?? {}), visualScores: renderVisualScores(visualLoop(next)) } }
        : next;
    });
    // A pipeline stage wakes its review, never the controller: only the review's own settle is news
    const parent = record?.parentDispatchId && cur?.type === 'orchestrated'
      ? cur.dispatches.find((d) => d.id === record.parentDispatchId) : undefined;
    if (parent?.status === 'running' && parent.pipeline) {
      advanceReviewPipeline(this.reviewPipelineHost(), jobId, stepId, parent.id);
      return;
    }
    if (this.jobAcceptsWork(jobId)) pushInbox(this.orchestratedHost(), jobId, stepId, { kind: 'dispatch-done', dispatchId });
  }

  // A session POSTs /work/step-resolved (or calls submit_step_output). `payload.output` is
  // captured as the step's stored output; agent steps with `forwardOutput` will then thread it
  // into downstream steps' `previousSteps`.
  onStepResolved(jobId: string, stepId: string, payload?: { output?: string; who?: 'user' | 'session' }): void {
    // A dispatch child submits through the same tool as any other action step, using its
    // own dispatch id as `stepId` (see spawnDispatchSession's envelope). Route it to the
    // dispatch record — its parent orchestrated step resolves only via a NextMove.resolve.
    const parentStepId = this.findDispatchStepId(jobId, stepId);
    if (parentStepId) {
      this.settleDispatch(jobId, parentStepId, stepId, 'done', { output: payload?.output });
      return;
    }
    // An orchestrated step is NOT resolvable from here. A bound work round runs on the
    // controller's own session under the controller's stepId, so an action whose SKILL ends in
    // submit_step_output (code.review-diff, code.review-ui, code.security-review) lands right
    // here — and settling on its behalf would end the step AND archive its worktree
    // (`git worktree remove --force` + `branch -D`) in the middle of the work it was reviewing.
    // Resolution is the controller's own decision, taken as a `resolve` move through
    // resolveStepByController; the user's force-close goes through markStepResolved. The round
    // still owes a submit_step_progress, which is what actually reports its findings.
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (step?.type === 'orchestrated') return;
    // Its session closes asynchronously and may still submit; the planner owns the step now.
    if (step?.state === 'replan_requested') return;
    let didResolve = false;
    this.mutateStep(jobId, stepId, (s) => {
      didResolve = true;
      const next: Step = { ...s, state: 'resolved', updatedAt: this.ctx.now() };
      if (payload?.output && next.type === 'action') next.output = payload.output;
      return this.appendStepEvent(next, 'resolved', payload?.who ?? 'session');
    });
    if (didResolve) {
      this.mutate(jobId, (j) => this.appendEvent(j, {
        kind: 'step_resolved', who: payload?.who ?? 'session', stepId, body: this.stepLabel(jobId, stepId),
      }));
    }
    void this.tickOne(jobId);
  }

  // ─────────────────────────────────────────────────────────
  // Conversational steps — resolved only by the user approving a draft.
  // ─────────────────────────────────────────────────────────

  private readonly conversationalHost: ConversationalHost = {
    step: (jobId, stepId) => this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId),
    stepOfSession: (sessionId) => {
      const role = this.roleBySession.get(sessionId);
      return role?.role === 'step' ? role : undefined;
    },
    actionIsConversational: (action) => !!this.opts.actionRegistry?.getAction(action)?.frontmatter.outpost.conversational,
    mutateStep: (jobId, stepId, fn) => this.mutateStep(jobId, stepId, fn),
    now: () => this.ctx.now(),
    isSessionWorking: (sessionId) => this.isSessionWorking(sessionId),
    resolve: (jobId, stepId, output, who) => this.onStepResolved(jobId, stepId, { output, who }),
    closeSession: (sessionId) => { void this.closeSessions([sessionId]); },
    projectSpec: (action) => this.opts.actionRegistry?.getAction(action)?.frontmatter.outpost.projectModel,
    projectBase: (jobId, stepId, slug) => this.projectBase(jobId, stepId, slug),
    selfApproveTriggers: (jobId, stepId) => this.selfApproveTriggers(jobId, stepId),
    specSettled: (jobId, stepId, selfApproved) => this.mutate(jobId, (j) => {
      const next: JobRecord = { ...j };
      delete next.steerNext;
      if (!selfApproved) return next;
      const title = j.steps.find((x) => x.id === stepId)?.title ?? stepId;
      return this.appendEvent(next, { kind: 'step_self_approved', who: 'session', stepId, body: `${title}: specified with no changes to plan or design` });
    }),
  };

  // Entity changes are judged against the folder on the fresh base alone: an earlier step's unlanded
  // output isn't a change the build made. Acceptance and the appetite read the base overlaid with that
  // output, since accept M<n> lands only after this step specifies M<n+1>.
  private async selfApproveTriggers(jobId: string, stepId: string): Promise<Trigger[]> {
    const job = this.opts.queue.get(jobId);
    const step = job?.steps.find((x) => x.id === stepId);
    if (!job || step?.type !== 'action') throw new Error(`unknown step ${stepId}`);
    const target = projectTarget(step);
    if (typeof target === 'string') throw new Error(target);
    if (!target.milestone) throw new Error('a step without inputs.milestone can\'t approve itself');
    const output = parseProjectOutput(step.authorDraft?.output);
    if (!output) throw new Error('the draft is not a project draft');
    const ws = step.workspace;
    let base = new Map<string, string>();
    let baseKnown = false;
    if (ws && ws.kind !== 'none') {
      await fetchBase(ws.repoCwd);
      const ref = await remoteBaseRef(ws.repoCwd, ws.kind === 'readonly' ? ws.ref : undefined);
      if (ref) {
        base = await readFolderAtBase(ws.repoCwd, ref, target.slug);
        baseKnown = true;
      }
    }
    // Re-read past the git awaits: a Steer pressed meanwhile must count, not be cleared by the approval.
    const fresh = this.opts.queue.get(jobId) ?? job;
    return computeTriggers({
      output, milestone: target.milestone, base,
      acceptance: overlayEarlierOutputs(base, fresh, stepId, target.slug),
      // A base that couldn't be read is no evidence an entity changed.
      approvedEntities: baseKnown ? approvedEntityFiles(fresh, stepId, target.slug) : new Map(),
      now: this.ctx.now(), steer: !!fresh.steerNext,
    });
  }

  private async projectBase(jobId: string, stepId: string, slug: string): Promise<ProjectBase> {
    const job = this.opts.queue.get(jobId);
    const step = job?.steps.find((x) => x.id === stepId);
    if (!job || !step) throw new Error(`unknown step ${stepId}`);
    const ws = step.workspace;
    const atBase = ws && ws.kind !== 'none' ? await readFolderAtBase(ws.repoCwd, ws.kind === 'readonly' ? ws.ref : undefined, slug) : new Map<string, string>();
    const base = overlayEarlierOutputs(atBase, job, stepId, slug);
    return { base, seed: legacySeed(base, slug) };
  }

  async queryProjectMap(jobId: string, stepId: string, raw: Record<string, unknown>): Promise<unknown> {
    const step = this.conversationalHost.step(jobId, stepId);
    const spec = step?.type === 'action' ? this.conversationalHost.projectSpec(step.action) : undefined;
    if (step?.type !== 'action' || !spec) throw new Error('query_project_map is only for project steps');
    const target = projectTarget(step);
    if (typeof target === 'string') throw new Error(target);
    return queryProjectStep(spec, step, await this.projectBase(jobId, stepId, target.slug), parseMapQuery(raw));
  }

  /**
   * A headless project-model step's output, materialised from its ops and files like a draft;
   * undefined for any other step, whose output passes through untouched.
   */
  async projectStepOutput(jobId: string, stepId: string, raw: unknown): Promise<string | undefined> {
    const step = this.conversationalHost.step(jobId, stepId);
    if (step?.type !== 'action' || this.isConversationalStep(jobId, stepId)) return undefined;
    const spec = this.conversationalHost.projectSpec(step.action);
    if (!spec) return undefined;
    const target = projectTarget(step);
    if (typeof target === 'string') throw new Error(target);
    return headlessProjectOutput(spec, step, await this.projectBase(jobId, stepId, target.slug), raw);
  }

  isConversationalStep(jobId: string, stepId: string): boolean {
    return isConversational(this.conversationalHost, this.conversationalHost.step(jobId, stepId));
  }

  conversationalOutputRefusal(jobId: string, stepId: string): string | undefined {
    return this.isConversationalStep(jobId, stepId) ? CONVERSATIONAL_OUTPUT_REFUSAL : undefined;
  }

  conversationalStepFor(sessionId: string): { jobId: string; step: ActionStep } | undefined {
    return conversationalStepFor(this.conversationalHost, sessionId);
  }

  // `needsYou` fires whenever the step comes to wait on the user, which may be after this returns.
  onConversationalTurnEnded(sessionId: string, needsYou?: () => void): boolean {
    return conversationalTurnEnded(this.conversationalHost, sessionId, needsYou);
  }

  onConversationalUserMessage(sessionId: string): void {
    conversationalUserMessage(this.conversationalHost, sessionId);
  }

  // Taking the wheel drops the action binding and refuses every submit_*, so the step could
  // never post a draft or be approved.
  wheelRefusal(sessionId: string): string | undefined {
    return this.conversationalStepFor(sessionId)
      ? 'This step is already a conversation with you — reply in it instead of taking the wheel.'
      : undefined;
  }

  onAuthorDraft(jobId: string, stepId: string, sub: DraftSubmission): Promise<DraftReceipt> { return submitAuthorDraft(this.conversationalHost, jobId, stepId, sub); }
  approveAuthorDraft(jobId: string, stepId: string, version: number): ApproveResult { return approveAuthorDraft(this.conversationalHost, jobId, stepId, version, { who: 'user' }); }
  requestSelfApproval(jobId: string, stepId: string, version: number): Promise<SelfApprovalResult> { return requestSelfApproval(this.conversationalHost, jobId, stepId, version); }

  // ─────────────────────────────────────────────────────────
  // meta.job — a step whose work is another job, created or linked when the step comes up.
  // ─────────────────────────────────────────────────────────

  private startChildJob(jobId: string, stepId: string): void {
    const parent = this.opts.queue.get(jobId);
    const s = parent?.steps.find((x) => x.id === stepId);
    if (!parent || !s || s.type !== 'action' || s.childJobId || s.cancelled || s.failure) return;
    const inputs = s.inputs ?? {};
    let childId: string;
    if (typeof inputs.job_id === 'string') {
      childId = inputs.job_id;
      const refusal = this.childLinkRefusal(parent, childId);
      if (refusal) { this.onStepFailed(jobId, stepId, refusal, { journal: false }); return; }
      this.mutate(childId, (c) => ({ ...c, parentRef: { jobId, stepId } }));
    } else if (typeof inputs.title === 'string' && typeof inputs.brief === 'string') {
      // A retry after an abandoned or deleted child gets a fresh id; the old one stays taken.
      const planReview = s.childPlanReview ?? parent.planReview;
      childId = `${jobId}-${stepId}`;
      for (let n = 2; this.opts.queue.get(childId); n++) childId = `${jobId}-${stepId}-${n}`;
      this.createJob({
        source: 'job-step', id: childId, dedupeKey: childId,
        title: inputs.title, description: inputs.brief, autoPlan: true,
        parentRef: { jobId, stepId },
        ...(parent.runtime ? { runtime: parent.runtime } : {}),
        ...(planReview ? { planReview } : {}),
        ...(parent.highPriority ? { highPriority: true } : {}),
      });
    } else {
      this.onStepFailed(jobId, stepId, 'meta.job needs either title and brief, or job_id', { journal: false });
      return;
    }
    this.mutateStep(jobId, stepId, (x) => ({ ...x, childJobId: childId, updatedAt: this.ctx.now() }) as Step);
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'state_changed', who: 'orchestrator', stepId,
      body: `${this.stepLabel(jobId, stepId)} — started job ${childId}`,
    }));
    void this.tickOne(jobId);
  }

  // State-based rather than event-based, so a parent ticked after a restart settles like a live one.
  private syncChildSteps(jobId: string): void {
    const j = this.opts.queue.get(jobId)!;
    if (j.state === 'done' || j.state === 'abandoned') return;
    for (const s of j.steps) {
      if (s.type !== 'action' || s.action !== 'meta.job' || !s.childJobId || s.cancelled || s.state === 'resolved') continue;
      const child = this.opts.queue.get(s.childJobId);
      const broken = !child ? 'child job deleted'
        : child.state === 'failed' || child.state === 'abandoned' ? `child job ${child.id} ${child.state}`
        : undefined;
      if (broken) {
        if (s.failure?.reason !== broken) this.onStepFailed(jobId, s.id, broken, { journal: false });
      } else if (child!.state === 'done') {
        this.resolveChildStep(jobId, s.id, child!);
      } else if (s.failure) {
        this.mutateStep(jobId, s.id, (x) => ({ ...x, failure: undefined, updatedAt: this.ctx.now() }) as Step);
      }
    }
  }

  private resolveChildStep(jobId: string, stepId: string, child: JobRecord): void {
    const output = JSON.stringify(this.childSummary(child));
    this.mutateStep(jobId, stepId, (x) => this.appendStepEvent(
      { ...x, state: 'resolved', output, failure: undefined, updatedAt: this.ctx.now() } as Step, 'resolved', 'orchestrator',
    ));
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'step_resolved', who: 'orchestrator', stepId,
      body: `${this.stepLabel(jobId, stepId)} — job ${child.id} done`,
    }));
  }

  private childSummary(child: JobRecord): { child_job_id: string; state: string; prs?: string[]; last_output?: string } {
    const prs = child.steps.flatMap((st) => (st.type === 'orchestrated' && st.pr?.prUrl ? [st.pr.prUrl] : []));
    const last = [...child.steps].reverse().find((st): st is ActionStep => st.type === 'action' && st.state === 'resolved' && !!st.output);
    return {
      child_job_id: child.id, state: child.state,
      ...(prs.length ? { prs } : {}),
      ...(last ? { last_output: last.output } : {}),
    };
  }

  // A parent that ends abandons the unfinished children it created and frees the ones it linked.
  private async releaseChildren(j: JobRecord): Promise<void> {
    for (const s of j.steps) {
      if (s.type !== 'action' || s.action !== 'meta.job' || !s.childJobId) continue;
      const child = this.opts.queue.get(s.childJobId);
      if (child?.parentRef?.jobId !== j.id) continue;
      if (child.source !== 'job-step') this.mutate(child.id, (c) => ({ ...c, parentRef: undefined }));
      else if (child.state !== 'done' && child.state !== 'abandoned') await this.abandonJob(child.id);
    }
  }

  private tickParentSoon(parentId: string): void {
    if (this.parentTicks.has(parentId)) return;
    this.parentTicks.add(parentId);
    queueMicrotask(() => { this.parentTicks.delete(parentId); void this.tick(parentId); });
  }

  // A dropped meta.job step frees its child to carry on as a standalone job.
  private detachCancelledChildren(jobId: string): void {
    for (const s of this.opts.queue.get(jobId)?.steps ?? []) {
      if (!s.cancelled || s.type !== 'action' || s.action !== 'meta.job' || !s.childJobId) continue;
      const child = this.opts.queue.get(s.childJobId);
      if (child?.parentRef?.jobId !== jobId || child.parentRef.stepId !== s.id) continue;
      this.mutate(child.id, (c) => ({ ...c, parentRef: undefined }));
    }
  }

  private childLinkRefusal(parent: JobRecord, childId: string): string | undefined {
    const child = this.opts.queue.get(childId);
    if (!child) return `job ${childId} not found`;
    if (child.parentRef) return `job ${childId} already belongs to job ${child.parentRef.jobId}`;
    for (let j: JobRecord | undefined = parent; j; j = j.parentRef ? this.opts.queue.get(j.parentRef.jobId) : undefined) {
      if (j.id === childId) return `job ${childId} is this job or one of its ancestors`;
    }
    return undefined;
  }

  // ─────────────────────────────────────────────────────────
  // Start delays — a plan's `delaySec` hold before a step starts.
  // ─────────────────────────────────────────────────────────

  private armStartDelay(jobId: string, stepId: string): void {
    const now = this.ctx.now();
    let at: number | undefined;
    let sec = 0;
    this.mutateStep(jobId, stepId, (s) => {
      if (s.startAt != null || !s.delaySec) return s;
      sec = s.delaySec;
      at = now + sec * 1000;
      return { ...s, startAt: at, updatedAt: now };
    });
    if (at == null) return;
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'state_changed', who: 'orchestrator', stepId,
      body: `${this.stepLabel(jobId, stepId)} — starts in ${formatDelay(sec)}`,
    }));
    this.scheduleStartWake(jobId, stepId, at);
  }

  // PWA "Start now" on a delayed step. One not yet next starts the moment it becomes next.
  startStepNow(jobId: string, stepId: string): void {
    const job = this.opts.queue.get(jobId);
    const s = job?.steps.find((x) => x.id === stepId);
    if (!job || !s) throw new WaitSessionError(404, 'step not found');
    if (job.state !== 'executing' && job.state !== 'failed') throw new WaitSessionError(409, `the job is ${job.state}`);
    const now = this.ctx.now();
    if (!s.delaySec || s.cancelled || s.failure || stepHasBegun(s)) {
      throw new WaitSessionError(409, 'this step is not waiting to start');
    }
    this.clearStartTimer(jobId, stepId);
    this.mutateStep(jobId, stepId, (x) => ({ ...x, startAt: now, updatedAt: now }));
    const when = job.state === 'failed' ? 'will start once the job resumes'
      : activeGroup(job).some((x) => x.id === stepId) ? 'started early' : 'will start as soon as it is next';
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'state_changed', who: 'user', stepId,
      body: `${this.stepLabel(jobId, stepId)} — ${when}`,
    }));
    void this.tickOne(jobId);
  }

  // Timers run on the monotonic clock, which drifts from Date.now(), so one that fires before `at` re-arms the rest
  private scheduleStartWake(jobId: string, stepId: string, at: number): void {
    const key = `${jobId}:${stepId}`;
    const existing = this.startDelayTimers.get(key);
    if (existing) clearTimeout(existing);
    const clamped = Math.min(Math.max(0, at - this.ctx.now()), 2_147_483_647);
    const t = setTimeout(() => {
      this.startDelayTimers.delete(key);
      if (this.ctx.now() < at) this.scheduleStartWake(jobId, stepId, at);
      else void this.tick(jobId);
    }, clamped);
    if (typeof t.unref === 'function') t.unref();
    this.startDelayTimers.set(key, t);
  }

  // Re-run delivery once a step's external quiet period lapses. Ticking the job is enough: the
  // orchestrated handler's decide() re-asks shouldDeliver and returns deliver-inbox when the hold
  // has expired, so this needs no state beyond the timer itself. A timer lost to a restart, or
  // never armed, is covered by redeliverParked on the next watcher sweep.
  private scheduleDelivery(jobId: string, stepId: string, at: number): void {
    const key = `${jobId}:${stepId}`;
    const existing = this.deliveryTimers.get(key);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      this.deliveryTimers.delete(key);
      void this.tick(jobId);
    }, Math.min(Math.max(0, at - this.ctx.now()), 2_147_483_647));
    if (typeof t.unref === 'function') t.unref();
    this.deliveryTimers.set(key, t);
  }

  private clearStartTimer(jobId: string, stepId: string): void {
    const key = `${jobId}:${stepId}`;
    const t = this.startDelayTimers.get(key);
    if (t) { clearTimeout(t); this.startDelayTimers.delete(key); }
  }

  // A meta.wait just became active: park it. With duration_sec it is a timer that continues on
  // its own (`resumeAt`); without, it holds until the user resumes. Nothing else ends it.
  private enterWait(jobId: string, stepId: string): void {
    const now = this.ctx.now();
    let durationSec: number | undefined;
    let entered = false;
    this.mutateStep(jobId, stepId, (s) => {
      if (s.type !== 'action' || s.state !== 'running' || s.cancelled || s.failure) return s;
      entered = true;
      durationSec = waitDurationSec(s.inputs?.duration_sec);
      return { ...s, state: 'waiting', resumeAt: durationSec ? now + durationSec * 1000 : undefined, updatedAt: now };
    });
    if (!entered) return;
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'state_changed', who: 'orchestrator', stepId,
      body: `${this.stepLabel(jobId, stepId)} — ${durationSec ? `waiting ${formatDelay(durationSec)}, then continuing` : 'waiting for you to resume'}`,
    }));
    if (durationSec) this.scheduleStartWake(jobId, stepId, now + durationSec * 1000);
  }

  // A timed meta.wait's resumeAt passed. Like a bare Resume, it is never reviewed.
  private resolveWaitTimer(jobId: string, stepId: string): void {
    this.resolveSessionStep(jobId, stepId, { resumed_by: 'timer' }, 'orchestrator', 'timer elapsed, continuing', { skipReview: true });
  }

  // A meta.session's output is what the user decided, so its settle is always reviewed. A
  // meta.wait's bare Resume or timer only says it's time to go on: `skipReview` keeps the
  // planner from spawning between the wait and the step it was holding, whose own settle is reviewed.
  private resolveSessionStep(
    jobId: string, stepId: string, output: Record<string, unknown>, who: 'user' | 'session' | 'orchestrator', body: string,
    opts: { skipReview?: boolean; only?: string } = {},
  ): boolean {
    let resolved = false;
    this.mutateStep(jobId, stepId, (s) => {
      if (s.type !== 'action' || !hasUserSession(s.action) || s.state !== 'waiting' || s.cancelled || s.failure) return s;
      if (opts.only && s.action !== opts.only) return s;
      resolved = true;
      return this.appendStepEvent({
        ...s, state: 'resolved', resumeAt: undefined, output: JSON.stringify(output), updatedAt: this.ctx.now(),
        ...(opts.skipReview && s.action === 'meta.wait' ? { reviewed: true } : {}),
      }, 'resolved', who);
    });
    if (!resolved) return false;
    this.clearStartTimer(jobId, stepId);
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'step_resolved', who, stepId, body: `${this.stepLabel(jobId, stepId)} — ${body}`,
    }));
    void this.tickOne(jobId);
    return true;
  }

  // PWA "Done" on a meta.session step, "Resume" on a meta.wait.
  resumeSession(jobId: string, stepId: string, note?: string): boolean {
    const n = note?.trim();
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    const isWait = step?.type === 'action' && step.action === 'meta.wait';
    return this.resolveSessionStep(
      jobId, stepId, { resumed_by: 'user', ...(n ? { note: n } : {}) }, 'user', isWait ? 'resumed' : 'marked done',
      { skipReview: !n },
    );
  }

  onSessionReport(jobId: string, stepId: string, r: SessionReport): boolean {
    return this.resolveSessionStep(jobId, stepId, {
      resumed_by: 'report', summary: r.summary, report: r.report,
      ...(r.answers?.length ? { answers: r.answers } : {}),
      ...(r.corrections?.length ? { corrections: r.corrections } : {}),
      ...(r.wantsReplan !== undefined ? { wantsReplan: r.wantsReplan } : {}),
    }, 'session', `reported back: ${r.summary}`, { only: 'meta.session' });
  }

  // The user's session on a parked meta.wait, or a meta.session's (already open from entry):
  // created on the first open, returned as-is on every later one. Spawns nothing — the PWA's
  // attach does, with this cwd.
  async openWaitSession(jobId: string, stepId: string, cwd?: string): Promise<{ sessionId: string; cwd: string }> {
    const key = `${jobId}:${stepId}`;
    const inflight = this.waitSessionOpens.get(key);
    if (inflight) return inflight;
    const p = this.createWaitSession(jobId, stepId, cwd).finally(() => this.waitSessionOpens.delete(key));
    this.waitSessionOpens.set(key, p);
    return p;
  }

  private async createWaitSession(jobId: string, stepId: string, pickedCwd?: string): Promise<{ sessionId: string; cwd: string }> {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (!step) throw new WaitSessionError(404, 'step not found');
    if (step.type !== 'action' || !hasUserSession(step.action)) {
      throw new WaitSessionError(409, 'not a meta.session or meta.wait step');
    }
    if (step.manualSession) return { sessionId: step.manualSession.id, cwd: step.manualSession.cwd };
    if (step.state !== 'waiting' || step.cancelled || step.failure) throw new WaitSessionError(409, 'the session step is not parked');
    if (step.workspace.kind === 'none' && !pickedCwd) throw new WaitSessionError(400, 'cwd required for a session step with no workspace');
    const cwd = await this.manualSessionCwd(step, pickedCwd ?? '');

    const job = this.opts.queue.get(jobId)!;
    const sessionId = this.ctx.newId();
    this.opts.writeSystemPrompt?.(sessionId, waitSessionContext(job, stepId));
    this.stampActionSession(sessionId, step.action, step.title || 'Step');
    this.mutateStep(jobId, stepId, (s) => s.type === 'action'
      ? { ...s, manualSession: { id: sessionId, cwd }, updatedAt: this.ctx.now() }
      : s);
    return { sessionId, cwd };
  }

  private async manualSessionCwd(step: ActionStep, noneCwd: string): Promise<string> {
    if (step.workspace.kind === 'none') return noneCwd;
    const err = workspaceError(step.workspace) ?? sessionWorkspaceError(step.action, step.workspace);
    if (err) throw new WaitSessionError(409, err);
    const ws = await this.opts.worktreeManager.provision(step.id, step.workspace);
    if (!ws.path) throw new WaitSessionError(409, 'workspace provisioned no checkout');
    return ws.path;
  }

  // A meta.session step just became active: start the user's session with the step's prompt as
  // its first turn, and park the step behind it until they mark it done. The session is
  // unbound — the user's own permissions, not an action allowlist — like a wait's.
  private async startSessionStep(jobId: string, stepId: string): Promise<void> {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (!step || step.type !== 'action') return;
    const prompt = typeof step.inputs?.prompt === 'string' ? step.inputs.prompt.trim() : '';
    if (!prompt) {
      this.onStepFailed(jobId, stepId, 'meta.session needs a non-empty inputs.prompt', { journal: false });
      return;
    }
    let cwd: string;
    try {
      cwd = await this.manualSessionCwd(step, homedir());
    } catch (e) {
      this.onStepFailed(jobId, stepId, (e as Error).message, { journal: false });
      return;
    }
    const sessionId = this.ctx.newId();
    this.submitLaunch({
      key: `${jobId}#${stepId}`, jobId, stepId, sessionId, action: 'meta.session', label: 'meta.session',
      run: () => {
        const job = this.opts.queue.get(jobId);
        const cur = job?.steps.find((x) => x.id === stepId);
        if (!job || cur?.type !== 'action' || cur.state !== 'running' || cur.cancelled || cur.failure) return false;
        this.opts.writeSystemPrompt?.(sessionId, waitSessionContext(job, stepId));
        this.stampActionSession(sessionId, cur.action, cur.title || 'Step');
        const runtime = this.runtimeFor(cur.action, job);
        const refusal = this.runtimeRefusal(cur.action, runtime);
        if (refusal) {
          this.onStepFailed(jobId, stepId, refusal, { journal: false });
          return false;
        }
        this.opts.sessionManager.spawnDetached(sessionId, cwd, undefined, undefined, runtime);
        this.mutateStep(jobId, stepId, (st) => st.type === 'action'
          ? this.appendStepEvent({ ...st, state: 'waiting', manualSession: { id: sessionId, cwd }, updatedAt: this.ctx.now() }, 'spawned', 'orchestrator')
          : st);
        this.mutate(jobId, (j) => this.appendEvent(j, {
          kind: 'step_started', who: 'orchestrator', stepId, body: `${this.stepLabel(jobId, stepId)} — your session started`,
        }));
        this.opts.sessionManager.sendTurn(sessionId, { text: prompt });
        return true;
      },
    });
  }

  // Startup: re-arms the timers a restart dropped. A timed meta.wait already due fires on the
  // next macrotask, and the tick it runs resolves it (actionHandler.decide → resolve-wait).
  reconcileStartDelays(): void {
    const now = this.ctx.now();
    for (const j of this.opts.queue.list()) {
      if (j.state !== 'executing' && j.state !== 'failed') continue;
      for (const s of j.steps) {
        if (s.cancelled || s.failure) continue;
        if (s.type === 'orchestrated' && s.state === 'waiting') { this.syncOrchestratedWake(j.id, s.id); continue; }
        if (s.type === 'action' && s.state === 'waiting' && s.resumeAt != null) { this.scheduleStartWake(j.id, s.id, s.resumeAt); continue; }
        if (s.startAt != null && s.startAt > now) this.scheduleStartWake(j.id, s.id, s.startAt);
      }
    }
  }

  // A parked controller has nothing else that would ever tick it: the daemon runs no periodic
  // tick, and an empty inbox is not deliverable. So a `wait` carrying `resumeAt` needs a real
  // armed timer, dropped again the moment the step stops waiting on the clock. The tick it
  // fires reaches orchestratedHandler.decide → deliver-inbox → deliverInbox, which materializes
  // the `timer` item the delivery carries.
  private syncOrchestratedWake(jobId: string, stepId: string): void {
    const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    if (s?.type !== 'orchestrated') return;
    const at = !s.cancelled && !s.failure && s.state === 'waiting' ? s.waitingOn?.resumeAt : undefined;
    if (at == null) { this.clearStartTimer(jobId, stepId); return; }
    this.scheduleStartWake(jobId, stepId, at);
  }

  // ─────────────────────────────────────────────────────────
  // Write drafts — accept / revise / deny loop for external writes.
  // A step (or a controller, or one of its dispatches) composes the exact payload of an
  // external write and submits it via submit_write_draft WITHOUT performing it. The user
  // then accepts the pinned calls (→ the session resumes and the hook lets exactly those
  // calls through, see pinFor/matchPinnedCall), proposes changes (→ resumes with feedback,
  // nothing pinned), or denies it (→ terminal for the raiser, no pin ever created).
  // ─────────────────────────────────────────────────────────

  private draftHost(): DraftHost {
    return {
      now: () => this.ctx.now(),
      newId: () => this.ctx.newId(),
      getJob: (jobId) => this.opts.queue.get(jobId),
      getStep: (jobId, stepId) => this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId),
      mutateStep: (jobId, stepId, fn) => this.mutateStep(jobId, stepId, fn),
      appendStepEvent: (jobId, stepId, who, body) => this.mutate(jobId, (j) =>
        this.appendEvent(j, { kind: 'state_changed', who, stepId, body })),
      raiserBusy: (sid, key) => this.isSessionWorking(sid) || !!this.opts.sessionManager.runtimeSwitchPending?.(sid)
        || !!this.opts.interactive?.isInteractive(sid) || this.opts.governor?.describe(key).state === 'queued',
      resumeRaiser: (jobId, stepId, raisedBy, action) => {
        // Every branch is fire-and-forget from the caller's perspective, and each has a
        // synchronous-throw tail (writeEnvelope/augmentEnvelopeWithLessons/submitLaunch) past
        // its own internal provision() guard — `.catch` here is the backstop the comment above
        // armUnresolvedCheck's stale-Stop bookkeeping (and orchestratedHost's own
        // resumeController/spawnDispatch wiring) already rely on for every other fire-and-forget
        // resume: an uncaught rejection here is fatal to the daemon, not just this step.
        if (raisedBy.kind === 'dispatch') {
          const dispatchId = raisedBy.dispatchId;
          return this.dispatchResume(jobId, stepId, dispatchId).catch((e) =>
            this.onStepFailed(jobId, dispatchId, `dispatch resume failed: ${(e as Error).message ?? e}`, { journal: false }));
        }
        if (raisedBy.kind === 'controller') {
          // Rebind to the action that actually drafted the write, not the controller's own
          // action — a self-round bound to a sub-action (`code.merge-pr`, say) drafts under
          // that action's allowlist, and the hook now requires the resumed session to still be
          // bound to it for the approved call to match (see the account this fixes). Resuming
          // as the controller here would run the wrong skill AND deny the write it just got
          // approved.
          return this.resumeControllerRound(jobId, stepId, action, undefined).catch((e) =>
            this.onStepFailed(jobId, stepId, `controller resume failed: ${(e as Error).message ?? e}`, { journal: false }));
        }
        return this.dispatchActionResume(jobId, stepId).catch((e) =>
          this.onStepFailed(jobId, stepId, `step resume failed: ${(e as Error).message ?? e}`, { journal: false }));
      },
      settleDispatch: (jobId, stepId, dispatchId, reason) =>
        this.settleDispatch(jobId, stepId, dispatchId, 'cancelled', { failure: reason }),
      notifyControllerDenied: (jobId, stepId, feedback) => this.notifyControllerDenied(jobId, stepId, feedback),
      declineStep: (jobId, stepId, reason) => this.declineStep(jobId, stepId, reason),
      journal: (action, jobId, stepId, outcome, lesson) =>
        this.opts.journalStore?.append({ action, jobId, stepId, outcome, lesson, at: this.ctx.now() }),
      mergeReadiness: (jobId, stepId, prNumber, sha) => this.mergeReadiness(jobId, stepId, prNumber, sha),
      rerunReadiness: (jobId, stepId, runId) => this.rerunReadiness(jobId, stepId, runId),
      approveReadiness: (jobId, stepId, prNumber) => this.approveReadiness(jobId, stepId, prNumber),
      preapprovalDefaults: () => this.opts.preapprovalDefaults?.(),
      prReviewers: (cwd) => reviewersForCwd(this.opts.prReviewers?.() ?? [], cwd),
      noteVerdict: (jobId, stepId, detail) => this.opts.onDraftVerdict?.(jobId, stepId, detail),
      decisions: this.opts.decisions,
      mergingFromBase: (stepId, base) => {
        const path = this.opts.worktreeManager.get(stepId)?.worktreePath;
        return path ? gitMergingFromBase(path, base) : Promise.resolve(false);
      },
    };
  }

  private async mergeReadiness(jobId: string, stepId: string, prNumber: number, sha: string): Promise<string | undefined> {
    const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    if (s?.type !== 'orchestrated' || s.workspace.kind !== 'writable') return 'not a writable PR step';
    const { requireApproval } = this.preapprovalsFor(jobId, stepId);
    return readMergeReadiness(this.opts.runGh ?? defaultRunGh, s.workspace.repoCwd, prNumber, sha, s.pr?.comments, requireApproval);
  }

  private async approveReadiness(jobId: string, stepId: string, prNumber: number): Promise<string | undefined> {
    const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    if (s?.type !== 'orchestrated' || s.workspace.kind !== 'readonly') return 'not a PR review step';
    return readApproveReadiness(this.opts.runGh ?? defaultRunGh, s.workspace.repoCwd, prNumber, s);
  }

  private async rerunReadiness(jobId: string, stepId: string, runId: string): Promise<string | undefined> {
    const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    if (s?.type !== 'orchestrated' || s.workspace.kind !== 'writable') return 'not a writable PR step';
    return readRerunReadiness(this.opts.runGh ?? defaultRunGh, s.workspace.repoCwd, runId, s.workspace.branch);
  }

  // Delivers a WriteDraft denial to the controller. While the step is still parked at the gate
  // this goes out of band from the normal shouldDeliver pull cycle — mirrors resolveGate's
  // decline branch (deliverImmediate, not pushInbox/deliverInbox), because shouldDeliver
  // refuses everything but a user-message while `gate_pending_approval`, and `gate-resolved`
  // isn't one. `gate: undefined` is folded into that same mutation, same as resolveGate — a
  // live `gate` left behind on a `running` step renders Approve/Decline buttons resolveGate
  // then silently refuses (see orchestrated-inbox.ts's drainForDelivery comment). A step that
  // already left `gate_pending_approval` on its own (a user message beat the deny to it) still
  // gets the item queued — dropping it here would leave the controller attempting a write with
  // no pin, denied by the hook for a reason it never saw.
  private notifyControllerDenied(jobId: string, stepId: string, feedback: string): void {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (step?.type !== 'orchestrated') return;
    // A stale deny against a step that already resolved/failed/cancelled while parked must not
    // re-provision a worktree its own settle already archived, or resume a session its own
    // settle already closed. resumeControllerRound's own terminal re-check lives inside its
    // submitLaunch `run()`, which only fires AFTER provision() — too late to skip the throw a
    // just-archived worktree would produce there.
    if (isTerminalStep(step)) return;
    // `source: 'write-draft'` discriminates this from resolveGate's own gate-resolved delivery
    // (a declined VOLUNTARY gate) — see work-types.ts. Without it, a controller reading a bare
    // `{approved:false, feedback}` can't tell "the write was vetoed outright, pick a different
    // move" from "redo the drafted work with this feedback", and the two calls for opposite
    // behavior.
    const item: InboxItem = {
      id: this.ctx.newId(), at: this.ctx.now(), kind: 'gate-resolved',
      approved: false, feedback, source: 'write-draft',
    };
    this.mutateStep(jobId, stepId, (s) => {
      if (s.type !== 'orchestrated') return s;
      const withItem = { ...s, inbox: [...s.inbox, item] };
      // A draft denial opens no gate of its own, so an EARLIER voluntary gate's approval must
      // not survive to contradict it — the SKILL prose says gateApproved "clears the moment you
      // open your next gate"; this is the other event that has to clear it, or a controller
      // resuming with `gateApproved: true` alongside a same-turn decline item gets two answers
      // to two different questions.
      const cleared = { ...withItem, gateApproved: undefined, gateChoice: undefined };
      return s.state === 'gate_pending_approval'
        ? { ...deliverImmediate(cleared, [item]), gate: undefined }
        : cleared;
    });
    this.resumeControllerRound(jobId, stepId, undefined, undefined).catch((e) =>
      this.onStepFailed(jobId, stepId, `controller resume failed: ${(e as Error).message ?? e}`, { journal: false }));
  }

  // The draft turn submitted a payload for review. Parks the step (or dispatch) for the
  // user's decision — acceptDraft/reviseDraft/denyDraft drive the next turn. Returns the
  // outcome (rather than swallowing it, as before) so the MCP handler can tell the calling
  // session its draft was refused instead of reporting success regardless.
  onWriteDraftReady(jobId: string, stepId: string, draft: Omit<WriteDraft, 'id' | 'requestedAt'>, decisions?: DecisionArgs): Promise<SubmitDraftResult> {
    // Deciding such a draft settles or clears the triage gate without posting its accepted replies
    if (draft.raisedBy.kind !== 'dispatch' && this.orchestratedHost().getStep(jobId, stepId)?.gate?.raisedBy === TRIAGE_ACTION) {
      return Promise.resolve({ ok: false, reason: 'a triage gate is open on this step; no write draft can be raised until the user decides it' });
    }
    return submitDraft(this.draftHost(), jobId, stepId, draft, decisions);
  }

  // The only caller is the submit_write_draft MCP handler, which has just a (jobId, stepId,
  // dispatchId?) triple off the wire — not a Step it already holds. When `dispatchId` is set,
  // `stepId` names the PARENT orchestrated step, whose own action is the CONTROLLER —
  // resolving through `actionNameForStep(step)` alone would label a dispatched child's draft
  // with the controller's action instead of the child's own (same trap `journalGatedDenial`'s
  // comment documents for the sibling gated-denial path).
  actionForStep(jobId: string, stepId: string, dispatchId?: string): string | undefined {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (!step) return undefined;
    if (dispatchId && step.type === 'orchestrated') {
      return step.dispatches.find((d) => d.id === dispatchId)?.action;
    }
    // `s.controller` is fixed for the step's whole life — it never reflects a self-round's
    // temporary rebind (`self-round { action: 'code.merge-pr' }`), so a draft raised mid-round
    // would otherwise always be mislabelled with the controller's own action. `boundAction` is
    // the persisted mirror of the session's actual current identity (see resumeControllerRound).
    if (step.type === 'orchestrated') return step.boundAction ?? step.controller;
    return actionNameForStep(step);
  }

  // PWA "Approve & run": pins the (possibly user-edited) calls and resumes the session —
  // the hook lets exactly those calls through (see pinFor), everything else still denies.
  // Returns the outcome (see submitDraft/onWriteDraftReady) so the HTTP route can answer a
  // refused accept with a real status instead of 200-and-nothing-changed. Async: a
  // file-referencing call is hashed from disk before the accept can be recorded.
  async acceptDraft(jobId: string, stepId: string, draftId: string, calls: PinnedCall[]): Promise<DraftDecisionResult> {
    const sessionId = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId)?.sessionId;
    if (!sessionId) return acceptDraftImpl(this.draftHost(), jobId, stepId, draftId, calls);
    if (this.opts.sessionManager.runtimeSwitchPending?.(sessionId) || this.acceptingDrafts.has(sessionId)) {
      return { ok: false, status: 409, reason: 'A runtime switch or draft decision is in progress' };
    }
    this.acceptingDrafts.add(sessionId);
    try { return await acceptDraftImpl(this.draftHost(), jobId, stepId, draftId, calls); }
    finally { this.acceptingDrafts.delete(sessionId); }
  }

  // PWA "Propose changes": records feedback and resumes the same session for a redraft.
  // Nothing is pinned — the write still cannot fire until a later accept.
  reviseDraft(jobId: string, stepId: string, draftId: string, feedback: string): DraftDecisionResult {
    return reviseDraftImpl(this.draftHost(), jobId, stepId, draftId, feedback);
  }

  // PWA "Deny": the user is ruling out the write entirely, not asking for a different one.
  // Routes to whoever chose to run this action and journals against that chooser instead of
  // the action itself — see denyDraft's doc comment for why.
  denyDraft(jobId: string, stepId: string, draftId: string, reason: string): DraftDecisionResult {
    return denyDraftImpl(this.draftHost(), jobId, stepId, draftId, reason);
  }

  declineAuthorDraft(jobId: string, stepId: string, reason: string): void {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (step?.type !== 'action' || isTerminalStep(step) || !step.authorDraft) return;
    this.declineStep(jobId, stepId, reason);
    this.opts.journalStore?.append({ action: this.opts.queue.get(jobId)?.orchestratorAction ?? 'meta.orchestrate', jobId, stepId, outcome: 'declined', lesson: `${step.action} was run here and the user declined its draft: ${reason}` });
    if (step.sessionId) void this.closeSessions([step.sessionId]);
  }

  // Terminal, but NOT a failure: no `.failure`, no journal entry against the action, and
  // the job is not dragged toward `failed`. The step-review sees the reason and re-plans.
  private declineStep(jobId: string, stepId: string, reason: string): void {
    this.mutateStep(jobId, stepId, (s) => s.type !== 'action'
      ? s
      : { ...s, state: 'declined', updatedAt: this.ctx.now() });
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'step_resolved', who: 'user', stepId,
      body: `${this.stepLabel(jobId, stepId)} — declined: ${reason}`,
    }));
    void this.tickOne(jobId);
  }

  // Resume a write-draft action's persistent session for its next turn (commit after
  // approval, or redraft after feedback). Rebuilds the envelope at the stable path so the
  // resumed session re-reads the current phase/draft/feedback, then sendOrResume's it.
  private async dispatchActionResume(jobId: string, stepId: string, explicitRetry = false, reminder?: string): Promise<void> {
    const j = this.opts.queue.get(jobId);
    const s = j?.steps.find((x) => x.id === stepId);
    if (!j || !s || s.type !== 'action' || !s.sessionId) return;
    const sessionId = s.sessionId;
    const actionName = actionNameForStep(s);
    const envelope = handlerFor(s).buildEnvelope(s, j, this.ctx);
    const envelopePath = writeEnvelope(this.ctx.jobsDir, jobId, stepId, envelope);
    augmentEnvelopeWithLessons(envelopePath, this.opts.journalStore?.recent(actionName) ?? []);
    // Pre-existing (predates write-draft-gates): provision() is a documented throw site (bad
    // repoCwd, an invalid id, alignToBase on a writable re-provision) and this method is always
    // fired `void`/uncaught by its callers — an uncaught throw here is a fatal unhandled
    // rejection, not a caught error. Guarded now that accept/revise on an ActionStep makes this
    // the mainline resume path for the whole write-draft feature.
    let ws: { path: string | null };
    try {
      ws = await this.opts.worktreeManager.provision(stepId, s.workspace);
    } catch (e) {
      const reason = (e as Error).message ?? String(e);
      console.warn(`[work] worktree provision failed for step ${stepId}: ${reason}`);
      this.onStepFailed(jobId, stepId, `workspace provision failed: ${reason}`, { journal: false });
      return;
    }
    const cwd = ws.path ?? this.orchestratorCwd();
    const key = `${jobId}#${stepId}`;
    if (reminder && (this.reminderStale(sessionId) || this.launchPending(key))) return;
    // A resume queued behind an in-flight turn leaves a trailing Stop for the superseded
    // round; record it so the Stop handler drops it rather than failing this live step.
    if (this.opts.sessionManager.isWorking(sessionId)) {
      this.owedStaleStops.set(sessionId, (this.owedStaleStops.get(sessionId) ?? 0) + 1);
    }
    this.submitLaunch({
      key, jobId, stepId, sessionId, action: actionName, label: actionName,
      run: () => {
        const cur = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
        if (!cur || cur.type !== 'action' || cur.cancelled || cur.failure || cur.sessionId !== sessionId) return false;
        if (reminder && this.reminderStale(sessionId)) return false;
        const refusal = this.runtimeRefusal(actionName, this.opts.sessionManager.runtimeOf?.(sessionId) ?? 'claude');
        if (refusal) { this.onApiStop(sessionId, refusal); return false; }
        this.roleBySession.set(sessionId, { role: 'step', jobId, stepId });
        this.bindAction(sessionId, actionName);
        this.remindedSessions.delete(sessionId);
        try {
          this.opts.sessionManager.sendOrResume(
            sessionId, cwd, { text: reminder ?? this.resumePrompt(sessionId, actionName), retryDelivery: explicitRetry },
            { OUTPOST_ENVELOPE: envelopePath, JOB_ID: jobId, STEP_ID: stepId, STEP_TYPE: 'action' },
          );
        } catch (error) {
          this.onApiStop(sessionId, (error as Error).message);
          return false;
        }
        if (reminder) this.noteReminded(sessionId, actionName, jobId, stepId);
        return true;
      },
    });
  }

  // Resume a dispatch child's own session for its next turn after the user acts on a draft it
  // raised (commit after accept, or redraft after feedback) — dispatchActionResume only knows
  // how to resume an ActionStep's session, not one keyed by a dispatch id under a controller.
  // Mirrors spawnDispatchSession's envelope so the resumed session reads the same shape it
  // would have gotten on a fresh dispatch.
  private async dispatchResume(jobId: string, stepId: string, dispatchId: string, reminder?: string): Promise<void> {
    const j = this.opts.queue.get(jobId);
    const s = j?.steps.find((x) => x.id === stepId);
    if (!j || s?.type !== 'orchestrated') return;
    const d = s.dispatches.find((x) => x.id === dispatchId);
    if (!d || !d.sessionId) return;
    if (!this.jobAcceptsWork(jobId)) return;
    const sessionId = d.sessionId;
    const workspace = d.workspace ?? readonlyView(s.workspace);
    let ws: { path: string | null };
    try {
      ws = await this.opts.worktreeManager.provision(dispatchId, workspace, {
        expectRepo: expectRepoOf(s.inputs),
      });
    } catch (e) {
      // Same failure shape as spawnDispatchSession: fail the dispatch, not the parent step —
      // and never let this rejection go unhandled (this is `void`-called from resumeRaiser, so
      // an uncaught throw here is a fatal unhandled rejection, not a caught error).
      const reason = (e as Error).message ?? String(e);
      console.warn(`[work] worktree provision failed resuming dispatch ${dispatchId}: ${reason}`);
      this.settleDispatch(jobId, stepId, dispatchId, 'failed', { failure: `workspace provision failed: ${reason}` });
      return;
    }
    const cwd = this.dispatchCwd(d, ws.path);
    const writeGate = writeGateFor(currentDraftForRaiser(s, { kind: 'dispatch', dispatchId }));
    const envelope = {
      kind: 'step', jobId, stepId: dispatchId, parentStepId: stepId, type: 'action',
      title: `${d.action} (dispatch)`, description: d.brief, action: d.action, goal: d.brief,
      ...(d.inputs ? { inputs: d.inputs } : {}),
      job: { source: j.source, title: j.title, description: j.description, externalRef: j.externalRef },
      previousSteps: [], workspace, typePayload: { ...(writeGate ? { writeGate } : {}) },
    };
    const key = `${jobId}#${stepId}#${dispatchId}`;
    if (reminder && (this.reminderStale(sessionId) || this.launchPending(key))) return;
    const envelopePath = writeEnvelope(this.ctx.jobsDir, jobId, dispatchId, envelope);
    augmentEnvelopeWithLessons(envelopePath, this.opts.journalStore?.recent(d.action) ?? []);
    if (this.opts.sessionManager.isWorking(sessionId)) {
      this.owedStaleStops.set(sessionId, (this.owedStaleStops.get(sessionId) ?? 0) + 1);
    }
    this.submitLaunch({
      key, jobId, stepId, sessionId, action: d.action, label: d.action,
      run: () => {
        const cur = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
        const target = cur?.type === 'orchestrated' ? cur.dispatches.find((x) => x.id === dispatchId) : undefined;
        if (!target || target.sessionId !== sessionId || target.status === 'done'
          || target.status === 'failed' || target.status === 'cancelled') return false;
        if (!this.jobAcceptsWork(jobId)) return false;
        if (reminder && this.reminderStale(sessionId)) return false;
        this.roleBySession.set(sessionId, { role: 'dispatch', jobId, stepId, dispatchId });
        this.bindAction(sessionId, d.action);
        this.remindedSessions.delete(sessionId);
        this.opts.sessionManager.sendOrResume(
          sessionId, cwd,
          { text: reminder ?? this.resumePrompt(sessionId, d.action) },
          { OUTPOST_ENVELOPE: envelopePath, JOB_ID: jobId, STEP_ID: dispatchId, STEP_TYPE: 'action' },
        );
        if (reminder) this.noteReminded(sessionId, d.action, jobId, dispatchId);
        return true;
      },
    });
  }

  // Symmetric both ways: a dispatch session only ever sees the draft raised by ITS OWN
  // dispatch id, and a step/controller session never sees one raised by any of its dispatch
  // children (a controller registers as role:'step', so this has to be checked explicitly
  // rather than falling out of the dispatch branch alone). Shared by draftForSession (pinning)
  // and draftStateFor (hook deny-reason detail) so they can't drift on which draft is "current".
  //
  // Scoped to the session's OWN currently-bound action (actionForSession — the live,
  // per-session identity `bindAction` maintains, not just the step's persisted mirror) so a
  // controller that has since rebound to a different action can never match a pin — or see a
  // writeGate for — a draft an EARLIER, different bound action drafted. The hook doesn't trust
  // the envelope, so this has to be enforced here independently of the envelope-side scoping in
  // resumeControllerRound/orchestratedHandler.buildEnvelope, not instead of it.
  private resolveCurrentDraft(sessionId: string): WriteDraft | undefined {
    const role = this.roleBySession.get(sessionId);
    if (!role || role.role === 'orchestrator') return undefined;
    const step = this.opts.queue.get(role.jobId)?.steps.find((s) => s.id === role.stepId);
    if (!step) return undefined;
    const raisedBy: DraftRaisedBy = role.role === 'dispatch'
      ? { kind: 'dispatch', dispatchId: role.dispatchId }
      : step.type === 'orchestrated' ? { kind: 'controller' } : { kind: 'step' };
    return currentDraftForRaiser(step, raisedBy, this.actionForSession(sessionId));
  }

  // The session's currently-approved draft, if any — the one whose pinned calls the hook may
  // let through.
  //
  // Picks the LATEST approved draft, not the first: submitDraft's `kept` filter retains every
  // approved draft forever (so a spent pin can still be looked up), so a step making two
  // gated writes accumulates two — the oldest would starve the second write's pin forever.
  private draftForSession(sessionId: string): WriteDraft | undefined {
    const draft = this.resolveCurrentDraft(sessionId);
    return draft?.approvedAt ? draft : undefined;
  }

  // Hook deny-reason detail: lets the PreToolUse hook tell "nothing drafted yet" from "a draft
  // is awaiting the user" from "an approved draft exists but this call isn't (or is no longer)
  // one of its pins" — each needs different guidance for the model composing the next call.
  draftStateFor(sessionId: string): 'none' | 'pending' | 'approved' {
    const draft = this.resolveCurrentDraft(sessionId);
    if (!draft) return 'none';
    return draft.approvedAt ? 'approved' : 'pending';
  }

  // Hook backstop: the one call an approved draft actually authorizes, or undefined. The
  // PreToolUse hook denies every external write that doesn't match a live pin — even if the
  // skill tries something the user never saw.
  pinFor(sessionId: string, toolName: string, toolInput: unknown): PinnedCall | undefined {
    const draft = this.draftForSession(sessionId);
    return draft ? matchPinnedCall(draft, toolName, toolInput) : undefined;
  }

  // PreToolUse allow: the call is about to run, so the pin is spent and can't authorize a
  // second call. `toolUseId` is Claude's id for THIS call — recorded so a later
  // PostToolUseFailure can prove it's releasing the pin ITS call spent, not just a pin whose
  // payload happens to match (see releaseConsumedPin).
  consumePin(sessionId: string, callId: string, toolUseId?: string): void {
    this.stampPin(sessionId, callId, { consumedAt: this.ctx.now(), consumedToolUseId: toolUseId, releasedAfterFailure: undefined });
  }

  // PostToolUseFailure (via releaseConsumedPin) or a direct release: the call didn't
  // determinably succeed, so the pin is not spent. Also clears consumedToolUseId — leaving it
  // would read as "not consumed, consumed by tu-1", a self-contradictory record (round 3,
  // MINOR 3). Harmless today since every lookup gates on consumedAt first, but a released pin
  // should carry no id to accidentally match against.
  releasePin(sessionId: string, callId: string): void {
    this.stampPin(sessionId, callId, { consumedAt: undefined, consumedToolUseId: undefined, releasedAfterFailure: true });
  }

  // PostToolUseFailure only has the tool name + input the model called with (plus its own
  // tool_use_id), not the pin id it matched — pinFor can't find it either, since pinFor
  // deliberately skips consumed calls (that's the whole point of a pin: matchPinnedCall never
  // re-authorizes a spent one).
  //
  // Matches ONLY by tool_use_id — no payload fallback (round 3 review: an earlier version fell
  // back to payload matching when no id was available, which is fail-OPEN and contradicted
  // this file's own is_interrupt reasoning one method up). A non-zero exit or a thrown call
  // means the tool reported failure, not proof the write never landed (a compound clause's
  // first half can still have run; an MCP write can throw after the server already applied
  // it) — see PinnedCall.releasedAfterFailure. We accept that residual risk (a possible
  // duplicate write) for the SPECIFIC call whose failure we were told about, but payload alone
  // can't tell that call apart from: a duplicate/replayed delivery of an OLDER failure (whose
  // retry may since have succeeded — releasing then re-arms an already-landed write), a
  // cross-session/forged id (a spawned session carries DAEMON_AUTH, so forging the loopback
  // POST costs nothing but command text the model already knows — the id branch at least
  // requires a real consumed tool_use_id), or two identically-payloaded pins in one draft
  // where only one was actually spent by this call. "No id available" and "id supplied but
  // matches nothing" are the same epistemic state — cannot prove which call failed — so both
  // fail closed the same way, at the cost of one re-approval rather than a possible
  // double-write. That also means a future payload-shape drift degrades to "no release,
  // re-approve" rather than to "guess," which is the direction we want. draftForSession keeps
  // this session-scoped like every other pin lookup, so a dispatch's failure can never reach a
  // sibling's pin regardless.
  releaseConsumedPin(sessionId: string, toolName: string, toolInput: unknown, toolUseId: string | undefined): void {
    const draft = this.draftForSession(sessionId);
    const tag = `${sessionId.slice(0, 8)} ${toolName}`;
    // No draft is the ORDINARY case, not a signal: PostToolUseFailure is registered globally
    // (runtime/claude/settings.ts) and this runs unconditionally for every failed tool call anywhere in
    // the system — a typo in an interactive session, any non-lenient command exiting non-zero
    // outside a gated step. Logging that at warn would dwarf every other [work] warn in this
    // file (all scoped to rare engine-internal failures) and bury the two cases below that
    // actually mean something's wrong. Silent when the session has no WorkEngine role at all
    // (interactive sessions are the bulk of this); debug-level when it has a role but nothing
    // approved yet, since that's at least specific to a job/step someone could look up.
    if (!draft) {
      if (this.roleBySession.has(sessionId)) {
        console.debug(`[work] releaseConsumedPin ${tag}: session has a role but no approved draft — nothing to release`);
      }
      return;
    }
    if (!toolUseId) {
      console.warn(`[work] releaseConsumedPin ${tag}: failure event carried no tool_use_id — refusing to guess by payload, pin stays consumed`);
      return;
    }
    const match = draft.calls.find((c) => c.consumedAt !== undefined && c.consumedToolUseId === toolUseId);
    if (!match) {
      console.warn(`[work] releaseConsumedPin ${tag}: tool_use_id ${toolUseId} matches no currently-consumed pin — stale/duplicate delivery or already released, leaving as-is`);
      return;
    }
    this.releasePin(sessionId, match.id);
  }

  // A gated denial leaves journal evidence like a step failure does, but is neither derived
  // nor deduped like one — three differences from journalBlocker:
  //  - `action` is the caller's (the hook already knows exactly which action it denied),
  //    NOT actionNameForStep(step): for a dispatch session, role.stepId is the PARENT
  //    orchestrated step, whose action is the CONTROLLER — journaling against that would
  //    both miss the child's own evidence and pollute the controller's journal with a lesson
  //    about someone else's action (review round 2, IMPORTANT 1).
  //  - dedupe/key on the dispatch's OWN id, not the parent step's, for the same reason
  //    `stampPin` does: two sequential dispatches of the same child action under one
  //    controller would otherwise share a dedupe slot and the second denial would be
  //    silently dropped (review round 3, item 2).
  //  - the outcome is 'gated_denied', not 'blocked', and hasEntryForStep is scoped to match
  //    that same outcome (not "any entry") — a gated denial must not occupy onStepFailed's
  //    one-entry-per-step 'blocked' backstop, which is the only place a step's real failure
  //    reason survives (review round 2, IMPORTANT 2).
  journalGatedDenial(sessionId: string, action: string, reason: string): void {
    const role = this.roleBySession.get(sessionId);
    if (!role || role.role === 'orchestrator') return;
    const journal = this.opts.journalStore;
    if (!journal) return;
    const stepId = role.role === 'dispatch' ? role.dispatchId : role.stepId;
    if (journal.hasEntryForStep(action, role.jobId, stepId, { outcome: 'gated_denied' })) return;
    journal.append({ action, jobId: role.jobId, stepId, outcome: 'gated_denied', lesson: reason });
  }

  // Scoped to the session's OWN draft (draftForSession), not every draft on the step —
  // `PinnedCall.id` is only unique WITHIN a draft, so two dispatches under one controller can
  // each own a `c1`. Stamping across all drafts would let one dispatch's consume/release
  // reach into a sibling's unrelated pin of the same id.
  private stampPin(sessionId: string, callId: string, patch: Pick<PinnedCall, 'consumedAt' | 'consumedToolUseId' | 'releasedAfterFailure'>): void {
    const role = this.roleBySession.get(sessionId);
    if (!role || role.role === 'orchestrator') return;
    const draft = this.draftForSession(sessionId);
    if (!draft) return;
    this.mutateStep(role.jobId, role.stepId, (s) => ({
      ...s,
      drafts: (s.drafts ?? []).map((d) => d.id !== draft.id ? d : {
        ...d,
        calls: d.calls.map((c) => c.id === callId ? { ...c, ...patch } : c),
      }),
    }));
  }

  // `journal: false` for failures the action itself didn't cause — a daemon bounce or a
  // workspace that wouldn't provision say nothing about the skill, and would crowd real
  // lessons out of the bounded per-action journal.
  onStepFailed(jobId: string, stepId: string, reason: string, opts: { journal?: boolean; resumable?: boolean; updateRound?: (s: OrchestratedStep) => OrchestratedStep } = {}): void {
    // Same dispatch short-circuit as onStepResolved: a dispatch's failure is the
    // controller's to interpret via the next inbox delivery, not an automatic step failure.
    const parentStepId = this.findDispatchStepId(jobId, stepId);
    if (parentStepId) {
      this.settleDispatch(jobId, parentStepId, stepId, 'failed', { failure: reason });
      return;
    }
    if (opts.journal !== false) this.journalBlocker(jobId, stepId, reason);
    this.mutateStep(jobId, stepId, (s) => {
      const step = s.type === 'orchestrated' && opts.updateRound ? opts.updateRound(s) : s;
      const next: Step = { ...step, failure: { reason, at: this.ctx.now(), ...(opts.resumable ? { resumable: true as const } : {}) } };
      // action steps reach failure only through `.failure` — this is the sole producer
      // of `state: 'failed'`, and only orchestrated steps go through it. Set both so they
      // agree, rather than leaving `state` frozen at whatever it was mid-round: a step the
      // engine treats as terminal (via `.failure`) still reading 'running'/'waiting' is exactly
      // the inconsistency applyMove/validateNext guard against on both fields.
      if (next.type === 'orchestrated') next.state = 'failed';
      return this.appendStepEvent(next, 'failed', 'session');
    });
    this.settleOrchestratedStep(jobId, stepId, 'keep');
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'step_failed', who: 'session', stepId, body: `${this.stepLabel(jobId, stepId)} — ${reason}`,
    }));
  }

  // The step judged the plan wrong, so the planner runs at once rather than after the group
  // settles: every sibling still running is running on the plan being questioned.
  onReplanRequested(
    jobId: string, stepId: string, req: { reason: string; evidence?: string; suggestion?: string },
    opts: { updateRound?: (s: OrchestratedStep) => OrchestratedStep } = {},
  ): void {
    const j = this.opts.queue.get(jobId);
    const cur = j?.steps.find((s) => s.id === stepId);
    if (!j || !cur) throw new Error(`unknown step ${stepId}`);
    if (isTerminalStep(cur)) throw new Error('the step has already settled');
    // Two strikes hands a step/planner disagreement to the user. A meta.session or a conversational
    // step is already the user talking, so a repeat request is their call and goes to the planner.
    const userDriven = (cur.type === 'action' && cur.action === 'meta.session') || this.isConversationalStep(jobId, stepId);
    if (cur.attempts?.some((a) => a.kind === 'replan') && !userDriven) {
      this.onStepFailed(jobId, stepId, `asked for a replan twice: ${req.reason}`, opts);
      return;
    }
    this.mutateStep(jobId, stepId, (s) => {
      const step = s.type === 'orchestrated' && opts.updateRound ? opts.updateRound(s) : s;
      return this.appendStepEvent({
        ...step,
        state: 'replan_requested',
        replanRequest: { ...req, at: this.ctx.now() },
        ...(step.type === 'action' ? { drafts: (step.drafts ?? []).filter((d) => !!d.approvedAt) } : {}),
      } as Step, 'replan_requested', 'session');
    });
    if (cur.type === 'orchestrated') {
      this.settleOrchestratedStep(jobId, stepId, 'keep');
    } else if (cur.sessionId) {
      // A meta.session's manualSession stays open as history, the same as after a report.
      void this.closeSessions([cur.sessionId]).catch((e) =>
        console.error(`[work] replan ${stepId.slice(0, 8)}: ${(e as Error).message}`));
    }
    this.opts.journalStore?.append({
      action: j.orchestratorAction ?? 'meta.orchestrate', jobId, stepId, outcome: 'replan-requested',
      lesson: `${actionNameForStep(cur)} asked for a replan: ${req.reason}`.slice(0, 300),
    });
    const label = this.stepLabel(jobId, stepId);
    this.routeReplan(
      jobId,
      {},
      (jj) => {
        const superseded = jj.pendingReconciliation
          ? this.appendEvent(jj, { kind: 'plan_rejected', who: 'system', body: `amendment superseded by ${label}'s replan request` })
          : jj;
        return this.appendEvent(
          { ...superseded, state: 'planning', reviewingStepId: undefined, pendingReconciliation: undefined },
          { kind: 'step_replan_requested', who: 'session', stepId, body: `${label} — ${req.reason}` },
        );
      },
      `A step asked for a replan:\n\n${req.reason}\n\nRe-read $OUTPOST_ENVELOPE (replanRequest, currentSteps) and post an amended plan via submit_plan with mode=replan.`,
    );
  }

  // A blocker must always reach the action's journal. It's the only signal
  // meta.improve-actions gets that a skill is mis-specified, and the failure modes that
  // matter most — an allowlist gap, a missing envelope field — recur identically on every
  // future run until someone sees them. Actions are instructed to journal their own,
  // better-distilled lesson before failing; this is the backstop for the ones that don't.
  private journalBlocker(jobId: string, stepId: string, reason: string): void {
    const journal = this.opts.journalStore;
    if (!journal) return;
    const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    if (!s) return;
    const action = actionNameForStep(s);
    // Any self-authored lesson defers to the session's own account; daemon-written entries explain nothing
    if (journal.hasEntryForStep(action, jobId, stepId, { excludeOutcomes: ['gated_denied', 'reprompted'] })) return;
    journal.append({ action, jobId, stepId, outcome: 'blocked', lesson: reason });
  }

  // ─────────────────────────────────────────────────────────
  // Orchestrated step control loop — the host binding for orchestrated-runner.ts.
  // ─────────────────────────────────────────────────────────

  preapprovalsFor(jobId: string, stepId: string): EffectivePreapprovals {
    const j = this.opts.queue.get(jobId);
    const s = j?.steps.find((x) => x.id === stepId);
    return effectivePreapprovals(this.opts.preapprovalDefaults?.(), j?.preapprovals, s?.type === 'orchestrated' ? s.preapprovals : undefined);
  }

  // A review stage runs in the tree it reviews, so that repo's CLAUDE.md is the one it loads
  private dispatchCwd(d: Dispatch, provisioned: string | null): string {
    return provisioned ?? stageTreeOf(d) ?? this.orchestratorCwd();
  }

  private reviewPipelineHost(): ReviewPipelineHost {
    const host = this.orchestratedHost();
    return {
      getStep: host.getStep,
      mutateStep: host.mutateStep,
      jobAcceptsWork: (jobId) => this.jobAcceptsWork(jobId),
      provision: async (id, ws, inputs) => (await this.opts.worktreeManager.provision(id, ws, { expectRepo: expectRepoOf(inputs) })).path,
      releaseTree: (id) => {
        void this.archiveWorktreeFor(id).catch((e) => console.error(`[work] releasing review tree ${id}: ${(e as Error).message}`));
      },
      closeSessions: (ids) => {
        void this.closeSessions(ids).catch((e) => console.error(`[work] closing review stages: ${(e as Error).message}`));
      },
      spawnChild: (jobId, stepId, d) => {
        this.spawnDispatchSession(jobId, stepId, d).catch((e) =>
          this.settleDispatch(jobId, stepId, d.id, 'failed', { failure: `dispatch spawn failed: ${(e as Error).message ?? e}` }));
      },
      settle: (jobId, stepId, dispatchId, status, r) => this.settleDispatch(jobId, stepId, dispatchId, status, r),
      newId: () => this.ctx.newId(),
      now: () => this.ctx.now(),
    };
  }

  private orchestratedHost(): OrchestratedHost {
    return {
      preapprovalsFor: (jobId, stepId) => this.preapprovalsFor(jobId, stepId),
      decisions: this.opts.decisions,
      postingReplies: (stepId) => this.postingReplies.has(stepId),
      appendStepEvent: (jobId, stepId, body) => this.mutate(jobId, (j) => this.appendEvent(j, { kind: 'state_changed', who: 'system', stepId, body })),
      getStep: (jobId, stepId) => {
        const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
        return s?.type === 'orchestrated' ? s : undefined;
      },
      mutateStep: (jobId, stepId, fn) => this.opts.queue.mutate(jobId, (j) => ({
        ...j,
        steps: j.steps.map((s) => s.id === stepId && s.type === 'orchestrated' ? fn(s) : s),
      })),
      sessionWorking: (sid) => this.opts.sessionManager.isWorking(sid),
      // Both are fire-and-forget, and only their provision() call is guarded internally. A
      // throw anywhere else (envelope build/write, lesson augmentation, action catalog) is
      // an unhandled rejection that would leave the step hung or the dispatch stuck
      // `queued`, with no failure event and no global unhandledRejection handler to catch it.
      resumeController: (jobId, stepId, action, note, selected) => {
        this.resumeControllerRound(jobId, stepId, action, note, selected).catch((e) =>
          this.onStepFailed(jobId, stepId, `controller resume failed: ${(e as Error).message ?? e}`, { journal: false }));
      },
      spawnDispatch: (jobId, stepId, d) => {
        this.spawnDispatchSession(jobId, stepId, d).catch((e) =>
          this.settleDispatch(jobId, stepId, d.id, 'failed', { failure: `dispatch spawn failed: ${(e as Error).message ?? e}` }));
      },
      resolveStep: (jobId, stepId, output, update) => this.resolveStepByController(jobId, stepId, output, update),
      failStep: (jobId, stepId, reason, updateRound) => this.onStepFailed(jobId, stepId, reason, { updateRound }),
      requestReplan: (jobId, stepId, req, updateRound) => this.onReplanRequested(jobId, stepId, req, { updateRound }),
      scheduleDelivery: (jobId, stepId, at) => this.scheduleDelivery(jobId, stepId, at),
      actionInfo: {
        sideEffects: (a) => this.opts.actionRegistry?.getAction(a)?.frontmatter.outpost.side_effects,
      },
      runtimeRefusal: (jobId, stepId, action, via) => {
        if (!this.opts.runtimes) return undefined;
        const job = this.opts.queue.get(jobId);
        const step = job?.steps.find((x) => x.id === stepId);
        const runtime = via === 'self-round' && step?.sessionId
          ? this.opts.sessionManager.runtimeOf(step.sessionId)
          : this.runtimeFor(action, job);
        return this.runtimeRefusal(action, runtime);
      },
      newId: () => this.ctx.newId(),
      now: () => this.ctx.now(),
    };
  }

  // A job the user threw away or closed out is over, but terminateJobResources leaves each
  // step's own state untouched — so every one of these entry points would happily deliver to a
  // step that still reads `waiting`, resume its controller, and have sendOrResume respawn the
  // session the teardown just closed. The routes guard this too, but they are not the only
  // caller: PrWatcher.syncNow walks the whole queue with no state filter, so an abandoned job
  // with an open PR keeps pushing watcher events in here. `failed` is deliberately live — it's
  // a recoverable halt (see tickOne), and `planning` covers a step-review in flight.
  private jobAcceptsStepWork(jobId: string): boolean {
    const state = this.opts.queue.get(jobId)?.state;
    return state !== undefined && state !== 'abandoned' && state !== 'done';
  }

  // False during teardown too, so a settle racing terminateJobResources can't wake the step
  private jobAcceptsWork(jobId: string): boolean {
    return this.jobAcceptsStepWork(jobId) && !this.terminatingJobs.has(jobId);
  }

  // Each of these can park the step on a timed wait, or take it off one — re-sync the armed
  // wake after every move rather than trusting each branch to remember.
  // Synchronous unless this round owes a UI snapshot, so every other move lands before it returns.
  onStepProgress(jobId: string, stepId: string, p: ProgressPayload): string[] | undefined | Promise<string[] | undefined> {
    if (!this.jobAcceptsStepWork(jobId)) return;
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (step?.type === 'orchestrated' && step.pendingRound && !step.pendingRound.delivery) {
      throw new Error('The next controller round has not started');
    }
    const cwd = step?.type === 'orchestrated' ? this.uiSnapshotCwd(step) : undefined;
    const measure = step?.type === 'orchestrated' && startsReviewPass(step, p.next);
    if (!cwd && !measure) return this.applyProgress(jobId, stepId, p);
    // A refused gate must not leave the snapshot below behind
    if (p.next.kind === 'gate') takeGate(this.orchestratedHost(), jobId, stepId, p.next, p.artifacts);
    let diffSize: Size | undefined;
    // Chained per step so each snapshot reads the ids the previous one allocated.
    const run = (this.uiSnapshotChain.get(stepId) ?? Promise.resolve())
      .then(async () => {
        if (cwd) await this.recordUiSnapshot(jobId, stepId, cwd, p);
        if (measure) diffSize = await this.measureDiff(stepId);
      });
    const link = run.catch(() => {});
    this.uiSnapshotChain.set(stepId, link);
    return run.then(() => {
      if (this.uiSnapshotChain.get(stepId) === link) this.uiSnapshotChain.delete(stepId);
      // The job can be abandoned while git runs; applyMove already ignores a settled step.
      return this.jobAcceptsStepWork(jobId) ? this.applyProgress(jobId, stepId, p, diffSize) : undefined;
    });
  }

  private async measureDiff(stepId: string): Promise<Size | undefined> {
    const rec = this.opts.worktreeManager.get(stepId);
    if (!rec || rec.archivedAt) return undefined;
    const changes = await gitUncommittedAdditions(rec.worktreePath);
    return changes && handWrittenSize(changes);
  }

  private applyProgress(jobId: string, stepId: string, p: ProgressPayload, diffSize?: Size): string[] | undefined {
    const before = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    const warnings = applyMove(this.orchestratedHost(), jobId, stepId, p, diffSize);
    this.syncOrchestratedWake(jobId, stepId);
    void this.refreshUnpushedWork(jobId, stepId);
    const estimate = before?.type === 'orchestrated' && before.controller === 'code.orchestrate-pr'
      && !before.artifacts?.implementation && p.artifacts?.implementation
      ? planSize(before.artifacts?.implPlan) : undefined;
    if (estimate) void this.journalEstimateMiss(jobId, stepId, estimate);
    return warnings;
  }

  // The size check trusts the plan's own estimate, so a low one slips through. Measured once,
  // when the first implement round lands and the work is still uncommitted, and a miss goes to
  // code.plan's journal: the next plan round reads it, and meta.improve-actions can cite it.
  private async journalEstimateMiss(jobId: string, stepId: string, estimate: Size): Promise<void> {
    const size = await this.measureDiff(stepId);
    const lesson = size && estimateMiss(estimate, size);
    if (lesson) this.opts.journalStore?.append({ action: 'code.plan', jobId, stepId, outcome: 'underestimated', lesson, at: this.ctx.now() });
  }

  private uiSnapshotCwd(step: OrchestratedStep): string | undefined {
    if (step.workspace.kind !== 'writable' || step.boundAction !== UI_IMPLEMENT || !visualLensOn(step)) return undefined;
    const rec = this.opts.worktreeManager.get(step.id);
    return rec && !rec.archivedAt ? rec.worktreePath : undefined;
  }

  // Taken before the move applies, so the next turn's `code.review-visual` dispatch already has a
  // snapshot to name. A failure leaves no snapshot, and the policy then has nothing new to review.
  private async recordUiSnapshot(jobId: string, stepId: string, cwd: string, p: ProgressPayload): Promise<void> {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (step?.type !== 'orchestrated') return;
    try {
      // Only this round's matrix: an older one would label another tree's screenshots as this one's.
      const snap = await takeUiSnapshot(cwd, step, p.artifacts?.uiMatrix, this.ctx.now());
      this.mutateStep(jobId, stepId, (s) => {
        if (s.type !== 'orchestrated') return s;
        const next = { ...s, uiSnapshots: [...(s.uiSnapshots ?? []), snap] };
        return { ...next, artifacts: { ...(next.artifacts ?? {}), visualScores: renderVisualScores(visualLoop(next)) } };
      });
    } catch (e) {
      console.error(`[work] ui snapshot ${stepId.slice(0, 8)}: ${(e as Error).message}`);
    }
  }

  // What PrWatcher reads into `pr.hasUnpushedWork`; undefined for a step with no live worktree
  async readUnpushedWork(stepId: string): Promise<boolean | undefined> {
    const rec = this.opts.worktreeManager.get(stepId);
    if (!rec || rec.archivedAt) return undefined;
    return gitHasUnpushedWork(rec.worktreePath);
  }

  // A controller that just parked on "push this" can't wait for the watcher's next sweep to say so
  private async refreshUnpushedWork(jobId: string, stepId: string): Promise<void> {
    const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    if (s?.type !== 'orchestrated' || s.workspace.kind !== 'writable') return;
    const has = await this.readUnpushedWork(stepId);
    if (has !== undefined) this.applyPrFacts(jobId, stepId, { hasUnpushedWork: has });
  }

  pushStepInbox(jobId: string, stepId: string, item: NewItem): void {
    if (!this.jobAcceptsStepWork(jobId)) return;
    pushInbox(this.orchestratedHost(), jobId, stepId, item);
    this.syncOrchestratedWake(jobId, stepId);
  }

  // False when a triage gate's approval settles its own decision sequence, so the caller must not resolve it
  resolveStepGate(jobId: string, stepId: string, approved: boolean, feedback?: string, choice?: string): boolean {
    if (!this.jobAcceptsStepWork(jobId)) return true;
    const host = this.orchestratedHost();
    // Both the applier and the Approve route land here, so neither can approve a triage gate without posting its replies
    const gate = host.getStep(jobId, stepId)?.gate;
    if (approved && choice === undefined && gate?.raisedBy === TRIAGE_ACTION) {
      const seq = host.decisions?.current(gateKey(jobId, stepId));
      const bound = seq && seq.resolvedAt === undefined && binds(seq, { postedAt: gate.requestedAt });
      this.approveTriageGate(jobId, stepId, bound ? seq.items : [], feedback).catch((e) =>
        this.onStepFailed(jobId, stepId, `posting accepted replies failed: ${(e as Error).message ?? e}`, { journal: false }));
      return false;
    }
    resolveGate(host, jobId, stepId, approved, feedback, choice);
    this.syncOrchestratedWake(jobId, stepId);
    return true;
  }

  // Runs synchronously up to acceptDraft, so the gate is already cleared or handed back when resolveStepGate returns
  private async approveTriageGate(jobId: string, stepId: string, items: DecisionItem[], feedback?: string): Promise<void> {
    const host = this.orchestratedHost();
    this.postingReplies.add(stepId);
    try {
      await approveTriageGateImpl({
        stepId,
        getStep: () => host.getStep(jobId, stepId),
        mutateStep: (fn) => host.mutateStep(jobId, stepId, fn),
        now: () => host.now(),
        newId: () => host.newId(),
        resolveGate: (approved, feedback) => {
          resolveGate(host, jobId, stepId, approved, feedback);
          this.syncOrchestratedWake(jobId, stepId);
        },
        settleGate: () => host.decisions?.settle(gateKey(jobId, stepId)),
        acceptDraft: (draftId, calls) => this.acceptDraft(jobId, stepId, draftId, calls),
      }, items, feedback);
    } finally {
      this.postingReplies.delete(stepId);
    }
    this.syncOrchestratedWake(jobId, stepId);
  }

  // The cleanup every terminal transition of an orchestrated step owes, whichever route got
  // there — the user's mark-resolved, the controller's resolve or fail move, a policy strike,
  // a crash. Each route used to do its own subset, so a failed step could still spawn a child.
  //
  // A `queued` dispatch's parked launch survives the status flip unless dropped here too —
  // the governor doesn't read Dispatch.status, so a launch parked under token headroom would
  // still fire later, flip the dispatch back to 'running', and spawn a real session for a step
  // that's already over. Scoped to this step (not the job-wide `cancel()` used by abandon/
  // delete/reset) so a sibling step's own parked launch is untouched.
  //
  // A `running` dispatch is left alone — killing its session would discard real work already
  // in flight; its eventual settleDispatch/submit_step_progress just updates a dispatch record
  // nobody reads anymore, because applyMove refuses to act on an already-terminal step.
  //
  // `reap: 'archive'` is for the ONE terminal that means the work landed — the controller's own
  // resolve move, i.e. the PR merged. Archiving runs `git worktree remove --force` + `branch -D`
  // (see WorktreeManager.tearDown), so anywhere else it destroys uncommitted work and a local
  // branch that was never pushed: on a failure that's the only evidence of WHY (and it 404s the
  // diff view), and on a user's mark-resolved it's worse — the PWA recommends that button for a
  // controller whose session died mid-step, so the escape hatch would eat the implementation.
  // A kept worktree still gets reaped by terminateJobResources when the job is abandoned or
  // deleted, so nothing leaks permanently. The session is closed either way: the transcript
  // lives in the event log, so ending the process costs nothing.
  private settleOrchestratedStep(jobId: string, stepId: string, reap: 'archive' | 'keep'): void {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (step?.type !== 'orchestrated') return;
    this.opts.governor?.cancelStep(jobId, stepId);
    // A wake armed by a legacy `wait` outlives the step otherwise. Firing it would only tick a
    // job whose decide() ignores a terminal step, but there is no reason to hold the timer.
    this.clearStartTimer(jobId, stepId);
    let stageSessions: string[] = [];
    let stoppedParents: string[] = [];
    this.mutateStep(jobId, stepId, (s) => {
      if (s.type !== 'orchestrated') return s;
      const reviews = stopReviews(s.dispatches, this.ctx.now());
      stageSessions = reviews.sessions;
      stoppedParents = reviews.parents;
      const next: OrchestratedStep = {
        ...s,
        // A dispatch parked at `awaiting_approval` has no one left to decide its draft once
        // the parent step itself is settling — same as one that never spawned.
        dispatches: reviews.dispatches.map((d) => d.status === 'queued' || d.status === 'awaiting_approval'
          ? { ...d, status: 'cancelled', finishedAt: this.ctx.now() }
          : d),
        // A pending (unapproved) draft has no raiser left to act on it once the step itself is
        // settling — cancelling the dispatch above doesn't remove ITS draft. This is the main
        // gate for an ORCHESTRATED step, not just belt-and-suspenders: acceptDraft/reviseDraft/
        // denyDraft's own terminal-step check is a second, independent layer here (in case some
        // future settle path forgets to prune here), but without THIS drop a stale draft left
        // behind would still be a live lever — POST /approve would find it, flip a just-cancelled
        // dispatch back to `running`, and dispatchResume would re-provision a worktree and
        // relaunch a child of a dead step. This function is orchestrated-only (see the early
        // return above) — an ActionStep has no equivalent drop anywhere, so for that step type
        // the terminal-step check in write-draft-runner.ts is the SOLE gate, not defence-in-depth.
        // Approved drafts are left alone — they're the audit trail for a write already
        // (partially) committed, same as everywhere else that keeps them forever.
        drafts: (s.drafts ?? []).filter((d) => !!d.approvedAt),
      };
      return next;
    });
    // Settled, not just cancelled, so a controller resumed after a recoverable failure hears its review ended
    for (const id of stoppedParents) this.settleDispatch(jobId, stepId, id, 'cancelled', { failure: 'review stopped: its step settled' });
    // Only the landing settle drops snapshot refs: a failed or replanned step can be retried,
    // and its restore still names the best snapshot's commit. Teardown drops the rest.
    const cleanup = this.closeSessions(stageSessions).then(() => reap === 'archive'
      ? this.dropUiSnapshotRefs(step).then(() => this.archiveStepResources(jobId, stepId))
      : this.closeSessions(step.sessionId ? [step.sessionId] : []));
    void cleanup.catch((e) =>
      console.error(`[work] settle ${stepId.slice(0, 8)}: ${(e as Error).message}`));
  }

  // The controller's own `resolve` move — the ONE terminal that means the work landed, and so
  // the only one that archives the worktree. Reached only through the orchestrated host, never
  // from a route or an MCP tool: those cannot prove they are the controller deciding rather
  // than a bound action reporting its own output (see onStepResolved).
  private resolveStepByController(jobId: string, stepId: string, _output: string, update?: (s: OrchestratedStep) => OrchestratedStep): void {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (step?.type !== 'orchestrated' || step.state === 'resolved') return;
    this.mutateStep(jobId, stepId, (s) => this.appendStepEvent(
      { ...(s.type === 'orchestrated' && update ? update(s) : s), state: 'resolved', updatedAt: this.ctx.now() }, 'resolved', 'session',
    ));
    this.settleOrchestratedStep(jobId, stepId, 'archive');
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'step_resolved', who: 'session', stepId, body: this.stepLabel(jobId, stepId),
    }));
    void this.tickOne(jobId);
  }

  markEngaged(jobId: string): void {
    this.mutate(jobId, (j) => ({ ...j, lastEngagedAt: this.ctx.now() }));
  }

  // User force-closes a live orchestrated step rather than waiting for the controller to
  // converge on its own move.
  markStepResolved(jobId: string, stepId: string): void {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (!step || step.type !== 'orchestrated' || step.state === 'resolved') return;
    this.mutateStep(jobId, stepId, (s) => {
      if (s.type !== 'orchestrated') return s;
      const next: OrchestratedStep = {
        ...s,
        state: 'resolved',
        // A step force-resolved after failing shouldn't still render as failed forever
        // after — stateLabel/stateTone (step-card.js) and vm/tracked.js give `.failure`
        // priority over `state`. Matches rerunLatest's retry path.
        failure: undefined,
        updatedAt: this.ctx.now(),
      };
      return this.appendStepEvent(next, 'resolved', 'user');
    });
    // 'keep', not 'archive': this is the user closing out a step the controller never finished
    // — often one whose session died mid-implement — so the worktree still holds uncommitted
    // work on an unpushed branch. Only the controller's own resolve move means it landed.
    this.settleOrchestratedStep(jobId, stepId, 'keep');
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'step_resolved', who: 'user', stepId, body: `${this.stepLabel(jobId, stepId)} — marked resolved by user`,
    }));
    void this.tickOne(jobId);
  }

  // Resumes the controller's own session for its next turn — either a fresh self-round
  // (optionally rebound to another action's skill/permissions) or a plain wake-up with
  // whatever the inbox just delivered. Mirrors dispatchActionResume's stale-Stop bookkeeping:
  // a resume fired while the controller's current turn is still open must not race that
  // turn's own Stop hook into failing this (live) step.
  // The prompt that carries a session into its next round. `/action` re-invokes the skill from
  // the top, which is right for autopilot and wrong while the user is driving — it would
  // restart the action mid-conversation. Worded for every driven resume, not just a draft
  // accept: resolveGate reaches here too.
  private resumePrompt(sessionId: string, action: string): string {
    if (!this.opts.interactive?.isInteractive(sessionId)) return `/${action}`;
    return 'Autopilot is paused — the user is still driving. Something they did (an approved '
      + 'write draft, a resolved gate) has updated your envelope: re-read it, act on it if it '
      + 'needs acting on, and carry on with them. Do not report a move.';
  }

  // Test seam for the resume path; the daemon reaches it through applyMove/resolveGate.
  async resumeControllerRoundForTest(
    jobId: string, stepId: string, action: string | undefined, note: string | undefined,
  ): Promise<void> {
    await this.resumeControllerRound(jobId, stepId, action, note);
  }

  private async resumeControllerRound(
    jobId: string, stepId: string, action: string | undefined, note: string | undefined,
    selected?: string, explicitRetry = false, reminder?: string,
  ): Promise<void> {
    const j = this.opts.queue.get(jobId);
    const s = j?.steps.find((x) => x.id === stepId);
    // A resume presupposes a session: the cold spawn is the handler's own `spawn-session`
    // decision (see orchestratedHandler.decide), never this path.
    if (!j || !s || s.type !== 'orchestrated' || !s.sessionId) return;
    if (!this.jobAcceptsWork(jobId)) return;
    const sessionId = s.sessionId;
    const boundAction = action ?? s.controller;
    const round = selected ? s.pendingRound : { id: randomUUID(), action: boundAction, note, delivered: s.lastDelivered };
    if (!round || (selected && round.id !== selected)) return;
    if (!selected) this.mutateStep(jobId, stepId, (st) => st.type === 'orchestrated' ? { ...st, pendingRound: round } : st);
    // /compact fires no Stop, so queuing behind it would owe this round a stale Stop that never comes
    if (this.compactor.ownsTurn(sessionId)) await this.compactor.idle(sessionId);

    // A trailing Stop from the round we're superseding must not fail this live step.
    // Recorded synchronously — a queued launch may only fire once that Stop frees the slot.
    if (this.opts.sessionManager.isWorking(sessionId)) {
      this.owedStaleStops.set(sessionId, (this.owedStaleStops.get(sessionId) ?? 0) + 1);
    }
    let ws: { path: string | null };
    try {
      ws = await this.opts.worktreeManager.provision(stepId, s.workspace, {
        expectRepo: s.type === 'orchestrated' ? expectRepoOf(s.inputs) : undefined,
      });
    } catch (e) {
      const reason = (e as Error).message ?? String(e);
      console.warn(`[work] worktree provision failed for step ${stepId}: ${reason}`);
      this.onStepFailed(jobId, stepId, `workspace provision failed: ${reason}`, { journal: false });
      return;
    }
    // A newer round took over while this one provisioned; parking now would evict its launch
    const live = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    if (live?.type !== 'orchestrated' || live.pendingRound?.id !== round.id) return;
    if (reminder && this.reminderStale(sessionId)) return;
    this.stampBaseBranch(jobId, stepId);
    const cwd = ws.path ?? this.orchestratorCwd();
    this.submitLaunch({
      key: `${jobId}#${stepId}`, jobId, stepId, sessionId, action: boundAction, label: boundAction,
      run: () => {
        const currentJob = this.opts.queue.get(jobId);
        const cur = currentJob?.steps.find((x) => x.id === stepId);
        // `cancelled` alone is not enough: it's the plan-editor flag, never set by a settle. The
        // step can go terminal while this resume is suspended in provision() above (seconds of
        // real git work) or parked in the governor — a mark-resolved landing there would
        // otherwise spawn a fresh turn on a session the settle just closed. Mirrors the
        // status re-read in spawnDispatchSession's run().
        if (!currentJob || !cur || cur.type !== 'orchestrated' || cur.cancelled || cur.sessionId !== sessionId
          || cur.pendingRound?.id !== round.id) return false;
        if (isTerminalStep(cur)) return false;
        if (cur.pendingRound.delivery && !explicitRetry) return false;
        if (reminder && this.reminderStale(sessionId)) return false;
        // The job can be abandoned/deleted between the resume and the fire, too.
        if (!this.jobAcceptsWork(jobId)) return false;
        const refusal = this.runtimeRefusal(boundAction, this.opts.sessionManager.runtimeOf?.(sessionId) ?? 'claude');
        if (refusal) { this.onApiStop(sessionId, refusal); return false; }
        const envelopePath = writeEnvelope(this.ctx.jobsDir, jobId, stepId, {
          ...orchestratedHandler.buildEnvelope(cur, currentJob, this.ctx),
          boundAction,
          ...(note ? { boundNote: note } : {}),
          ...(round.delivered?.length ? { delivered: round.delivered } : {}),
          // Clear drafts raised under a different bound action.
          writeGate: writeGateFor(currentDraftForRaiser(cur, { kind: 'controller' }, boundAction)),
          actionCatalog: this.buildActionCatalog({ kind: 'controller', controller: cur.controller }),
        });
        augmentEnvelopeWithLessons(envelopePath, this.opts.journalStore?.recent(boundAction) ?? []);
        this.roleBySession.set(sessionId, { role: 'step', jobId, stepId });
        this.bindAction(sessionId, boundAction);
        // Persist admission before a provider can execute the turn.
        const deliveryId = randomUUID();
        this.mutateStep(jobId, stepId, (st) => st.type === 'orchestrated' ? {
          ...st, boundAction, pendingRound: { ...round, delivery: { id: deliveryId, state: 'admitted' } },
        } : st);
        this.remindedSessions.delete(sessionId);
        try {
          this.opts.sessionManager.sendOrResume(sessionId, cwd, {
            text: reminder ?? this.resumePrompt(sessionId, boundAction), deliveryId, retryDelivery: explicitRetry,
            onAccepted: (id) => this.mutateStep(jobId, stepId, (st) => {
              if (st.type !== 'orchestrated' || st.pendingRound?.delivery?.id !== id) return st;
              return { ...st, pendingRound: { ...st.pendingRound, delivery: { id, state: 'accepted' } } };
            }),
          }, { OUTPOST_ENVELOPE: envelopePath, JOB_ID: jobId, STEP_ID: stepId, STEP_TYPE: 'orchestrated' });
        } catch (error) {
          this.onApiStop(sessionId, (error as Error).message);
          return false;
        }
        if (reminder) this.noteReminded(sessionId, boundAction, jobId, stepId);
        return true;
      },
    });
  }

  // Fans a dispatch out to a fresh child session. Modeled on spawnEditFixSession, with two
  // differences: the worktree key is `dispatch.id` alone, not the parent step's own key — it
  // comes from `ctx.newId()`, so it's globally unique (not just unique within the step), which
  // is all the worktree store needs to keep a child from colliding with the controller's
  // worktree; a `${stepId}-${dispatch.id}` compound key was tried first but is two 36-char
  // UUIDs joined, which blows SESSION_ID_RE's 64-char cap and made provision() throw for any
  // dispatch with a real (non-`none`) workspace. The parent linkage the compound key was
  // carrying visually is already recorded structurally on the Dispatch record and in
  // roleBySession. The envelope is written at its own path —
  // jobs/<jobId>/steps/<dispatch.id>/envelope.json, never the controller's stable envelope —
  // so a child can't clobber it. The dispatch's own id doubles as its `stepId` for
  // envelope/submit purposes: submit_step_output/failed from this session lands on
  // onStepResolved/onStepFailed with that id, which routes to settleDispatch instead of
  // resolving/failing the parent (see findDispatchStepId). An inherited workspace is
  // downgraded to a detached checkout of the same branch — see readonlyView; a dispatch that
  // asks for a writable one of its own is refused upstream in validateNext.
  private async spawnDispatchSession(jobId: string, stepId: string, dispatch: Dispatch): Promise<void> {
    const j = this.opts.queue.get(jobId);
    const s = j?.steps.find((x) => x.id === stepId);
    if (!j || !s || s.type !== 'orchestrated' || !this.jobAcceptsWork(jobId)) return;
    if (dispatch.action === REVIEW_DIFF) {
      await startReviewPipeline(this.reviewPipelineHost(), jobId, stepId, dispatch.id);
      return;
    }

    const workspace = dispatch.workspace ?? readonlyView(s.workspace);
    let ws: { path: string | null };
    try {
      ws = await this.opts.worktreeManager.provision(dispatch.id, workspace, {
        expectRepo: expectRepoOf(s.inputs),
      });
    } catch (e) {
      // Fail the dispatch, not the parent step — a bad repoCwd or git error on one fan-out
      // child is the controller's to interpret via the next inbox delivery, same as any other
      // dispatch failure (see settleDispatch).
      const reason = (e as Error).message ?? String(e);
      console.warn(`[work] worktree provision failed for dispatch ${dispatch.id}: ${reason}`);
      this.settleDispatch(jobId, stepId, dispatch.id, 'failed', { failure: `workspace provision failed: ${reason}` });
      return;
    }
    const cwd = this.dispatchCwd(dispatch, ws.path);

    const envelope = {
      kind: 'step',
      jobId,
      stepId: dispatch.id,
      parentStepId: stepId,
      type: 'action',
      title: `${dispatch.action} (dispatch)`,
      description: dispatch.brief,
      action: dispatch.action,
      goal: dispatch.brief,
      ...(dispatch.inputs ? { inputs: dispatch.inputs } : {}),
      job: { source: j.source, title: j.title, description: j.description, externalRef: j.externalRef },
      previousSteps: [],
      workspace,
      typePayload: {},
    };
    const envelopePath = writeEnvelope(this.ctx.jobsDir, jobId, dispatch.id, envelope);
    augmentEnvelopeWithLessons(envelopePath, this.opts.journalStore?.recent(dispatch.action) ?? []);

    const sessionId = this.ctx.newId();
    this.submitLaunch({
      key: `${jobId}#${stepId}#${dispatch.id}`, jobId, stepId, sessionId, action: dispatch.action, label: dispatch.action,
      run: () => {
        const cur = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
        if (!cur || cur.type !== 'orchestrated' || cur.cancelled || cur.failure || !this.jobAcceptsWork(jobId)) return false;
        // The real backstop: re-read the dispatch's own status at fire time, not just the
        // step's. `settleOrchestratedStep`'s governor.cancelStep() is what's supposed to keep
        // this launch from ever firing after it flips a queued dispatch to 'cancelled' — this
        // is the belt to that braces, in case a launch was parked under a key that cancellation
        // missed (or predates it).
        const target = cur.dispatches.find((d) => d.id === dispatch.id);
        if (!target || target.status !== 'queued') return false;
        const runtime = this.runtimeFor(dispatch.action, this.opts.queue.get(jobId));
        const refusal = this.runtimeRefusal(dispatch.action, runtime);
        if (refusal) {
          this.onStepFailed(jobId, dispatch.id, refusal, { journal: false });
          return false;
        }
        this.roleBySession.set(sessionId, { role: 'dispatch', jobId, stepId, dispatchId: dispatch.id });
        this.bindAction(sessionId, dispatch.action);
        this.stampActionSession(sessionId, dispatch.action, dispatch.action);
        this.mutateStep(jobId, stepId, (st) => {
          if (st.type !== 'orchestrated') return st;
          return {
            ...st,
            dispatches: st.dispatches.map((d) => d.id === dispatch.id
              ? { ...d, status: 'running', sessionId, startedAt: this.ctx.now() }
              : d),
          };
        });
        this.opts.sessionManager.spawnDetached(sessionId, cwd, {
          OUTPOST_ENVELOPE: envelopePath, JOB_ID: jobId, STEP_ID: dispatch.id, STEP_TYPE: 'action',
        }, 'default', runtime);
        this.opts.sessionManager.sendTurn(sessionId, { text: `/${dispatch.action}` });
        return true;
      },
    });
  }

  // `note` is the user's correction — why the last attempt was wrong. It survives the retry
  // on `attempts` and reaches the respawned session through the envelope's previousAttempts;
  // see the StepAttempt doc comment for why nothing else could carry it.
  onStepRetry(jobId: string, stepId: string, note?: string): void {
    // Retrying re-provisions the same ref, so a step whose workspace can't provision would
    // burn a retry and fail instantly again, forever. Refuse (400 at the route) and say what
    // to fix — editing the step's workspace is the repair, and it re-runs on its own.
    const cur = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    const wsErr = cur ? workspaceError(cur.workspace) : null;
    if (wsErr) throw new Error(`${wsErr}. Edit the step's workspace to repair it — that re-runs it.`);
    if (cur?.state === 'replan_requested' && !cur.failure) {
      throw new Error('The step is waiting on a replan; amend or discard the plan instead.');
    }
    if (cur?.type === 'action' && cur.action === 'meta.job' && cur.childJobId) {
      const child = this.opts.queue.get(cur.childJobId);
      if (child?.state === 'failed') { this.rerunLatest(child.id); return; }
      if (child?.parentRef?.jobId === jobId) this.mutate(child.id, (c) => ({ ...c, parentRef: undefined }));
    }
    const runtimeVersion = cur?.sessionId ? this.opts.sessionManager.runtimeVersion?.(cur.sessionId) : undefined;
    if (cur?.sessionId && !isTerminalStep(cur)
      && ((cur.type === 'orchestrated' && cur.pendingRound) || (runtimeVersion && runtimeVersion !== cur.sessionId))) {
      if (!this.resumeStalls(jobId, (stall) => stall.sessionId === cur.sessionId)) {
        throw new Error('The selected runtime can resume once this attempt is interrupted and ready to resume.');
      }
      return;
    }
    // Retry means "start this over", not "keep my conversation" — the step cold-respawns
    // under a fresh session id, so a flag left behind only lingers in the store and keeps the
    // old session reading as driven in the timeline.
    if (cur?.sessionId) this.opts.interactive?.set(cur.sessionId, false);
    if (cur) this.retireSessions(sessionsDroppedByReset(cur));
    if (cur?.type === 'orchestrated') {
      this.opts.decisions?.settle(gateKey(jobId, stepId));
      void this.closeSessions(liveSessions(cur.dispatches, this.spareApprovedWrites(cur.drafts))).catch((e) => console.error(`[work] closing retried step's dispatches: ${(e as Error).message}`));
    }
    const trimmed = note?.trim() || undefined;
    this.mutateStep(jobId, stepId, (s) => {
      // Recorded even for a retry with no note, and even for one off a step whose failure the
      // daemon never set (rerunLatest picks the tail when nothing failed) — the count itself is
      // what tells the next session it is not the first to try.
      return this.resetStep(s, {
        at: this.ctx.now(),
        failure: s.failure?.reason ?? 'no failure recorded',
        ...(trimmed ? { note: trimmed } : {}),
      });
    });
    // If the job settled to a terminal state (done/failed) before the retry, restore
    // it to executing — otherwise decide() early-returns and the retried step never
    // gets a fresh session spawned. A step-review gate is dropped for the same reason:
    // the review is now moot (its step is re-running), and leaving it set would gate
    // the re-dispatch on a session that will never answer for this attempt. Also unset
    // the linearStateMarked.done flag so the Linear write can fire again if the retry
    // produces a new done transition.
    this.mutate(jobId, (j) => this.appendEvent({
      ...j,
      state: j.state === 'done' || j.state === 'failed' ? 'executing' : j.state,
      reviewingStepId: undefined,
      linearStateMarked: { ...j.linearStateMarked, done: false },
    }, {
      kind: 'step_retried', who: 'user', stepId,
      body: trimmed ? `${this.stepLabel(jobId, stepId)} — ${trimmed}` : this.stepLabel(jobId, stepId),
    }));
    void this.tickOne(jobId);
  }

  // The role binds before launch so a refused launch parks as a resumable stall, not an undriven step.
  onStepResume(jobId: string, stepId: string, who: 'user' | 'system' = 'user'): void {
    const plan = resumeLostSteps(this.opts.queue.get(jobId), stepId, this.ctx.now(), randomUUID);
    if (!plan) return;
    this.mutate(jobId, () => this.appendEvent(plan.job, { kind: 'session_resumed', who, stepId, body: this.stepLabel(jobId, stepId) }));
    for (const s of plan.steps) {
      this.roleBySession.set(s.sessionId!, { role: 'step', jobId, stepId: s.id });
      void this.resumeStepSession(jobId, s.id, who === 'user')
        .catch((e) => this.onStepFailed(jobId, s.id, `resume failed: ${(e as Error).message}`, { journal: false }));
    }
    void this.tickOne(jobId);
  }

  private resetStep(s: Step, attempt: StepAttempt): Step {
    return {
      ...s, failure: undefined, authorDraft: undefined, sessionId: undefined, state: handlerFor(s).initialState,
      attempts: attemptsCarryingDraft(s, attempt),
      reviewed: undefined, drafts: undefined, replanRequest: undefined, updatedAt: this.ctx.now(),
      // A retried orchestrated step always cold-respawns bound to `s.controller` (see
      // spawnStepSession), never to a persisted `boundAction` — the same reasoning as
      // reconcileInterruptedSteps clearing it on a daemon-restart drop above. Left set, a
      // retry after a failed bound self-round (e.g. `code.merge-pr`) would leave the envelope,
      // the session binding, and `actionForStep`'s derivation all disagreeing about which
      // action owns the next draft.
      //
      // The round count resets with it: it measures ONE attempt, and this is a new attempt —
      // a cold spawn with no transcript, which is why `attempts[]` exists to carry the
      // history instead.
      //
      // A round left undelivered by the dead attempt would make onStepProgress refuse every
      // move the respawned session reports.
      ...(s.type === 'orchestrated'
        ? {
          boundAction: undefined, roundsSpent: 0, consecutiveSelfRounds: 0, pendingRound: undefined, pendingPolicyStrike: false, supersededNotices: undefined,
          ...this.retryPlumbing(s),
        }
        : {}),
      ...(s.type === 'action' && s.action === 'meta.job' ? { childJobId: undefined } : {}),
    } as Step;
  }

  // The user's messages are for the next attempt too; the rest of the inbox woke the dead one
  private retryPlumbing(s: OrchestratedStep): Partial<OrchestratedStep> {
    const spare = this.spareApprovedWrites(s.drafts);
    const spared = new Set(s.dispatches.filter(spare).map((d) => d.id));
    return {
      inbox: s.inbox.filter((i) => i.kind === 'user-message'),
      lastDelivered: undefined, waitingOn: undefined, gate: undefined,
      dispatches: stopLiveDispatches(s.dispatches, this.ctx.now(), 'step retried', spare),
      drafts: (s.drafts ?? []).filter((w) => !!w.approvedAt && w.raisedBy.kind === 'dispatch' && spared.has(w.raisedBy.dispatchId)),
    };
  }

  private replanAttempt(s: Step): StepAttempt {
    const r = s.replanRequest;
    return {
      at: this.ctx.now(), kind: 'replan',
      failure: `asked for a replan: ${r?.reason ?? 'no reason recorded'}`,
      ...(r?.suggestion ? { note: r.suggestion } : {}),
    };
  }

  // Re-runs the step that halted the job — the failed one — falling back to the
  // last non-cancelled step when nothing has failed (e.g. re-running a done job's
  // final step). A failed step is rarely the last in a multi-step plan, so picking
  // the tail would clear a non-failure and leave the actual halt in place.
  rerunLatest(jobId: string): string | undefined {
    const j = this.opts.queue.get(jobId);
    if (!j) return undefined;
    const target = j.steps.find((s) => !s.cancelled && s.failure)
      ?? [...j.steps].reverse().find((s) => !s.cancelled);
    if (!target) return undefined;
    this.onStepRetry(jobId, target.id);
    return target.id;
  }

  // Wipes the plan back to `planning`. Archives every session + worktree the job
  // owns first — otherwise the wiped steps orphan their worktrees on disk forever.
  async resetJob(jobId: string): Promise<boolean> {
    const j = this.opts.queue.get(jobId);
    if (!j) return false;
    this.terminatingJobs.add(j.id);
    try {
      await this.releaseChildren(j);
      await this.terminateJobResources(j);
    } finally { this.terminatingJobs.delete(j.id); }
    this.mutate(jobId, (jj) => this.appendEvent({
      ...jj,
      state: 'planning',
      steps: [],
      orchestratorSessionId: undefined,
      orchestratorAction: undefined,
      plan: undefined,
      pendingReconciliation: undefined,
      reviewingStepId: undefined,
      linearStateMarked: {},
      failure: undefined,
    }, { kind: 'state_changed', who: 'user', body: 'job reset' }));
    return true;
  }

  addStepManually(jobId: string, proposed: ProposedStep, opts?: { afterStepId?: string }): Step | undefined {
    const j = this.opts.queue.get(jobId);
    if (!j) return undefined;
    const step = this.materialize(proposed, j);
    this.mutate(jobId, (jj) => {
      const steps = [...jj.steps];
      if (opts?.afterStepId) {
        const i = steps.findIndex((s) => s.id === opts.afterStepId);
        if (i >= 0) steps.splice(i + 1, 0, step);
        else steps.push(step);
      } else {
        steps.push(step);
      }
      return this.appendEvent({ ...jj, steps }, { kind: 'plan_reconciled', who: 'user', body: 'step added manually', stepId: step.id });
    });
    void this.tickOne(jobId);
    return step;
  }

  // Cancels a step that hasn't started, has failed, or is a live conversation; refuses one that
  // is mid-turn or resolved.
  // Cancelling does NOT reap the worktree: a failed step's checkout is the evidence of why it
  // failed (see settleOrchestratedStep's `keep`), and terminateJobResources still sweeps every
  // step — cancelled included — when the job ends, so nothing leaks.
  cancelStepManually(jobId: string, stepId: string): boolean {
    const j = this.opts.queue.get(jobId);
    if (!j) return false;
    const step = j.steps.find((s) => s.id === stepId);
    if (!step) return false;
    if (step.state === 'resolved') return false;
    if (step.cancelled) return true;
    // A conversational step only ever ends on the user's word, so a live one must be
    // cancellable too — otherwise a conversation that went nowhere holds the job forever.
    const conversation = !isTerminalStep(step) && this.isConversationalStep(jobId, stepId) ? step.sessionId : undefined;
    if (!conversation && !stepAcceptsEdits(step)) return false;
    const closing = step.type === 'orchestrated' ? liveSessions(step.dispatches, this.spareApprovedWrites(step.drafts)) : [];
    if (conversation) closing.push(conversation);
    this.mutate(jobId, (jj) => this.appendEvent(
      { ...jj, steps: jj.steps.map((s) => s.id !== stepId ? s : s.type === 'orchestrated'
        ? { ...this.stopStepDispatches(s, 'step cancelled', this.spareApprovedWrites(s.drafts)), cancelled: true }
        : { ...s, cancelled: true }) },
      { kind: 'plan_reconciled', who: 'user', body: 'step cancelled manually', stepId },
    ));
    if (closing.length) void this.closeSessions(closing);
    this.detachCancelledChildren(jobId);
    void this.tickOne(jobId);
    return true;
  }

  // Reorders the plan; started/terminal steps must keep their original index.
  reorderSteps(jobId: string, ids: string[]): boolean {
    const j = this.opts.queue.get(jobId);
    if (!j) return false;
    if (!Array.isArray(ids) || ids.length !== j.steps.length) return false;
    const set = new Set(ids);
    if (set.size !== ids.length) return false;
    for (const s of j.steps) if (!set.has(s.id)) return false;
    const byId = new Map(j.steps.map((s) => [s.id, s] as const));
    const newOrder = ids.map((id) => byId.get(id)!);
    for (let i = 0; i < newOrder.length; i++) {
      const s = newOrder[i]!;
      const locked = s.sessionId || s.state === 'resolved';
      if (locked && j.steps[i]?.id !== s.id) return false;
    }
    this.mutate(jobId, (jj) => this.appendEvent(
      { ...jj, steps: newOrder },
      { kind: 'plan_reconciled', who: 'user', body: 'plan reordered manually' },
    ));
    void this.tickOne(jobId);
    return true;
  }

  // Patches an existing step's editable fields; refuses a mid-turn session and a
  // terminal/cancelled step — same editability rule cancelStepManually and the PWA's
  // stepIsEditable() enforce. Only fields applicable to the step's own type are applied.
  // From the worktree the daemon cut, never from a session: the classifier trusts it as `--base`.
  private stampBaseBranch(jobId: string, stepId: string): void {
    const base = this.opts.worktreeManager.get(stepId)?.baseBranch;
    const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    if (!base || s?.type !== 'orchestrated' || s.baseBranch === base) return;
    this.mutateStep(jobId, stepId, (st) => (st.type === 'orchestrated' ? { ...st, baseBranch: base } : st));
  }

  setStepPreapprovals(jobId: string, stepId: string, value: Preapprovals | undefined): boolean {
    const s = this.opts.queue.get(jobId)?.steps.find((x) => x.id === stepId);
    if (s?.type !== 'orchestrated' || isTerminalStep(s)) return false;
    this.mutateStep(jobId, stepId, (st) => withUserPreapprovals({ ...st, updatedAt: this.ctx.now() }, value ?? {}));
    this.mutate(jobId, (j) => this.appendEvent(j, {
      kind: 'state_changed', who: 'user', stepId, body: `pre-approvals set: ${describePreapprovals(value)}`,
    }));
    return true;
  }

  editStepManually(jobId: string, stepId: string, patch: StepEditPatch): boolean {
    const j = this.opts.queue.get(jobId);
    if (!j) return false;
    const step = j.steps.find((s) => s.id === stepId);
    if (!step) return false;
    if (step.state === 'resolved') return false;
    if (step.cancelled) return false;
    if (!stepAcceptsEdits(step)) return false;

    // Whether a worktree exists for this step is the one fact the workspace rules turn on, and
    // it is exactly what provision() itself keys on: given a stepId it already holds a live
    // record for, it returns THAT worktree and ignores the ref it was passed
    // (WorktreeManager.provision). A step that never provisioned — `kind: 'none'`, or one whose
    // ref wouldn't resolve, both of which return/throw before the record is written — has none.
    const wt = this.opts.worktreeManager.get(stepId);
    const provisioned = !!wt && !wt.archivedAt;

    const fields: Partial<Step> = {};
    if (patch.title !== undefined) fields.title = patch.title;
    if (patch.description !== undefined) fields.description = patch.description;
    // Before anything provisions, repointing the workspace is the only way to repair a step
    // whose planner-authored ref was wrong — dropping and re-adding loses its position and
    // history. Once a worktree exists the ref is pinned instead of repointed, because neither
    // alternative is safe: leaving it means the re-run silently reuses the OLD tree (provision
    // returns the existing path), and tearing it down to re-provision means
    // `git worktree remove --force` + `branch -D` over the uncommitted work and the only
    // evidence of why the step failed — precisely what settleOrchestratedStep's `keep` exists
    // to protect. Cancel + insert a corrected step is the coherent recovery, and the message
    // says so. An unchanged workspace is not a repoint: the plan editor re-sends every field
    // it renders, so refusing on presence alone would re-lock the step it just unlocked.
    const nextAction = step.type === 'action' ? patch.action ?? step.action : undefined;
    const sessionErr = sessionWorkspaceError(nextAction, patch.workspace ?? step.workspace);
    if (sessionErr) throw new Error(sessionErr);
    if (step.type === 'action' && step.action === 'meta.job' && step.childJobId && nextAction !== 'meta.job') {
      throw new Error(`this step already started job ${step.childJobId} — cancel it instead of changing its action`);
    }
    if (patch.workspace !== undefined) {
      const err = workspaceError(patch.workspace);
      if (err) throw new Error(err);
      if (provisioned && !sameWorkspace(step.workspace, patch.workspace)) {
        throw new Error(
          `this step already provisioned a worktree at ${wt!.worktreePath} and would keep it — `
          + 'a re-run reuses that checkout, not the new ref. Cancel this step and insert a '
          + 'corrected one instead.',
        );
      }
      fields.workspace = patch.workspace as Step['workspace'];
    }
    // `inputs.prUrl` and `workspace.ref` describe the same PR. With the workspace pinned above,
    // letting prUrl move on its own would leave a controller reporting on PR N while every lens
    // it fans out reads the tree of PR M — an incoherence with no error anywhere. Only a
    // genuine conflict is refused: a workspace that names no PR may legitimately be the branch
    // the PR was opened from.
    if (patch.inputs !== undefined && provisioned) {
      const pinned = workspacePrNumber(step.workspace);
      const next = typeof patch.inputs.prUrl === 'string' ? parsePrUrl(patch.inputs.prUrl)?.number : undefined;
      if (pinned && next && pinned !== next) {
        throw new Error(
          `this step's worktree is checked out at refs/pull/${pinned}/head, which is pinned once `
          + `provisioned — pointing prUrl at PR #${next} would review the wrong tree. Cancel this `
          + 'step and insert a corrected one instead.',
        );
      }
    }
    if (step.type === 'action') {
      if (patch.action !== undefined) {
        if (this.opts.actionRegistry && !this.opts.actionRegistry.getAction(patch.action)) {
          throw new Error(`unknown action ${JSON.stringify(patch.action)} — not in registry`);
        }
        (fields as Partial<ActionStep>).action = patch.action;
      }
      if (patch.goal !== undefined) (fields as Partial<ActionStep>).goal = patch.goal;
      if (patch.inputs !== undefined) (fields as Partial<ActionStep>).inputs = patch.inputs;
    } else {
      if (patch.goal !== undefined) (fields as Partial<OrchestratedStep>).goal = patch.goal;
      if (patch.inputs !== undefined) (fields as Partial<OrchestratedStep>).inputs = patch.inputs;
    }

    this.mutate(jobId, (jj) => this.appendEvent(
      { ...jj, steps: jj.steps.map((s) => s.id === stepId ? { ...s, ...fields, updatedAt: this.ctx.now() } as Step : s) },
      { kind: 'plan_reconciled', who: 'user', body: 'step edited manually', stepId },
    ));
    // A failure keeps decide() returning null, so an edit that isn't followed by a retry looks
    // like it did nothing — and re-running with the corrected fields is the only reason to edit
    // a failed step. Skipped when the resulting workspace still wouldn't provision: onStepRetry
    // throws on that, which would surface as a 400 for an edit that already landed.
    const nextWorkspace = (fields.workspace ?? step.workspace) as WorkspaceRef | undefined;
    if (step.failure && !workspaceError(nextWorkspace)) this.onStepRetry(jobId, stepId);
    else void this.tickOne(jobId);
    return true;
  }

  setOrchestratorSessionId(jobId: string, sessionId: string): void {
    this.mutate(jobId, (j) => j.orchestratorSessionId === sessionId ? j : { ...j, orchestratorSessionId: sessionId });
  }

  // The watcher's only write. Facts about the PR — never control state: what they mean is
  // the step's controller's call, and it learns of them from the matching inbox event, not
  // from this. `iterations` is not a fact; it is the watcher pruning a replies round that a
  // restart stranded in_progress, which only the observer of the new comments can know is dead.
  //
  // A sweep re-reads every live PR whether or not anything moved, so applying what it read
  // unconditionally stamped updatedAt on an idle PR every hour. The tracked list sorts on that
  // and renders it as the row's age, so a step nobody had touched in six weeks sat at the top
  // reading "2m ago". Nothing else reads the bump, so a sweep that learned nothing writes nothing.
  applyPrFacts(jobId: string, stepId: string, facts: Partial<PrFacts>, iterations?: IterationRecord[]): void {
    const step = this.opts.queue.get(jobId)?.steps.find((s) => s.id === stepId);
    if (!iterations && step?.type === 'orchestrated'
      && isDeepStrictEqual({ ...(step.pr ?? {}), ...facts }, step.pr ?? {})) return;
    this.mutateStep(jobId, stepId, (s) => s.type === 'orchestrated'
      ? {
        ...s,
        pr: { ...(s.pr ?? {}), ...facts },
        ...(iterations ? { iterations } : {}),
        updatedAt: this.ctx.now(),
      }
      : s);
    // A PR the step didn't have before owes the Linear ticket its link (and maybe the move to In
    // Review). Nothing else ticks the job on a watcher sweep, so this is what gets it written now
    // rather than whenever the job next happens to move.
    if (facts.prUrl && (step?.type !== 'orchestrated' || step.pr?.prUrl !== facts.prUrl)) void this.tickOne(jobId);
  }

  // Bracket the daemon's own `gh pr create` (the git routes' two PR-opening buttons) on
  // whichever step owns this session. `markPrOpening` is what stops the push half of that call
  // from waking the controller mid-flight, and what the PWA renders as "Opening PR…" the
  // instant the button is hit rather than a minute later when the watcher first sees it.
  markPrOpening(sessionId: string): void {
    const role = this.roleBySession.get(sessionId);
    if (role?.role === 'step') this.applyPrFacts(role.jobId, role.stepId, { isOpeningPr: true });
  }

  // `url` is the PR the call actually opened, or undefined if it failed. Recording it here is
  // the only time the daemon knows a PR's URL without discovery: `discoverPr`'s `gh pr list`
  // is otherwise the sole path, and it runs on the 1m escalation at best — a whole minute in
  // which the step's own `pr` says no PR exists and row 8 of code.orchestrate-pr still matches.
  finishPrOpening(sessionId: string, url?: string): void {
    const role = this.roleBySession.get(sessionId);
    if (role?.role !== 'step') return;
    const found = typeof url === 'string' && PR_URL_RE.test(url) ? url : undefined;
    this.applyPrFacts(role.jobId, role.stepId, {
      isOpeningPr: false,
      ...(found ? { prUrl: found, prState: 'open' as const } : {}),
    });
  }

  // ─────────────────────────────────────────────────────────
  // Session spawn helpers
  // ─────────────────────────────────────────────────────────

  private stepLabel(jobId: string, stepId: string): string {
    const j = this.opts.queue.get(jobId);
    const idx = j ? j.steps.findIndex((s) => s.id === stepId) : -1;
    const step = idx >= 0 ? j!.steps[idx]! : undefined;
    const n = idx >= 0 ? String(idx + 1).padStart(2, '0') : '?';
    return step ? `step ${n} — ${step.title}` : `step ${n}`;
  }

  // After a group settles, re-run the orchestrator so it decides continue-vs-revise
  // given the just-completed step's output. Fresh spawn (no resume) — it reads
  // currentSteps[].output cold, which is enough to decide.
  private spawnStepReviewSession(jobId: string, completedStepId: string): void {
    const j = this.opts.queue.get(jobId);
    if (!j) return;
    const actionName = j.orchestratorAction ?? 'meta.orchestrate';
    const env: OrchestratorEnvelope = {
      kind: 'orchestrator',
      mode: 'step-review',
      jobId,
      job: { source: j.source, title: j.title, description: j.description, externalRef: j.externalRef },
      stepTypeCatalog: STEP_TYPE_CATALOG,
      actionCatalog: this.buildActionCatalog({ kind: 'plannable' }, j),
      currentSteps: j.steps.map(planStepView),
      jobFile: this.opts.queue.jobFile(jobId),
      completedStepId,
      rejectedIterations: j.plan?.iterationsRejected,
      recentLessons: this.opts.journalStore?.recent(actionName) ?? [],
    };
    writeJobSnapshot(this.ctx.jobsDir, j);
    const envelopePath = writeEnvelope(this.ctx.jobsDir, jobId, null, env);
    this.mutate(jobId, (jj) => this.appendEvent(
      { ...jj, reviewingStepId: completedStepId },
      { kind: 'orchestrator_reviewed', who: 'orchestrator', body: `step-review after ${this.stepLabel(jobId, completedStepId)}` },
    ));
    void this.spawnOrchestratorSession(jobId, 'step-review', envelopePath, actionName);
  }

  // A merged project landing: the next wave is a template, appended with no planner and no
  // approval. Holding reviewingStepId across the fetch keeps a second tick from re-entering.
  private startProjectWave(jobId: string, landingId: string): void {
    this.mutate(jobId, (jj) => ({ ...jj, reviewingStepId: landingId }));
    void appendProjectWave({
      job: () => this.opts.queue.get(jobId),
      appendSteps: (proposed) => {
        const j = this.opts.queue.get(jobId)!;
        // materialize keeps only PROPOSABLE fields, which childPlanReview deliberately isn't.
        const steps = proposed.map((p) => {
          const s = this.materialize(p, j);
          return p.type === 'action' && p.childPlanReview ? ({ ...s, childPlanReview: p.childPlanReview } as Step) : s;
        });
        // No plan review shows the landings' proposals, so they apply as an auto plan's do: clamped to the ceiling.
        this.mutate(jobId, (jj) => this.appendEvent({
          ...jj,
          state: 'executing',
          reviewingStepId: undefined,
          steps: [
            ...jj.steps.map((s) => s.id === landingId ? ({ ...s, reviewed: true } as Step) : s),
            ...steps.map((s) => this.autoApprovedPreapprovals(jj, s)),
          ],
        }, { kind: 'plan_posted', who: 'orchestrator', stepId: landingId, body: `wave appended: ${steps.map((s) => s.title).join(', ')}` }));
        void this.tickOne(jobId);
      },
      fallback: () => {
        this.mutate(jobId, (jj) => ({ ...jj, reviewingStepId: undefined }));
        this.spawnStepReviewSession(jobId, landingId);
      },
      release: () => { this.mutate(jobId, (jj) => ({ ...jj, reviewingStepId: undefined })); },
    }, landingId);
  }

  // The orchestrator reviewed the settled group and decided the plan still holds.
  // Mark every currently-settled step reviewed (so owesStepReview won't re-fire on
  // them), return to executing, and tick — which advances to the next group or
  // marks the job done when nothing remains.
  onOrchestratorContinue(jobId: string, reason?: string): void {
    const j = this.opts.queue.get(jobId);
    if (!j) return;
    this.mutate(jobId, (jj) => this.appendEvent({
      ...jj,
      state: 'executing',
      reviewingStepId: undefined,
      steps: jj.steps.map((s) =>
        !s.cancelled && handlerFor(s).isResolved(s) ? ({ ...s, reviewed: true } as Step) : s),
    }, { kind: 'orchestrator_reviewed', who: 'orchestrator', body: reason ? `continue: ${reason}` : 'continue' }));
    this.failUntakenReplans(jobId, 'replan request not taken: the planner kept the plan');
    void this.tickOne(jobId);
  }

  // A requester the plan didn't change is terminal yet neither resolved nor failed, so it would
  // hold its group open forever.
  private failUntakenReplans(jobId: string, reason: string): void {
    for (const s of this.opts.queue.get(jobId)?.steps ?? []) {
      if (s.cancelled || s.state !== 'replan_requested') continue;
      // onStepFailed moves only an orchestrated step's state; an action step would keep reading as asking.
      this.mutateStep(jobId, s.id, (st) => ({ ...st, state: 'failed', replanRequest: undefined }) as Step);
      this.onStepFailed(jobId, s.id, reason, { journal: false });
    }
  }

  private async spawnInitialOrchestrator(j: JobRecord, actionName: string, context?: string, opts?: { userInitiated?: boolean }): Promise<void> {
    const launchContext = context?.trim() || undefined;
    const env: OrchestratorEnvelope = {
      kind: 'orchestrator',
      mode: 'initial',
      jobId: j.id,
      job: { source: j.source, title: j.title, description: j.description, externalRef: j.externalRef },
      stepTypeCatalog: STEP_TYPE_CATALOG,
      actionCatalog: this.buildActionCatalog({ kind: 'plannable' }, j),
      ...(launchContext ? { launchContext } : {}),
      recentLessons: this.opts.journalStore?.recent(actionName) ?? [],
    };
    const path = writeEnvelope(this.ctx.jobsDir, j.id, null, env);
    await this.spawnOrchestratorSession(j.id, 'initial', path, actionName, opts);
  }

  // A planner never sees an action the job's runtime would refuse to run.
  private buildActionCatalog(scope: CatalogScope, job?: JobRecord): ActionCatalogEntry[] | undefined {
    const refused = scope.kind === 'plannable' && job
      ? (a: ActionDef) => !!this.runtimeRefusal(a.name, this.runtimeFor(a.name, job))
      : undefined;
    return buildActionCatalog(this.opts.actionRegistry, scope, refused);
  }

  private runtimeRefusal(action: string, runtime: RuntimeId): string | undefined {
    if (!this.opts.runtimes) return undefined;
    const groups = this.opts.actionRegistry?.inheritedGroups(action);
    return groups && this.opts.runtimes.refusal(runtime, action, groups);
  }

  // A conversational action ignores the job's runtime: the draft and approve flow exists on Claude only.
  private runtimeFor(action: string, job: JobRecord | undefined): RuntimeId {
    const def = this.opts.actionRegistry?.getAction(action);
    return def?.frontmatter.outpost.conversational ? 'claude' : resolveRuntime(def, job);
  }

  // Cwd for orchestrator sessions: the daemon's cwd (Outpost repo) is fine — the
  // orchestrator is read-only and shells into target repos as needed via paths from the envelope.
  private orchestratorCwd(): string { return process.cwd(); }

  private async spawnOrchestratorSession(jobId: string, mode: 'initial' | 'replan' | 'step-review', envelopePath: string, actionName: string, opts?: { userInitiated?: boolean }): Promise<void> {
    const sessionId = this.ctx.newId();
    const cwd = this.orchestratorCwd();
    this.submitLaunch({
      key: `${jobId}#orchestrator`,
      jobId,
      sessionId,
      action: 'meta.orchestrate',
      label: mode,
      ...(opts?.userInitiated ? { userInitiated: true } : {}),
      run: () => {
        const cur = this.opts.queue.get(jobId);
        if (!cur || cur.state === 'abandoned' || cur.state === 'done' || cur.state === 'failed') return false;
        const runtime = this.runtimeFor(actionName, cur);
        const refusal = this.runtimeRefusal(actionName, runtime);
        if (refusal) {
          this.mutate(jobId, (job) => this.appendEvent({
            ...job, state: 'failed', failure: { at: this.ctx.now(), reason: refusal },
          }, {
            kind: 'state_changed', who: 'system', body: refusal,
          }));
          return false;
        }
        const catalog = this.buildActionCatalog({ kind: 'plannable' }, cur);
        if (catalog) updateEnvelopeCatalog(envelopePath, catalog);
        writeJobSnapshot(this.ctx.jobsDir, cur);
        this.opts.sessionManager.spawnDetached(
          sessionId, cwd, { OUTPOST_ENVELOPE: envelopePath, JOB_ID: jobId }, 'default', runtime,
        );
        this.roleBySession.set(sessionId, { role: 'orchestrator', jobId });
        this.bindAction(sessionId, actionName);
        this.stampActionSession(sessionId, actionName, cur.title || 'Job');
        this.mutate(jobId, (j) => this.appendEvent(
          {
            ...j,
            orchestratorSessionId: sessionId,
            orchestratorAction: actionName,
            // A step-review runs on top of an executing plan; only a plan/replan run parks
            // the job in `planning` (its gate is reviewingStepId, set by the caller).
            state: mode === 'step-review' ? j.state : 'planning',
          },
          { kind: 'orchestrator_started', who: 'orchestrator', body: mode === 'replan' ? 'replan' : mode === 'step-review' ? 'step-review' : 'initial' },
        ));
        // spawnDetached only launches the proc — without a user turn, the orchestrator skill
        // never activates and the envelope sits unread. Kick it.
        this.opts.sessionManager.sendTurn(sessionId, { text: `/${actionName} ${jobId}` });
        return true;
      },
    });
  }

  private async spawnStepSession(jobId: string, stepId: string, envelopePath: string): Promise<void> {
    const j = this.opts.queue.get(jobId);
    if (!j) return;
    const s = j.steps.find((x) => x.id === stepId);
    if (!s) return;
    let ws: { path: string | null };
    // Pre-flight with the same validator the plan boundary uses: WorktreeManager's own
    // guard would catch this too, but its message is written for the daemon log, not for
    // the user staring at a failed step. This one names the repair.
    const wsErr = workspaceError(s.workspace);
    if (wsErr) {
      console.warn(`[work] unusable workspace on step ${stepId}: ${wsErr}`);
      this.onStepFailed(jobId, stepId, `workspace provision failed: ${wsErr}`, { journal: false });
      return;
    }
    try {
      ws = await this.opts.worktreeManager.provision(stepId, s.workspace, {
        expectRepo: s.type === 'orchestrated' ? expectRepoOf(s.inputs) : undefined,
      });
    } catch (e) {
      const reason = (e as Error).message ?? String(e);
      console.warn(`[work] worktree provision failed for step ${stepId}: ${reason}`);
      this.onStepFailed(jobId, stepId, `workspace provision failed: ${reason}`, { journal: false });
      return;
    }
    this.stampBaseBranch(jobId, stepId);
    const cwd = ws.path ?? this.orchestratorCwd();
    const actionName = actionNameForStep(s);
    // The step handler wrote the envelope; splice in recent lessons for the action
    // about to run. Lessons are bounded (last 10) and authored by the action itself
    // in past sessions — see /work/journal.
    const lessons = this.opts.journalStore?.recent(actionName) ?? [];
    augmentEnvelopeWithLessons(envelopePath, lessons);
    const sessionId = this.ctx.newId();
    this.submitLaunch({
      key: `${jobId}#${stepId}`, jobId, stepId, sessionId, action: actionName, label: actionName,
      run: () => {
        // Re-validate: the step may have been cancelled/retried/started while parked.
        const job = this.opts.queue.get(jobId);
        const cur = job?.steps.find((x) => x.id === stepId);
        if (!cur || cur.cancelled || cur.failure || cur.sessionId) return false;
        const runtime = this.runtimeFor(actionName, job);
        const refusal = this.runtimeRefusal(actionName, runtime);
        if (refusal) {
          this.onStepFailed(jobId, stepId, refusal, { journal: false });
          return false;
        }
        // Action-bound step sessions always run in `default` permission mode so the
        // PreToolUse hook fires on every call — the hook denies-on-miss for action
        // sessions (no interactive approver attached). Without this, the user's global
        // `acceptEdits` would silently let edits through.
        this.roleBySession.set(sessionId, { role: 'step', jobId, stepId });
        this.bindAction(sessionId, actionName);
        this.opts.sessionManager.spawnDetached(sessionId, cwd, {
          OUTPOST_ENVELOPE: envelopePath,
          JOB_ID: jobId,
          STEP_ID: stepId,
          STEP_TYPE: s.type,
        }, 'default', runtime);
        this.stampActionSession(sessionId, actionName, s.title || 'Step');
        // A message sent before the step started leaves a round that resumeControllerRound could
        // never admit (no session to resume), and onStepProgress refuses every submit while it
        // stands. This spawn is that round — its envelope already carries lastDelivered.
        this.mutateStep(jobId, stepId, (st) => this.appendStepEvent(
          {
            ...st, sessionId,
            ...(st.type === 'orchestrated' ? { pendingRound: undefined } : {}),
            ...(st.type === 'action' && this.conversationalHost.actionIsConversational(st.action) ? { conversational: true } : {}),
          } as Step,
          'spawned', 'orchestrator'));
        this.mutate(jobId, (j) => this.appendEvent(j, {
          kind: 'step_started', who: 'orchestrator', stepId, body: this.stepLabel(jobId, stepId),
        }));
        this.opts.sessionManager.sendTurn(sessionId, { text: `/${actionName}${retryPreamble(cur)}` });
        return true;
      },
    });
  }

  // ─────────────────────────────────────────────────────────
  // Mutation primitives
  // ─────────────────────────────────────────────────────────

  private mutate(jobId: string, fn: (j: JobRecord) => JobRecord): JobRecord | undefined {
    return this.opts.queue.mutate(jobId, fn);
  }

  setJobRuntime(jobId: string, runtime: RuntimeId): JobRecord | undefined {
    return this.mutate(jobId, (job) => ({ ...job, runtime }));
  }

  private mutateStep(jobId: string, stepId: string, fn: (s: Step) => Step): void {
    this.opts.queue.mutate(jobId, (j) => {
      const steps = j.steps.map((s) => s.id === stepId ? fn(s) : s);
      return { ...j, steps };
    });
  }

  private appendStepEvent(s: Step, kind: StepEventKind, who: StepEvent['who']): Step {
    const events = [...(s.events ?? []), { id: this.ctx.newId(), at: this.ctx.now(), kind, who }];
    while (events.length > MAX_STEP_EVENTS) events.shift();
    return { ...s, events };
  }

  private appendEvent(j: JobRecord, evt: { kind: JobEventKind; who: JobEvent['who']; stepId?: string; body?: string }): JobRecord {
    const event: JobEvent = { id: this.ctx.newId(), at: this.ctx.now(), ...evt };
    const events = [...(j.events ?? []), event];
    while (events.length > MAX_EVENTS_PER_JOB) events.shift();
    return { ...j, events };
  }

  private materialize(p: ProposedStep, job: JobRecord): Step {
    const id = this.ctx.newId();
    const now = this.ctx.now();
    const wsErr = workspaceError(p.workspace) ?? sessionWorkspaceError(p.type === 'action' ? p.action : undefined, p.workspace);
    if (wsErr) throw new Error(wsErr);
    const bound = p.type === 'action' ? p.action : p.type === 'orchestrated' ? p.controller : undefined;
    const refusal = bound && this.runtimeRefusal(bound, this.runtimeFor(bound, job));
    if (refusal) throw new Error(refusal);
    switch (p.type) {
      case 'action': {
        if (this.opts.actionRegistry && !this.opts.actionRegistry.getAction(p.action)) {
          throw new Error(`unknown action ${JSON.stringify(p.action)} — not in registry`);
        }
        const ws = p.workspace ?? { kind: 'none' as const };
        return { ...proposableFields(p), id, workspace: ws, state: initialStateForType('action'), createdAt: now, updatedAt: now } as Step;
      }
      case 'orchestrated': {
        // Same boundary check the action branch gets: a typo'd controller materializes fine,
        // then binds a session to a name with no allowlist and sends a slash command that
        // activates no skill — the step burns a session and dies on the grace timer.
        if (this.opts.actionRegistry && !this.opts.actionRegistry.getAction(p.controller)) {
          throw new Error(`unknown controller ${JSON.stringify(p.controller)} — not in registry`);
        }
        return {
          ...proposableFields(p), id, workspace: p.workspace ?? { kind: 'none' as const },
          state: initialStateForType('orchestrated'),
          dispatches: [], inbox: [], roundsSpent: 0, consecutiveSelfRounds: 0,
          createdAt: now, updatedAt: now,
        } as unknown as OrchestratedStep;
      }
    }
  }
}

// Re-exports for consumers (hook server, PWA server) that want the type shapes.
export type { Step, JobRecord, ProposedStep, PrComment } from './work-types.js';
