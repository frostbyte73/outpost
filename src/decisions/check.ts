import { createHash } from 'node:crypto';

// Checks a draft-carrying submit's decisions[]; the error strings are what the authoring session reads and acts on

export const MAX_DECISIONS = 40;
const PASSAGE_MAX = 64 * 1024;

export interface Limits { max: number; overMessage: string; warnOver: number }

export const DEFAULT_LIMITS: Limits = { max: MAX_DECISIONS, overMessage: 'Over 40 decisions: split the draft or merge trivial ones.', warnOver: 5 };

// A triage gate has one decision per comment, so its count is never a warning
export const TRIAGE_LIMITS: Limits = { max: 200, overMessage: 'Over 200 comments on one triage gate: triage the oldest 200 first.', warnOver: Infinity };

export interface Alternative { option: string; whyNot: string }

export type RenderAs = 'call' | 'review_comment' | 'pr_comment' | 'mockup';

export interface CheckedDecision {
  authorId: string;
  position: number;
  title: string;
  choice: string;
  alternatives?: Alternative[];
  noAlternative?: string;
  reasoning: string;
  background?: string;
  // The first ref also keeps the text it resolved to (the passage the card shows) and that text's whole line count
  // edited: the user's plan edit changed what the ref names, so its hash is the pre-edit one
  refs: { ref: string; hash: string; text?: string; lines?: number; path?: string; line?: number; edited?: true }[];
  dependsOn: string[];
  renderAs?: RenderAs;
}

// How a card draws an item, by its first ref's scheme
const RENDER_AS: Record<string, RenderAs> = { call: 'call', comment: 'review_comment', thread: 'pr_comment', mockup: 'mockup' };

// A per-item approval's passage is its background: a call, a review comment, a PR thread
const SELF_EXPLAINING: ReadonlySet<RenderAs> = new Set(['call', 'review_comment', 'pr_comment']);

// Phrases that point at what the author saw and the card doesn't show
const CONTEXT_LEAKS = [
  /\bsteps? \d+(?:\s*(?:,|and|&)\s*\d+)*/i,
  /\b(?:rule|phase|round) \d+\b/i,
  /\b(?:step|file|draft|map|call|comment|thread|mockup):\S+/,
  /\bthe (?:approach|inputs?|envelope|proposal|job text)\b/i,
  /\bboundNote\b|\bartifacts\.\w|\$OUTPOST_\w/,
];

function contextLeak(fields: [string, string | undefined][]): { phrase: string; field: string } | undefined {
  for (const [field, text] of fields) {
    for (const re of CONTEXT_LEAKS) {
      const m = text?.match(re);
      if (m) return { phrase: m[0], field };
    }
  }
  return undefined;
}

// A ref whose target exists but selects nothing, refused with its own sentence
export interface RefMiss { miss: string }

// A file ref's text with the repo-relative path it was read from, and its first line when it names one
export interface Located { text: string; path: string; line?: number }

// The text a ref's hash is taken over, or undefined when it doesn't resolve
export type Resolve = (ref: string) => string | Located | RefMiss | undefined;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && Array.from(v).length <= max;

// Cut to PASSAGE_MAX bytes at a code point boundary
const cap = (s: string) => {
  const bytes = Buffer.from(s);
  if (bytes.length <= PASSAGE_MAX) return s;
  let end = PASSAGE_MAX;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
};

// An earlier stage's decision as the author sent it, with the refs it was accepted on
export interface CarriedDecision { decision: unknown; refs: CheckedDecision['refs'] }

// unchanged: a ref this submit leaves as it was, so a carried or resent decision keeps that ref's stored hash
// resent: a resent decision's refs as the previous version checked them; not in decisions, which would keep omitted ones and move positions
export interface Carried {
  decisions: CarriedDecision[];
  unchanged?: (ref: string) => boolean;
  resent?: (id: string) => CheckedDecision['refs'] | undefined;
}

export interface Checked { items: CheckedDecision[]; sent: CheckedDecision[]; warnings: string[] }

export interface Named { changed: Set<string>; reworded: Set<string> }

