import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';
import { work } from './work.js';
import { createWorkApi } from '../net/work.js';

// Each job's live decision sequences, plus the verdicts given here that the daemon hasn't confirmed yet

const STALE_PENDING_MS = 30_000;

// An item missing from a snapshot hasn't confirmed anything, so its verdict waits out STALE_PENDING_MS
const settles = (p, item) =>
  !!item && (item.version !== p.version
    || (p.verdict === 'accept' && (item.state === 'accepted' || item.state === 'reworded'))
    || (p.verdict === 'reject' && item.state === 'rejected')
    || (p.verdict === 'undo' && item.state !== 'accepted'));

const presentKeys = (byJob) => new Set([...byJob.values()].flat().flatMap((q) => q.items.map((i) => `${i.id}@${i.version}`)));

function createDecisionsStore(backend) {
  const store = createStore({ byJob: new Map(), asOfByJob: new Map(), receivedAt: new Map(), pending: new Map(), details: new Map(), skewMs: 0 });
  const api = createWorkApi(backend);
  const jobs = work.forBackend(backend.id);

  // Older snapshots are dropped; only live WS frames set the skew
  function applySnapshot(jobId, { asOf, sequences }, live = false) {
    store.set((s) => {
      if (asOf < (s.asOfByJob.get(jobId) ?? 0)) return s;
      const now = Date.now();
      const byJob = new Map(s.byJob);
      const receivedAt = new Map(s.receivedAt);
      if (sequences.length) {
        byJob.set(jobId, sequences);
        receivedAt.set(jobId, performance.now());
      } else {
        byJob.delete(jobId);
        receivedAt.delete(jobId);
      }
      const items = new Map(sequences.flatMap((q) => q.items.map((i) => [i.id, i])));
      const pending = new Map([...s.pending].filter(([id, p]) =>
        now - p.at < STALE_PENDING_MS && (p.jobId !== jobId || !settles(p, items.get(id)))));
      const present = presentKeys(byJob);
      const details = new Map([...s.details].filter(([key]) => present.has(key)));
      return {
        ...s, byJob, asOfByJob: new Map(s.asOfByJob).set(jobId, asOf), receivedAt,
        pending, details, skewMs: live ? asOf - now : s.skewMs,
      };
    });
  }

  // Keeps asOfByJob, so an older snapshot still can't bring the job back
  function drop(s, ids) {
    const byJob = new Map(s.byJob);
    const receivedAt = new Map(s.receivedAt);
    for (const id of ids) { byJob.delete(id); receivedAt.delete(id); }
    const present = presentKeys(byJob);
    return {
      ...s, byJob, receivedAt,
      pending: new Map([...s.pending].filter(([, p]) => !ids.has(p.jobId))),
      details: new Map([...s.details].filter(([key]) => present.has(key))),
    };
  }

  // A tombstone: a job list fetched before the delete must not bring the job's decisions back
  function forget(jobId) {
    store.set((s) => ({ ...drop(s, new Set([jobId])), asOfByJob: new Map(s.asOfByJob).set(jobId, Infinity) }));
  }

  // A list requested after a job's last snapshot arrived and still missing it means the job is gone,
  // e.g. deleted while the WS was down; an older list proves nothing
  function pruneMissing(byId, requestedAt) {
    store.set((s) => {
      const held = new Set([...s.byJob.keys(), ...[...s.pending.values()].map((p) => p.jobId)]);
      const gone = new Set([...held].filter((id) => !byId.has(id) && (s.receivedAt.get(id) ?? 0) < requestedAt));
      return gone.size ? drop(s, gone) : s;
    });
  }

  // Only GET /api/work/jobs carries decisions; a job without the key leaves what the store holds
  let seen = new Map();
  let seenRequestedAt = 0;
  function ingest({ byId, listRequestedAt = 0 }) {
    for (const [id, job] of byId) {
      if (seen.get(id) !== job && job.decisions) applySnapshot(id, job.decisions);
    }
    seen = new Map(byId);
    if (listRequestedAt > seenRequestedAt) {
      seenRequestedAt = listRequestedAt;
      pruneMissing(byId, listRequestedAt);
    }
  }
  if (jobs) ingest(jobs.get());
  const unsub = jobs?.subscribe(ingest);

  function markPending(jobId, itemId, verdict, version, queued = false) {
    store.set((s) => ({ ...s, pending: new Map(s.pending).set(itemId, { jobId, verdict, version, queued, at: Date.now() }) }));
  }

  function clearPending(itemId) {
    store.set((s) => {
      if (!s.pending.has(itemId)) return s;
      const pending = new Map(s.pending);
      pending.delete(itemId);
      return { ...s, pending };
    });
  }

  // A detail that lands after its item left the snapshot would never be pruned
  function setDetail(item) {
    const key = `${item.id}@${item.version}`;
    store.set((s) => (presentKeys(s.byJob).has(key) ? { ...s, details: new Map(s.details).set(key, item) } : s));
  }

  return {
    get: store.get,
    subscribe: store.subscribe,
    applySnapshot,
    forget,
    markPending,
    clearPending,
    setDetail,
    async loadDetail(jobId, stepId, itemId) {
      const { item } = await api.getDecisionItem(jobId, stepId, itemId);
      setDetail(item);
      return item;
    },
    // The response carries raw store rows, so the pending verdict stays until decisions_changed confirms it
    // `busy` is the author's state at the click, which is what decides whether a Reject waits
    async decide(jobId, stepId, item, body, { busy = false } = {}) {
      if (body.verdict !== 'ask') markPending(jobId, item.id, body.verdict, item.version, busy && body.verdict === 'reject');
      try {
        return await api.decideItem(jobId, stepId, item.id, body);
      } catch (e) {
        clearPending(item.id);
        throw e;
      }
    },
    dispose: () => unsub?.(),
  };
}

export const decisions = perBackend(createDecisionsStore);
