import { apiFetch } from './backend.js';

const BASE = '/api/work';

async function request(path, init = {}, backend) {
  const res = await apiFetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  }, backend);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // `reason` is the daemon's own plain-text refusal, for a caller that shows it as-is.
    throw Object.assign(new Error(`work api ${res.status}: ${text.slice(0, 200)}`), { status: res.status, reason: text.slice(0, 200) });
  }
  if (res.status === 204) return null;
  return res.json();
}

const jobPath = (id) => `/jobs/${encodeURIComponent(id)}`;
const stepPath = (id, stepId) => `${jobPath(id)}/steps/${encodeURIComponent(stepId)}`;
const draftPath = (id, stepId, draftId) => `${stepPath(id, stepId)}/drafts/${encodeURIComponent(draftId)}`;
// A plan's decisions belong to the job, not a step
const decisionPath = (id, stepId, itemId) => `${stepId ? stepPath(id, stepId) : jobPath(id)}/decisions/${encodeURIComponent(itemId)}`;
const sequencePath = (id, stepId, seqId) => `${stepId ? stepPath(id, stepId) : jobPath(id)}/decision-sequences/${encodeURIComponent(seqId)}`;

// Without a backend, every call targets whichever backend is active when it's made.
export function createWorkApi(backend) {
  const req = (path, init) => request(path, init, backend);
  return {
    listJobs()                       { return req('/jobs'); },
    getJob(id)                       { return req(jobPath(id)); },
    // Whole timeline from the spill log; job.events itself is capped at the last 50.
    getJobEvents(id, limit = 1000)   { return req(`${jobPath(id)}/events?limit=${encodeURIComponent(limit)}`); },
    // Per-file diffs for the step's commented files — what lets a review comment render inside
    // its hunk instead of at the end of one. Fetched on demand; the daemon does not persist these.
    getPrPatches(id, stepId)         { return req(`${stepPath(id, stepId)}/pr-patches`); },
    getDecisionItem(id, stepId, itemId)    { return req(decisionPath(id, stepId, itemId)); },
    decideItem(id, stepId, itemId, body)   { return req(decisionPath(id, stepId, itemId), { method: 'POST', body: JSON.stringify(body) }); },
    getDecisionThread(id, stepId, itemId)  { return req(`${decisionPath(id, stepId, itemId)}/thread`); },
    // Decline the whole draft, or undo that decline: `{ verdict: 'decline' | 'undo', version, reason? }`
    decideSequence(id, stepId, seqId, body) { return req(sequencePath(id, stepId, seqId), { method: 'POST', body: JSON.stringify(body) }); },
    createJob(body)                  { return req('/jobs', { method: 'POST', body: JSON.stringify(body) }); },
    setJobRuntime(id, runtime)       { return req(`${jobPath(id)}/runtime`, { method: 'PUT', body: JSON.stringify({ runtime }) }); },
    promoteFromSession(sessionId)    { return req(`/jobs/from-session/${encodeURIComponent(sessionId)}`, { method: 'POST', body: '{}' }); },
    approve(id, body)                { return req(`${jobPath(id)}/approve`, { method: 'POST', body: JSON.stringify(body) }); },
    reject(id, body)                 { return req(`${jobPath(id)}/reject`, { method: 'POST', body: JSON.stringify(body) }); },
    abandon(id)                      { return req(`${jobPath(id)}/abandon`, { method: 'POST', body: '{}' }); },
    markDone(id)                     { return req(`${jobPath(id)}/mark-done`, { method: 'POST', body: '{}' }); },
    steer(id, on)                    { return req(`${jobPath(id)}/steer`, { method: on ? 'POST' : 'DELETE' }); },
    dismiss(id)                      { return req(`${jobPath(id)}/dismiss`, { method: 'POST', body: '{}' }); },
    deleteJob(id)                    { return req(jobPath(id), { method: 'DELETE' }); },
    launchOrchestrator(id, context)  { return req(`${jobPath(id)}/launch-orchestrator`, { method: 'POST', body: JSON.stringify(context ? { context } : {}) }); },
    replan(id, feedback)             { return req(`${jobPath(id)}/replan`, { method: 'POST', body: JSON.stringify({ feedback }) }); },
    applyReconciliation(id, stepPreapprovals) { return req(`${jobPath(id)}/reconciliation/apply`, { method: 'POST', body: JSON.stringify(stepPreapprovals ? { stepPreapprovals } : {}) }); },
    setStepPreapprovals(id, stepId, preapprovals) { return req(`${stepPath(id, stepId)}/preapprovals`, { method: 'PUT', body: JSON.stringify({ preapprovals }) }); },
    discardReconciliation(id, feedback) { return req(`${jobPath(id)}/reconciliation/discard`, { method: 'POST', body: JSON.stringify(feedback ? { feedback } : {}) }); },
    addStep(id, step)                { return req(`${jobPath(id)}/steps`, { method: 'POST', body: JSON.stringify(step) }); },
    editStep(id, stepId, patch)      { return req(stepPath(id, stepId), { method: 'PATCH', body: JSON.stringify(patch) }); },
    cancelStep(id, stepId)           { return req(`${stepPath(id, stepId)}/cancel`, { method: 'POST', body: '{}' }); },
    reorderSteps(id, ids)            { return req(`${jobPath(id)}/steps/reorder`, { method: 'POST', body: JSON.stringify({ ids }) }); },
    resolveStep(id, stepId, payload) { return req(`${stepPath(id, stepId)}/resolve`, { method: 'POST', body: JSON.stringify(payload ?? {}) }); },
    approveAuthorDraft(id, stepId, version) { return req(`${stepPath(id, stepId)}/approve-draft`, { method: 'POST', body: JSON.stringify({ version }) }); },
    retryStep(id, stepId, note)      { return req(`${stepPath(id, stepId)}/retry`, { method: 'POST', body: JSON.stringify(note ? { note } : {}) }); },
    resumeStep(id, stepId)           { return req(`${stepPath(id, stepId)}/resume`, { method: 'POST', body: '{}' }); },
    tickNow(id)                      { return req(`${jobPath(id)}/tick`, { method: 'POST', body: '{}' }); },
    rerunLatest(id)                  { return req(`${jobPath(id)}/rerun-latest`, { method: 'POST', body: '{}' }); },
    resumeStalled(id)                { return req(`${jobPath(id)}/resume-stalled`, { method: 'POST', body: '{}' }); },
    runAllQueued()                   { return req('/launch-queue/run-all', { method: 'POST', body: '{}' }); },
    pauseQueue()                     { return req('/launch-queue/pause', { method: 'POST', body: '{}' }); },
    resumeQueue()                    { return req('/launch-queue/resume', { method: 'POST', body: '{}' }); },
    ignoreQueueBudget(ignore)        { return req('/launch-queue/ignore-budget', { method: 'POST', body: JSON.stringify({ ignore }) }); },
    resetJob(id)                     { return req(`${jobPath(id)}/reset`, { method: 'POST', body: '{}' }); },
    syncNow()                        { return req('/sync', { method: 'POST', body: '{}' }); },
    syncJob(id)                      { return req(`${jobPath(id)}/sync`, { method: 'POST', body: '{}' }); },
    openWaitSession(id, stepId, cwd)  { return req(`${stepPath(id, stepId)}/wait-session`, { method: 'POST', body: JSON.stringify(cwd ? { cwd } : {}) }); },
    launchStep(id, stepId)           { return req(`${stepPath(id, stepId)}/launch`, { method: 'POST', body: '{}' }); },
    startStepNow(id, stepId)         { return req(`${stepPath(id, stepId)}/start-now`, { method: 'POST', body: '{}' }); },
    messageStep(id, stepId, body)    { return req(`${stepPath(id, stepId)}/message`, { method: 'POST', body: JSON.stringify({ body }) }); },
    resolveStepGate(id, stepId, approved, feedback, choice) {
      const body = { approved, ...(feedback !== undefined ? { feedback } : {}), ...(choice !== undefined ? { choice } : {}) };
      return req(`${stepPath(id, stepId)}/gate`, { method: 'POST', body: JSON.stringify(body) });
    },
    markStepResolved(id, stepId)     { return req(`${stepPath(id, stepId)}/mark-resolved`, { method: 'POST', body: '{}' }); },
    setJobPriority(id, highPriority) { return req(`${jobPath(id)}/priority`, { method: 'POST', body: JSON.stringify({ highPriority }) }); },
    // Write-draft decisions (Task 9's routes). `calls` is the user's (possibly edited) payload —
    // it IS what gets pinned and executed on accept, not just a confirmation flag.
    acceptDraft(id, stepId, draftId, calls) {
      return req(`${draftPath(id, stepId, draftId)}/accept`, { method: 'POST', body: JSON.stringify({ calls }) });
    },
    reviseDraft(id, stepId, draftId, feedback) {
      return req(`${draftPath(id, stepId, draftId)}/revise`, { method: 'POST', body: JSON.stringify({ feedback }) });
    },
    denyDraft(id, stepId, draftId, reason) {
      return req(`${draftPath(id, stepId, draftId)}/deny`, { method: 'POST', body: JSON.stringify({ reason }) });
    },
  };
}

export const workApi = createWorkApi();
