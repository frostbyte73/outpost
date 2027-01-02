import { binds, sendNext, type DraftAdapters } from './drafts.js';
import type { DecisionStore } from './store.js';

// Approvals, queued verdicts and Declines are all read from rows, never a timer, so a restart loses none of them (storage.md D15)

export const STAGE_NUDGE = 'Stage accepted. Carry on with the next stage.';

export interface ApplierDeps {
  store: DecisionStore;
  adapters: DraftAdapters;
  sendSessionTurn(sessionId: string, text: string): Promise<void>;
  // Sequences an apply or a verdict's send-back is working on; shared with the verdict route so neither acts under the other
  inFlight: Set<string>;
  log?: (line: string) => void;
}

export function createDecisionApplier(deps: ApplierDeps) {
  let sweeping = false;
  const warned = new Set<string>();

  async function applyOne(id: string, now: number): Promise<void> {
    // Re-read: a verdict may have landed while an earlier sequence's approval was awaited
    const seq = deps.store.due(now, id)[0];
    if (!seq) return;
    const adapter = deps.adapters[seq.draftKind];
    const live = adapter.live(seq);
    if (!live) {
      // Gone or approved some other way, unless a Retry's next draft is still to come
      if (!adapter.waiting?.(seq)) deps.store.resolve(seq);
      return;
    }
    if (!binds(seq, live)) { deps.store.resolve(seq); return; }
    if (adapter.busy(live) || deps.store.nextQueued(seq.id)) return;
    if (seq.stage && seq.draftKind === 'author_draft') {
      // Sent before resolving, so a failed send is retried; a crash between the two sends it twice
      if (live.sessionId) await deps.sendSessionTurn(live.sessionId, STAGE_NUDGE);
      deps.store.resolve(seq);
      return;
    }
    const r = await adapter.approve(seq, live);
    if (r.ok) { deps.store.resolve(seq); return; }
    warnOnce(`${seq.id}@${seq.version}`, `${seq.draftKind} on ${seq.jobId} not applied: ${r.reason}`);
  }

  // A write draft dropped by any path (a settle, a Retry, an abandoned job) leaves its sequence to close here
  function closeOrphan(id: string): void {
    const seq = deps.store.sequence(id);
    if (seq && seq.resolvedAt === undefined && deps.adapters[seq.draftKind].orphaned?.(seq)) deps.store.resolve(seq);
  }

  const warnOnce = (key: string, line: string): void => {
    if (!warned.has(key)) { warned.add(key); deps.log?.(`[decisions] ${line}`); }
  };

  async function sendQueued(id: string): Promise<void> {
    const seq = deps.store.sequence(id);
    if (!seq || seq.resolvedAt !== undefined) return;
    const adapter = deps.adapters[seq.draftKind];
    const live = adapter.live(seq);
    if (!live) {
      if (!adapter.waiting?.(seq)) deps.store.resolve(seq);
      return;
    }
    // A redraft sent without decisions[] leaves the sequence unbound, but a verdict given on it still reaches the author
    const sent = await sendNext(deps.store, adapter, seq, live);
    if (sent && !sent.outcome.ok) warnOnce(sent.verdictId, `queued verdict on ${seq.jobId} not sent, so taken back: ${sent.outcome.reason}`);
    if (sent && !binds(seq, live) && !deps.store.nextQueued(seq.id)) deps.store.resolve(seq);
  }

  async function declineOne(id: string, now: number): Promise<void> {
    const due = deps.store.dueDeclines(now).find((d) => d.sequence.id === id);
    if (!due) return;
    const seq = due.sequence;
    if (due.version !== seq.version) { deps.store.dropDecline(seq.id, 'the draft changed after the Decline'); return; }
    const adapter = deps.adapters[seq.draftKind];
    const live = adapter.live(seq);
    if (!live && adapter.waiting?.(seq)) {
      // A Retry's next attempt revises this sequence, so its Decline goes but the sequence stays
      if (!adapter.declineWithdrawn) { deps.store.dropDecline(seq.id, 'the draft was withdrawn after the Decline'); return; }
      const told = await adapter.declineWithdrawn(seq, due.reason);
      if (told.ok) deps.store.resolve(seq);
      else warnOnce(`${seq.id}@decline`, `decline of ${seq.draftKind} on ${seq.jobId} not delivered: ${told.reason}`);
      return;
    }
    if (!live || !binds(seq, live)) { deps.store.resolve(seq); return; }
    if (adapter.busy(live)) return;
    const r = await adapter.decline(seq, live, due.reason);
    if (r.ok) deps.store.resolve(seq);
    else warnOnce(`${seq.id}@decline`, `decline of ${seq.draftKind} on ${seq.jobId} not applied: ${r.reason}`);
  }

  async function locked(id: string, what: string, fn: () => Promise<void>): Promise<void> {
    if (deps.inFlight.has(id)) return;
    deps.inFlight.add(id);
    try { await fn(); } catch (e) { deps.log?.(`[decisions] ${what} ${id}: ${(e as Error).message}`); }
    finally { deps.inFlight.delete(id); }
  }

  return {
    async sweep(now = Date.now()): Promise<void> {
      if (sweeping) return;
      sweeping = true;
      try {
        for (const id of deps.store.queuedSequenceIds()) await locked(id, 'sending a queued verdict on', () => sendQueued(id));
        for (const { id } of deps.store.due(now)) await locked(id, 'applying', () => applyOne(id, now));
        for (const { sequence } of deps.store.dueDeclines(now)) await locked(sequence.id, 'declining', () => declineOne(sequence.id, now));
        for (const id of deps.store.openIds('write_draft')) await locked(id, 'closing', async () => closeOrphan(id));
      } catch (e) {
        // Its callers don't await it, so a throw here would be an unhandled rejection every second
        deps.log?.(`[decisions] sweep: ${(e as Error).message}`);
      } finally {
        sweeping = false;
      }
    },
  };
}
