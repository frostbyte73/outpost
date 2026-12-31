import { createStore } from './create-store.js';
import { backends } from './backends.js';
import { perBackend } from './workspace.js';
import { createWorkApi } from '../net/work.js';

function initialState() {
  return {
    jobs: [],
    byId: new Map(),
    focused: null,
    loading: false,
    syncing: false,
    syncingJobId: null,
    error: null,
    filter: 'all',
    lastFetchedAt: 0,
    listRequestedAt: 0,
    lastLinearSyncAt: null,
    // The governor's app-wide queue (LaunchQueueSummary) — rides GET /api/work/jobs.
    launchQueue: null,
    // `${jobId}:${stepId}` of meta.session steps whose session is being provisioned.
    openingWaits: new Set(),
  };
}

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

function createWorkStore(backend) {
  const store = createStore(initialState());
  const api = createWorkApi(backend);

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

  return {
    get: store.get,
    set: store.set,
    subscribe: store.subscribe,

    async loadAll() {
      store.set((s) => ({ ...s, loading: true, error: null }));
      const requestedAt = performance.now();
      try {
        const data = await api.listJobs();
        const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
        const lastLinearSyncAt = typeof data?.lastLinearSyncAt === 'number' ? data.lastLinearSyncAt : null;
        const launchQueue = data?.launchQueue ?? null;
        // An overlapping older request that resolves last would roll the list back
        store.set((s) => (requestedAt < s.listRequestedAt
          ? { ...s, loading: false }
          : { ...s, jobs, byId: indexJobs(jobs), listRequestedAt: requestedAt, loading: false, lastFetchedAt: Date.now(), lastLinearSyncAt, launchQueue }));
      } catch (e) {
        store.set((s) => ({ ...s, loading: false, error: e.message }));
      }
    },

    async syncLinear() {
      store.set((s) => ({ ...s, syncing: true, error: null }));
      try {
        const data = await api.syncNow();
        const lastLinearSyncAt = typeof data?.lastLinearSyncAt === 'number' ? data.lastLinearSyncAt : Date.now();
        store.set((s) => ({ ...s, syncing: false, lastLinearSyncAt }));
        await this.loadAll();
      } catch (e) {
        store.set((s) => ({ ...s, syncing: false, error: e.message }));
      }
    },

    async loadOne(id) {
      try {
        const data = await api.getJob(id);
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

    async createJob(input)         { return call(() => api.createJob(input)); },
    async setJobRuntime(id, runtime) { return call(() => api.setJobRuntime(id, runtime)); },
    async approve(id, body)        { return call(() => api.approve(id, body)); },
    async reject(id, body)         { return call(() => api.reject(id, body)); },
    async abandon(id)              { return call(() => api.abandon(id)); },
    async markDone(id)             { return call(() => api.markDone(id)); },
    async dismiss(id)              { return call(() => api.dismiss(id)); },
    async deleteJob(id)            { await api.deleteJob(id); store.set((s) => removeOne(s, id)); },
    async launchOrchestrator(id, context) { const r = await call(() => api.launchOrchestrator(id, context)); await this.loadOne(id); return r; },
    async replan(id, feedback)     { return call(() => api.replan(id, feedback)); },
    async applyReconciliation(id, stepPreapprovals) { return call(() => api.applyReconciliation(id, stepPreapprovals)); },
    async setStepPreapprovals(id, stepId, preapprovals) { return call(() => api.setStepPreapprovals(id, stepId, preapprovals)); },
    async discardReconciliation(id, feedback) { return call(() => api.discardReconciliation(id, feedback)); },
    async addStep(id, step)        { return call(() => api.addStep(id, step)); },
    async editStep(id, stepId, patch) { return call(() => api.editStep(id, stepId, patch)); },
    async cancelStep(id, stepId)   { return call(() => api.cancelStep(id, stepId)); },
    async reorderSteps(id, ids)    { return call(() => api.reorderSteps(id, ids)); },
    async resolveStep(id, stepId, payload) { return call(() => api.resolveStep(id, stepId, payload)); },
    // Not through call(): a refusal is the pane's to show, not the store's error banner.
    async approveAuthorDraft(id, stepId, version) {
      const res = await api.approveAuthorDraft(id, stepId, version);
      if (res?.job) store.set((s) => mergeOne(s, res.job));
      return res;
    },
    async retryStep(id, stepId, note) { return call(() => api.retryStep(id, stepId, note)); },
    async resumeStep(id, stepId)   { return call(() => api.resumeStep(id, stepId)); },
    async rerunLatest(id)          { return call(() => api.rerunLatest(id)); },
    async resumeStalled(id)        { return call(() => api.resumeStalled(id)); },
    async runAllQueued()           { return call(() => api.runAllQueued()); },
    // One entry point for the queue line's buttons (utils/usage-bar.js queueActionFor). The WS
    // work_launch_changed refetch repaints the line; the immediate reload just saves the wait.
    async queueAction(action) {
      const fn = {
        'run-all': api.runAllQueued, pause: api.pauseQueue, resume: api.resumeQueue,
        'ignore-budget': () => api.ignoreQueueBudget(true), 'restore-budget': () => api.ignoreQueueBudget(false),
      }[action];
      if (!fn) return;
      await call(() => fn());
      await this.loadAll();
    },
    async resetJob(id)             { return call(() => api.resetJob(id)); },
    // Launch a queued step now: force-fires its parked launch. No job/step payload comes
    // back (just `{launched}`) — the badge update rides the WS work_launch_changed refetch,
    // not a hand-mutate here.
    async launchStep(id, stepId)   { return api.launchStep(id, stepId); },
    async startStepNow(id, stepId) { return api.startStepNow(id, stepId); },
    async messageStep(id, stepId, body) { return call(() => api.messageStep(id, stepId, body)); },
    async resolveStepGate(id, stepId, approved, feedback, choice) { return call(() => api.resolveStepGate(id, stepId, approved, feedback, choice)); },
    async markStepResolved(id, stepId) { return call(() => api.markStepResolved(id, stepId)); },
    // Draft decisions answer `{ok:true}`, no job payload — same shape as launchStep. The job
    // mutation rides the WS broadcast the accept/revise/deny route triggers server-side, not a
    // hand-mutate here. Errors propagate to the caller uncaught (unlike `call()`'s callers) —
    // the write-draft card needs the rejection itself (a 409 race, a 400) to show inline, not
    // just a generic store-level `error` flag.
    async acceptDraft(id, stepId, draftId, calls) { return api.acceptDraft(id, stepId, draftId, calls); },
    async reviseDraft(id, stepId, draftId, feedback) { return api.reviseDraft(id, stepId, draftId, feedback); },
    async denyDraft(id, stepId, draftId, reason) { return api.denyDraft(id, stepId, draftId, reason); },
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
        res = await api.openWaitSession(id, stepId, cwd);
        beforeMount?.(res);
      } finally {
        store.set((s) => withOpening(res?.job ? mergeOne(s, res.job) : s, false));
      }
      return res;
    },
    isOpeningWait(id, stepId) { return store.get().openingWaits.has(`${id}:${stepId}`); },
    async setPriority(id, highPriority) { return call(() => api.setJobPriority(id, highPriority)); },
    async syncJob(id) {
      store.set((s) => ({ ...s, syncingJobId: id, error: null }));
      try {
        const res = await api.syncJob(id);
        if (res?.job) store.set((s) => mergeOne(s, res.job));
      } catch (e) {
        store.set((s) => ({ ...s, error: e.message }));
      } finally {
        store.set((s) => (s.syncingJobId === id ? { ...s, syncingJobId: null } : s));
      }
    },
  };
}

export const work = perBackend(createWorkStore);

export function jobBackendId(jobId) {
  return backends.get().list.find((b) => work.forBackend(b.id)?.get().byId.has(jobId))?.id ?? null;
}
