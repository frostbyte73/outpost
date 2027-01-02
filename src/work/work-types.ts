import type { WriteDraft } from './write-draft.js';
import type { RuntimeId } from '../runtime/types.js';
import type { AuthorDraft } from './author-draft.js';
import type { Trigger } from '../projects/triggers.js';

export type JobState =
  | 'planning'
  | 'plan_pending_review'
  | 'executing'
  | 'done'
  | 'failed'
  | 'abandoned';

export type StepKind = 'action' | 'orchestrated';

export type WorkspaceRef =
  | { kind: 'none' }
  | { kind: 'readonly'; repoCwd: string; ref?: string }
  | { kind: 'writable'; repoCwd: string; branch: string };

export type SpecMode = 'gate' | 'auto' | 'skip';
export type Landing = 'merged' | 'approved' | 'direct';

// Absent fields are gated. Only user HTTP routes write this; a planner writes `proposedPreapprovals`.
export interface Preapprovals {
  spec?: SpecMode;
  push?: boolean;
  openPr?: boolean;
  replies?: boolean;
  merge?: boolean;
  syncBase?: boolean;
  rerunCi?: boolean;
  approvePr?: boolean;
  requireApproval?: boolean;
  landing?: Landing;
}

export interface PrComment {
  id: string;
  author: string;
  body: string;
  // GitHub's integer REST id, on inline review comments only. `id` carries the GraphQL node
  // id, which the reply endpoint does not accept — without this a session has to shell out
  // for the mapping before it can answer a thread.
  commentId?: number;
  url?: string;
  file?: string;
  line?: number;
  // Which side of the diff `line` counts against, and the first line of a multi-line
  // comment's range. Both feed the PWA's diff windowing: a deletion is commented on the
  // LEFT (old) numbering, and a range comment must not be shown with its own start cropped
  // off. Absent on single-line RIGHT-side comments, which is the overwhelming majority.
  side?: 'LEFT' | 'RIGHT';
  startLine?: number;
  diffHunk?: string;
  inReplyTo?: string;
  createdAt: number;
  respondedAt?: number;
  reopenedAt?: number;
  userReactions?: string[];
}