// Carried decisions are checked ahead of the submit's own; the limits and changed[]/reworded[] count only the submit's
export function checkDecisions(raw: unknown, resolve: Resolve, carried: Carried = { decisions: [] }, limits = DEFAULT_LIMITS): { error: string } | Checked {
  if (!Array.isArray(raw)) return { error: 'decisions must be an array.' };
  if (raw.length > limits.max) return { error: limits.overMessage };
  const items: CheckedDecision[] = [];
  const sent: CheckedDecision[] = [];
  const seen = new Set<string>();
  for (const [i, { decision: d, stored, resent }] of withCarried(carried.decisions, raw).entries()) {
    const n = i + 1;
    const r = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>;
    const id = r.id;
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(id)) return { error: `Decision ${n}: id must be 1-40 of a-z, 0-9 and -.` };
    if (seen.has(id)) return { error: `Two decisions are called \`${id}\`.` };
    seen.add(id);
    const at = `Decision ${n} (\`${id}\`)`;
    for (const [field, max] of [['title', 120], ['choice', 1000], ['reasoning', 2000]] as const) {
      if (!isText(r[field], max)) return { error: `${at}: ${field} must be a string of at most ${max} characters.` };
    }
    const alternatives = r.alternatives ?? undefined;
    const noAlternative = r.noAlternative ?? undefined;
    const altsOk = Array.isArray(alternatives) && alternatives.length >= 1 && alternatives.length <= 4
      && alternatives.every((a: unknown) => !!a && typeof a === 'object' && isText((a as Alternative).option, 300) && isText((a as Alternative).whyNot, 500));
    const noAltOk = isText(noAlternative, 200) && noAlternative.trim() !== '';
    if (alternatives === undefined ? !noAltOk : !altsOk || noAlternative !== undefined) {
      return { error: `${at}: give alternatives, or noAlternative with one line on why there is none.` };
    }
    const refs = r.refs;
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > 8 || !refs.every((x) => typeof x === 'string')) {
      return { error: `${at}: refs must list 1-8 refs.` };
    }
    const prior = stored ?? (resent ? carried.resent?.(id) : undefined);
    const hashed: CheckedDecision['refs'] = [];
    for (const ref of refs as string[]) {
      const got = resolve(ref);
      if (got === undefined) return { error: `${at}: \`${ref}\` doesn't resolve in this draft.` };
      if (typeof got !== 'string' && 'miss' in got) return { error: `${at}: ${got.miss}` };
      const kept = prior && carried.unchanged?.(ref) ? prior.find((s) => s.ref === ref) : undefined;
      if (kept && (hashed.length > 0 || kept.text !== undefined)) {
        hashed.push(hashed.length === 0 ? kept : { ref, hash: kept.hash, ...located(kept) });
        continue;
      }
      const text = typeof got === 'string' ? got : got.text;
      hashed.push({
        ref, hash: sha256(text), ...(typeof got === 'string' ? {} : located(got)),
        ...(hashed.length === 0 ? { text: cap(text), lines: text.split('\n').length } : {}),
      });
    }
    const dependsOn = r.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || !dependsOn.every((x) => typeof x === 'string')) return { error: `${at}: dependsOn must list decision ids.` };
    const renderAs = RENDER_AS[hashed[0]!.ref.split(':')[0]!];
    // A decision carried from a stored stage may predate background
    const needsContext = !stored && !(renderAs && SELF_EXPLAINING.has(renderAs));
    const background = r.background ?? undefined;
    if (needsContext || background !== undefined) {
      if (!isText(background, 600) || background.trim() === '') return { error: `${at}: background must be a string of at most 600 characters.` };
    }
    if (needsContext) {
      const leak = contextLeak([
        ['title', r.title as string], ['background', background as string], ['choice', r.choice as string], ['reasoning', r.reasoning as string],
        ...((alternatives as Alternative[] | undefined) ?? []).flatMap((a): [string, string][] => [['alternatives', a.option], ['alternatives', a.whyNot]]),
      ]);
      if (leak) return { error: `${at}: "${leak.phrase}" in ${leak.field} points at something the card doesn't show — say what it is.` };
    }
    const item: CheckedDecision = {
      authorId: id,
      position: n,
      title: r.title as string,
      choice: r.choice as string,
      ...(alternatives === undefined ? { noAlternative: noAlternative as string } : { alternatives: (alternatives as Alternative[]).map(({ option, whyNot }) => ({ option, whyNot })) }),
      reasoning: r.reasoning as string,
      ...(background !== undefined ? { background: background as string } : {}),
      refs: hashed,
      dependsOn: dependsOn as string[],
      ...(renderAs ? { renderAs } : {}),
    };
    items.push(item);
    if (resent) sent.push(item);
  }
  for (const d of items) {
    const missing = d.dependsOn.find((x) => !seen.has(x));
    if (missing !== undefined) return { error: `Decision ${d.position} depends on \`${missing}\`, which isn't in this draft.` };
  }
  const cycle = findCycle(items);
  if (cycle) return { error: `Decisions ${Math.min(...cycle)} and ${Math.max(...cycle)} depend on each other.` };
  return { items, sent, warnings: raw.length > limits.warnOver ? [`${raw.length} decisions: send only the forks the rest of the work is built on, riskiest first.`] : [] };
}

