// Conversational steps — an action step resolved only by the user approving one of its drafts.
// WorkEngine keeps thin delegates over these; the engine state they touch comes in through the host.
import type { ActionStep, Step, StepAttempt } from '../work/work-types.js';
import { isTerminalStep } from './index.js';
import { approveVersionRefusal, draftDiagramRefusal, parseAuthorDraft } from '../work/author-draft.js';
import { folderPrefix, parseProjectOutput, type DraftInput, type ProjectModelSpec } from '../projects/project-draft.js';
import { authorRefs, projectRefs, type DecisionArgs, type DecisionIntake, type Refs } from '../decisions/intake.js';
import type { DraftKey } from '../decisions/store.js';
import type { Trigger } from '../projects/triggers.js';
import { approvedProjectOutput, buildProjectDraft, draftToRevise, projectTarget, type ProjectBase } from '../projects/project-step.js';

export interface ConversationalHost {
  step(jobId: string, stepId: string): Step | undefined;
  // The step a session runs, if it is a step session at all.
  stepOfSession(sessionId: string): { jobId: string; stepId: string } | undefined;
  actionIsConversational(action: string): boolean;
  mutateStep(jobId: string, stepId: string, fn: (s: Step) => Step): void;
  now(): number;
  isSessionWorking(sessionId: string | undefined): boolean;
  resolve(jobId: string, stepId: string, output: string, who: 'user' | 'session'): void;
  closeSession(sessionId: string): void;
  projectSpec(action: string): ProjectModelSpec | undefined;
  // The newest approved copy of the step's project folder, and what it starts with beyond it (project-base.ts).
  projectBase(jobId: string, stepId: string, slug: string): Promise<ProjectBase>;
  // What needs the user before the step's newest draft may approve itself (projects/triggers.ts).
  selfApproveTriggers(jobId: string, stepId: string): Promise<Trigger[]>;
  // A step whose action may approve itself has resolved: the job's steer is spent either way.
  specSettled(jobId: string, stepId: string, selfApproved: boolean): void;
  decisions?: DecisionIntake;
}

const authorKey = (jobId: string, stepId: string): DraftKey => ({ jobId, stepId, draftKind: 'author_draft', draftRef: 'author-draft' });

// What submit_step_draft takes: a whole `output` for a plain conversational action, or a delta
// (ops, files, removeFiles, summary) for a project-model one.
export interface DraftSubmission extends DraftInput, DecisionArgs { output?: unknown }

export interface DraftReceipt { version: number; warnings?: string[]; decisionWarnings?: string[]; ids?: Record<string, string>; files?: string[] }

export type ApproveResult = { ok: true } | { ok: false; status: 404 | 409; reason: string };

export type SelfApprovalResult = { ok: true } | { ok: false; reason: string; triggers?: Trigger[] };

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

// running → waiting when Claude's turn ends; waiting → running when the user replies. A step
// that has waited on the user is theirs to approve from then on.
export function flipConversationalState(host: ConversationalHost, sessionId: string, from: ActionStep['state'], to: ActionStep['state']): boolean {
  const hit = conversationalStepFor(host, sessionId);
  if (hit?.step.state !== from) return false;
  host.mutateStep(hit.jobId, hit.step.id, (s) => {
    if (s.state !== from || s.type !== 'action') return s;
    const next: ActionStep = { ...s, state: to, updatedAt: host.now() };
    if (to === 'waiting') { next.userEngaged = true; delete next.selfApprove; }
    return next;
  });
  return true;
}

// The user wrote to the step, mid-turn or not: from now on only they approve it.
export function conversationalUserMessage(host: ConversationalHost, sessionId: string): void {
  const hit = conversationalStepFor(host, sessionId);
  if (!hit) return;
  host.mutateStep(hit.jobId, hit.step.id, (s) => {
    if (s.type !== 'action' || isTerminalStep(s)) return s;
    const next: ActionStep = { ...s, userEngaged: true };
    delete next.selfApprove;
    if (s.state === 'waiting') { next.state = 'running'; next.updatedAt = host.now(); }
    return next;
  });
}

// A self-approval the session asked for that its turn end should apply.
function pendingSelfApproval(step: ActionStep): boolean {
  return step.state === 'running' && !step.userEngaged && step.selfApprove !== undefined && step.selfApprove === step.authorDraft?.version;
}

