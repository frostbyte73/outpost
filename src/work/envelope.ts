import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Dispatch, InboxItem, JobRecord, PlanIteration, PrFacts, Step, StepAttempt, UiSnapshot, WorkspaceRef } from './work-types.js';
import type { VisualLoop } from '../steps/visual-loop.js';
import type { JournalEntry } from '../storage/journal-store.js';
import type { ActionRegistry } from '../actions/registry.js';
import type { ActionDef } from '../actions/types.js';
import type { WriteGatePayload } from './write-draft.js';
import type { EffectivePreapprovals } from './preapprovals.js';
import { forwardedOutput } from '../projects/project-draft.js';

export interface StepTypeCatalogEntry {
  type: Step['type'];
  description: string;
  required: string[];
  optional: string[];
  workspace?: string;
}

const WORKSPACE_SHAPE =
  'Exactly one of: {"kind":"none"} — no checkout; the session runs in the daemon cwd and can still read anywhere. '
  + '{"kind":"readonly","repoCwd":"/abs/path","ref":"main"} — detached checkout of ONE repo at `ref` (default HEAD); `repoCwd` is mandatory. '
  + '{"kind":"writable","repoCwd":"/abs/path","branch":"fix/x"} — worktree on its own branch; both fields mandatory. '
  + 'Use "none" for investigation that spans several repos or none — a readonly ref without repoCwd is rejected, not defaulted.';

export const STEP_TYPE_CATALOG: StepTypeCatalogEntry[] = [
  {
    type: 'action',
    description: 'Spawn a named action (skill) for one-shot work — investigation, code review, ops, etc. Pick the action from the catalog passed alongside this entry. Set forwardOutput=true (default) when downstream steps should see this step\'s output; false for ops work that doesn\'t produce findings. `delaySec` (seconds, either step type) holds the step that long after it becomes next; 0 removes a delay.',
    required: ['title', 'description', 'action', 'goal'],
    optional: ['workspace', 'forwardOutput', 'parallelGroup', 'delaySec'],
    workspace: `Defaults to {"kind":"none"} when omitted. ${WORKSPACE_SHAPE}`,
  },
  {
    type: 'orchestrated',
    description:
      'A step owned by a controller action that decides its own next move as events arrive. '
      + 'Use for long-lived, event-driven work: opening a PR and shepherding it to merge, reviewing '
      + "someone else's PR. Pick `controller` from the action catalog entries whose kind is "
      + 'step-orchestrator. The controller composes the other actions itself — do not plan its rounds.',
    required: ['title', 'description', 'controller', 'goal'],
    optional: ['inputs', 'workspace', 'parallelGroup', 'delaySec'],
    workspace: `Defaults to {"kind":"none"} when omitted. ${WORKSPACE_SHAPE}`,
  },
];

function atomicWrite(path: string, body: string): void {
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, body, { mode: 0o600 });
  renameSync(tmp, path);
}

export function writeEnvelope(jobsDir: string, jobId: string, stepId: string | null, envelope: object): string {
  const dir = stepId
    ? join(jobsDir, jobId, 'steps', stepId)
    : join(jobsDir, jobId, 'orchestrator');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'envelope.json');
  atomicWrite(path, JSON.stringify(envelope, null, 2));
  return path;
}

// The orchestrator jq's into this for whole step records currentSteps only summarizes.
export function writeJobSnapshot(jobsDir: string, job: JobRecord): void {
  const dir = join(jobsDir, job.id, 'orchestrator');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWrite(join(dir, 'job.json'), JSON.stringify(job));
  } catch (e) {
    console.warn(`[work] job snapshot ${job.id.slice(0, 8)}: ${(e as Error).message}`);
  }
}

// Read an envelope written by a step handler, splice in recentLessons for the
// bound agent, and write it back to the same path. Called from spawn sites.
export function augmentEnvelopeWithLessons(path: string, lessons: JournalEntry[]): void {
  if (!lessons.length) return;
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; }
  catch { return; }
  parsed.recentLessons = lessons;
  atomicWrite(path, JSON.stringify(parsed, null, 2));
}

export function updateEnvelopeCatalog(path: string, actionCatalog: ActionCatalogEntry[]): void {
  const envelope = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  atomicWrite(path, JSON.stringify({ ...envelope, actionCatalog }, null, 2));
}

export function repointEnvelopeJobFile(path: string, jobFile: string): void {
  let envelope: Record<string, unknown>;
  try { envelope = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; }
  catch { return; }
  if (envelope.jobFile === undefined || envelope.jobFile === jobFile) return;
  atomicWrite(path, JSON.stringify({ ...envelope, jobFile }, null, 2));
}

// Each action's signature as the orchestrator sees it (name + I/O schemas).
export interface ActionCatalogEntry {
  name: string;
  description: string;
  // 'step-orchestrator' entries are the only valid `controller` for an orchestrated step.
  kind: 'action' | 'step-orchestrator';
  category: string;
  runner: 'claude' | 'builtin';
  side_effects: 'none' | 'gated-write' | 'worktree-edit' | 'external-write';
  input_schema: unknown;
  output_schema: unknown;
}