export interface ReviewComment {
  id: string;
  iterationId: string;
  kind: 'replies';
  file?: string;
  line?: number;
  author: 'user' | 'claude';
  body: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface IterationRecord {
  id: string;
  kind: 'replies';
  status: 'in_progress' | 'approved' | 'rejected';
  startedAt: number;
  postedAt?: number;
  resolvedAt?: number;
  feedback?: string;
}

export interface DraftedReply {
  commentId: string;
  recommendation: 'reply' | 'edit' | 'ignore';
  rationale: string;
  draftReply: string;
  userEdited?: boolean;
  // How sure the triage run was about `recommendation`. Optional — older drafts
  // and any external caller predating this field simply omit it.
  confidence?: 'high' | 'medium' | 'low';
}

// The step's own run bounds, which the job timeline can't give: a plan reconcile
// bumps every surviving step's updatedAt to the same instant, so createdAt→updatedAt
// reads as one bogus multi-day duration. Consumed by the inline session's terminal chip.
export type StepEventKind = 'spawned' | 'resolved' | 'failed' | 'merged' | 'replan_requested';

export interface StepEvent {
  id: string;
  at: number;
  kind: StepEventKind;
  who: 'orchestrator' | 'user' | 'session' | 'pr-watcher' | 'system';
  body?: string;
}

export interface StepAttempt {
  at: number;
  failure: string;
  // What the user said when they hit Retry. Absent for a bare retry and for the ones the daemon
  // fires itself (rerunLatest, a workspace edit re-running its own failed step). A daemon-restart
  // re-run records no attempt at all — reconcileInterruptedSteps drops the session directly
  // rather than through onStepRetry, and a restart is not an attempt that failed on its merits.
  note?: string;
  // The attempt ended in a replan request. A second request from a step holding one fails it.
  kind?: 'replan';
  // A conversational step's newest draft output when this attempt ended, so the next session
  // revises it rather than starting over.
  lastDraft?: string;
}

export interface ReplanRequest {
  reason: string;
  evidence?: string;
  suggestion?: string;
  at: number;
}

interface StepBase {
  id: string;
  title: string;
  description: string;
  parallelGroup?: string;
  sessionId?: string;
  events?: StepEvent[];
  // Write drafts awaiting the user. A list because two dispatches under one controller can
  // be parked simultaneously; at most one is ever unresolved for an action step.
  drafts?: WriteDraft[];
  // `resumable`: the session host lost the step's session, which can be continued from its transcript
  failure?: { reason: string; at: number; resumable?: true };
  // One entry per failed attempt, appended by onStepRetry as it clears `failure`. A retry
  // never resumes — it clears `sessionId` and cold-spawns against a freshly built envelope,
  // so the new session has no transcript and no memory of what already didn't work. This is
  // the only thing that crosses that boundary.
  attempts?: StepAttempt[];
  cancelled?: boolean;
  // Present while the step is `replan_requested`: why it judged the plan wrong.
  replanRequest?: ReplanRequest;
  // Seconds to hold the step once it is next: the plan's hold, never a controller timer.
  delaySec?: number;
  // Stamped when a delayed step first becomes next; it won't start before this.
  startAt?: number;
  // Set true once a submit_continue step-review has covered this settled step, so
  // the engine doesn't re-review the same group. New steps start unreviewed.
  reviewed?: boolean;
  createdAt: number;
  updatedAt: number;
}

// One entry of the PR's status-check rollup — a single GitHub Actions job or
// commit-status context. `ciState` is the rollup of these; `ciChecks` is the
// per-workflow breakdown the PR block lists.
export interface CiCheck {
  name: string;
  state: 'success' | 'failure' | 'pending' | 'skipped';
  url?: string;
}

// Generic step: spawn a session for a named action. Side-effecting work that needs a
// controller deciding its own next move each turn lives in OrchestratedStep —
// everything else is this.
// `forwardOutput` controls whether the step's output is threaded into downstream
// steps as `previousSteps[].output`; defaults to true for read-only investigations,
// false for one-off operational work.
export interface ActionStep extends StepBase {
  type: 'action';
  workspace: WorkspaceRef;
  action: string;
  goal: string;
  inputs?: Record<string, unknown>;
  output?: string;
  forwardOutput?: boolean;
  // A meta.job's child takes this in place of the parent's planReview. Daemon-set only: onPlanReady strips it from a posted plan.
  childPlanReview?: 'auto-initial';
  // Stamped at spawn from the action's `outpost.conversational`, so the PWA need not read the catalog.
  conversational?: boolean;
  // 'waiting' is a builtin hold: a meta.session parked behind the user's session until they mark
  // it done (or it reports back), or a meta.wait parked until its timer passes or they resume it.
  // 'gate_pending_approval' is the write-draft hold: the session has already spawned and run
  // at least one turn, called `submit_write_draft`, and is parked here — still attached
  // (`s.sessionId` stays set; see actionHandler.decide in steps/action.ts) — until the user
  // approves (→ running, which resumes that SAME session to run the pinned calls) or denies
  // (→ declined, below).
  // 'declined' is terminal-but-not-a-failure: the user denied this step's write draft. The
  // job orchestrator's step-review gets the reason and re-plans around it.
  // 'replan_requested' (both step types): the step judged the plan itself wrong. Neither failed
  // nor resolved — the job sits in planning until an amendment drops or resets the step.
  state: 'running' | 'waiting' | 'gate_pending_approval' | 'resolved' | 'failed' | 'declined' | 'replan_requested';
  // A meta.session's or meta.wait's user-driven session. Not `sessionId`, which every step path
  // reads as the action's own session. The cwd is kept because a session with no turn yet has no transcript
  // for a later attach to find it by.
  manualSession?: { id: string; cwd: string };
  // Epoch ms when a timed meta.wait continues on its own. Unset for one that waits on the user.
  resumeAt?: number;
  // A meta.job step's child job, once created or linked.
  childJobId?: string;
  // A conversational step's newest draft. Not `drafts`, which are write drafts.
  authorDraft?: AuthorDraft;
  // The draft version the session asked to approve itself; applied when its turn ends.
  selfApprove?: number;
  // Set when the step first waits on the user; from then on only the user approves it.
  userEngaged?: boolean;
  // Why the last self-approval was refused, for the draft pane.
  triggers?: Trigger[];
}

export interface Dispatch {
  id: string;
  action: string;
  brief: string;
  inputs?: Record<string, unknown>;
  workspace?: WorkspaceRef;
  status: 'queued' | 'running' | 'awaiting_approval' | 'done' | 'failed' | 'cancelled';
  sessionId?: string;
  output?: string;
  failure?: string;
  attempts: number;
  startedAt?: number;
  finishedAt?: number;
  // Id of the prior dispatch this one retries. Set only when the controller named it
  // explicitly via retryOf — the sole way an identical (action, brief) is allowed through.
  retryOf?: string;
  // The worktree snapshot a `code.review-visual` pass judged, stamped at dispatch.
  snapshotId?: string;
  parentDispatchId?: string;
  stage?: ReviewStage;
  // A code.review-diff dispatch the daemon runs as a pipeline of stage children; it has no session of its own.
  pipeline?: {
    pass: number; worktreePath: string; base: string;
    // Fixed when the finders first spawn, so a sibling pass settling can't change which finders this one waits on.
    angles?: string[];
    // Fixed when verification starts, so a concurrent pipeline rewriting reviewSeen can't shift what verdicts index into.
    verify?: { items: ReviewCandidate[]; alreadyJudged: number };
  };
}

export type ReviewStage = 'map' | 'finder' | 'hygiene' | 'verifier';

export interface ReviewCandidate {
  file: string;
  line: number;
  title: string;
  scenario: string;
  evidence: string[];
  introducedByDiff: boolean;
  // Asks the verifier whether a previously confirmed error is still present.
  recheck?: boolean;
}

export interface SeenCandidate {
  pass: number;
  file: string;
  line: number;
  title: string;
  verdict: 'confirmed' | 'refuted' | 'uncertain';
  severity?: 'error' | 'warn' | 'info';
  reason: string;
}

export type WatchedEvent = 'pr-comments' | 'ci' | 'review-state' | 'pr-state' | 'head-moved';

export type InboxItem =
  | { id: string; at: number; kind: 'user-message'; body: string }
  | { id: string; at: number; kind: 'dispatch-done'; dispatchId: string }
  | { id: string; at: number; kind: 'external'; source: 'pr-watcher'; summary: string; events: WatchedEvent[] }
  // `source: 'write-draft'` discriminates a write-draft accept/revise/deny (notifyControllerDenied
  // in engine.ts) from the controller's own voluntary `gate` move being resolved (resolveGate in
  // orchestrated-runner.ts) — same shape otherwise, but "redo the drafted work with this
  // feedback" (the right read for a declined voluntary gate) and "the write was vetoed outright,
  // pick a different move" (a denied draft) call for opposite controller behavior. Absent for a
  // voluntary gate, since every existing consumer (and every controller SKILL already shipped)
  // reads its absence as that case.
  | { id: string; at: number; kind: 'gate-resolved'; approved: boolean; feedback?: string; choice?: string; source?: 'write-draft' }
  | { id: string; at: number; kind: 'timer' }
  | { id: string; at: number; kind: 'policy-rejection'; reason: string };

export interface WaitSpec {
  reason: string;
  events?: Array<WatchedEvent | 'dispatches'>;
  untilAllDispatchesDone?: boolean;
  // Legacy read-only. A controller may no longer arm its own timer — validateNext refuses a
  // wait carrying this, and the MCP schema doesn't offer it. The runtime half stays because
  // steps parked before that cutover still hold one on disk and must not hang forever.
  resumeAt?: number;
}

export type NextMove =
  | { kind: 'self-round'; action?: string; note?: string }
  | { kind: 'dispatch'; dispatches: Array<{ action: string; brief: string; inputs?: Record<string, unknown>; workspace?: WorkspaceRef; retryOf?: string }> }
  | { kind: 'wait'; wait: WaitSpec }
  | { kind: 'gate'; draft: string; question: string; choices?: string[]; decisions?: unknown; changed?: unknown; reworded?: unknown }
  | { kind: 'resolve'; output: string }
  | { kind: 'fail'; reason: string }
  | { kind: 'replan'; reason: string; evidence?: string; suggestion?: string };

export interface GateRequest {
  draft: string;
  question: string;
  // Labels the user picks between in place of Approve; the pick arrives as gate-resolved.choice.
  choices?: string[];
  // The bound action that opened it, when not the controller: a triage gate posts its accepted replies
  raisedBy?: string;
  requestedAt: number;
}

// The worktree as a `code.implement-ui` round left it, pinned at refs/outpost/ui/<stepId>/<id>.
export interface UiSnapshot {
  id: string;
  commit: string;
  tree: string;
  takenAt: number;
  shots: Array<{ cell: string; shot?: string }>;
}

export interface PrFacts {
  prUrl?: string;
  prState?: 'open' | 'merged' | 'closed';
  ciState?: 'pending' | 'success' | 'failure';
  ciChecks?: CiCheck[];
  reviewState?: 'approved' | 'changes_requested' | 'review_required';
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  // The PR's head commit. The only fact that tells a controller the author pushed:
  // a fixup on a repo with no CI moves nothing else the watcher can see.
  headRefOid?: string;
  // origin's head for the step's own branch, polled ONLY while no PR is known yet. Before a
  // PR exists there is no `gh pr view` to read and nothing else the watcher can see move, so
  // this is what turns "the user pushed" into a `head-moved` wake instead of a controller
  // sitting on a self-armed timer. Stops updating once `prUrl` resolves — `headRefOid` is the
  // same commit from then on, read from the PR itself.
  branchHeadOid?: string;
  // The daemon's own `gh pr create` is in flight for this branch — the PWA's
  // squash-and-open-PR button, or the Open PR button. For those seconds the branch is on
  // origin with no PR on it, which is exactly the state that wakes a controller parked on
  // `head-moved` into drafting a `gh pr create` for the PR being created. Cleared either side
  // of the call and at boot, so a request that didn't survive a restart can't silence the
  // watcher for the rest of the step's life.
  isOpeningPr?: boolean;
  // Read off the step's worktree, not GitHub: edits or commits origin doesn't have yet
  hasUnpushedWork?: boolean;
  comments?: PrComment[];
  threadHash?: string;
}

export interface OrchestratedStep extends StepBase {
  type: 'orchestrated';
  controller: string;
  workspace: WorkspaceRef;
  goal: string;
  inputs?: Record<string, unknown>;
  phase?: string;
  memo?: string;
  artifacts?: Record<string, string>;
  dispatches: Dispatch[];
  inbox: InboxItem[];
  // Kept off the inbox so it never triggers a delivery itself; ridden along the controller's next round
  supersededNotices?: InboxItem[];
  // Actions whose draft the user asked to change and hasn't approved a draft since, for the session that was asked
  changesAsked?: { sessionId?: string; actions: string[] };
  // The batch most recently handed to the controller. Persisted rather than passed as an
  // argument so a cold resume can still show the controller what woke it.
  lastDelivered?: InboxItem[];
  // `continues`: the round follows straight on from the controller's own work (a self-round, a
  // policy correction, its fan-out finishing), so the step keeps its launch slot until it fires.
  // A round that answers a wait — the user, CI, a teammate — queues for a slot instead.
  pendingRound?: { id: string; action: string; note?: string; delivered?: InboxItem[];
    delivery?: { id: string; state: 'admitted' | 'accepted' }; continues?: true };
  waitingOn?: WaitSpec;
  roundsSpent: number;
  consecutiveSelfRounds: number;
  // Set when the controller's last move was a policy rejection it hasn't yet corrected.
  // Cleared by any accepted move — an accepted move is what earns forgiveness. A second
  // rejection while this is still set fails the step (validateNext's "twice in a row" cap).
  pendingPolicyStrike?: boolean;
  pr?: PrFacts;
  gate?: GateRequest;
  // The user's answer to a VOLUNTARY `gate` move (the controller asking a question) — not
  // the deleted force-gate. Decline is durable via gateFeedback below; this is approve's
  // equivalent record, since resolveGate's `gate-resolved` delivery is transient (overwritten
  // by the next inbox delivery) and a controller resuming later still needs to know it said yes.
  gateApproved?: boolean;
  // Which of the gate's `choices` the user picked; cleared alongside gateApproved.
  gateChoice?: string;
  gateFeedback?: string[];
  // When the user last answered a gate. The review-stall guard counts passes from here (or the
  // latest replan), so a user who says "keep fixing" buys a fresh run of passes.
  gateResolvedAt?: number;
  // The action the controller's session is CURRENTLY bound to — the same value
  // resumeControllerRound passes to bindAction(sessionId, ...), mirrored onto the step so it
  // survives a daemon restart and so actionForStep can answer without a live session.
  // `controller` is fixed for the step's whole life and never reflects a self-round's temporary
  // rebind (`self-round { action: 'code.merge-pr' }`) — this is what does. Set on EVERY
  // controller resume, including a plain wake-up (where it resolves back to `controller` itself)
  // — otherwise a stale sub-action from an earlier round would outlive it and mislabel a later
  // draft. Absent before the first resume; a cold spawn is always bound to `controller`.
  boundAction?: string;
  preapprovals?: Preapprovals;
  proposedPreapprovals?: Preapprovals;
  // Resolved from the worktree at provision; the classifier never takes a base from a draft.
  baseBranch?: string;
  specApprovedAt?: number;
  uiSnapshots?: UiSnapshot[];
  // Every candidate a code.review-diff pipeline has judged on this step, so a later pass never re-raises one.
  reviewSeen?: SeenCandidate[];
  iterations?: IterationRecord[];
  reviewComments?: ReviewComment[];
  draftedReplies?: DraftedReply[];
  state: 'running' | 'waiting' | 'gate_pending_approval' | 'resolved' | 'failed' | 'replan_requested';
}

export type Step = ActionStep | OrchestratedStep;

export type JobEventKind =
  | 'created'
  | 'state_changed'
  | 'plan_posted'
  | 'plan_approved'
  | 'plan_rejected'
  | 'plan_reconciled'
  | 'orchestrator_started'
  | 'orchestrator_reopened'
  | 'orchestrator_reviewed'
  | 'step_started'
  | 'step_resolved'
  | 'step_failed'
  | 'step_merged'
  | 'step_retried'
  | 'step_replan_requested'
  | 'step_self_approved'
  | 'session_stalled'
  | 'session_resumed'
  | 'linear_state_written'
  | 'failed'
  | 'abandoned';

export interface JobEvent {
  id: string;
  at: number;
  kind: JobEventKind;
  who: 'orchestrator' | 'user' | 'session' | 'pr-watcher' | 'linear-poller' | 'linear-writer' | 'system';
  stepId?: string;
  body?: string;
}

type ProposedFields<S extends Step> = Omit<
  S,
  'id' | 'state' | 'sessionId' | 'events' | 'failure' | 'createdAt' | 'updatedAt' | 'workspace'
  | 'dispatches' | 'inbox' | 'roundsSpent' | 'consecutiveSelfRounds'
  | 'preapprovals' | 'baseBranch' | 'specApprovedAt' | 'startAt'
> & {
  keepId?: string;
  workspace?: S['workspace'];
};

// 'auto-initial' approves a job's first plan and still gates every amendment.
export type PlanReviewMode = 'gate' | 'auto' | 'auto-initial';

export type ProposedStep =
  | ({ type: 'action' }  & ProposedFields<ActionStep>)
  | ({ type: 'orchestrated' } & ProposedFields<OrchestratedStep>);

export interface FindingEvidence {
  kind: string;         // 'datadog-logs' | 'repo-file' | 'linear-comment' | ...
  source?: string;      // URL, file:line, log query, ticket ID
  summary: string;
  excerpt?: string;
}

export interface FindingVerdict {
  kind: 'service-bug' | 'outage' | 'client-side' | 'external' | 'unknown';
  confidence: number;
  responsible_team?: string;
  suggested_title?: string;
  writeup?: string;
  customer_summary?: string;
}

// The orchestrator's up-front investigation, persisted on the plan so it is visible
// at the approval decision and auditable afterward. Same shape as
// read.investigate's output (mirrored, not shared — the repo has no $ref loader).
export interface Finding {
  summary?: string;     // 50-200 char exec summary of the plan; required on submit, absent on older plans
  diagram?: string;     // d2 source; compiled at submit, rendered on demand by GET /api/work/jobs/:id/diagram.svg
  findings: string;     // primary markdown writeup
  evidence?: FindingEvidence[];
  verdict?: FindingVerdict;
  caveats?: string[];
}

export interface PlanIteration {
  id: string;
  steps: ProposedStep[];
  feedback: string;
  rejectedAt: number;
  findings?: Finding;   // snapshot of the findings this rejected plan reasoned from
}

// A job session whose turn an API error ended (Claude Code's StopFailure hook: auth, rate limit,
// overload, billing). The session is kept, not failed: it waits here until the user resumes it,
// or, for an auth error, until they sign in again. Which session it was decides how it resumes —
// no stepId is the orchestrator, a dispatchId is a controller's child. Only the entries
// currentStalls (job-liveness.ts) keeps are live; the rest are stale and pruned on the next write.
export interface SessionStall {
  sessionId: string;
  error: string;        // StopFailure's `error`, e.g. 'authentication_failed', 'rate_limit'
  at: number;
  stepId?: string;
  dispatchId?: string;
}

export interface JobRecord {
  id: string;
  source: string;        // 'linear' | 'manual' | any external source id (e.g. a second job source)
  dedupeKey?: string;    // idempotency key; a create_job with a seen key no-ops onto the existing job
  title: string;
  description: string;
  externalRef?: {
    url: string;
    issueIdentifier?: string;
    linearUuid?: string;
  };
  state: JobState;
  steps: Step[];
  orchestratorSessionId?: string;
  orchestratorAction?: string;
  plan?: {
    postedAt: number;
    iterationsRejected: PlanIteration[];
    findings?: Finding;
  };
  pendingReconciliation?: {
    proposed: ProposedStep[];
    drops: string[];
    feedback: string;
    proposedAt: number;
  };
  // Set while a mid-execution step-review orchestrator session is in flight; the value is
  // the step whose completion triggered it. The job stays `executing` — a review is not a
  // planning phase, and parking it in `planning` made the PWA tear down the whole step
  // timeline (it reads that state as "no execution yet") every time a step finished. So
  // this field, not the state, is what gates step dispatch and keeps owesStepReview from
  // re-firing while the review runs.
  reviewingStepId?: string;
  linearStateMarked?: { inProgress?: boolean; inReview?: boolean; done?: boolean };
  // PR URLs already attached to the Linear ticket (lifecycle.ts's link-linear-pr).
  linearLinkedPrs?: string[];
  // Set on jobs created via "promote to tracked" (POST /api/work/jobs/from-session/:id) —
  // links the manual job back to the interactive session it was spun out of.
  originSessionId?: string;
  // Set on a job that runs as a meta.job step of another job.
  parentRef?: { jobId: string; stepId: string };
  // Bypasses the token-launch queue: a high-priority job's launches fire immediately,
  // regardless of token headroom or the concurrency slot budget. Absent = normal.
  highPriority?: boolean;
  preapprovals?: Preapprovals;
  planReview?: PlanReviewMode;
  // The user asked to be in the next spec step rather than let it approve itself.
  steerNext?: boolean;
  // The harness for this job's sessions; an action's own `outpost.runtime` wins over it.
  runtime?: RuntimeId;
  specGateMigrated?: true;
  // A done/failed job stays on the cockpit until this is set; cleared if the job leaves done/failed.
  dismissedAt?: number;
  dismissMigrated?: true;
  failure?: { reason: string; at: number };
  stalls?: SessionStall[];
  events?: JobEvent[];
  // When dc last acted on this job from the PWA; orders the cockpit. Agent activity never sets it.
  lastEngagedAt?: number;
  createdAt: number;
  updatedAt: number;
}