// Claude's turn ended on a conversational step: hand it to the user, or apply the self-approval
// the session asked for. True when the step is ours. Only a caller that passes `needsYou` can
// wait for the triggers (git, so async): the step stays `running` meanwhile and `needsYou` fires
// if it does flip. Without one — a crash, an API error — a pending self-approval is dropped.
export function conversationalTurnEnded(host: ConversationalHost, sessionId: string, needsYou?: () => void): boolean {
  const hit = conversationalStepFor(host, sessionId);
  if (needsYou && hit && pendingSelfApproval(hit.step)) {
    const { jobId, step } = hit;
    void finishSelfApproval(host, jobId, step.id, sessionId, needsYou).catch((e) => {
      console.warn(`[work] self-approval of ${jobId}/${step.id} threw; handing the step to the user: ${(e as Error).stack ?? e}`);
      host.mutateStep(jobId, step.id, (s) => {
        if (s.type !== 'action') return s;
        const next: ActionStep = { ...s };
        delete next.selfApprove;
        return next;
      });
      if (flipConversationalState(host, sessionId, 'running', 'waiting')) needsYou();
    });
    return true;
  }
  const flipped = flipConversationalState(host, sessionId, 'running', 'waiting');
  if (flipped) needsYou?.();
  return flipped;
}

// Everything is re-checked here, not trusted from the request: a newer draft, a steer or a
// build merged since then each puts the user back in the loop.
async function finishSelfApproval(host: ConversationalHost, jobId: string, stepId: string, sessionId: string, needsYou: () => void): Promise<void> {
  let triggers: Trigger[] | undefined;
  try {
    triggers = await host.selfApproveTriggers(jobId, stepId);
  } catch (e) {
    console.warn(`[work] self-approval triggers for ${jobId}/${stepId} failed; handing the step to the user: ${(e as Error).message}`);
  }
  const step = host.step(jobId, stepId);
  if (step?.type !== 'action' || isTerminalStep(step) || step.sessionId !== sessionId) return;
  // A reply that started another turn meanwhile: the user is in, and that turn's end flips it.
  const working = host.isSessionWorking(sessionId);
  if (triggers && !triggers.length && !working && pendingSelfApproval(step)) {
    const r = approveAuthorDraft(host, jobId, stepId, step.selfApprove!, { who: 'session', atTurnEnd: true, selfApproved: true });
    if (r.ok) return;
    console.warn(`[work] self-approval of ${jobId}/${stepId} refused: ${r.reason}`);
  }
  host.mutateStep(jobId, stepId, (s) => {
    if (s.type !== 'action') return s;
    const next: ActionStep = { ...s };
    delete next.selfApprove;
    if (triggers?.length) next.triggers = triggers;
    if (working) next.userEngaged = true;
    return next;
  });
  if (!working && flipConversationalState(host, sessionId, 'running', 'waiting')) needsYou();
}

