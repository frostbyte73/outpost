import { createStore } from './create-store.js';
import { workApi } from '../net/work.js';

const initial = {
  jobs: [],
  byId: new Map(),
  focused: null,
  loading: false,
  syncing: false,
  syncingJobId: null,
  error: null,
  filter: 'all',
  lastFetchedAt: 0,
  lastLinearSyncAt: null,
  // The governor's app-wide queue (LaunchQueueSummary) — rides GET /api/work/jobs.
  launchQueue: null,
  // `${jobId}:${stepId}` of meta.session steps whose session is being provisioned.
  openingWaits: new Set(),
};

const store = createStore(initial);

function indexJobs(list) {
  const byId = new Map();
  for (const j of list) byId.set(j.id, j);
  return byId;
}

function mergeOne(state, updated) {
  const existing = state.byId.get(updated.id);
  // Strict `>` on purpose: the Stop-hook liveness re-broadcast resends the same
  // job with an unchanged updatedAt to flip `live` — `>=` would drop it.
  if (existing && existing.updatedAt > updated.updatedAt) return state;
  const byId = new Map(state.byId);
  byId.set(updated.id, updated);
  const jobs = existing
    ? state.jobs.map((j) => (j.id === updated.id ? updated : j))
    : [updated, ...state.jobs];
  return { ...state, byId, jobs };
}

function removeOne(state, jobId) {
  if (!state.byId.has(jobId)) return state;
  const byId = new Map(state.byId);
  byId.delete(jobId);
  return {
    ...state,
    byId,
    jobs: state.jobs.filter((j) => j.id !== jobId),
    focused: state.focused === jobId ? null : state.focused,
  };
}

async function call(action) {
  try {
    const res = await action();
    if (res?.job) store.set((s) => mergeOne(s, res.job));
    return res;
  } catch (e) {
    store.set((s) => ({ ...s, error: e.message }));
    throw e;
  }
}