const located = (r: { path?: string; line?: number }) => ({ ...(r.path !== undefined ? { path: r.path } : {}), ...(r.line ? { line: r.line } : {}) });

// Earlier stages' decisions first, each replaced in place by the submit's version of it; then the submit's new ones
function withCarried(carried: CarriedDecision[], sent: unknown[]): { decision: unknown; stored?: CheckedDecision['refs']; resent: boolean }[] {
  const idOf = (d: unknown) => (d && typeof d === 'object' ? (d as { id?: unknown }).id : undefined);
  const carriedIds = new Set(carried.map((c) => idOf(c.decision)));
  const firstOf = (id: unknown) => sent.findIndex((d) => idOf(d) === id);
  // A repeated id stays in the list, so the duplicate check still names it
  return [
    ...carried.map((c) => {
      const at = firstOf(idOf(c.decision));
      return at < 0 ? { decision: c.decision, stored: c.refs, resent: false } : { decision: sent[at], stored: c.refs, resent: true };
    }),
    ...sent.filter((d, i) => !carriedIds.has(idOf(d)) || firstOf(idOf(d)) !== i).map((decision) => ({ decision, resent: true })),
  ];
}

// A revision's changed[] and reworded[]: ids of this submit's decisions[]
export function namedOrThrow(args: { changed?: unknown; reworded?: unknown }, items: CheckedDecision[]): Named {
  const ids = new Set(items.map((d) => d.authorId));
  const list = (field: 'changed' | 'reworded'): Set<string> => {
    const raw = args[field];
    if (raw === undefined) return new Set();
    if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) throw new Error(`${field} must list decision ids.`);
    const missing = raw.find((x) => !ids.has(x));
    if (missing !== undefined) throw new Error(`${field}[] names \`${missing}\`, which isn't in decisions[].`);
    return new Set(raw);
  };
  return { changed: list('changed'), reworded: list('reworded') };
}

// checkDecisions for a handler: the refusal is thrown, so the submit's transaction stores nothing
export function checkDecisionsOrThrow(raw: unknown, resolve: Resolve, carried?: Carried, limits?: Limits): Checked {
  const r = checkDecisions(raw, resolve, carried, limits);
  if ('error' in r) throw new Error(r.error);
  return r;
}

// The positions on the first back edge a depth-first walk finds, so a cycle is named by two of its decisions
function findCycle(items: CheckedDecision[]): [number, number] | undefined {
  const byId = new Map(items.map((d) => [d.authorId, d]));
  const state = new Map<string, 'walking' | 'done'>();
  const walk = (d: CheckedDecision): [number, number] | undefined => {
    state.set(d.authorId, 'walking');
    for (const dep of d.dependsOn) {
      const next = byId.get(dep)!;
      const s = state.get(dep);
      if (s === 'walking') return [d.position, next.position];
      if (s === undefined) {
        const hit = walk(next);
        if (hit) return hit;
      }
    }
    state.set(d.authorId, 'done');
    return undefined;
  };
  for (const d of items) {
    if (state.has(d.authorId)) continue;
    const hit = walk(d);
    if (hit) return hit;
  }
  return undefined;
}

export const anyOf = (...rs: Resolve[]): Resolve => (ref) => {
  for (const r of rs) {
    const text = r(ref);
    if (text !== undefined) return text;
  }
  return undefined;
};

// JSON with object keys sorted at every depth, so equal values hash equally
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}
