// Conversational steps — an action step resolved only by the user approving one of its drafts.
// WorkEngine keeps thin delegates over these; the engine state they touch comes in through the host.
import type { ActionStep, Step, StepAttempt } from '../work/work-types.js';
import { isTerminalStep } from './index.js';
import { approveVersionRefusal, draftDiagramRefusal, parseAuthorDraft } from '../work/author-draft.js';
import type { DraftInput, ProjectModelSpec } from '../projects/project-draft.js';
import { approvedProjectOutput, buildProjectDraft, draftToRevise, projectTarget, type ProjectBase } from '../projects/project-step.js';

export interface ConversationalHost {
  step(jobId: string, stepId: string): Step | undefined;
  // The step a session runs, if it is a step session at all.
  stepOfSession(sessionId: string): { jobId: string; stepId: string } | undefined;
  actionIsConversational(action: string): boolean;
  mutateStep(jobId: string, stepId: string, fn: (s: Step) => Step): void;
  now(): number;
  isSessionWorking(sessionId: string | undefined): boolean;
  resolve(jobId: string, stepId: string, output: string): void;
  closeSession(sessionId: string): void;
  projectSpec(action: string): ProjectModelSpec | undefined;
  // The newest approved copy of the step's project folder, and what it starts with beyond it (project-base.ts).
  projectBase(jobId: string, stepId: string, slug: string): Promise<ProjectBase>;
}

// What submit_step_draft takes: a whole `output` for a plain conversational action, or a delta
// (ops, files, removeFiles, summary) for a project-model one.
export interface DraftSubmission extends DraftInput { output?: unknown }

export interface DraftReceipt { version: number; warnings?: string[]; ids?: Record<string, string>; files?: string[] }

export type ApproveResult = { ok: true } | { ok: false; status: 404 | 409; reason: string };

// A spawned step carries the stamp its spawn wrote; only one that hasn't spawned yet asks the registry.
export function isConversational(host: ConversationalHost, step: Step | undefined): step is ActionStep {
  if (step?.type !== 'action') return false;
  return step.sessionId ? !!step.conversational : host.actionIsConversational(step.action);
}

// The live conversational step behind a session, or undefined.
export function conversationalStepFor(host: ConversationalHost, sessionId: string): { jobId: string; step: ActionStep } | undefined {
  const role = host.stepOfSession(sessionId);
  if (!role) return undefined;
  const step = host.step(role.jobId, role.stepId);
  if (step?.type !== 'action' || step.sessionId !== sessionId || isTerminalStep(step)) return undefined;
  return isConversational(host, step) ? { jobId: role.jobId, step } : undefined;
}

// running → waiting when Claude's turn ends; waiting → running when the user replies.
export function flipConversationalState(host: ConversationalHost, sessionId: string, from: ActionStep['state'], to: ActionStep['state']): boolean {
  const hit = conversationalStepFor(host, sessionId);
  if (hit?.step.state !== from) return false;
  host.mutateStep(hit.jobId, hit.step.id, (s) => s.state === from ? { ...s, state: to, updatedAt: host.now() } as Step : s);
  return true;
}

export async function submitAuthorDraft(host: ConversationalHost, jobId: string, stepId: string, sub: DraftSubmission): Promise<DraftReceipt> {
  const step = host.step(jobId, stepId);
  if (!step) throw new Error(`unknown step ${stepId}`);
  if (!isConversational(host, step)) throw new Error('submit_step_draft is only for conversational steps');
  if (isTerminalStep(step)) throw new Error('the step has already settled');
  const spec = host.projectSpec(step.action);
  let output: string;
  let files: Array<{ path: string; content: string }>;
  let receipt: Omit<DraftReceipt, 'version'> = {};
  const revising = step.authorDraft?.version;
  if (spec) {
    if (sub.output !== undefined) throw new Error('this is a project step: send ops, files, removeFiles and summary, not output');
    const target = projectTarget(step);
    if (typeof target === 'string') throw new Error(target);
    const base = await host.projectBase(jobId, stepId, target.slug);
    const fresh = host.step(jobId, stepId);
    if (fresh?.type !== 'action' || fresh.authorDraft?.version !== revising) throw new Error('another draft landed while this one was applied — resubmit against it');
    const r = buildProjectDraft(spec, fresh, base, sub, draftToRevise(fresh));
    output = JSON.stringify(r.output);
    files = r.output.files;
    receipt = { warnings: r.output.warnings, ids: r.ids, files: files.map((f) => f.path) };
  } else {
    const parsed = parseAuthorDraft(step.action, sub.output);
    if (typeof parsed === 'string') throw new Error(parsed);
    output = sub.output as string;
    files = parsed.files;
  }
  const submitter = step.sessionId;
  const diagram = await draftDiagramRefusal(files);
  if (diagram) throw new Error(diagram);
  let version = 0;
  let superseded = false;
  host.mutateStep(jobId, stepId, (s) => {
    // Re-checked after the render await: the step may have settled meanwhile, or been retried
    // onto a new session — the old session's draft must not land on the new attempt.
    if (s.type !== 'action' || isTerminalStep(s)) return s;
    if (s.sessionId !== submitter) { superseded = true; return s; }
    // A delta applies to the draft it was built on; one that landed in between would be lost.
    if (spec && s.authorDraft?.version !== revising) { superseded = true; return s; }
    version = (s.authorDraft?.version ?? 0) + 1;
    return { ...s, authorDraft: { version, output, at: host.now() }, updatedAt: host.now() };
  });
  if (superseded) throw new Error(spec ? 'another draft landed while this one was applied — resubmit against it' : 'this session no longer runs the step');
  if (!version) throw new Error('the step has already settled');
  return { version, ...receipt };
}

export function approveAuthorDraft(host: ConversationalHost, jobId: string, stepId: string, version: number): ApproveResult {
  const step = host.step(jobId, stepId);
  if (!step) return { ok: false, status: 404, reason: 'unknown step' };
  if (!isConversational(host, step)) return { ok: false, status: 409, reason: 'not a conversational step' };
  if (isTerminalStep(step)) return { ok: false, status: 409, reason: 'the step has already settled' };
  const refusal = approveVersionRefusal(step.authorDraft, version);
  if (refusal) return { ok: false, status: 409, reason: refusal };
  if (host.isSessionWorking(step.sessionId)) return { ok: false, status: 409, reason: 'wait for Claude to finish this turn' };
  let output = step.authorDraft!.output;
  if (host.projectSpec(step.action)) {
    const approved = approvedProjectOutput(step, output);
    if ('refusal' in approved) return { ok: false, status: 409, reason: approved.refusal };
    output = approved.output;
  }
  host.resolve(jobId, stepId, output);
  // The transcript stays as history; only the live session goes.
  if (step.sessionId) host.closeSession(step.sessionId);
  return { ok: true };
}

// A reset step's next session is cold; the draft rides in attempts so the author resumes from it
// rather than starting over. Only the newest attempt keeps one: replans are unlimited, and every
// older draft is superseded by it, so carrying them all would grow the envelope by a draft per reset.
export function attemptsCarryingDraft(s: Step, attempt: StepAttempt): StepAttempt[] {
  const earlier = s.attempts ?? [];
  if (s.type !== 'action' || !s.authorDraft) return [...earlier, attempt];
  return [...earlier.map(({ lastDraft: _superseded, ...a }) => a), { ...attempt, lastDraft: s.authorDraft.output }];
}
