import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from '../server.js';
import type { JobQueue } from '../work/work-queue.js';
import type { WorkEngine } from '../work/engine.js';
import type { JobRecord, OrchestratedStep, Step } from '../work/work-types.js';
import type { PrWatcher } from '../integrations/pr-watcher.js';
import type { PrFilePatches } from '../integrations/pr-file-patches.js';
import type { Scheduler } from '../schedules/scheduler.js';
import type { SessionStore } from '../session/session-store.js';
import type { InteractiveStore } from '../session/interactive-store.js';
import type { WorktreeManager } from '../git/worktree-manager.js';
import type { ProjectRegistry } from '../storage/project-registry.js';
import { isKnownCwd } from '../git/known-cwd.js';
import { WaitSessionError } from '../work/engine.js';
import { engagedRouter, guardedApproval, readJsonBody, readJsonObject, sendThemedDiagram } from './util.js';
import { serializeJob } from '../work/job-liveness.js';
import { parseDraftCalls } from '../work/write-draft.js';
import type { DraftDecisionResult } from '../work/write-draft-runner.js';
import { parsePlanReview, parsePreapprovals } from '../work/preapprovals.js';
import type { Preapprovals } from '../work/work-types.js';
import { isRuntimeId, RUNTIME_ID_HINT, type RuntimeId } from '../runtime/types.js';
import type { RuntimeRegistry } from '../runtime/registry.js';
import type { DecisionGuard } from '../decisions/drafts.js';

export interface JobsRoutesDeps {
  jobQueue: JobQueue;
  engine: WorkEngine;
  prWatcher: PrWatcher;
  prFilePatches: PrFilePatches;
  scheduler: Scheduler;
  sessionStore: SessionStore;
  worktreeManager: WorktreeManager;
  projectRegistry: ProjectRegistry;
  jobsDir: string;
  interactive: InteractiveStore;
  runtimes?: RuntimeRegistry;
  decisionGuard?: DecisionGuard;
  decisionsFor?: (jobId: string) => unknown;
  onPlanEdited?: (jobId: string, before: Step[]) => void;
}

const DEFAULT_EVENT_LIMIT = 500;
const MAX_EVENT_LIMIT = 5000;

// Every orchestrated-step route 404s the same way for a missing job/step or a step that
// isn't type 'orchestrated' — message/gate/mark-resolved only make sense for a controller-
// owned step.
//
// A terminated job is refused here too. terminateJobResources closes the job's sessions and
// archives its worktrees but leaves each step's own state untouched, so an abandoned job's step
// still reads non-terminal — and delivering to it resumes the controller, which respawns the
// session that was just closed. `failed` is NOT terminal: it's a halt the user is expected to
// talk the step out of. (A deleted job leaves the queue entirely, so the lookup above misses.)
function orchestratedStep(jobQueue: JobQueue, jobId: string, stepId: string): OrchestratedStep | undefined {
  const job = jobQueue.get(jobId);
  if (!job || job.state === 'abandoned' || job.state === 'done') return undefined;
  const step = job.steps.find((s) => s.id === stepId);
  return step?.type === 'orchestrated' ? step : undefined;
}

// Same terminated-job guard as orchestratedStep, but not restricted to type 'orchestrated' —
// an ActionStep raises its own draft too (raisedBy: {kind:'step'}), so the accept/revise/deny
// routes need to find either step kind, not just a controller-owned one.
function liveStep(jobQueue: JobQueue, jobId: string, stepId: string): Step | undefined {
  const job = jobQueue.get(jobId);
  if (!job || job.state === 'abandoned' || job.state === 'done') return undefined;
  return job.steps.find((s) => s.id === stepId);
}

// Maps a WorkEngine draft-decision outcome onto an HTTP response: 200 + body on success,
// otherwise the reason as plain text under `result.status` — 404 when the draftId matches
// nothing (stale card, typo, wrong job: refresh and look again), 409 when it matches a draft
// that's already been decided or a step that's already terminal (someone/something else got
// there first: retrying this exact decision won't help). Defaults to 409 for the handful of
// reasons that don't set `status` explicitly (all of them are state conflicts, not missing
// resources). Shared by the three accept/revise/deny routes so they answer refusals identically.
function respondDraftDecision(res: ServerResponse, result: DraftDecisionResult): void {
  if (!result.ok) { res.statusCode = result.status ?? 409; res.end(result.reason); return; }
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: true }));
}