export const work = {
  get: store.get,
  set: store.set,
  subscribe: store.subscribe,

  async loadAll() {
    store.set((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await workApi.listJobs();
      const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
      const lastLinearSyncAt = typeof data?.lastLinearSyncAt === 'number' ? data.lastLinearSyncAt : null;
      const launchQueue = data?.launchQueue ?? null;
      store.set((s) => ({ ...s, jobs, byId: indexJobs(jobs), loading: false, lastFetchedAt: Date.now(), lastLinearSyncAt, launchQueue }));
    } catch (e) {
      store.set((s) => ({ ...s, loading: false, error: e.message }));
    }
  },

  async syncLinear() {
    store.set((s) => ({ ...s, syncing: true, error: null }));
    try {
      const data = await workApi.syncNow();
      const lastLinearSyncAt = typeof data?.lastLinearSyncAt === 'number' ? data.lastLinearSyncAt : Date.now();
      store.set((s) => ({ ...s, syncing: false, lastLinearSyncAt }));
      await this.loadAll();
    } catch (e) {
      store.set((s) => ({ ...s, syncing: false, error: e.message }));
    }
  },

  async loadOne(id) {
    try {
      const data = await workApi.getJob(id);
      if (data?.job) store.set((s) => mergeOne(s, data.job));
    } catch (e) {
      store.set((s) => ({ ...s, error: e.message }));
    }
  },

  setFocused(id) {
    store.set((s) => (s.focused === id ? s : { ...s, focused: id }));
  },

  applyWsEvent(payload) {
    if (!payload || typeof payload.jobId !== 'string') return;
    if (payload.job === null) {
      store.set((s) => removeOne(s, payload.jobId));
      return;
    }
    if (payload.job && typeof payload.job.updatedAt === 'number') {
      store.set((s) => mergeOne(s, payload.job));
    }
  },

  setFilter(filter) {
    store.set((s) => (s.filter === filter ? s : { ...s, filter }));
  },

  async createJob(input)         { return call(() => workApi.createJob(input)); },
  async setJobRuntime(id, runtime) { return call(() => workApi.setJobRuntime(id, runtime)); },
  async approve(id, body)        { return call(() => workApi.approve(id, body)); },
  async reject(id, body)         { return call(() => workApi.reject(id, body)); },
  async abandon(id)              { return call(() => workApi.abandon(id)); },
  async markDone(id)             { return call(() => workApi.markDone(id)); },
  async dismiss(id)              { return call(() => workApi.dismiss(id)); },
  async deleteJob(id)            { await workApi.deleteJob(id); store.set((s) => removeOne(s, id)); },
  async launchOrchestrator(id, context) { const r = await call(() => workApi.launchOrchestrator(id, context)); await this.loadOne(id); return r; },
  async replan(id, feedback)     { return call(() => workApi.replan(id, feedback)); },
  async applyReconciliation(id, stepPreapprovals) { return call(() => workApi.applyReconciliation(id, stepPreapprovals)); },
  async setStepPreapprovals(id, stepId, preapprovals) { return call(() => workApi.setStepPreapprovals(id, stepId, preapprovals)); },
  async discardReconciliation(id, feedback) { return call(() => workApi.discardReconciliation(id, feedback)); },
  async addStep(id, step)        { return call(() => workApi.addStep(id, step)); },
  async editStep(id, stepId, patch) { return call(() => workApi.editStep(id, stepId, patch)); },
  async cancelStep(id, stepId)   { return call(() => workApi.cancelStep(id, stepId)); },
  async reorderSteps(id, ids)    { return call(() => workApi.reorderSteps(id, ids)); },
  async resolveStep(id, stepId, payload) { return call(() => workApi.resolveStep(id, stepId, payload)); },
  // Not through call(): a refusal is the pane's to show, not the store's error banner.
  async approveAuthorDraft(id, stepId, version) {
    const res = await workApi.approveAuthorDraft(id, stepId, version);
    if (res?.job) store.set((s) => mergeOne(s, res.job));
    return res;
  },
  async retryStep(id, stepId, note) { return call(() => workApi.retryStep(id, stepId, note)); },
  async rerunLatest(id)          { return call(() => workApi.rerunLatest(id)); },
  async resumeStalled(id)        { return call(() => workApi.resumeStalled(id)); },
  async runAllQueued()           { return call(() => workApi.runAllQueued()); },
  // One entry point for the queue line's buttons (utils/usage-bar.js queueActionFor). The WS
  // work_launch_changed refetch repaints the line; the immediate reload just saves the wait.
  async queueAction(action) {
    const fn = {
      'run-all': workApi.runAllQueued, pause: workApi.pauseQueue, resume: workApi.resumeQueue,
      'ignore-budget': () => workApi.ignoreQueueBudget(true), 'restore-budget': () => workApi.ignoreQueueBudget(false),
    }[action];
    if (!fn) return;
    await call(() => fn());
    await this.loadAll();
  },
  async resetJob(id)             { return call(() => workApi.resetJob(id)); },
  // Launch a queued step now: force-fires its parked launch. No job/step payload comes
  // back (just `{launched}`) — the badge update rides the WS work_launch_changed refetch,
  // not a hand-mutate here.
  async launchStep(id, stepId)   { return workApi.launchStep(id, stepId); },
  async startStepNow(id, stepId) { return workApi.startStepNow(id, stepId); },
  async messageStep(id, stepId, body) { return call(() => workApi.messageStep(id, stepId, body)); },
  async resolveStepGate(id, stepId, approved, feedback, choice) { return call(() => workApi.resolveStepGate(id, stepId, approved, feedback, choice)); },
  async markStepResolved(id, stepId) { return call(() => workApi.markStepResolved(id, stepId)); },
  // Draft decisions answer `{ok:true}`, no job payload — same shape as launchStep. The job
  // mutation rides the WS broadcast the accept/revise/deny route triggers server-side, not a
  // hand-mutate here. Errors propagate to the caller uncaught (unlike `call()`'s callers) —
  // the write-draft card needs the rejection itself (a 409 race, a 400) to show inline, not
  // just a generic store-level `error` flag.
  async acceptDraft(id, stepId, draftId, calls) { return workApi.acceptDraft(id, stepId, draftId, calls); },
  async reviseDraft(id, stepId, draftId, feedback) { return workApi.reviseDraft(id, stepId, draftId, feedback); },
  async denyDraft(id, stepId, draftId, reason) { return workApi.denyDraft(id, stepId, draftId, reason); },
  // Provisioning the wait's workspace can take seconds, so the step shows a connecting frame
  // until the response lands. `beforeMount` runs before the job carrying manualSession is
  // merged, since that merge is what mounts the session.
  async openWaitSession(id, stepId, cwd, beforeMount) {
    const key = `${id}:${stepId}`;
    const withOpening = (s, on) => {
      const openingWaits = new Set(s.openingWaits);
      if (on) openingWaits.add(key); else openingWaits.delete(key);
      return { ...s, openingWaits };
    };
    store.set((s) => withOpening(s, true));
    let res;
    try {
      res = await workApi.openWaitSession(id, stepId, cwd);
      beforeMount?.(res);
    } finally {
      store.set((s) => withOpening(res?.job ? mergeOne(s, res.job) : s, false));
    }
    return res;
  },
  isOpeningWait(id, stepId) { return store.get().openingWaits.has(`${id}:${stepId}`); },
  async setPriority(id, highPriority) { return call(() => workApi.setJobPriority(id, highPriority)); },
  async syncJob(id) {
    store.set((s) => ({ ...s, syncingJobId: id, error: null }));
    try {
      const res = await workApi.syncJob(id);
      if (res?.job) store.set((s) => mergeOne(s, res.job));
    } catch (e) {
      store.set((s) => ({ ...s, error: e.message }));
    } finally {
      store.set((s) => (s.syncingJobId === id ? { ...s, syncingJobId: null } : s));
    }
  },
};