// Who is choosing. The two readers want disjoint slices: the orchestrator plans job steps and
// must not see a controller's internal rounds, a controller rebinds and dispatches within its
// own roster and has no use for the rest. Required rather than defaulted, so a new call site
// has to say which it is instead of silently getting all of both.
export type CatalogScope =
  | { kind: 'plannable' }
  | { kind: 'controller'; controller: string };

// Every envelope that offers a choice of actions — the orchestrator's plan, a controller's
// dispatch — reads the catalog from the same place, so a controller's turn 1 sees exactly what
// its later decision turns see.
export function buildActionCatalog(
  reg: ActionRegistry | undefined, scope: CatalogScope, refused?: (a: ActionDef) => boolean,
): ActionCatalogEntry[] | undefined {
  if (!reg) return undefined;
  const visible = scope.kind === 'plannable'
    ? (a: ActionDef) => a.frontmatter.outpost.plannable !== false
    : rosterFilter(reg, scope.controller);
  return reg.listActions().filter((a) => visible(a) && !refused?.(a)).map((a) => ({
    name: a.name,
    description: a.frontmatter.description,
    kind: a.frontmatter.outpost.kind,
    category: a.frontmatter.outpost.category,
    runner: a.frontmatter.outpost.runner,
    side_effects: a.frontmatter.outpost.side_effects,
    input_schema: a.inputSchema,
    output_schema: a.outputSchema,
  }));
}

// A controller sees its roster plus itself — it stays in its own catalog because `boundAction`
// on a decision turn names the controller, and the SKILL tells it to read its own entry there.
// An undeclared roster falls back to the whole catalog: over-showing costs tokens, but showing
// a controller less than it needs strands the step with no way to name what it wanted.
function rosterFilter(reg: ActionRegistry, controller: string): (a: ActionDef) => boolean {
  const roster = reg.getAction(controller)?.frontmatter.outpost.roster;
  if (!roster) return () => true;
  const visible = new Set([...roster, controller]);
  return (a) => visible.has(a.name);
}

export interface PlanStepView {
  id: string;
  type: Step['type'];
  title: string;
  description: string;
  state: Step['state'];
  goal: string;
  workspace: WorkspaceRef;
  cancelled?: boolean;
  parallelGroup?: string;
  failure?: Step['failure'];
  replanRequest?: Step['replanRequest'];
  inputs?: Record<string, unknown>;
  delaySec?: number;
  action?: string;
  output?: string;
  forwardOutput?: boolean;
  controller?: string;
  phase?: string;
  memo?: string;
  pr?: Pick<PrFacts, 'prUrl' | 'prState'>;
  artifacts?: Record<string, string>;
}

const ARTIFACT_HEAD_CHARS = 200;

// What a planner needs to keep, drop or amend a step — not the step's runtime state. A
// controller's spec, implPlan, drafts and dispatch history run to tens of KB per step and
// matter only to the controller that wrote them; 29 steps of it made CS-2041's envelope 790KB.
export function planStepView(s: Step): PlanStepView {
  const view: PlanStepView = {
    id: s.id, type: s.type, title: s.title, description: s.description, state: s.state,
    goal: s.goal, workspace: s.workspace,
    ...(s.cancelled ? { cancelled: true } : {}),
    ...(s.parallelGroup ? { parallelGroup: s.parallelGroup } : {}),
    ...(s.failure ? { failure: s.failure } : {}),
    ...(s.replanRequest ? { replanRequest: s.replanRequest } : {}),
    ...(s.delaySec ? { delaySec: s.delaySec } : {}),
    // Resolved and cancelled steps can't be amended, so their inputs can only be noise
    ...(s.state !== 'resolved' && !s.cancelled && s.inputs ? { inputs: s.inputs } : {}),
  };
  if (s.type === 'action') {
    return {
      ...view, action: s.action,
      ...(s.output !== undefined ? { output: forwardedOutput(s.output, true) } : {}),
      ...(s.forwardOutput !== undefined ? { forwardOutput: s.forwardOutput } : {}),
    };
  }
  return {
    ...view, controller: s.controller,
    ...(s.phase ? { phase: s.phase } : {}),
    ...(s.memo ? { memo: s.memo } : {}),
    ...(s.pr?.prUrl ? { pr: { prUrl: s.pr.prUrl, ...(s.pr.prState ? { prState: s.pr.prState } : {}) } } : {}),
    ...(s.artifacts && Object.keys(s.artifacts).length
      ? { artifacts: Object.fromEntries(Object.entries(s.artifacts).map(([k, v]) => [k, artifactHead(v)])) }
      : {}),
  };
}