// One handler for all three verbs — draftId is already resolved by the route's regex, so
// there is no "find the pending draft" step left (a step can hold several at once, one per
// live dispatch, so guessing which one the PWA means is not safe).
async function handleDraftDecision(
  engine: WorkEngine, req: IncomingMessage, res: ServerResponse,
  jobId: string, stepId: string, draftId: string, verb: 'accept' | 'revise' | 'deny', decisionGuard: DecisionGuard | undefined,
): Promise<void> {
  const payload = await readJsonObject<{ calls?: unknown; feedback?: unknown; reason?: unknown }>(req, res);
  if (!payload) return;

  if (verb === 'accept') {
    // The user's (possibly edited) calls are a second untrusted boundary, same as the
    // session's own submit_write_draft payload — reuse the one validator rather than trusting
    // shape here and letting acceptDraft's own field-pick rebuild silently produce an
    // unconsumable pin (neither `bash` nor `tool`, or both).
    // `allowSkip`: this boundary — and only this one — carries the user's per-call verdict.
    const calls = parseDraftCalls(payload.calls, { allowSkip: true });
    if (!calls) {
      res.statusCode = 400;
      res.end('calls must be a non-empty array, each element with exactly one of '
        + '`bash` (string) or `tool: {name: string, args: object}`');
      return;
    }
    let result: DraftDecisionResult | undefined;
    const q = { kind: 'write_draft' as const, jobId, stepId, draftId };
    if (!await guardedApproval(res, decisionGuard, q, async () => (result = await engine.acceptDraft(jobId, stepId, draftId, calls)).ok)) return;
    respondDraftDecision(res, result!);
  } else if (verb === 'revise') {
    if (typeof payload.feedback !== 'string' || !payload.feedback.trim()) {
      res.statusCode = 400; res.end('feedback required'); return;
    }
    respondDraftDecision(res, engine.reviseDraft(jobId, stepId, draftId, payload.feedback));
  } else {
    if (typeof payload.reason !== 'string' || !payload.reason.trim()) {
      res.statusCode = 400; res.end('reason required'); return;
    }
    respondDraftDecision(res, engine.denyDraft(jobId, stepId, draftId, payload.reason));
  }
}

async function handleStepResume(engine: WorkEngine, jobQueue: JobQueue, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/resume$/);
  if (!m) { res.statusCode = 404; res.end('not found'); return; }
  if (!await readJsonObject(req, res, { allowEmpty: true })) return;
  try { engine.onStepResume(m[1]!, m[2]!); }
  catch (e) { res.statusCode = 400; res.end((e as Error).message); return; }
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
}

