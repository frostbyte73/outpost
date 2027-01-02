import { dropStaleAmendment, planTargetOf } from '../decisions/drafts.js';
import { planRefs, type DecisionIntake } from '../decisions/intake.js';
import type { McpDispatch } from '../mcp-server.js';
import type { PushSender } from '../push-sender.js';
import type { Trigger, What } from '../schedules/types.js';
import type { SessionManager, WorkCaller } from '../session/session-manager.js';
import type { JournalStore } from '../storage/journal-store.js';
import type { WorkEngine } from './engine.js';
import { checkPlanDiagram } from './plan-diagram.js';
import { sessionGrantRefusal } from './preapprovals.js';
import { parseReplanRequest, parseSessionReport, resolveWorkSession } from './work-launch.js';
import type { JobQueue } from './work-queue.js';
import type { JobEvent, JobRecord, Step } from './work-types.js';
import { draftNotificationTag, parseDraftCalls, type DraftRaisedBy } from './write-draft.js';

// The plan editor's own edits are plan_reconciled too, but leave the plan under review, so the resubmit revises the same sequence
const manualEdit = (e: JobEvent) => e.kind === 'plan_reconciled' && e.who === 'user' && / manually$/.test(e.body ?? '');
const endsPlanReview = (e: JobEvent) => !manualEdit(e)
  && (e.kind === 'plan_approved' || e.kind === 'plan_reconciled' || (e.kind === 'state_changed' && e.body === 'job reset'));

export interface OutpostMcpDeps {
  engine: WorkEngine;
  manager: SessionManager;
  jobQueue: JobQueue;
  journalStore: JournalStore;
  pushSender: PushSender;
  decisions: DecisionIntake;
  noteRoundOutput: (tool: string, args: Record<string, unknown>) => void;
  renderMockup: (step: Step | undefined, screen: string, opts: { state?: string; width: string; theme: string }) => Promise<unknown>;
  renderTile: (args: Record<string, unknown>) => Promise<unknown>;
  onActionProposal: (body: string) => Promise<void>;
  onScheduleProposal: (p: { sessionId: string; name: string; summary: string; trigger: Trigger; what: What }) => void;
}

