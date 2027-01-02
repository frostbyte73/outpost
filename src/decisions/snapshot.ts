import { binds, type DraftAdapters } from './drafts.js';
import {
  standingOf, UNDO_MS, type DecisionItem, type DecisionStore, type DecisionVerdict, type DraftKind, type ItemRenderAs, type ItemState,
  type SequenceWithItems,
} from './store.js';
import type { Alternative } from './check.js';

// What the PWA receives of a job's live decision sequences: on the job snapshot and in decisions_changed (storage.md D15)

const PASSAGE_CUT = 8 * 1024;
const COALESCE_MS = 50;

export interface DecisionItemView {
  id: string; authorId: string; position: number; version: number; draftVersion: number;
  title: string; choice: string; alternatives?: Alternative[]; noAlternative?: string; reasoning: string; background?: string;
  dependsOn: string[]; renderAs: ItemRenderAs; state: ItemState; stateReason?: string; wasChoice?: string;
  refs: { ref: string; path?: string; line?: number; lines?: number; text?: string; truncated?: true }[];
  mark?: { kind: 'updated' | 'reworded' | 'changed' | 'reopened' | 'kept'; dependsOnPosition?: number };
  undoUntil?: number;
  undoTo?: ItemState;
  queued?: 'reject' | 'ask';
  lastMessageAt?: number;
}

export interface DecisionSequenceView {
  id: string; draftKind: DraftKind; draftRef: string; stepId?: string; version: number; stage: boolean;
  busy: boolean;
  selfApproving: boolean;
  // A Decline stands until the sweep applies it, which can be well past its undo window
  declined: boolean;
  declineUndoUntil?: number;
  applyAt?: number;
  currentItemId?: string;
  items: DecisionItemView[];
}

// asOf is the daemon's clock when built: the PWA orders snapshots by it and counts undo windows in server time
export interface JobDecisions { asOf: number; sequences: DecisionSequenceView[] }

export interface SnapshotDeps { store: DecisionStore; adapters: DraftAdapters }

type Passages = 'none' | 'cut' | 'full';

export function sequenceViews(deps: SnapshotDeps, jobId: string): DecisionSequenceView[] {
  return deps.store.openForJob(jobId).flatMap((seq) => {
    const adapter = deps.adapters[seq.draftKind];
    const live = adapter.live(seq);
    if (!live || !binds(seq, live)) return [];
    const verdicts = deps.store.verdicts(seq.id);
    const ctx = itemContext(deps.store, seq, verdicts);
    const current = pickCurrent(seq.items);
    const decline = verdicts.filter((v) => v.itemId === undefined).at(-1);
    return [{
      id: seq.id, draftKind: seq.draftKind, draftRef: seq.draftRef, ...(seq.stepId !== undefined ? { stepId: seq.stepId } : {}),
      version: seq.version, stage: seq.stage,
      busy: adapter.busy(live) !== undefined, selfApproving: !!live.selfApproving,
      declined: decline?.verdict === 'decline',
      ...(decline?.verdict === 'decline' ? { declineUndoUntil: decline.at + UNDO_MS } : {}),
      // due() at the end of time is every condition the applier checks but the undo window
      ...(deps.store.due(Number.POSITIVE_INFINITY, seq.id).length ? { applyAt: deps.store.lastEventAt(seq) + UNDO_MS } : {}),
      ...(current ? { currentItemId: current.id } : {}),
      items: seq.items.filter((i) => i.state !== 'dropped').map((i) => itemView(i, ctx, i.id === current?.id ? 'cut' : 'none')),
    }];
  });
}

// A failed build is undefined, not [], so it reads as "no news" instead of clearing the PWA's cards
function safeViews(deps: SnapshotDeps, jobId: string): DecisionSequenceView[] | undefined {
  try { return sequenceViews(deps, jobId); } catch (e) {
    console.log(`[decisions] snapshot ${jobId}: ${(e as Error).message}`);
    return undefined;
  }
}

export interface ItemContext { queued: Map<string, 'reject' | 'ask'>; verdicts: DecisionVerdict[]; lastMessageAt: Map<string, number> }

export function itemContext(store: DecisionStore, seq: SequenceWithItems, verdicts = store.verdicts(seq.id)): ItemContext {
  const queued = new Map<string, 'reject' | 'ask'>();
  for (const q of store.queued(seq.id)) if (queued.get(q.itemId) !== 'reject') queued.set(q.itemId, q.verdict);
  return { queued, verdicts, lastMessageAt: store.lastMessageAt(seq.id) };
}

