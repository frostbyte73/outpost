import { createStore } from './create-store.js';
import { perBackend } from './workspace.js';
import { work } from './work.js';
import { createWorkApi } from '../net/work.js';

// Each job's live decision sequences, plus the verdicts given here that the daemon hasn't confirmed yet

const STALE_PENDING_MS = 30_000;
// A client clock that steps (sleep, NTP) leaves older samples wrong
const SKEW_WINDOW_MS = 5 * 60_000;

// A snapshot taken after the verdict committed has the server's word on the item, whatever it shows
const settles = (p, item, asOf) => (p.committedAt !== undefined && asOf > p.committedAt)
  || (!!item && (item.version !== p.version || (seesPrev(p, asOf) && (
    (p.verdict === 'accept' && (item.state === 'accepted' || item.state === 'reworded'))
    || (p.verdict === 'reject' && item.state === 'rejected')
    || (p.verdict === 'undo' && item.state !== 'accepted')))));

// An item's state confirms a verdict only once the snapshot postdates the verdict it replaced
const seesPrev = (p, asOf) => !p.prev || asOf > (p.prev.committedAt ?? Infinity);

const presentKeys = (byJob) => new Set([...byJob.values()].flat().flatMap((q) => q.items.map((i) => `${i.id}@${i.version}`)));

function createDecisionsStore(backend) {
  const store = createStore({ byJob: new Map(), asOfByJob: new Map(), receivedAt: new Map(), pending: new Map(), details: new Map(), skewMs: 0 });
  const api = createWorkApi(backend);
  const jobs = work.forBackend(backend.id);
  const skewSamples = [];
  const chains = new Map();

  // Skew is the max of recent live samples: transit delay only ever makes a sample read low
  function applySnapshot(jobId, { asOf, sequences }, live = false) {
    store.set((s) => {
      if (asOf <= (s.asOfByJob.get(jobId) ?? 0)) return s;
      const now = Date.now();
      if (live) {
        skewSamples.push({ skew: asOf - now, at: now });
        while (skewSamples.length > 8 || skewSamples[0].at < now - SKEW_WINDOW_MS) skewSamples.shift();
      }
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
        now - p.at < STALE_PENDING_MS && (p.jobId !== jobId || !settles(p, items.get(id), asOf))));
      const present = presentKeys(byJob);
      const details = new Map([...s.details].filter(([key]) => present.has(key)));
      return {
        ...s, byJob, asOfByJob: new Map(s.asOfByJob).set(jobId, asOf), receivedAt,
        pending, details, skewMs: live ? Math.max(...skewSamples.map((x) => x.skew)) : s.skewMs,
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
    let entry;
    store.set((s) => {
      entry = { jobId, verdict, version, queued, at: Date.now(), prev: s.pending.get(itemId) };
      return { ...s, pending: new Map(s.pending).set(itemId, entry) };
    });
    return entry;
  }

  // Back to what was shown before a failed verdict
  function restore(itemId, entry) {
    store.set((s) => {
      if (s.pending.get(itemId) !== entry) return s;
      const asOf = s.asOfByJob.get(entry.jobId) ?? 0;
      let p = entry.prev;
      while (p && (p.failed || (p.committedAt !== undefined && asOf > p.committedAt))) p = p.prev;
      const pending = new Map(s.pending);
      if (p) pending.set(itemId, p);
      else pending.delete(itemId);
      return { ...s, pending };
    });
  }

  // The snapshot already held may postdate the commit, and no later one need come
  function commit(itemId, entry, at) {
    if (typeof at !== 'number') return;
    entry.committedAt = at;
    store.set((s) => {
      if (s.pending.get(itemId) !== entry) return s;
      const pending = new Map(s.pending);
      if ((s.asOfByJob.get(entry.jobId) ?? 0) > at) pending.delete(itemId);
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
    setDetail,
    async loadDetail(jobId, stepId, itemId) {
      const { item } = await api.getDecisionItem(jobId, stepId, itemId);
      setDetail(item);
      return item;
    },
    // One item's verdicts go out in click order, so an Undo can't overtake its Accept; `busy` decides whether a Reject waits
    decide(jobId, stepId, item, body, { busy = false } = {}) {
      if (body.verdict === 'ask') return api.decideItem(jobId, stepId, item.id, body);
      const entry = markPending(jobId, item.id, body.verdict, item.version, busy && body.verdict === 'reject');
      const before = chains.get(item.id);
      const run = (async () => {
        await before?.catch(() => {});
        // Nothing to undo when the accept it follows never landed
        if (body.verdict === 'undo' && entry.prev?.failed) {
          entry.failed = true;
          restore(item.id, entry);
          return undefined;
        }
        try {
          const res = await api.decideItem(jobId, stepId, item.id, body);
          commit(item.id, entry, res?.at);
          return res;
        } catch (e) {
          entry.failed = true;
          restore(item.id, entry);
          throw e;
        }
      })();
      chains.set(item.id, run);
      run.catch(() => {}).finally(() => { if (chains.get(item.id) === run) chains.delete(item.id); });
      return run;
    },
    dispose: () => unsub?.(),
  };
}

export const decisions = perBackend(createDecisionsStore);
