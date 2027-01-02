import type { DraftFile } from '../projects/project-draft.js';
import { parseMap } from '../projects/map-model.js';
import type { PinnedCall } from '../work/write-draft.js';
import {
  anyOf, checkDecisionsOrThrow, DEFAULT_LIMITS, namedOrThrow, TRIAGE_LIMITS,
  type Carried, type Checked, type Limits, type Named, type Resolve,
} from './check.js';
import {
  callResolver, commentResolver, draftResolver, fileResolver, mapResolver, mapUntouched, mockupResolver, stepResolver, threadResolver,
} from './refs.js';
import type { WriteHooks } from './calls.js';
import { contentKey, refsKey, reviseItems, type OldItem } from './revise.js';
import type { DecisionItem, DecisionStore, DraftKey, PlanTarget, SavedItem, SequenceWithItems } from './store.js';

// Taken before the host stores the draft and saved after, so a refused submit or draft leaves no sequence behind

export const TRIAGE_ACTION = 'code.triage-pr-comments';

export const sentDecisions = (raw: unknown): unknown => (raw == null || (Array.isArray(raw) && raw.length === 0) ? undefined : raw);

// A write draft is decided call by call and comment by comment, so its count is never a warning either
export const limitsFor = (key: DraftKey, action: string): Limits =>
  (action === TRIAGE_ACTION ? TRIAGE_LIMITS : key.draftKind === 'write_draft' ? { ...DEFAULT_LIMITS, warnOver: Infinity } : DEFAULT_LIMITS);

export interface Refs { resolve: Resolve; carried?: Carried }

export const planRefs = (steps: unknown[]): Refs => ({ resolve: stepResolver(steps) });

export const gateRefs = (markdown: string, threads?: Parameters<typeof threadResolver>[0]): Refs =>
  ({ resolve: threads ? anyOf(draftResolver(markdown), threadResolver(threads)) : draftResolver(markdown) });

export const writeRefs = (calls: PinnedCall[]): Refs => ({ resolve: anyOf(callResolver(calls), commentResolver(calls)) });

export const authorRefs = (files: DraftFile[]): Refs => ({ resolve: fileResolver(files) });

// A project draft resolves against applyProjectDraft's output; extraFiles (the step's base) fill in paths the draft didn't write
// mapCarried: the revised draft carried map.json, so only this delta's ops change the map; otherwise it is the base's, re-read every submit
export function projectRefs(
  d: { files: DraftFile[]; ops: unknown[]; ids: Record<string, string>; mapPath: string; mapCarried?: boolean }, extraFiles: DraftFile[] = [],
): Refs {
  const files = [...d.files, ...extraFiles.filter((f) => !d.files.some((g) => g.path === f.path))];
  const mapText = files.find((f) => f.path === d.mapPath)?.content;
  const parsed = mapText === undefined ? undefined : parseMap(mapText);
  return {
    resolve: anyOf(fileResolver(files), mapResolver(d.ops, d.ids, parsed && 'map' in parsed ? parsed.map : undefined), mockupResolver(files)),
    carried: { decisions: [], ...(d.mapCarried ? { unchanged: mapUntouched(d.ops, d.ids) } : {}) },
  };
}

// The draft a submit revises, and the session submitting it
export interface Revised { version: number; session: string }

// The open sequence's refs for each decision its last save re-checked, when that save was the revised draft's:
// a draft that landed with no decisions, or an earlier attempt's, changed the map unseen
function withResent(refs: Refs, cur: SequenceWithItems | undefined, revised: Revised): Carried | undefined {
  if (!refs.carried?.unchanged || !cur || cur.resolvedAt !== undefined || cur.stage) return refs.carried;
  const last = cur.versionEvents.at(-1);
  if (last?.draftVersion !== revised.version || last.session !== revised.session) return refs.carried;
  const byId = new Map(cur.items.filter((i) => i.state !== 'dropped').map((i) => [i.authorId, i.refs]));
  return { ...refs.carried, resent: (id) => byId.get(id) };
}

export interface DecisionArgs { decisions?: unknown; changed?: unknown; reworded?: unknown; stage?: unknown }

export interface Taken { key: DraftKey; action: string; stage: boolean; checked: Checked; named: Named }