export function registerJobsRoutes(server: Server, deps: JobsRoutesDeps): void {
  const { jobQueue, engine, prWatcher, prFilePatches, scheduler, sessionStore, worktreeManager, projectRegistry, interactive, runtimes, decisionGuard, decisionsFor } = deps;

  const serialize = (j: JobRecord) =>
    serializeJob(j, (id) => engine.isSessionWorking(id), (job) => engine.launchStatusFor(job),
      (id) => interactive.isInteractive(id), (id) => engine.hasProjectSteps(id), decisionsFor);

  const engagedRoute = engagedRouter(server, engine);

  // Each plan-editor edit rebases the open plan's decisions onto it, once the edit has landed
  const planEdit = <T>(jobId: string, run: () => T): T => {
    const before = jobQueue.get(jobId)?.steps;
    const done = run();
    if (done && before) {
      try { deps.onPlanEdited?.(jobId, before); }
      catch (e) { console.warn(`[work] plan-edit rebase failed for ${jobId}: ${(e as Error).message}`); }
    }
    return done;
  };

  server.route('GET', '/api/work/jobs', (_req, res) => {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    const jobs = jobQueue.list().map(serialize);
    // The queue rides the jobs list because the PWA already refetches it on every governor
    // change (work_launch_changed), so the meter's paused line stays current for free.
    res.end(JSON.stringify({ jobs, lastLinearSyncAt: jobQueue.lastLinearSyncAt ?? null, launchQueue: engine.launchQueueSummary() }));
  });

  // The usage meter's Pause / Resume. Paused, the daemon starts nothing on its own — only an
  // explicit click (Launch, replan, Run all, a step's Launch now) still fires. Turns already
  // running finish. Resuming drains whatever the pause held.
  server.route('POST', '/api/work/launch-queue/pause', (_req, res) => {
    engine.setLaunchQueuePaused(true);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(engine.launchQueueSummary()));
  });
  server.route('POST', '/api/work/launch-queue/resume', (_req, res) => {
    engine.setLaunchQueuePaused(false);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(engine.launchQueueSummary()));
  });

  // The usage popover's "Ignore for 1h" on the window holding the queue, and its undo. Body
  // `{ignore: false}` restores the gate; anything else opens it for an hour.
  server.route('POST', '/api/work/launch-queue/ignore-budget', async (req, res) => {
    const body = await readJsonBody<{ ignore?: unknown }>(req);
    engine.ignoreLaunchBudget(body?.ignore === false ? 0 : 60 * 60_000);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(engine.launchQueueSummary()));
  });

  // The usage meter's "Run all": every parked launch, past the budget gate and the slot cap —
  // the queue-wide version of a step's own "Launch now".
  server.route('POST', '/api/work/launch-queue/run-all', (_req, res) => {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ launched: engine.launchAllQueued() }));
  });

  server.route('GET', '/api/work/jobs/:id', (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const j = jobQueue.get(m[1]!);
    if (!j) { res.statusCode = 404; res.end('not found'); return; }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: serialize(j) }));
  });

  // Whole timeline from the spill log — the JobRecord itself only keeps the last 50.
  server.route('GET', '/api/work/jobs/:id/events', (req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    const m = path.match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/events$/);
    if (!m || !jobQueue.get(m[1]!)) { res.statusCode = 404; res.end('not found'); return; }
    const url = new URL(req.url ?? '', 'http://internal');
    const raw = Number(url.searchParams.get('limit') ?? DEFAULT_EVENT_LIMIT);
    const limit = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), MAX_EVENT_LIMIT) : DEFAULT_EVENT_LIMIT;
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ events: jobQueue.readEvents(m[1]!, limit) }));
  });

  // The plan's d2 diagram.
  server.route('GET', '/api/work/jobs/:id/diagram.svg', async (req, res) => {
    const url = new URL(req.url ?? '', 'http://internal');
    const m = url.pathname.match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/diagram\.svg$/);
    const src = m ? jobQueue.get(m[1]!)?.plan?.findings?.diagram : undefined;
    if (!src) { res.statusCode = 404; res.end('not found'); return; }
    await sendThemedDiagram(res, src, url);
  });

  // Per-file diffs for the PR's commented files, so the PWA can render a review comment inside
  // its hunk rather than at the end of one (see integrations/pr-file-patches.ts). Read-only and
  // best-effort: an unavailable patch answers 200 with `{}` and the card falls back to the
  // comment's own `diff_hunk`. Deliberately NOT gated on job state the way the orchestrated-step
  // mutation routes are — reading the comment trail of a merged or abandoned job is still useful.
  server.route('GET', '/api/work/jobs/:id/steps/:stepId/pr-patches', async (req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    const m = path.match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/pr-patches$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const step = jobQueue.get(m[1]!)?.steps.find((s) => s.id === m[2]!);
    if (step?.type !== 'orchestrated') { res.statusCode = 404; res.end('not found'); return; }

    const prUrl = step.pr?.prUrl;
    const cwd = step.workspace.kind === 'none' ? undefined : step.workspace.repoCwd;
    // The paths are taken from the step's own comments, never from the query string: this
    // shells out to `gh` in a repo checkout, so the caller does not get to name the target.
    const paths = [...new Set((step.pr?.comments ?? []).map((c) => c.file).filter((f): f is string => !!f))];

    const patches = prUrl && cwd
      ? await prFilePatches.forPaths(cwd, prUrl, step.pr?.headRefOid, paths)
      : {};
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ patches, headRefOid: step.pr?.headRefOid ?? null }));
  });

  server.route('POST', '/api/work/jobs', async (req, res) => {
    const payload = await readJsonObject<{
      title?: string; description?: string; externalUrl?: string; preapprovals?: unknown; planReview?: unknown; runtime?: unknown;
    }>(req, res);
    if (!payload) return;
    if (typeof payload.title !== 'string' || !payload.title.trim()) { res.statusCode = 400; res.end('title required'); return; }
    const invalidRuntime = payload.runtime === undefined ? undefined : runtimeError(payload.runtime, runtimes);
    if (invalidRuntime) { res.statusCode = 400; res.end(invalidRuntime); return; }
    const pre = parsePreapprovals(payload.preapprovals);
    if (!pre.ok) { res.statusCode = 400; res.end(pre.error); return; }
    const review = parsePlanReview(payload.planReview);
    if (!review.ok) { res.statusCode = 400; res.end(review.error); return; }
    const j = engine.createJob({
      source: 'manual',
      title: payload.title.trim(),
      description: payload.description ?? '',
      externalRef: payload.externalUrl ? { url: payload.externalUrl } : undefined,
      ...(pre.value ? { preapprovals: pre.value } : {}),
      ...(review.value ? { planReview: review.value } : {}),
      ...(isRuntimeId(payload.runtime) ? { runtime: payload.runtime } : {}),
    });
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: j }));
  });

  server.route('PUT', '/api/work/jobs/:id/runtime', async (req, res) => {
    const id = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/runtime$/)?.[1];
    if (!id) { res.statusCode = 404; res.end('job not found'); return; }
    const payload = await readJsonObject<{ runtime?: unknown }>(req, res);
    if (!payload) return;
    const invalidRuntime = runtimeError(payload.runtime, runtimes);
    if (invalidRuntime) { res.statusCode = 400; res.end(invalidRuntime); return; }
    const job = engine.setJobRuntime(id, payload.runtime as RuntimeId);
    if (!job) { res.statusCode = 404; res.end('job not found'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job }));
  });

  // "Promote to tracked": spin a manual job out of an interactive session, pre-filled
  // from its title/cwd/worktree and linked back via originSessionId. No session-history
  // migration beyond that link — the new job starts in the normal orchestrator flow.
  server.route('POST', '/api/work/jobs/from-session/:sessionId', (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/from-session\/([\w-]+)$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const sessionId = m[1]!;
    const found = sessionStore.findSession(sessionId);
    if (!found) { res.statusCode = 404; res.end('session not found'); return; }
    const wt = worktreeManager.get(sessionId);
    const descriptionLines = [
      `Promoted from session ${sessionId}.`,
      `cwd: ${found.cwd}`,
      ...(wt && !wt.archivedAt ? [`worktree: ${wt.worktreePath} (branch ${wt.branch} from ${wt.baseBranch})`] : []),
    ];
    const job = engine.createJob({
      source: 'manual',
      title: found.session.title || `Session ${sessionId.slice(0, 8)}`,
      description: descriptionLines.join('\n'),
    });
    jobQueue.mutate(job.id, (j) => ({ ...j, originSessionId: sessionId }));
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(job.id) ?? null }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/approve', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/approve$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const id = m[1]!;
    const payload = await readJsonObject<{ gate?: string; stepId?: string; note?: string; stepPreapprovals?: unknown }>(req, res);
    if (!payload) return;
    try {
      switch (payload.gate) {
        case 'plan': {
          const perStep = parseStepPreapprovals(payload.stepPreapprovals);
          if (typeof perStep === 'string') { res.statusCode = 400; res.end(perStep); return; }
          // An applied decision sequence may have approved it already, and onPlanApproved has no state check of its own
          if (jobQueue.get(id)?.state !== 'plan_pending_review') { res.statusCode = 409; res.end('the plan is not waiting for approval'); return; }
          if (!await guardedApproval(res, decisionGuard, { kind: 'plan', jobId: id }, () => { engine.onPlanApproved(id, perStep); return true; })) return;
          break;
        }
        case 'session':
          if (!payload.stepId) { res.statusCode = 400; res.end('stepId required'); return; }
          engine.resumeSession(id, payload.stepId, payload.note);
          break;
        default: res.statusCode = 400; res.end('gate must be plan|session'); return;
      }
    } catch (e) {
      res.statusCode = 500; res.end(`error: ${(e as Error).message}`); return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(id) ?? null }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/reject', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/reject$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const id = m[1]!;
    const payload = await readJsonObject<{ gate?: string; stepId?: string; feedback?: string }>(req, res);
    if (!payload) return;
    switch (payload.gate) {
      case 'plan':
        if (typeof payload.feedback !== 'string' || !payload.feedback.trim()) { res.statusCode = 400; res.end('feedback required'); return; }
        engine.onPlanRejected(id, payload.feedback);
        break;
      default: res.statusCode = 400; res.end('gate must be plan'); return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(id) ?? null }));
  });

  server.route('POST', '/api/work/jobs/:id/abandon', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/abandon$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    try { await engine.abandonJob(m[1]!); }
    catch (e) { res.statusCode = 500; res.end(`abandon error: ${(e as Error).message}`); return; }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  server.route('POST', '/api/work/jobs/:id/mark-done', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/mark-done$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    try { await engine.markJobDone(m[1]!); }
    catch (e) { res.statusCode = 500; res.end(`mark-done error: ${(e as Error).message}`); return; }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  const steerRoute = (on: boolean) => (req: IncomingMessage, res: ServerResponse) => {
    const id = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steer$/)?.[1];
    if (!id || !jobQueue.get(id)) { res.statusCode = 404; res.end('not found'); return; }
    if (!engine.hasProjectSteps(id)) { res.statusCode = 409; res.end('job has no project steps'); return; }
    engine.setSteer(id, on);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(id) ?? null }));
  };
  server.route('POST', '/api/work/jobs/:id/steer', steerRoute(true));
  server.route('DELETE', '/api/work/jobs/:id/steer', steerRoute(false));

  server.route('POST', '/api/work/jobs/:id/dismiss', (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/dismiss$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const result = engine.dismissJob(m[1]!);
    if (result === 'not-found') { res.statusCode = 404; res.end('not found'); return; }
    if (result === 'not-finished') { res.statusCode = 409; res.end('job is not finished'); return; }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  server.route('DELETE', '/api/work/jobs/:id', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const j = jobQueue.get(m[1]!);
    if (!j) { res.statusCode = 404; res.end('not found'); return; }
    if (j.source !== 'manual') { res.statusCode = 409; res.end('only manual jobs can be deleted'); return; }
    try { await engine.deleteJob(m[1]!); }
    catch (e) { res.statusCode = 500; res.end(`delete error: ${(e as Error).message}`); return; }
    res.statusCode = 204;
    res.end();
  });

  // Launch a queued step now: force-fires whatever's parked for that step under the
  // token-launch queue, bypassing both the headroom and slot gates. (The orchestrator
  // has no equivalent here — its "Launch orchestrator" button force-launches directly.)
  engagedRoute('POST', '/api/work/jobs/:id/steps/:stepId/launch', (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/launch$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const [, id, stepId] = m;
    const job = jobQueue.get(id!);
    if (!job || !job.steps.some((s) => s.id === stepId)) { res.statusCode = 404; res.end('not found'); return; }
    const launched = engine.launchNow(id!, stepId!);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ launched }));
  });

  // Start a step its plan's `delaySec` is still holding.
  engagedRoute('POST', '/api/work/jobs/:id/steps/:stepId/start-now', (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/start-now$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    try {
      engine.startStepNow(m[1]!, m[2]!);
    } catch (e) {
      res.statusCode = e instanceof WaitSessionError ? e.status : 500;
      res.end((e as Error).message);
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });

  server.route('POST', '/api/work/jobs/:id/priority', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/priority$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const id = m[1]!;
    if (!jobQueue.get(id)) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonBody<{ highPriority?: unknown }>(req);
    if (typeof payload?.highPriority !== 'boolean') { res.statusCode = 400; res.end('highPriority (boolean) required'); return; }
    engine.setHighPriority(id, payload.highPriority);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: serialize(jobQueue.get(id)!) }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/launch-orchestrator', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/launch-orchestrator$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonBody<{ context?: string }>(req);
    try { await engine.launchOrchestrator(m[1]!, payload?.context); }
    catch (e) { res.statusCode = 500; res.end(`launch error: ${(e as Error).message}`); return; }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/replan', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/replan$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<{ feedback?: string }>(req, res);
    if (!payload) return;
    engine.reopenOrchestrator(m[1]!, payload.feedback ?? '');
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/reconciliation/apply', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/reconciliation\/apply$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<{ stepPreapprovals?: unknown }>(req, res);
    if (!payload) return;
    const perStep = parseStepPreapprovals(payload.stepPreapprovals);
    if (typeof perStep === 'string') { res.statusCode = 400; res.end(perStep); return; }
    // Already applied otherwise, and onReconciliationApproved would drop these pre-approvals without a word
    if (!jobQueue.get(m[1]!)?.pendingReconciliation) { res.statusCode = 409; res.end('no amendment is waiting for approval'); return; }
    const apply = () => { engine.onReconciliationApproved(m[1]!, perStep); return true; };
    if (!await guardedApproval(res, decisionGuard, { kind: 'plan', jobId: m[1]! }, apply)) return;
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  // `feedback` is optional: with it, the discarded amendment goes back to the orchestrator as a
  // rejected iteration; without it, the amendment is simply dropped.
  engagedRoute('POST', '/api/work/jobs/:id/reconciliation/discard', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/reconciliation\/discard$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonBody<{ feedback?: unknown }>(req);
    const feedback = typeof payload?.feedback === 'string' ? payload.feedback : undefined;
    engine.onReconciliationDiscarded(m[1]!, feedback);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/steps', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<Record<string, unknown>>(req, res);
    if (!payload) return;
    const { afterStepId, ...stepFields } = payload;
    let step;
    try {
      step = planEdit(m[1]!, () => engine.addStepManually(
        m[1]!,
        stepFields as never,
        typeof afterStepId === 'string' ? { afterStepId } : undefined,
      ));
    } catch (e) {
      res.statusCode = 400;
      res.end((e as Error).message);
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ step }));
  });

  engagedRoute('PATCH', '/api/work/jobs/:id/steps/:stepId', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<Record<string, unknown>>(req, res);
    if (!payload) return;
    const EDITABLE_FIELDS = ['title', 'description', 'goal', 'inputs', 'action', 'workspace'];
    const patch: Record<string, unknown> = {};
    for (const field of EDITABLE_FIELDS) if (field in payload) patch[field] = payload[field];
    let ok: boolean;
    try { ok = planEdit(m[1]!, () => engine.editStepManually(m[1]!, m[2]!, patch as never)); }
    catch (e) { res.statusCode = 400; res.end((e as Error).message); return; }
    if (!ok) {
      res.statusCode = 409;
      res.end('step cannot be edited (already running, resolved, merged, or cancelled)');
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/steps/:stepId/wait-session', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/wait-session$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<{ cwd?: unknown }>(req, res);
    if (!payload) return;
    let cwd: string | undefined;
    if (payload.cwd !== undefined) {
      if (typeof payload.cwd !== 'string' || !isKnownCwd(payload.cwd, projectRegistry, worktreeManager)) {
        res.statusCode = 400; res.end('cwd must be a registered project or tracked worktree'); return;
      }
      cwd = payload.cwd;
    }
    try {
      const opened = await engine.openWaitSession(m[1]!, m[2]!, cwd);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ...opened, job: jobQueue.get(m[1]!) ?? null }));
    } catch (e) {
      res.statusCode = e instanceof WaitSessionError ? e.status : 500;
      res.end((e as Error).message);
    }
  });

  server.route('PUT', '/api/work/jobs/:id/steps/:stepId/preapprovals', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/preapprovals$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<{ preapprovals?: unknown }>(req, res);
    if (!payload) return;
    const pre = parsePreapprovals(payload.preapprovals);
    if (!pre.ok) { res.statusCode = 400; res.end(pre.error); return; }
    if (!engine.setStepPreapprovals(m[1]!, m[2]!, pre.value)) {
      res.statusCode = 409; res.end('only a live orchestrated step has pre-approvals'); return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/steps/:stepId/cancel', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/cancel$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const ok = planEdit(m[1]!, () => engine.cancelStepManually(m[1]!, m[2]!));
    if (!ok) {
      res.statusCode = 409;
      res.end('step cannot be cancelled (already running, resolved, or merged)');
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/steps/reorder', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/reorder$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<{ ids?: unknown }>(req, res, { allowEmpty: true });
    if (!payload) return;
    if (!Array.isArray(payload.ids) || !payload.ids.every((x) => typeof x === 'string')) {
      res.statusCode = 400; res.end('body.ids must be string[]'); return;
    }
    const ok = planEdit(m[1]!, () => engine.reorderSteps(m[1]!, payload.ids as string[]));
    if (!ok) {
      res.statusCode = 409;
      res.end('reorder rejected (ids mismatch or moves a started step)');
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  server.route('POST', '/api/work/jobs/:id/steps/:stepId/resolve', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/resolve$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<{ output?: string }>(req, res, { allowEmpty: true });
    if (!payload) return;
    // A user resolving an orchestrated step is a force-close, not the controller reporting that
    // the work landed — route it to markStepResolved, which keeps the worktree (it may still
    // hold uncommitted work on an unpushed branch). Archiving is reserved for the controller's
    // own resolve move. The type is read directly rather than through orchestratedStep() so a
    // terminated job answers 404 here instead of falling through to the action-step path.
    const step = jobQueue.get(m[1]!)?.steps.find((s) => s.id === m[2]!);
    if (step?.type === 'orchestrated') {
      if (!orchestratedStep(jobQueue, m[1]!, m[2]!)) { res.statusCode = 404; res.end('not found'); return; }
      engine.markStepResolved(m[1]!, m[2]!);
    } else {
      engine.onStepResolved(m[1]!, m[2]!, payload);
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  // `note` is optional — the user's account of why the last attempt was wrong, carried to the
  // respawned session (which is a cold spawn and knows nothing else about the attempt it
  // replaces). A bare `{}` is still a plain retry.
  engagedRoute('POST', '/api/work/jobs/:id/steps/:stepId/retry', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/retry$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<{ note?: unknown }>(req, res, { allowEmpty: true });
    if (!payload) return;
    if (payload.note !== undefined && typeof payload.note !== 'string') { res.statusCode = 400; res.end('note must be a string'); return; }
    try { engine.onStepRetry(m[1]!, m[2]!, payload.note as string | undefined); }
    catch (e) { res.statusCode = 400; res.end((e as Error).message); return; }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  engagedRoute('POST', '/api/work/jobs/:id/steps/:stepId/resume', (req, res) => handleStepResume(engine, jobQueue, req, res));

  engagedRoute('POST', '/api/work/jobs/:id/steps/:stepId/message', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/message$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const [, jobId, stepId] = m;
    if (!orchestratedStep(jobQueue, jobId!, stepId!)) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<{ body?: unknown }>(req, res);
    if (!payload) return;
    if (typeof payload.body !== 'string' || !payload.body.trim()) { res.statusCode = 400; res.end('body (non-empty string) required'); return; }
    engine.pushStepInbox(jobId!, stepId!, { kind: 'user-message', body: payload.body });
    res.statusCode = 204; res.end();
  });

  engagedRoute('POST', '/api/work/jobs/:id/steps/:stepId/gate', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/gate$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const [, jobId, stepId] = m;
    const step = orchestratedStep(jobQueue, jobId!, stepId!);
    if (!step) { res.statusCode = 404; res.end('not found'); return; }
    const payload = await readJsonObject<{ approved?: unknown; feedback?: unknown; choice?: unknown }>(req, res);
    if (!payload) return;
    if (typeof payload.approved !== 'boolean') { res.statusCode = 400; res.end('approved (boolean) required'); return; }
    if (payload.feedback !== undefined && typeof payload.feedback !== 'string') { res.statusCode = 400; res.end('feedback must be a string'); return; }
    if (payload.choice !== undefined
        && (payload.approved !== true || typeof payload.choice !== 'string' || !step.gate?.choices?.includes(payload.choice))) {
      res.statusCode = 400; res.end("choice must be one of the gate's choices, with approved: true"); return;
    }
    if (payload.approved && payload.choice === undefined && step.gate?.choices?.length) {
      res.statusCode = 400; res.end('this gate takes a choice, or a decline with feedback'); return;
    }
    const { approved, feedback, choice } = payload;
    const resolve = () => engine.resolveStepGate(jobId!, stepId!, approved, feedback, choice);
    if (approved && choice === undefined) {
      if (!await guardedApproval(res, decisionGuard, { kind: 'gate', jobId: jobId!, stepId: stepId! }, resolve)) return;
    } else resolve();
    res.statusCode = 204; res.end();
  });

  server.route('POST', '/api/work/jobs/:id/steps/:stepId/mark-resolved', (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/mark-resolved$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const [, jobId, stepId] = m;
    if (!orchestratedStep(jobQueue, jobId!, stepId!)) { res.statusCode = 404; res.end('not found'); return; }
    engine.markStepResolved(jobId!, stepId!);
    res.statusCode = 204; res.end();
  });

  // A step can hold several drafts at once (two live dispatches under one controller can each
  // be parked) — draftId is what disambiguates which one this decision is about, not "the"
  // pending draft on the step.
  engagedRoute('POST', '/api/work/jobs/:id/steps/:stepId/drafts/:draftId/:verb', async (req, res) => {
    const m = (req.url ?? '').match(
      /^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/drafts\/([\w-]+)\/(accept|revise|deny)$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const [, jobId, stepId, draftId, verb] = m;
    if (!liveStep(jobQueue, jobId!, stepId!)) { res.statusCode = 404; res.end('not found'); return; }
    await handleDraftDecision(engine, req, res, jobId!, stepId!, draftId!, verb as 'accept' | 'revise' | 'deny', decisionGuard);
  });

  server.route('POST', '/api/work/jobs/:id/tick', (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/tick$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    void engine.tick(m[1]!);
    res.statusCode = 202; res.end();
  });

  engagedRoute('POST', '/api/work/jobs/:id/rerun-latest', (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/rerun-latest$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    let stepId: string | undefined;
    try { stepId = engine.rerunLatest(m[1]!); }
    catch (e) { res.statusCode = 400; res.end((e as Error).message); return; }
    res.statusCode = stepId ? 200 : 409;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ stepId: stepId ?? null, job: jobQueue.get(m[1]!) ?? null }));
  });

  // Continues every session an API error stopped on this job (see WorkEngine.resumeStalls).
  // 409 when there was nothing stalled to resume — a double-tap, or a stall a sign-in already
  // resumed on its own.
  engagedRoute('POST', '/api/work/jobs/:id/resume-stalled', (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/resume-stalled$/);
    if (!m || !jobQueue.get(m[1]!)) { res.statusCode = 404; res.end('not found'); return; }
    const resumed = engine.resumeStalls(m[1]!);
    res.statusCode = resumed ? 200 : 409;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ resumed }));
  });

  server.route('POST', '/api/work/jobs/:id/reset', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/reset$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const ok = await engine.resetJob(m[1]!);
    res.statusCode = ok ? 200 : 404;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ job: jobQueue.get(m[1]!) ?? null }));
  });

  server.route('POST', '/api/work/sync', async (_req, res) => {
    try {
      await scheduler.runNow('linear');
      await prWatcher.syncNow();
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ lastLinearSyncAt: jobQueue.lastLinearSyncAt ?? null }));
    } catch (e) {
      res.statusCode = 502; res.end(`sync error: ${(e as Error).message}`);
    }
  });

  server.route('POST', '/api/work/jobs/:id/sync', async (req, res) => {
    const m = (req.url ?? '').match(/^\/api\/work\/jobs\/([\w-][\w.-]*)\/sync$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const id = m[1]!;
    if (!jobQueue.get(id)) { res.statusCode = 404; res.end('job not found'); return; }
    try {
      await prWatcher.syncJob(id);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ job: jobQueue.get(id) ?? null }));
    } catch (e) {
      res.statusCode = 502; res.end(`sync error: ${(e as Error).message}`);
    }
  });
}

function runtimeError(runtime: unknown, runtimes: RuntimeRegistry | undefined): string | undefined {
  if (!isRuntimeId(runtime)) return `runtime must be one of ${RUNTIME_ID_HINT}`;
  if (!runtimes?.get(runtime)?.available) return `runtime ${runtime} isn't installed on this machine`;
}

// Keyed by step id, or `#<index>` for a step an amendment adds. An error string on any bad entry.
function parseStepPreapprovals(raw: unknown): Record<string, Preapprovals> | undefined | string {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'stepPreapprovals must be an object';
  const out: Record<string, Preapprovals> = {};
  for (const [key, value] of Object.entries(raw)) {
    const parsed = parsePreapprovals(value);
    if (!parsed.ok) return `${key}: ${parsed.error}`;
    out[key] = parsed.value ?? {};
  }
  return out;
}
