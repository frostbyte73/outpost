import type { PinnedCall } from '../work/write-draft.js';
import { canonical, MAX_DECISIONS, sha256, type Checked } from './check.js';
import { callResolver, commentResolver, isReviewComment, reviewPayload } from './refs.js';
import type { DecisionItem } from './store.js';

// How a write draft is decided call by call, and a review comment by comment, when its author sends no decisions[]

// Past this a draft of plain calls is approved whole, rather than built into a card nobody reads call by call
const SERVER_CALL_MAX = 20;

// pr-block shows reply drafts as composers with their own per-reply skip box and mounts no decision card
const WHOLE_DRAFT_ACTIONS: ReadonlySet<string> = new Set(['code.reply-pr-comments']);

const SERVER_ID = /^(?:call|comment)-(\d+)$/;

// Clamped, so an author's own long call-N id can't push the fresh-id counter past exact integers
const SERVER_ID_MAX = 999_999;

const serverIdNumber = (id: string) => {
  const m = SERVER_ID.exec(id);
  return m ? Math.min(Number(m[1]), SERVER_ID_MAX) : undefined;
};

const NO_ALTERNATIVE = 'The author gave none.';

// An author's own call-N item carries alternatives or dependencies that reusing its words alone would silently drop
const serverMade = (p: DecisionItem) =>
  SERVER_ID.test(p.authorId) && p.noAlternative === NO_ALTERNATIVE && !p.alternatives?.length && !p.dependsOn.length;

// The next <scheme>-<n> past `from` that nothing holds, wrapping within the clamp so every minted id parses back to itself
function mintServerId(scheme: Scheme, taken: Set<string>, from: number): string {
  for (let i = 1; ; i++) {
    const id = `${scheme}-${((from + i - 1) % SERVER_ID_MAX) + 1}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

const cut = (s: string, max: number) => {
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join('')}…`;
};

export interface ServerDecisions { decisions: unknown[]; changed: string[] }

type Scheme = 'call' | 'comment';

interface Unit { scheme: Scheme; n: number; title: string; choice: string }

// The review payload whose comments are decided one by one
function decidedReview(calls: PinnedCall[]): { call: number; comments: { path: string; line: number; body: string }[] } | undefined {
  const review = reviewPayload(calls);
  if (!review || !review.comments.length || review.comments.length > MAX_DECISIONS || !review.comments.every(isReviewComment)) return undefined;
  return review as { call: number; comments: { path: string; line: number; body: string }[] };
}

function serverUnits(calls: PinnedCall[]): Unit[] {
  const review = decidedReview(calls);
  return calls.flatMap((c, i): Unit[] => (review?.call === i
    ? review.comments.map((r, k) => ({ scheme: 'comment', n: k + 1, title: `${r.path}:${r.line}`, choice: r.body }))
    : [{ scheme: 'call', n: i + 1, title: c.label || `Call ${i + 1}`, choice: c.bash ?? `${c.tool!.name} ${canonical(c.tool!.args)}` }]));
}

// One decision per call, or per comment of a review payload; an unchanged one keeps its previous id and words wherever it moved, so its verdict stands
export function serverCallDecisions(calls: PinnedCall[], summary: string, previous: DecisionItem[] = []): ServerDecisions {
  const units = serverUnits(calls);
  const byCall = callResolver(calls);
  const byComment = commentResolver(calls);
  const hashes = units.map((u) => sha256((u.scheme === 'call' ? byCall : byComment)(`${u.scheme}:${u.n}`) as string));
  const prev = previous.filter((p) => p.state !== 'dropped' && serverMade(p));
  // A dropped item's id is never reused, so its old thread can't land on another call
  const claimed = new Set(previous.filter((p) => p.state === 'dropped').map((p) => p.authorId));
  const kept = hashes.map((h) => {
    const p = prev.find((x) => !claimed.has(x.authorId) && x.refs[0]!.hash === h);
    if (p) claimed.add(p.authorId);
    return p;
  });
  const changed: string[] = [];
  const ids = kept.map((p, i) => {
    if (p) return p.authorId;
    const same = `${units[i]!.scheme}-${units[i]!.n}`;
    if (claimed.has(same)) return undefined;
    claimed.add(same);
    if (prev.some((x) => x.authorId === same)) changed.push(same);
    return same;
  });
  const taken = new Set([...previous.map((x) => x.authorId), ...ids.filter((id): id is string => id !== undefined)]);
  const from = Math.max(units.length, ...previous.flatMap((x) => serverIdNumber(x.authorId) ?? []));
  const decisions = units.map((u, i) => {
    const p = kept[i];
    const id = ids[i] ?? mintServerId(u.scheme, taken, from);
    return {
      id,
      title: p?.title ?? cut(u.title, 120),
      choice: p?.choice ?? cut(u.choice, 1000),
      noAlternative: NO_ALTERNATIVE,
      reasoning: p?.reasoning ?? cut(summary, 2000),
      refs: [`${u.scheme}:${u.n}`],
    };
  });
  return { decisions, changed };
}

// The refusal for the first call or review comment no decision covers
export function uncoveredRefusal(calls: PinnedCall[], refs: ReadonlySet<string>): string | undefined {
  const review = decidedReview(calls);
  for (const n of calls.keys()) {
    const commented = review?.call === n;
    if (refs.has(`call:${n + 1}`)) {
      if (commented) return `Call ${n + 1} posts review comments: give each its own comment:<k> decision.`;
      continue;
    }
    if (!commented) return `Call ${n + 1} isn't covered by any decision: ref it as call:${n + 1}.`;
    const k = review!.comments.findIndex((_, i) => !refs.has(`comment:${i + 1}`));
    if (k >= 0) return `Comment ${k + 1} isn't covered by any decision: ref it as comment:${k + 1}.`;
  }
  return undefined;
}

export interface WriteHooks { fallback(previous: DecisionItem[]): ServerDecisions | undefined; check(c: Checked): void }

// Undefined for an action whose surface can't show a sequence; check is for an author's decisions[] only
export function writeDecisionHooks(action: string, calls: PinnedCall[], summary: string): WriteHooks | undefined {
  if (WHOLE_DRAFT_ACTIONS.has(action)) return undefined;
  return {
    fallback(previous) {
      // A review is decided comment by comment however few or many; a redraft that shrinks to one call stays a sequence, so its verdicts aren't lost
      const reviewed = decidedReview(calls) !== undefined;
      const fewest = reviewed || previous.some((p) => p.state !== 'dropped') ? 1 : 2;
      const count = serverUnits(calls).length;
      if (count < fewest || count > (reviewed ? MAX_DECISIONS : SERVER_CALL_MAX)) return undefined;
      return serverCallDecisions(calls, summary, previous);
    },
    check(c) {
      const multi = c.items.find((d) => d.refs.filter((r) => r.ref.startsWith('call:')).length > 1);
      if (multi) throw new Error(`Decision ${multi.position} (\`${multi.authorId}\`): one call per decision.`);
      const refusal = uncoveredRefusal(calls, new Set(c.items.flatMap((d) => d.refs.map((r) => r.ref))));
      if (refusal) throw new Error(refusal);
    },
  };
}
