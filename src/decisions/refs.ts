import { posix } from 'node:path';
import { decodeHTMLStrict } from 'entities';
import GithubSlugger from 'github-slugger';
import { marked, type Token } from 'marked';
import { parse, serializeOuter, type DefaultTreeAdapterTypes as T } from 'parse5';
import { elements } from '../files/html-source.js';
import type { ProjectMap } from '../projects/map-model.js';
import { entityById } from '../projects/map-query.js';
import { mockupStates } from '../projects/mockups.js';
import type { DraftFile } from '../projects/project-draft.js';
import type { PinnedCall } from '../work/write-draft.js';
import { canonical, type Located, type Resolve } from './check.js';

// Each resolver answers undefined for a ref outside its scheme, so anyOf composes them

const normalise = (text: string) => text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');

// file:<path>, file:<path>#<heading-anchor> or file:<path>#L<a>-L<b>
export function fileResolver(files: DraftFile[]): (ref: string) => Located | undefined {
  const byPath = new Map(files.map((f) => [f.path, normalise(f.content)]));
  const sections = new Map<string, Map<string, { text: string; line: number }>>();
  return (ref) => {
    if (!ref.startsWith('file:')) return undefined;
    const [path, anchor, extra] = ref.slice('file:'.length).split('#') as [string, string | undefined, string | undefined];
    if (!path || extra !== undefined || anchor === '') return undefined;
    const text = byPath.get(path);
    if (text === undefined) return undefined;
    if (anchor === undefined) return { text, path };
    const range = /^L(\d+)-L(\d+)$/.exec(anchor);
    if (!range) {
      if (!/\.(md|markdown|mkd|mkdn|mdown|mdwn|mdtext)$/i.test(path)) return undefined;
      if (!sections.has(path)) sections.set(path, sectionsByAnchor(text));
      const s = sections.get(path)!.get(anchor);
      return s && { text: s.text, path, line: s.line };
    }
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const a = Number(range[1]);
    const b = Number(range[2]);
    return a >= 1 && b >= a && b <= lines.length ? { text: lines.slice(a - 1, b).join('\n'), path, line: a } : undefined;
  };
}

// draft: is a controller gate's whole markdown draft; draft:#<anchor> one of its sections
export function draftResolver(markdown: string): Resolve {
  const text = normalise(markdown);
  let sections: Map<string, { text: string }> | undefined;
  return (ref) => {
    if (ref === 'draft:') return text;
    const m = /^draft:#(.+)$/.exec(ref);
    if (!m) return undefined;
    sections ??= sectionsByAnchor(text);
    return sections.get(m[1]!)?.text;
  };
}

interface Heading { depth: number; anchor: string; from: number; to?: number }

// Each GitHub anchor's section source and the line it starts on; a nested heading's is its enclosing top-level block
function sectionsByAnchor(text: string): Map<string, { text: string; line: number }> {
  const frontMatter = /^---\n[\s\S]*?\n(?:---|\.\.\.)(?:\n|$)/.exec(text)?.[0].length ?? 0;
  const slugger = new GithubSlugger();
  const headings: Heading[] = [];
  const top: Heading[] = [];
  const visit = (token: Token, block: { from: number; to: number } | undefined, at: number) => {
    if (token.type === 'heading') {
      const h: Heading = { depth: token.depth as number, anchor: slugger.slug(plainText(token.tokens ?? [])), from: block?.from ?? at, to: block?.to };
      headings.push(h);
      if (!block) top.push(h);
      return;
    }
    const inner = { from: at, to: at + token.raw.length };
    const children = [...('tokens' in token && Array.isArray(token.tokens) ? token.tokens : []), ...('items' in token && Array.isArray(token.items) ? token.items : [])] as Token[];
    for (const child of children) visit(child, block ?? inner, at);
  };
  let at = frontMatter;
  for (const token of marked.lexer(text.slice(frontMatter))) {
    at = Math.max(at, text.indexOf(token.raw, at));
    visit(token, undefined, at);
    at += token.raw.length;
  }
  for (const [i, h] of top.entries()) h.to = top.slice(i + 1).find((n) => n.depth <= h.depth)?.from ?? text.length;
  const out = new Map<string, { text: string; line: number }>();
  for (const h of headings) out.set(h.anchor, { text: trimNewlines(text.slice(h.from, h.to)), line: text.slice(0, h.from).split('\n').length });
  return out;
}