// retried: a Retry's fresh author, whose items keep their verdicts on matching ref hashes alone
function revise(store: DecisionStore, cur: SequenceWithItems, t: Taken, retried: boolean): { items: SavedItem[]; dropped: string[] } {
  const key = retried ? refsKey : contentKey;
  const next = new Map(t.checked.items.map((d) => [d.authorId, d]));
  // A ref the user's plan edit changed has no hash the planner could match: it takes the resubmit's, at the same index
  const asSent = (i: DecisionItem): DecisionItem => {
    const d = next.get(i.authorId);
    return d && i.refs.some((r) => r.edited) ? { ...i, refs: i.refs.map((r, k) => (r.edited && d.refs[k] ? { ...r, hash: d.refs[k]!.hash } : r)) } : i;
  };
  const old: OldItem[] = cur.items.map((i) => ({
    authorId: i.authorId, state: i.state, reason: i.stateReason ?? null, choice: i.choice, wasChoice: i.wasChoice ?? null, content: key(asSent(i)),
  }));
  // A reject still queued behind the author's turn isn't one this resubmit answers, unless a Retry's fresh author answers them all
  const sentRejects = retried ? new Set(cur.items.filter((i) => i.state === 'rejected').map((i) => i.authorId)) : store.sentRejectIds(cur.id);
  const r = reviseItems(old, t.checked.items, t.named, sentRejects, key);
  const byId = new Map(r.items.map((x) => [x.authorId, x]));
  const prev = new Map(cur.items.map((i) => [i.authorId, i]));
  const items = t.checked.items.map((d): SavedItem => {
    const x = byId.get(d.authorId)!;
    const p = prev.get(d.authorId);
    // A kept verdict still moves the version when the words changed, so a card showing the old words can't decide the new ones
    const bump = x.bump || (retried && !!p && contentKey(asSent(p)) !== contentKey(d));
    return { ...d, state: x.state, ...(x.reason !== null ? { stateReason: x.reason } : {}), wasChoice: x.wasChoice, bump };
  });
  // A stage submit sends only its own decisions; the earlier stages' items are not omitted
  return { items, dropped: t.stage ? [] : r.dropped };
}