function artifactHead(body: string): string {
  const first = body.split('\n', 1)[0]!;
  return first.length > ARTIFACT_HEAD_CHARS ? `${first.slice(0, ARTIFACT_HEAD_CHARS)}…` : first;
}

export interface OrchestratorEnvelope {
  kind: 'orchestrator';
  mode: 'initial' | 'replan' | 'step-review';
  jobId: string;
  job: { source: JobRecord['source']; title: string; description: string; externalRef?: JobRecord['externalRef'] };
  stepTypeCatalog: StepTypeCatalogEntry[];
  actionCatalog?: ActionCatalogEntry[];
  currentSteps?: PlanStepView[];
  jobFile?: string;           // the full step records currentSteps summarizes — artifacts, drafts, dispatches
  completedStepId?: string;   // step-review only: the step whose settling triggered this review
  userFeedback?: string;
  // replan only: the step that asked for this replan. Other open requests show in currentSteps.
  replanRequest?: { stepId: string; action: string; reason: string; evidence?: string; suggestion?: string };
  launchContext?: string; // initial only: free-text the user attached when launching
  rejectedIterations?: PlanIteration[];
  recentLessons?: JournalEntry[];
}

// The latest of the job's open replan requests; any others still show in currentSteps.
export function replanRequestView(j: JobRecord): OrchestratorEnvelope['replanRequest'] {
  const asking = j.steps
    .filter((s) => !s.cancelled && s.state === 'replan_requested' && s.replanRequest)
    .sort((a, b) => b.replanRequest!.at - a.replanRequest!.at)[0];
  if (!asking) return undefined;
  const { reason, evidence, suggestion } = asking.replanRequest!;
  return {
    stepId: asking.id, action: asking.type === 'orchestrated' ? asking.controller : asking.action, reason,
    ...(evidence ? { evidence } : {}), ...(suggestion ? { suggestion } : {}),
  };
}

export interface StepEnvelopeBase {
  kind: 'step';
  jobId: string;
  stepId: string;
  title: string;
  description: string;
  job: { source: JobRecord['source']; title: string; description: string; externalRef?: JobRecord['externalRef'] };
  previousSteps: Array<{ id: string; title: string; action?: string; output?: string }>;
  recentLessons?: JournalEntry[];
  // Every earlier attempt at THIS step, oldest first — what it failed at, and what the user
  // said when they retried it. Present only on a retry. The session reading this is a cold
  // spawn (a retry clears sessionId), so nothing else tells it the work has been tried before.
  previousAttempts?: StepAttempt[];
}

export interface ActionEnvelope extends StepEnvelopeBase {
  type: 'action';
  action: string;
  goal: string;
  inputs?: Record<string, unknown>;
  workspace: { kind: 'none' } | { kind: 'readonly'; repoCwd: string; ref?: string } | { kind: 'writable'; repoCwd: string; branch: string };
  // Present only while this step (or the dispatch it is) has raised a write draft — see
  // writeGateFor. Absent once a draft is fully consumed, same as no draft ever having existed.
  typePayload: { writeGate?: WriteGatePayload };
}

export interface OrchestratedEnvelope extends StepEnvelopeBase {
  type: 'orchestrated';
  controller: string;
  goal: string;
  inputs?: Record<string, unknown>;
  workspace: WorkspaceRef;
  phase?: string;
  memo?: string;
  artifacts?: Record<string, string>;
  // How long this attempt has been running. Informational — there is no cap; the
  // unproductive-self-round and dispatch-attempt caps are what bound the loop.
  roundsSpent: number;
  // Present when the daemon is resuming the controller with work it must act on.
  delivered?: InboxItem[];
  dispatches?: Array<Pick<Dispatch, 'id' | 'action' | 'brief' | 'status' | 'output' | 'failure' | 'snapshotId'>>;
  // Only on a step whose inputs.lenses includes 'visual'.
  visualLoop?: VisualLoop & { snapshots: UiSnapshot[] };
  pr?: PrFacts;
  preapprovals: EffectivePreapprovals;
  baseBranch?: string;
  // The user's Settings reviewers, narrowed to those that exist in this repo's org
  prReviewers?: string[];
  // resolveGate drops the gate-resolved marker from the inbox once delivered, so these are
  // the only durable record of what the user said to a voluntary `gate` move — approve
  // (gateApproved) and decline (gateFeedback) alike.
  gateApproved?: boolean;
  gateChoice?: string;
  gateFeedback?: string[];
  // Set on a work turn: the controller is wearing this action's hat this turn.
  boundAction?: string;
  boundNote?: string;
  actionCatalog?: ActionCatalogEntry[];
  // Present only while the CONTROLLER itself (not one of its dispatches — those get their
  // own ActionEnvelope.typePayload.writeGate) has raised a write draft. Sibling to boundAction
  // rather than nested under a typePayload, matching the rest of this envelope's shape.
  writeGate?: WriteGatePayload;
}

export type StepEnvelope = ActionEnvelope | OrchestratedEnvelope;