// The outpost MCP tools, answered for whoever the caller proves to be: a launch credential over HTTP or a host-asserted session
export function createOutpostDispatch(d: OutpostMcpDeps) {
  const { engine, manager, jobQueue, journalStore, pushSender, decisions, noteRoundOutput } = d;

  function checkWorkLaunch(
    caller: WorkCaller, jobId: string, stepId?: string, dispatchId?: string,
    opts?: { allowManualSession?: boolean },
  ): string {
    const sessionId = resolveWorkSession(jobQueue.get(jobId), { stepId, dispatchId, ...opts });
    if (!sessionId || !manager.acceptsWorkSubmission(sessionId, caller)) {
      throw new Error('This runtime launch no longer owns the work session');
    }
    return sessionId;
  }

  function outpostDispatch(caller: WorkCaller): McpDispatch {
    return {
      submit_plan: async (a) => {
        checkWorkLaunch(caller, a.jobId as string);
        // No stepId: an orchestrator's plan is refused against the JOB's orchestrator session.
        const refusal = engine.interactiveRefusal(a.jobId as string);
        if (refusal) throw new Error(refusal);
        await checkPlanDiagram(a.findings as { diagram?: unknown } | undefined);
        const jobId = a.jobId as string;
        // Each ended review starts a new plan sequence; a resubmit under review revises the open one.
        // Counted from job_events: the record's own events keep only the newest few.
        const priorEnds = jobQueue.readEvents(jobId, -1).filter(endsPlanReview);
        const ended = priorEnds.length;
        // n never drops below the newest plan sequence's, and passes it once a review has ended since that save
        const last = decisions.lastPlan(jobId);
        const n = !last ? ended : Math.max(ended, (priorEnds.at(-1)?.at ?? 0) > last.at ? last.n + 1 : last.n);
        const key = { jobId, draftKind: 'plan' as const, draftRef: `plan:${n}` };
        const taken = decisions.take({
          action: 'meta.orchestrate', key, args: a,
          refs: () => planRefs(Array.isArray(a.steps) ? a.steps : []),
        });
        checkWorkLaunch(caller, jobId);
        noteRoundOutput('submit_plan', a);
        engine.onPlanReady(
          jobId,
          (a.mode as 'initial' | 'replan') ?? 'initial',
          a.steps as never,
          a.drops as string[] | undefined,
          a.feedback as string | undefined,
          a.findings as never,
        );
        // onPlanReady approves a pre-approved plan before it returns, so a review that ended in it ended without the user
        const events = jobQueue.readEvents(jobId, -1);
        const ends = events.filter(endsPlanReview);
        const auto = ends.length > ended ? ends.at(-1)?.body ?? 'plan review pre-approved' : undefined;
        // An approved amendment is gone from the job, so what was posted is read from its event
        const posted = events.filter((e) => e.kind === 'plan_posted').at(-1);
        const planTarget = auto !== undefined && posted
          ? { kind: posted.body === 'amendment proposed' ? 'reconciliation' as const : 'initial' as const, at: posted.at }
          : planTargetOf(jobQueue.get(jobId));
        if (auto !== undefined && planTarget?.kind === 'initial') dropStaleAmendment(jobQueue, jobId);
        if (!taken) decisions.settleStale(key);
        const warnings = taken
          ? decisions.save(taken, undefined, { planTarget, ...(auto !== undefined ? { auto } : {}) }).warnings
          : [];
        return { ok: true, ...(warnings.length ? { warnings } : {}) };
      },
      submit_journal: async (a) => {
        journalStore.append({
          action: a.action as string,
          jobId: a.jobId as string,
          stepId: a.stepId as string | undefined,
          outcome: a.outcome as string,
          lesson: a.lesson as string,
        });
        return { ok: true };
      },
      submit_step_output: async (a) => {
        checkWorkLaunch(caller, a.jobId as string, a.stepId as string);
        const refusal = engine.interactiveRefusal(a.jobId as string, a.stepId as string);
        if (refusal) throw new Error(refusal);
        const conversational = engine.conversationalOutputRefusal(a.jobId as string, a.stepId as string);
        if (conversational) throw new Error(conversational);
        noteRoundOutput('submit_step_output', a);
        const projectOutput = await engine.projectStepOutput(a.jobId as string, a.stepId as string, a.output);
        engine.onStepResolved(a.jobId as string, a.stepId as string, { output: projectOutput ?? a.output as string | undefined });
        return { ok: true };
      },
      submit_step_draft: async (a) => {
        checkWorkLaunch(caller, a.jobId as string, a.stepId as string);
        const refusal = engine.interactiveRefusal(a.jobId as string, a.stepId as string);
        if (refusal) throw new Error(refusal);
        noteRoundOutput('submit_step_draft', a);
        const receipt = await engine.onAuthorDraft(a.jobId as string, a.stepId as string, {
          output: a.output, ops: a.ops, files: a.files, removeFiles: a.removeFiles, summary: a.summary,
          decisions: a.decisions, changed: a.changed, reworded: a.reworded, stage: a.stage,
        });
        return { ok: true, ...receipt };
      },
      submit_draft_approval: async (a) => {
        checkWorkLaunch(caller, a.jobId as string, a.stepId as string);
        const refusal = engine.interactiveRefusal(a.jobId as string, a.stepId as string);
        if (refusal) throw new Error(refusal);
        if (!Number.isInteger(a.version)) throw new Error('version (integer) required');
        // A refusal is an answer, not an error: the session opens its conversation with the triggers.
        return engine.requestSelfApproval(a.jobId as string, a.stepId as string, a.version as number);
      },
      answer_decision: async (a) => {
        const stepId = typeof a.stepId === 'string' ? a.stepId : undefined;
        checkWorkLaunch(caller, a.jobId as string, stepId);
        decisions.answer({ jobId: a.jobId as string, stepId, itemId: a.itemId as string, text: a.text });
        return { ok: true };
      },
      query_project_map: async (a) => {
        checkWorkLaunch(caller, a.jobId as string, a.stepId as string);
        return engine.queryProjectMap(a.jobId as string, a.stepId as string, a);
      },
      submit_continue: async (a) => {
        checkWorkLaunch(caller, a.jobId as string);
        noteRoundOutput('submit_continue', a);
        engine.onOrchestratorContinue(a.jobId as string, a.reason as string | undefined);
        return { ok: true };
      },
      submit_step_failed: async (a) => {
        checkWorkLaunch(caller, a.jobId as string, a.stepId as string);
        noteRoundOutput('submit_step_failed', a);
        engine.onStepFailed(a.jobId as string, a.stepId as string, a.reason as string);
        return { ok: true };
      },
      submit_session_report: async (a) => {
        checkWorkLaunch(caller, a.jobId as string, a.stepId as string, undefined, { allowManualSession: true });
        const report = parseSessionReport(a);
        if (typeof report === 'string') throw new Error(`submit_session_report refused: ${report}`);
        noteRoundOutput('submit_session_report', a);
        if (!engine.onSessionReport(a.jobId as string, a.stepId as string, report)) {
          throw new Error('submit_session_report refused: the step is not waiting for a report');
        }
        return { ok: true };
      },
      submit_replan_request: async (a) => {
        const jobId = a.jobId as string;
        const stepId = a.stepId as string;
        checkWorkLaunch(caller, jobId, stepId, undefined, { allowManualSession: true });
        const req = parseReplanRequest(jobQueue.get(jobId), a);
        if (typeof req === 'string') throw new Error(`submit_replan_request refused: ${req}`);
        noteRoundOutput('submit_replan_request', a);
        engine.onReplanRequested(jobId, stepId, req);
        return { ok: true };
      },
      submit_step_progress: async (a) => {
        checkWorkLaunch(caller, a.jobId as string, a.stepId as string);
        const refusal = engine.interactiveRefusal(a.jobId as string, a.stepId as string);
        if (refusal) throw new Error(refusal);
        noteRoundOutput('submit_step_progress', a);
        const warnings = await engine.onStepProgress(a.jobId as string, a.stepId as string, {
          memo: a.memo as string | undefined,
          phase: a.phase as string | undefined,
          artifacts: a.artifacts as Record<string, string> | undefined,
          next: a.next as never,
        });
        return { ok: true, ...(warnings?.length ? { warnings } : {}) };
      },
      submit_write_draft: async (a) => {
        const jobId = a.jobId as string;
        const stepId = a.stepId as string;
        const dispatchId = a.dispatchId as string | undefined;
        const sessionId = checkWorkLaunch(caller, jobId, stepId, dispatchId);
        if (typeof a.summary !== 'string' || !a.summary.trim()) {
          throw new Error('submit_write_draft refused: summary must be a non-empty string');
        }
        if (a.evidence !== undefined && typeof a.evidence !== 'string') {
          throw new Error('submit_write_draft refused: evidence must be a string');
        }
        const calls = parseDraftCalls(a.calls);
        if (!calls) {
          throw new Error(
            'submit_write_draft refused: calls must be a non-empty array, each element with '
            + 'exactly one of `bash` (string) or `tool: {name: string, args: object}`');
        }
        // A dispatch child's draft is labelled with the CHILD's action, not the controller's —
        // actionForStep(jobId, stepId) alone would resolve `stepId` (the PARENT orchestrated
        // step) to `s.controller`, mislabeling every dispatched-child draft.
        const action = engine.actionForStep(jobId, stepId, dispatchId) ?? 'unknown';
        const submit = () => engine.onWriteDraftReady(jobId, stepId, {
          action,
          raisedBy: dispatchId
            ? { kind: 'dispatch', dispatchId }
            : { kind: 'step' },
          summary: a.summary as string,
          ...(a.evidence ? { evidence: a.evidence as string } : {}),
          calls,
        }, { decisions: a.decisions, changed: a.changed, reworded: a.reworded });
        const result = await manager.submitWork(sessionId, submit);
        // Fail the tool call, not just log it — the MCP protocol's own error channel (see
        // handleOne's catch in mcp-server.ts) is how the calling session learns its draft was
        // refused instead of hanging or writing blind on a phantom "ok".
        if (!result.ok) throw new Error(`submit_write_draft refused: ${result.reason}`);
        const warned = result.warnings?.length ? { warnings: result.warnings } : {};
        if (result.autoApproved) {
          return {
            ok: true, autoApproved: true, ...warned,
            note: 'Pre-approved by the user — stop this turn; you will be resumed in the commit phase to run it.',
          };
        }
        if (!dispatchId) noteRoundOutput('submit_write_draft', a);
        // Only notify once the draft is actually accepted and parked — never on a refusal
        // above. submitDraft (write-draft-runner.ts) silently coerces a step-less
        // `{kind:'step'}` raiser to `{kind:'controller'}` for an orchestrated step; mirror
        // that here so the notification's dedupe tag agrees with the draft actually stored,
        // not the pre-coercion guess passed above.
        const job = jobQueue.get(jobId);
        const step = job?.steps.find((s) => s.id === stepId);
        const raisedBy: DraftRaisedBy = dispatchId
          ? { kind: 'dispatch', dispatchId }
          : step?.type === 'orchestrated' ? { kind: 'controller' } : { kind: 'step' };
        void pushSender.send({
          title: job?.title ? `Draft ready: ${job.title}` : 'Draft ready for approval',
          body: `${action} — ${a.summary as string}`,
          tag: draftNotificationTag(jobId, stepId, raisedBy),
          data: { kind: 'draft', jobId, stepId },
        });
        return { ok: true, ...warned };
      },
      render_mockup: async (a) => {
        checkWorkLaunch(caller, a.jobId as string, a.stepId as string);
        const step = jobQueue.get(a.jobId as string)?.steps.find((s) => s.id === a.stepId);
        return d.renderMockup(step, String(a.screen ?? ''), {
          ...(typeof a.state === 'string' ? { state: a.state } : {}), width: String(a.width ?? '1440'), theme: String(a.theme ?? 'light'),
        });
      },
      render_tile: (a) => d.renderTile(a),
      submit_action_proposal: async (a) => {
        await d.onActionProposal(JSON.stringify(a));
        return { ok: true };
      },
      submit_schedule_proposal: async (a) => {
        d.onScheduleProposal({
          sessionId: String(a.scheduleEditSessionId),
          name: String(a.name),
          summary: a.summary ? String(a.summary) : '',
          trigger: a.trigger as Trigger,
          what: a.what as What,
        });
        return { ok: true };
      },
      create_job: async (a) => {
        const refusal = sessionGrantRefusal(a);
        if (refusal) throw new Error(`create_job refused: ${refusal}`);
        const r = engine.createExternalJob({
          source: String(a.source),
          title: String(a.title),
          body: a.body ? String(a.body) : undefined,
          dedupeKey: a.dedupeKey ? String(a.dedupeKey) : undefined,
          externalRef: a.externalRef as JobRecord['externalRef'] | undefined,
        });
        return r;
      },
    };
  }

  return { checkWorkLaunch, outpostDispatch };
}