export function itemView(i: DecisionItem, ctx: ItemContext, passages: Passages): DecisionItemView {
  const mark = markOf(i);
  const undo = undoOf(i, ctx.verdicts);
  const queued = ctx.queued.get(i.id);
  const lastMessageAt = ctx.lastMessageAt.get(i.id);
  return {
    id: i.id, authorId: i.authorId, position: i.position, version: i.version, draftVersion: i.draftVersion,
    title: i.title, choice: i.choice, reasoning: i.reasoning, dependsOn: i.dependsOn, renderAs: i.renderAs, state: i.state,
    ...(i.alternatives ? { alternatives: i.alternatives } : {}),
    ...(i.noAlternative !== undefined ? { noAlternative: i.noAlternative } : {}),
    ...(i.background !== undefined ? { background: i.background } : {}),
    ...(i.stateReason !== undefined ? { stateReason: i.stateReason } : {}),
    ...(i.wasChoice !== undefined ? { wasChoice: i.wasChoice } : {}),
    refs: i.refs.map(({ hash: _hash, text, ...r }) => {
      if (passages === 'none' || text === undefined) return r;
      const cut = passages === 'cut' ? cutBytes(text, PASSAGE_CUT) : text;
      return cut.length < text.length ? { ...r, text: cut, truncated: true as const } : { ...r, text };
    }),
    ...(mark ? { mark } : {}),
    ...(undo ? { undoUntil: undo.until, undoTo: undo.to } : {}),
    ...(queued ? { queued } : {}),
    ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
  };
}

const decidable = (i: DecisionItem) => i.state === 'open' || i.state === 'reopened' || i.state === 'updated';

// Same rule as the PWA's current decision with none just decided, so the card it opens on already has its passage
export function pickCurrent(items: DecisionItem[]): DecisionItem | undefined {
  const live = items.filter((i) => i.state !== 'dropped');
  return live.find(decidable) ?? live.find((i) => i.state === 'rejected');
}

// Read back from the reasons revise.ts writes
function markOf(i: DecisionItem): DecisionItemView['mark'] {
  if (i.state === 'updated') return { kind: 'updated' };
  if (i.state === 'reworded') return { kind: 'reworded' };
  if (i.state !== 'reopened') return undefined;
  const dep = /depends on decision (\d+)/.exec(i.stateReason ?? '');
  if (dep) return { kind: 'reopened', dependsOnPosition: Number(dep[1]) };
  if (i.stateReason === 'Changed without notice') return { kind: 'changed' };
  if (i.stateReason?.startsWith('The author kept')) return { kind: 'kept' };
  return undefined;
}

function undoOf(i: DecisionItem, verdicts: DecisionVerdict[]): { until: number; to: ItemState } | undefined {
  if (i.state !== 'accepted') return undefined;
  const standing = standingOf(verdicts.filter((v) => v.itemId === i.id && v.verdict !== 'ask').reverse());
  return standing?.verdict === 'accept' && standing.by === 'user' ? { until: standing.at + UNDO_MS, to: standing.priorState ?? 'open' } : undefined;
}

// At a code point boundary
function cutBytes(s: string, max: number): string {
  const bytes = Buffer.from(s);
  if (bytes.length <= max) return s;
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

// Runs on every decision write and job upsert, then waits out the burst: an upsert can land before its decisions are saved
export function createDecisionBroadcaster(deps: SnapshotDeps & { notify(msg: unknown): void }):
  { snapshot(jobId: string): JobDecisions | undefined; changed(jobId: string): void; forget(jobId: string): void } {
  const timers = new Map<string, NodeJS.Timeout>();
  const lastAsOf = new Map<string, number>();
  // Jobs last reported with sequences, which are the only ones an empty snapshot has anything to clear on
  const shown = new Set<string>();
  // Any read may add to `shown`, only the broadcast removes: an HTTP read must not swallow the broadcast that clears cards
  const snapshot = (jobId: string): JobDecisions | undefined => {
    // Per job, so a list snapshotting every job in one pass keeps asOf on the clock that stamps verdict.at
    const asOf = Math.max(Date.now(), (lastAsOf.get(jobId) ?? 0) + 1);
    lastAsOf.set(jobId, asOf);
    const sequences = safeViews(deps, jobId);
    if (sequences?.length) shown.add(jobId);
    return sequences && { asOf, sequences };
  };
  return {
    snapshot,
    changed(jobId) {
      if (timers.has(jobId)) return;
      const t = setTimeout(() => {
        timers.delete(jobId);
        const had = shown.has(jobId);
        const snap = snapshot(jobId);
        if (!snap) return;
        if (!snap.sequences.length) shown.delete(jobId);
        if (snap.sequences.length || had) deps.notify({ type: 'decisions_changed', jobId, ...snap });
      }, COALESCE_MS);
      t.unref();
      timers.set(jobId, t);
    },
    forget(jobId) {
      clearTimeout(timers.get(jobId));
      timers.delete(jobId);
      shown.delete(jobId);
      lastAsOf.delete(jobId);
    },
  };
}