// The session's ask to approve its own newest draft. It only records the version: the approval
// itself waits for the turn end, since approveAuthorDraft refuses while the session is working.
export async function requestSelfApproval(host: ConversationalHost, jobId: string, stepId: string, version: number): Promise<SelfApprovalResult> {
  const step = host.step(jobId, stepId);
  if (!step || !isConversational(host, step)) return { ok: false, reason: 'not a conversational step' };
  if (isTerminalStep(step)) return { ok: false, reason: 'the step has already settled' };
  if (!host.projectSpec(step.action)?.selfApprove) return { ok: false, reason: `${step.action} never approves its own drafts — the user approves them` };
  if (step.userEngaged) return { ok: false, reason: 'the user has been in this step — only they approve it now' };
  const stale = approveVersionRefusal(step.authorDraft, version);
  if (stale) return { ok: false, reason: stale };
  const target = projectTarget(step);
  if (typeof target === 'string') return { ok: false, reason: target };
  if (!target.milestone) return { ok: false, reason: 'a step without inputs.milestone can\'t approve itself' };
  const draft = parseProjectOutput(step.authorDraft!.output);
  if (!draft) return { ok: false, reason: 'the draft is not a project draft' };
  if (draft.warnings.length) return { ok: false, reason: `the ${draft.gate} gate isn't met: ${draft.warnings.join('; ')}` };
  const triggers = await host.selfApproveTriggers(jobId, stepId);
  let moved = false;
  host.mutateStep(jobId, stepId, (s) => {
    if (s.type !== 'action' || isTerminalStep(s) || s.userEngaged || s.authorDraft?.version !== version) { moved = true; return s; }
    const next: ActionStep = { ...s, updatedAt: host.now() };
    if (triggers.length) { next.triggers = triggers; delete next.selfApprove; } else { next.selfApprove = version; delete next.triggers; }
    return next;
  });
  if (moved) return { ok: false, reason: 'the step moved on while its triggers were computed — check its newest draft' };
  return triggers.length ? { ok: false, reason: 'this draft needs the user — open the conversation with these triggers', triggers } : { ok: true };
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
  let refs: () => Refs;
  const revising = step.authorDraft?.version;
  if (spec) {
    if (sub.output !== undefined) throw new Error('this is a project step: send ops, files, removeFiles and summary, not output');
    const target = projectTarget(step);
    if (typeof target === 'string') throw new Error(target);
    const base = await host.projectBase(jobId, stepId, target.slug);
    const fresh = host.step(jobId, stepId);
    if (fresh?.type !== 'action' || fresh.authorDraft?.version !== revising) throw new Error('another draft landed while this one was applied — resubmit against it');
    const previous = draftToRevise(fresh);
    const r = buildProjectDraft(spec, fresh, base, sub, previous);
    output = JSON.stringify(r.output);
    files = r.output.files;
    receipt = { warnings: r.output.warnings, ids: r.ids, files: files.map((f) => f.path) };
    // The base is keyed inside the project folder; the draft's files carry the full path
    const prefix = folderPrefix(target.slug);
    const baseFiles = [...base.base].map(([path, content]) => ({ path: prefix + path, content }));
    const mapPath = `${prefix}map.json`;
    const mapCarried = !!previous?.files.some((f) => f.path === mapPath);
    refs = () => projectRefs({ files: r.output.files, ops: Array.isArray(sub.ops) ? sub.ops : [], ids: r.ids, mapPath, mapCarried }, baseFiles);
  } else {
    const parsed = parseAuthorDraft(step.action, sub.output);
    if (typeof parsed === 'string') throw new Error(parsed);
    output = sub.output as string;
    files = parsed.files;
    refs = () => authorRefs(parsed.files);
  }
  const submitter = step.sessionId;
  const diagram = await draftDiagramRefusal(files);
  if (diagram) throw new Error(diagram);
  // Before the mutation, so a refused draft leaves the previous version current
  const revised = step.authorDraft && submitter ? { version: step.authorDraft.version, session: submitter } : undefined;
  const taken = host.decisions?.take({ action: step.action, key: authorKey(jobId, stepId), args: sub, refs, ...(revised ? { revised } : {}) });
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
  if (!taken) host.decisions?.settleStale(authorKey(jobId, stepId));
  // Version 1 had no draft before it: a Retry clears authorDraft but leaves the author sequence open
  const decisionWarnings = taken ? host.decisions!.save(taken, version, { retried: version === 1, ...(submitter ? { session: submitter } : {}) }).warnings : [];
  return { version, ...receipt, ...(decisionWarnings.length ? { decisionWarnings } : {}) };
}

export function approveAuthorDraft(
  host: ConversationalHost, jobId: string, stepId: string, version: number,
  opts: { who?: 'user' | 'session'; atTurnEnd?: boolean; selfApproved?: boolean } = {},
): ApproveResult {
  const step = host.step(jobId, stepId);
  if (!step) return { ok: false, status: 404, reason: 'unknown step' };
  if (!isConversational(host, step)) return { ok: false, status: 409, reason: 'not a conversational step' };
  if (isTerminalStep(step)) return { ok: false, status: 409, reason: 'the step has already settled' };
  const refusal = approveVersionRefusal(step.authorDraft, version);
  if (refusal) return { ok: false, status: 409, reason: refusal };
  if (!opts.atTurnEnd && host.isSessionWorking(step.sessionId)) return { ok: false, status: 409, reason: 'wait for Claude to finish this turn' };
  let output = step.authorDraft!.output;
  if (host.projectSpec(step.action)) {
    const approved = approvedProjectOutput(step, output);
    if ('refusal' in approved) return { ok: false, status: 409, reason: approved.refusal };
    output = approved.output;
  }
  const key = authorKey(jobId, stepId);
  // A user Approve passed the route's decision guard; the session's own approval records what it accepted
  if (opts.selfApproved) {
    const settled = host.decisions?.settleBySession(key);
    if (settled && !settled.ok) return { ok: false, status: 409, reason: settled.reason };
  }
  host.resolve(jobId, stepId, output, opts.who ?? 'user');
  if (!opts.selfApproved) host.decisions?.settle(key);
  if (host.projectSpec(step.action)?.selfApprove) host.specSettled(jobId, stepId, !!opts.selfApproved);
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