const trimNewlines = (s: string) => {
  let end = s.length;
  while (end > 0 && s[end - 1] === '\n') end--;
  return s.slice(0, end);
};

// GFM's tagfilter shows these as text instead of HTML
const FILTERED_TAG = /^<\/?(script|title|style|textarea|iframe|xmp|noembed|noframes|plaintext)(?=[\s/>])/i;

// A heading's text as GitHub renders it: code spans verbatim, link text without targets, no HTML or images, entities decoded
function plainText(tokens: Token[]): string {
  return tokens.map((t) => {
    if (t.type === 'html') return FILTERED_TAG.test(t.raw) ? decodeEntities(t.raw) : '';
    if (t.type === 'image') return '';
    if (t.type === 'codespan') return t.text as string;
    if ('tokens' in t && Array.isArray(t.tokens) && t.tokens.length) return plainText(t.tokens as Token[]);
    return decodeEntities(String('text' in t ? t.text : ''));
  }).join('');
}

// Named references through entities; numeric ones as CommonMark reads them, with no Windows-1252 remapping
const decodeEntities = (s: string) =>
  s.split(/(&#(?:[xX][\da-fA-F]+|\d+);)/).map((part, i) => (i % 2 ? decodeNumeric(part) : decodeHTMLStrict(part))).join('');

// CommonMark: up to 7 decimal or 6 hex digits, else literal text; 0, surrogates and out-of-range code points become U+FFFD
function decodeNumeric(ref: string): string {
  const m = /^&#(?:[xX]([\da-fA-F]{1,6})|(\d{1,7}));$/.exec(ref);
  if (!m) return ref;
  const cp = m[1] ? parseInt(m[1], 16) : Number(m[2]);
  return String.fromCodePoint(cp === 0 || (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff ? 0xfffd : cp);
}

const opsOn = (ops: unknown[], ids: Record<string, string>, id: string) => ops.filter((o) => {
  const op = (o ?? {}) as { id?: unknown; tempId?: unknown };
  return op.id === id || (typeof op.tempId === 'string' && ids[op.tempId] === id);
});

// A map: ref no op of this delta touches: what an earlier stage hashed it on still stands
export const mapUntouched = (ops: unknown[], ids: Record<string, string>) => (ref: string): boolean =>
  ref.startsWith('map:') && opsOn(ops, ids, ref.slice('map:'.length)).length === 0;

// map:<id>: this submit's ops on that entity or concern (by id, or by a tempId issued as it), else it as the draft's map has it
export function mapResolver(ops: unknown[], ids: Record<string, string>, map: ProjectMap | undefined): Resolve {
  return (ref) => {
    if (!ref.startsWith('map:')) return undefined;
    const id = ref.slice('map:'.length);
    const on = opsOn(ops, ids, id);
    if (on.length) return canonical(on);
    if (!map) return undefined;
    const found = entityById(map, id)?.entity ?? map.concerns.find((c) => c.id === id);
    return found ? canonical(found) : undefined;
  };
}

// mockup:<path>#<selector>: the elements it matches, hashed with the page's CSS so a token change reopens the decision
export function mockupResolver(files: DraftFile[]): Resolve {
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  const docs = new Map<string, T.Document>();
  return (ref) => {
    if (!ref.startsWith('mockup:')) return undefined;
    const at = ref.indexOf('#');
    if (at < 0) return undefined;
    const path = ref.slice('mockup:'.length, at);
    const selector = ref.slice(at + 1);
    const html = byPath.get(path);
    if (!/\.html?$/i.test(path) || html === undefined || !selector.trim()) return undefined;
    const steps = parseSelector(selector);
    if (!steps) return { miss: `\`${selector}\` isn't a supported selector: use tag, #id, .class and [attr] or [attr="v"], joined by spaces or >.` };
    if (!docs.has(path)) docs.set(path, parse(html));
    const all = elements(docs.get(path)!);
    const matches = all.filter(matcher(steps));
    if (!matches.length) return { miss: `\`${selector}\` matches nothing in ${path}.` };
    return [...matches.map((el) => serializeOuter(el)), ...pageCss(all, posix.dirname(path), byPath)].join('\n');
  };
}

// <style> blocks, then each linked stylesheet from the draft (a remote or missing one by its href)
function pageCss(all: T.Element[], dir: string, byPath: Map<string, string>): string[] {
  const out: string[] = [];
  for (const el of all) {
    if (el.tagName === 'style') out.push(el.childNodes.map((c) => ('value' in c ? c.value : '')).join(''));
    const href = el.tagName === 'link' && attrNamed(el, 'rel')?.toLowerCase().split(/\s+/).includes('stylesheet') ? attrNamed(el, 'href')?.trim() : undefined;
    if (href === undefined) continue;
    out.push(/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(href) ? href : byPath.get(posix.join(dir, decoded(href.replace(/[?#].*$/, '')))) ?? href);
  }
  return out;
}

const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

interface Compound { tag?: string; id?: string; classes: string[]; attrs: { name: string; value?: string }[] }
interface Step { combinator: ' ' | '>'; compound: Compound }

const MAX_STEPS = 16;
const COMPOUND = /^([a-zA-Z][\w-]*|\*)?((?:#[\w-]+|\.[\w-]+|\[[\w-]+(?::[\w-]+)?(?:="[^"]*"|=[\w-]+)?\])*)/;
const PART = /#([\w-]+)|\.([\w-]+)|\[([\w-]+(?::[\w-]+)?)(?:="([^"]*)"|=([\w-]+))?\]/g;

// The subset authors need to point at a region: tag, #id, .class and [attr] or [attr="v"], joined by descendant or child
function parseSelector(selector: string): Step[] | undefined {
  const steps: Step[] = [];
  let rest = selector.trim();
  let combinator: Step['combinator'] = ' ';
  while (rest) {
    const m = COMPOUND.exec(rest);
    if (!m?.[0] || steps.length === MAX_STEPS) return undefined;
    const compound: Compound = { classes: [], attrs: [], ...(m[1] && m[1] !== '*' ? { tag: m[1].toLowerCase() } : {}) };
    for (const p of m[2]!.matchAll(PART)) {
      if (p[1] !== undefined) {
        if (compound.id !== undefined) return undefined;
        compound.id = p[1];
      } else if (p[2] !== undefined) compound.classes.push(p[2]);
      else compound.attrs.push({ name: p[3]!, ...(p[4] ?? p[5]) !== undefined ? { value: p[4] ?? p[5] } : {} });
    }
    steps.push({ combinator, compound });
    rest = rest.slice(m[0].length);
    if (!rest) break;
    const c = /^\s*>\s*|^\s+/.exec(rest);
    if (!c) return undefined;
    combinator = c[0].includes('>') ? '>' : ' ';
    rest = rest.slice(c[0].length);
    if (!rest) return undefined;
  }
  return steps.length ? steps : undefined;
}

// Tag-free from <body>, so SVG case can't differ and the renderer's <head> edits can't shift it
function bodyPath(el: T.Element): string | undefined {
  const hops: number[] = [];
  let node: T.Element = el;
  while (node.tagName !== 'body') {
    const parent = node.parentNode;
    if (!parent || !('tagName' in parent)) return undefined;
    hops.unshift(parent.childNodes.filter((c) => 'tagName' in c).indexOf(node) + 1);
    node = parent;
  }
  return ['body', ...hops.map((n) => `:nth-child(${n})`)].join(' > ');
}

// A selector's matches as body paths, and the state to render them in; undefined for a selector the ref grammar refuses
export function mockupMatches(html: string, selector: string): { paths: string[]; state?: string } | { miss: string } | undefined {
  const steps = parseSelector(selector);
  if (!steps) return undefined;
  // Scripting off, as the renderer runs: a <noscript> in <head> then parses as markup for both
  const found = elements(parse(html, { scriptingEnabled: false })).filter(matcher(steps)).flatMap((el) => {
    const path = bodyPath(el);
    return path === undefined ? [] : [{ el, path }];
  });
  if (!found.length) return { miss: `\`${selector}\` matches nothing in the page's body.` };
  const states = mockupStates(html).filter((s) => !/["\\]/.test(s));
  let state: string | undefined;
  for (let n: T.ParentNode | null = found[0]!.el; n && 'tagName' in n && state === undefined; n = n.parentNode) {
    const own = n.tagName === 'section' ? attrNamed(n, 'data-state') : undefined;
    if (own !== undefined && states.includes(own)) state = own;
  }
  state ??= states[0];
  return { paths: found.map((f) => f.path), ...(state !== undefined ? { state } : {}) };
}

// Right to left over ancestors, memoised per (element, step) so a descendant chain can't backtrack exponentially
function matcher(steps: Step[]): (el: T.Element) => boolean {
  const memo = new Map<T.Element, (boolean | undefined)[]>();
  const at = (el: T.Element, i: number): boolean => {
    const seen = memo.get(el)?.[i];
    if (seen !== undefined) return seen;
    let hit = matchesCompound(el, steps[i]!.compound);
    if (hit && i > 0) {
      hit = false;
      for (let p = el.parentNode; p && 'tagName' in p; p = p.parentNode) {
        if (at(p, i - 1)) {
          hit = true;
          break;
        }
        if (steps[i]!.combinator === '>') break;
      }
    }
    if (!memo.has(el)) memo.set(el, []);
    memo.get(el)![i] = hit;
    return hit;
  };
  return (el) => at(el, steps.length - 1);
}

// Names compare case-insensitively: parse5 keeps SVG's camelCase (linearGradient, viewBox) and splits prefix:name
const attrNamed = (el: T.Element, name: string) => {
  const want = name.toLowerCase();
  return el.attrs.find((a) => (a.prefix ? `${a.prefix}:${a.name}` : a.name).toLowerCase() === want)?.value;
};

function matchesCompound(el: T.Element, c: Compound): boolean {
  if (c.tag && el.tagName.toLowerCase() !== c.tag) return false;
  if (c.id !== undefined && attrNamed(el, 'id') !== c.id) return false;
  const classes = attrNamed(el, 'class')?.split(/\s+/) ?? [];
  return c.classes.every((k) => classes.includes(k)) && c.attrs.every((a) => {
    const v = attrNamed(el, a.name);
    return v !== undefined && (a.value === undefined || v === a.value);
  });
}

// step:<n> is the plan's n-th step; step:after-<n> the gap after it, hashed as its neighbours
export function stepResolver(steps: unknown[]): Resolve {
  // The server issues id afresh on every submit, and keepId only names the live step it carries over
  const content = steps.map((s) => {
    const { id: _id, keepId: _keepId, ...rest } = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
    return rest;
  });
  return (ref) => {
    const m = /^step:(after-)?(0|[1-9]\d*)$/.exec(ref);
    if (!m) return undefined;
    const n = Number(m[2]);
    if (!m[1]) return n >= 1 && n <= content.length ? canonical(content[n - 1]) : undefined;
    return n <= content.length ? canonical([content[n - 1] ?? null, content[n] ?? null]) : undefined;
  };
}

const nth = <V>(prefix: string, ref: string, list: V[] | undefined): V | undefined => {
  const m = new RegExp(`^${prefix}:([1-9]\\d*)$`).exec(ref);
  return m ? list?.[Number(m[1]) - 1] : undefined;
};

// call:<n> is the draft's n-th call, hashed as its command plus each file's content
export function callResolver(calls: PinnedCall[]): Resolve {
  return (ref) => {
    const c = nth('call', ref, calls);
    return c ? canonical({ ...(c.bash !== undefined ? { bash: c.bash } : { tool: c.tool }), files: c.files ?? {} }) : undefined;
  };
}

// thread:<id> is a PR review thread, hashed as its comments' bodies and the proposed reply
export function threadResolver(threads: Record<string, { comments: { body: string }[]; proposedReply: string }>): Resolve {
  return (ref) => {
    const m = /^thread:(.+)$/.exec(ref);
    const t = m && Object.hasOwn(threads, m[1]!) ? threads[m[1]!] : undefined;
    return t ? canonical({ comments: t.comments.map((c) => c.body), proposedReply: t.proposedReply }) : undefined;
  };
}

// The first call file holding a review payload ({comments: [...]}), as code.post-pr-review drafts it
export function reviewPayload(calls: PinnedCall[]): { call: number; comments: unknown[] } | undefined {
  for (const [call, c] of calls.entries()) {
    for (const content of Object.values(c.files ?? {})) {
      try {
        const payload = JSON.parse(content) as Record<string, unknown> | null;
        if (payload && Array.isArray(payload.comments)) return { call, comments: payload.comments };
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

export const isReviewComment = (c: unknown) => {
  const r = (c ?? {}) as Record<string, unknown>;
  return typeof r.path === 'string' && Number.isInteger(r.line) && (r.line as number) >= 1 && typeof r.body === 'string';
};

// comment:<n> is the n-th comment of the draft's review payload
export function commentResolver(calls: PinnedCall[]): Resolve {
  const comments = reviewPayload(calls)?.comments;
  return (ref) => {
    const c = nth('comment', ref, comments);
    return isReviewComment(c) ? canonical(c) : undefined;
  };
}
