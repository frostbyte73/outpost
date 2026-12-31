import { binds, type DraftAdapters } from './drafts.js';
import type { DecisionStore } from './store.js';

// Due-ness is read from rows, never a timer, so a restart inside the undo window applies on the first sweep (storage.md D15)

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
    if (adapter.busy(live)) return;
    if (seq.stage && seq.draftKind === 'author_draft') {
      // Sent before resolving, so a failed send is retried; a crash between the two sends it twice
      if (live.sessionId) await deps.sendSessionTurn(live.sessionId, STAGE_NUDGE);
      deps.store.resolve(seq);
      return;
    }
    const r = await adapter.approve(seq, live);
    if (r.ok) { deps.store.resolve(seq); return; }
    const key = `${seq.id}@${seq.version}`;
    if (!warned.has(key)) { warned.add(key); deps.log?.(`[decisions] ${seq.draftKind} on ${seq.jobId} not applied: ${r.reason}`); }
  }

  return {
    async sweep(now = Date.now()): Promise<void> {
      if (sweeping) return;
      sweeping = true;
      try {
        for (const { id } of deps.store.due(now)) {
          if (deps.inFlight.has(id)) continue;
          deps.inFlight.add(id);
          try { await applyOne(id, now); } catch (e) { deps.log?.(`[decisions] applying ${id}: ${(e as Error).message}`); }
          finally { deps.inFlight.delete(id); }
        }
      } catch (e) {
        // Its callers don't await it, so a throw here would be an unhandled rejection every second
        deps.log?.(`[decisions] sweep: ${(e as Error).message}`);
      } finally {
        sweeping = false;
      }
    },
  };
}