export function createDecisionIntake(deps: { store: DecisionStore }) {
  const carriedFor = (p: { key: DraftKey; carried?: Carried; fresh?: boolean; revised?: Revised }, refs: Refs) =>
    p.carried ?? (p.fresh || !p.revised ? refs.carried : withResent(refs, deps.store.current(p.key), p.revised));
  return {
    // Throws the refusal the authoring session reads; stores nothing
    // fresh: the draft starts a new sequence, so the open one's items aren't carried over
    // revised: the draft this one revises; without it no stored hash is kept
    take(p: {
      action: string; key: DraftKey; args: DecisionArgs; refs: () => Refs; carried?: Carried; hooks?: WriteHooks; fresh?: boolean; revised?: Revised;
    }): Taken | undefined {
      const sent = sentDecisions(p.args.decisions);
      const stage = p.args.stage === true;
      if (sent === undefined) {
        if (stage) throw new Error('stage: true needs decisions[]: a stage is accepted decision by decision.');
        const cur = p.fresh ? undefined : deps.store.current(p.key);
        const made = p.hooks?.fallback(cur && cur.resolvedAt === undefined ? cur.items : []);
        if (made === undefined) return undefined;
        const refs = p.refs();
        const checked = checkDecisionsOrThrow(made.decisions, refs.resolve, carriedFor(p, refs), limitsFor(p.key, p.action));
        // A server-made list isn't the author's to shorten
        return {
          key: p.key, action: p.action, stage: false, checked: { ...checked, warnings: [] },
          named: { changed: new Set(made.changed), reworded: new Set() },
        };
      }
      const refs = p.refs();
      const checked = checkDecisionsOrThrow(sent, refs.resolve, carriedFor(p, refs), limitsFor(p.key, p.action));
      p.hooks?.check(checked);
      return { key: p.key, action: p.action, stage, checked, named: namedOrThrow(p.args, checked.sent) };
    },
    // auto: why the daemon already approved the draft, which leaves nothing for the user to decide
    save(t: Taken, draftVersion?: number, opts: { retried?: boolean; planTarget?: PlanTarget; auto?: string; session?: string } = {}):
      { sequence: SequenceWithItems; warnings: string[] } {
      const cur = deps.store.current(t.key);
      const revised = cur && cur.resolvedAt === undefined ? revise(deps.store, cur, t, !!opts.retried) : { items: t.checked.items, dropped: [] };
      let sequence = deps.store.save({
        ...t.key, action: t.action, ...(draftVersion !== undefined ? { draftVersion } : {}), ...(opts.session ? { session: opts.session } : {}),
        ...(opts.planTarget ? { planTarget: opts.planTarget } : {}), stage: t.stage, items: revised.items, dropped: revised.dropped,
      });
      if (opts.auto !== undefined) {
        deps.store.acceptAll(sequence.id, `auto: ${opts.auto}`);
        sequence = deps.store.resolve(t.key) ?? sequence;
      }
      return { sequence, warnings: t.checked.warnings };
    },
    settle: (key: DraftKey) => deps.store.resolve(key),
    // A redraft without decisions: a verdict still queued on the old sequence reaches the author first, and the applier closes it after
    settleStale(key: DraftKey): void {
      const cur = deps.store.current(key);
      if (cur && cur.resolvedAt === undefined && deps.store.nextQueued(cur.id)) return;
      deps.store.resolve(key);
    },
    // Why the open sequence can't be accepted on the user's behalf: the refusals acceptOpenAndResolve makes
    held(key: DraftKey): string | undefined {
      const cur = deps.store.current(key);
      if (!cur || cur.resolvedAt !== undefined) return undefined;
      if (cur.items.some((i) => i.state === 'rejected') || deps.store.heldByReject(cur.id)) return 'a call you rejected is still waiting on the author';
      if (deps.store.declined(cur.id)) return 'you declined this draft';
      if (deps.store.nextQueued(cur.id)) return 'a verdict is still on its way to the author';
      return undefined;
    },
    settleBySession: (key: DraftKey) => deps.store.acceptOpenAndResolve(key),
    // A denied write draft is the user's Decline, unless the card already recorded one or the sequence is an older draft's (binds(), drafts.ts)
    decline(key: DraftKey, note: string, requestedAt: number): void {
      const cur = deps.store.current(key);
      if (!cur || cur.resolvedAt !== undefined) return;
      const declined = deps.store.verdicts(cur.id).filter((v) => v.itemId === undefined).at(-1)?.verdict === 'decline';
      const bound = (cur.versionEvents.at(-1)?.at ?? cur.createdAt) >= requestedAt;
      if (bound && !declined) deps.store.recordVerdict({ sequenceId: cur.id, verdict: 'decline', note, by: 'user' });
      deps.store.resolve(key);
    },
    // A revise turn ended without a redraft. Its sent Rejects reopen, releasing their dependents; after a plain
    // Propose changes there are none, and a sequence left complete would approve the payload the user asked to change
    handBack(key: DraftKey, note: string): void {
      const cur = deps.store.current(key);
      if (!cur || cur.resolvedAt !== undefined) return;
      const sent = deps.store.sentRejectIds(cur.id);
      const reopen = sent.size ? cur.items.filter((i) => sent.has(i.authorId))
        : cur.items.every((i) => i.state === 'dropped' || i.state === 'accepted' || i.state === 'reworded')
          ? cur.items.filter((i) => i.state !== 'dropped') : [];
      deps.store.reopen(reopen.map((i) => i.id), note);
    },
    current: (key: DraftKey) => deps.store.current(key),
    // The job's newest plan:<n> sequence, resolved or not: its n and when it was last saved
    lastPlan(jobId: string): { n: number; at: number } | undefined {
      const seq = deps.store.lastFor({ jobId, draftKind: 'plan' });
      const m = seq && /^plan:(\d+)$/.exec(seq.draftRef);
      return m ? { n: Number(m[1]), at: seq.versionEvents.at(-1)?.at ?? seq.createdAt } : undefined;
    },
    // The author's answer to a question the user asked about one decision; throws the refusal the author reads
    answer(a: { jobId: string; stepId?: string; itemId: string; text: unknown }): void {
      const found = deps.store.item(a.itemId);
      if (!found || found.sequence.jobId !== a.jobId || found.sequence.stepId !== a.stepId) throw new Error(`no decision ${a.itemId} on this ${a.stepId ? 'step' : 'plan'}`);
      if (found.sequence.resolvedAt !== undefined) throw new Error('this draft is already decided');
      if (typeof a.text !== 'string' || !a.text.trim() || a.text.length > 16384) throw new Error('text must be 1-16384 characters');
      if (!deps.store.threadView(a.itemId).some((m) => m.status === 'sent')) throw new Error('no question was asked about this decision');
      deps.store.appendMessage({ itemId: a.itemId, role: 'author', text: a.text.trim() });
    },
  };
}

export type DecisionIntake = ReturnType<typeof createDecisionIntake>;
