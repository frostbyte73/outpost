import { posix } from 'node:path';
import { parse, type DefaultTreeAdapterTypes as T } from 'parse5';

// Takes a path already resolved against the referring file; undefined when it can't be served (outside the roots, missing, not a regular file, over maxBytes)
export type AssetLoader = (path: string, maxBytes: number) => Buffer | undefined;

export interface CssRef {
  start: number;
  end: number;
  kind: 'url' | 'import';
  ref: string;
  bad?: boolean;
}

const TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.css': 'text/css',
};
// Parsing cost grows with the square of nesting depth, so a page past this many start tags goes out as it is; mockups and reports have a few thousand
const MAX_TAGS = 20_000;
const HTML_NS = 'http://www.w3.org/1999/xhtml';

interface Range {
  startOffset: number;
  endOffset: number;
}
interface Edit {
  start: number;
  end: number;
  text: string;
}
const LISTED: Record<string, string[]> = {
  script: ['src'], iframe: ['src'], frame: ['src'], embed: ['src'], source: ['src', 'srcset'], video: ['src', 'poster'], audio: ['src'], track: ['src'],
  object: ['data'], input: ['src'], img: ['srcset'], link: ['imagesrcset'], body: ['background'], table: ['background'], thead: ['background'], tbody: ['background'],
  tfoot: ['background'], tr: ['background'], td: ['background'], th: ['background'],
};
// SVG elements that load their href; parse5 keeps one of href and xlink:href, so both are read from the source
const SVG_HREF = new Set(['image', 'use', 'feimage', 'script']);

// One self-contained document of at most budget bytes; html is undefined when it gives up, and the caller sends the original
export function inlineAssets(html: string, baseDir: string, loadAsset: AssetLoader, budget: number): { html?: string; blocked: string[] } {
  const blocked = new Set<string>();
  const inlined = new Set<string>();
  // Each path is read at most once per limit it could still pass: its bytes, or the largest limit it failed
  const loads = new Map<string, Buffer | number>();
  let used = Buffer.byteLength(html);
  // Bytes read and held, never refunded: `used` gives back what an unplaced edit cost, but the buffer stays in `loads`
  let read = 0;

  const loadOnce = (path: string, maxBytes: number): Buffer | undefined => {
    const prior = loads.get(path);
    if (Buffer.isBuffer(prior)) return prior.length <= maxBytes ? prior : undefined;
    const limit = Math.min(maxBytes, budget - read);
    if (limit <= 0 || (prior !== undefined && limit <= prior)) return undefined;
    const buf = loadAsset(path, limit);
    loads.set(path, buf ?? limit);
    if (buf) read += buf.length;
    return buf;
  };
  // A sheet is decoded once; one that can't be, or whose escapes could hide a ref, is remembered and never inlined
  const sheets = new Map<string, { text: string; size: number } | null>();
  const loadText = (path: string): string | undefined => {
    if (posix.extname(path).toLowerCase() !== '.css') return undefined;
    let sheet = sheets.get(path);
    if (sheet === undefined) {
      const buf = used < budget ? loadOnce(path, budget - used) : undefined;
      if (!buf) return undefined;
      const text = decodeSheet(buf);
      sheet = text === undefined || text.includes('\\') ? null : { text, size: buf.length };
      sheets.set(path, sheet);
    }
    if (!sheet || used + sheet.size > budget) return undefined;
    charge(sheet.size);
    return sheet.text;
  };
  const dataUri = (path: string): string | undefined => {
    const type = TYPES[posix.extname(path).toLowerCase()];
    const prefix = `data:${type};base64,`;
    const room = Math.floor(((budget - used - prefix.length) * 3) / 4);
    const buf = type && room > 0 ? loadOnce(path, room) : undefined;
    if (!buf) return undefined;
    const uri = prefix + buf.toString('base64');
    charge(uri.length);
    return uri;
  };
  // The refs inlined by the edit being built, and the bytes they cost, so they can be listed and refunded if that edit can't be placed
  let pending: string[] = [];
  let pendingCost = 0;
  function charge(bytes: number) {
    used += bytes;
    pendingCost += bytes;
  }
  // Every position's reference goes through here: undefined leaves it alone (data:, #fragment), null blocks it
  const inlineRef = <R>(raw: string, base: string, inline: (path: string) => R | undefined): R | null | undefined => {
    if (!isLoad(raw)) return undefined;
    const path = resolveRef(raw, base);
    const out = path === undefined ? undefined : inline(path);
    if (out === undefined) {
      blocked.add(raw);
      return null;
    }
    inlined.add(raw);
    pending.push(raw);
    return out;
  };
  // url()s become data: URIs in place; an @import is left as written and listed
  const inlineCss = (css: string, base: string, imports: boolean): string => {
    let out = '';
    let pos = 0;
    for (const r of cssRefs(css, imports)) {
      if (r.kind === 'import') {
        if (isLoad(r.ref)) blocked.add(r.ref);
        continue;
      }
      out += css.slice(pos, r.start);
      const uri = inlineRef(r.ref, base, (path) => (r.bad ? undefined : dataUri(path)));
      out += uri ? `url("${uri}")` : css.slice(r.start, r.end);
      pos = r.end;
    }
    return out + css.slice(pos);
  };

  const giveUp = () => ({ blocked: [...new Set([...blocked, ...inlined])] });
  if (tooManyTags(html)) return giveUp();
  // Edits are spliced in by source offset; a BOM would make the parser drop the doctype, so it is parsed without one and kept
  const bom = html.startsWith('﻿') ? 1 : 0;
  let all: T.Element[];
  try {
    // Without scripting, as the viewer renders it, so <noscript> content is markup
    all = elements(parse(html.slice(bom), { scriptingEnabled: false, sourceCodeLocationInfo: true }));
  } catch {
    return giveUp();
  }
  const isHtmlEl = (el: T.Element) => el.namespaceURI === HTML_NS;
  // Refs would resolve against the base, not the file; a srcdoc document's refs can't be reached; a policy could block the inlined styles and data: images
  if (all.some((el) => isHtmlEl(el) && ((el.tagName === 'base' && attr(el, 'href') !== undefined) || (el.tagName === 'iframe' && attr(el, 'srcdoc') !== undefined)))) {
    return giveUp();
  }
  const metas = all.filter((el) => isHtmlEl(el) && el.tagName === 'meta');
  const policy = (el: T.Element) => {
    const equiv = attr(el, 'http-equiv');
    return equiv !== undefined && trimWith(equiv, isHtmlSpace).toLowerCase() === 'content-security-policy';
  };
  if (metas.some(policy)) return giveUp();
  // UTF-8 spliced into a page declaring another charset decodes as that one; labels are read from the source tag (repeated attributes) and decoded values (character references)
  const declared = metas.flatMap((el) => {
    const tag = el.sourceCodeLocation?.startTag;
    const charset = attr(el, 'charset');
    return [
      ...(tag ? encodingLabels(html.slice(bom + tag.startOffset, bom + tag.endOffset), 'charset') : []),
      ...(charset !== undefined ? encodingLabels(`charset=${charset}`, 'charset') : []),
      ...encodingLabels(attr(el, 'content') ?? '', 'charset'),
    ];
  });
  if (notUtf8([...declared, ...prescanLabels(html, bom)])) return giveUp();
  // An element the parser moved ahead of one that starts earlier in the source (a <link> fostered out of a <table>) would land in a different place in the cascade if rewritten where its source sits
  // A formatting element parse5 reconstructed keeps its original's offset, so only an offset's first visit counts
  const located = [...new Set(all.flatMap((el) => (el.sourceCodeLocation ? [el.sourceCodeLocation.startOffset] : [])))];
  const displaced = new Set<number>();
  for (let i = located.length - 1, min = Infinity; i >= 0; i--) {
    if (located[i]! > min) displaced.add(located[i]!);
    min = Math.min(min, located[i]!);
  }
  const edits: Edit[] = [];
  // Lists the refs in `pending`, which no placed edit carried
  const unplaced = () => {
    for (const raw of pending) blocked.add(raw);
    used -= pendingCost;
    pending = [];
    pendingCost = 0;
  };
  // Places an edit built from the refs in `pending`; without a range it can't, and they are listed instead
  const edit = (range: Range | undefined, text: string) => {
    if (!range) return unplaced();
    edits.push({ start: range.startOffset + bom, end: range.endOffset + bom, text });
    pending = [];
    pendingCost = 0;
  };
  // An attribute's `name=value` range, measured from the source: parse5 ends it at the name when no space follows the value
  const attrRange = (loc: T.Element['sourceCodeLocation'], name: string): Range | undefined => {
    const start = loc?.attrs?.[name]?.startOffset;
    const tagEnd = loc?.startTag?.endOffset;
    if (start === undefined || tagEnd === undefined) return undefined;
    const source = html.slice(start + bom, tagEnd + bom);
    const m = new RegExp(`^${name}[\\t\\n\\f\\r ]*=[\\t\\n\\f\\r ]*(?:"[^"]*"|'[^']*'|[^\\t\\n\\f\\r >]+)`, 'i').exec(source);
    return m ? { startOffset: start, endOffset: start + m[0].length } : undefined;
  };
  // parse5 rebuilds a misnested formatting element with its original's location, so one source element can be visited twice
  const seen = new Set<number>();
  // CSS escapes can spell a url( or @import the scanner would miss, so a page whose own CSS holds a backslash goes out as it is
  let escaped = false;

  for (const el of all) {
    const loc = el.sourceCodeLocation;
    const tag = el.tagName.toLowerCase();
    const isHtml = isHtmlEl(el);
    const list = () => {
      const values: (string | undefined)[] = [];
      for (const name of LISTED[tag] ?? []) {
        const value = attr(el, name);
        // A srcset holds several candidates, any of which may load, so it is listed whole even when it starts with data:
        if ((name === 'srcset' || name === 'imagesrcset') && value) blocked.add(value);
        else values.push(value);
      }
      if (SVG_HREF.has(tag) && !isHtml) {
        const tagSource = loc?.startTag && html.slice(loc.startTag.startOffset + bom, loc.startTag.endOffset + bom);
        if (tagSource) for (const m of tagSource.matchAll(/[\t\n\f\r "'/](?:xlink:)?href[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+))/gi)) values.push(m[1] ?? m[2] ?? m[3]);
        values.push(attr(el, 'href'), attr(el, 'xlink:href'));
      }
      for (const value of values) if (value && isLoad(value)) blocked.add(value);
    };
    const style = attr(el, 'style');
    if (style?.includes('\\')) {
      escaped = true;
      break;
    }
    // An element the parser implied has no source to edit, so its refs are only listed
    if (!loc) {
      list();
      for (const r of cssRefs(style ?? '', false)) if (isLoad(r.ref)) blocked.add(r.ref);
      continue;
    }
    if (seen.has(loc.startOffset)) continue;
    seen.add(loc.startOffset);
    unplaced();
    list();
    const href = attr(el, 'href');
    const src = attr(el, 'src');
    // Inside <svg> or <math> these don't load or apply as they do in HTML, and their text can hold markup, so only HTML ones are inlined
    const moved = displaced.has(loc.startOffset);
    if (tag === 'link' && href && isHtml) {
      const rels = (attr(el, 'rel') ?? '').toLowerCase().split(HTML_SPACE);
      const charset = attr(el, 'charset');
      // Listed unless a <style> in its place applies the same way: not alternate, titled, disabled, styled, non-CSS or in another charset
      const isSheet = rels.includes('stylesheet') && !rels.includes('alternate') && attr(el, 'title') === undefined &&
        attr(el, 'disabled') === undefined && style === undefined && isCssType(attr(el, 'type'), isHttpSpace) &&
        (charset === undefined || trimWith(charset, isHtmlSpace).toLowerCase() === 'utf-8');
      const sheet = inlineRef(href, baseDir, (path) => {
        const text = isSheet && !moved ? loadText(path) : undefined;
        return text === undefined ? undefined : inlineCss(text, posix.dirname(path), true);
      });
      if (typeof sheet === 'string') {
        const media = attr(el, 'media');
        edit(loc, `<style${media ? ` media="${escapeAttr(media)}"` : ''}>${escapeStyle(sheet)}</style>`);
        continue;
      }
    } else if (tag === 'img' && src && isHtml) {
      // Checked before loading, so nothing is read for an edit that can't be placed
      const range = attrRange(loc, 'src');
      const uri = range ? inlineRef(src, baseDir, dataUri) : undefined;
      if (uri) edit(range, `src="${escapeAttr(uri)}"`);
      else if (!range && isLoad(src)) blocked.add(src);
    } else if (tag === 'style' && isHtml && isCssType(attr(el, 'type'), isHtmlSpace)) {
      // <style> is raw text in HTML, so the source slice is exactly its CSS
      const start = loc.startTag?.endOffset;
      // Without an end tag it runs to the end of the document
      const end = loc.endTag?.startOffset ?? html.length - bom;
      if (start !== undefined) {
        const text = html.slice(start + bom, end + bom);
        if (text.includes('\\')) {
          escaped = true;
          break;
        }
        const out = inlineCss(text, baseDir, true);
        if (out !== text) edit({ startOffset: start, endOffset: end }, escapeStyle(out));
      }
    } else if (tag === 'style' && !isHtml) {
      // An SVG <style> isn't rewritten, so its loads are only listed; foreign content parses tags inside it, so only its direct text is CSS
      if (el.childNodes.some((child) => child.nodeName !== '#text')) {
        escaped = true;
        break;
      }
      const text = el.childNodes.map((child) => (child as T.TextNode).value).join('');
      if (text.includes('\\')) {
        escaped = true;
        break;
      }
      for (const r of cssRefs(text, true)) if (isLoad(r.ref)) blocked.add(r.ref);
    }
    if (style) {
      const range = attrRange(loc, 'style');
      // A declaration list has no @import
      const out = range ? inlineCss(style, baseDir, false) : style;
      if (out !== style) edit(range, `style="${escapeAttr(out)}"`);
      else if (!range) for (const r of cssRefs(style, false)) if (isLoad(r.ref)) blocked.add(r.ref);
    }
  }
  if (escaped) return giveUp();
  unplaced();

  const spliced = splice(html, edits);
  // The prescan reads the output, where an inlined sheet's text can now hold a label of its own
  if (Buffer.byteLength(spliced) > budget || notUtf8(prescanLabels(spliced, bom))) return giveUp();
  return { html: spliced, blocked: [...blocked] };
}

// Pre-order, as a selector walk visits them; a <template>'s content follows the template itself. A stack, since MAX_TAGS allows nesting deeper than the call stack
function elements(doc: T.Document): T.Element[] {
  const out: T.Element[] = [];
  const stack: T.ChildNode[] = [...doc.childNodes].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (!('tagName' in node)) continue;
    out.push(node);
    // Only an HTML <template> has content; a foreign one keeps its children
    const parent = node.nodeName === 'template' && node.namespaceURI === HTML_NS ? (node as T.Template).content : node;
    for (let i = parent.childNodes.length - 1; i >= 0; i--) stack.push(parent.childNodes[i]!);
  }
  return out;
}

// parse5 splits a foreign attribute into prefix and name (xlink:href is prefix xlink, name href)
function attr(el: T.Element, name: string): string | undefined {
  return el.attrs.find((a) => (a.prefix ? `${a.prefix}:${a.name}` : a.name) === name)?.value;
}

// What the browser's byte prescan reads: the first 1024 characters, finishing a tag that straddles the end, and a leading XML declaration
function prescanLabels(html: string, from: number): string[] {
  let end = from + 1024;
  if (html.lastIndexOf('<', end - 1) > html.lastIndexOf('>', end - 1)) {
    const close = html.indexOf('>', end);
    end = close < 0 ? html.length : close + 1;
  }
  const head = html.slice(from, end);
  return [...encodingLabels(head, 'charset'), ...encodingLabels(/^<\?xml[^>]*>/i.exec(head)?.[0] ?? '', 'encoding')];
}

function notUtf8(labels: string[]): boolean {
  return labels.some((c) => c !== '' && !/^utf-?8$/i.test(c));
}

function tooManyTags(html: string): boolean {
  let n = 0;
  for (const _ of html.matchAll(/<[A-Za-z]/g)) if (++n > MAX_TAGS) return true;
  return false;
}

// One forward pass; at the same start an insertion goes ahead of a replacement
function splice(html: string, edits: Edit[]): string {
  const parts: string[] = [];
  let pos = 0;
  for (const e of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) {
    parts.push(html.slice(pos, e.start), e.text);
    pos = e.end;
  }
  parts.push(html.slice(pos));
  return parts.join('');
}

function resolveRef(raw: string, base: string): string | undefined {
  // CSS reads a NUL as U+FFFD and a control in an unquoted url as a bad url, so a ref holding one isn't trimmed into another file
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(raw)) return undefined;
  const ref = trimWith(raw, isUrlSpace);
  // The URL parser drops an inner tab or newline, and an encoded slash would be resolved here though a browser keeps it one name
  if (/[\t\n\r]|%2f|%5c/i.test(ref)) return undefined;
  // A data: URI holds the whole file, so a #fragment naming a part of it (an SVG symbol or filter) can't be kept
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//') || ref.includes('\\') || ref.includes('#')) return undefined;
  let path: string;
  try {
    const cut = ref.indexOf('?');
    path = decodeURIComponent(cut < 0 ? ref : ref.slice(0, cut));
  } catch {
    return undefined;
  }
  if (!path) return undefined;
  return path.startsWith('/') ? posix.normalize(path) : posix.join(base, path);
}

// A <link> type is a MIME type, trimmed of HTTP whitespace only; a <style> type is trimmed of HTML whitespace
function isCssType(type: string | undefined, isSpace: (c: string) => boolean): boolean {
  const t = type && trimWith(type, isSpace).toLowerCase();
  return !t || t === 'text/css';
}

function isLoad(ref: string): boolean {
  return !/^(data:|#)/i.test(trimWith(ref, isUrlSpace));
}

// JS trim() and \s also take U+00A0 and U+FEFF, which URLs and CSS keep
const isUrlSpace = (c: string) => c <= ' ';
const isCssSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const isHtmlSpace = isCssSpace;
const isHttpSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r';
const HTML_SPACE = /[\t\n\f\r ]+/;

// Every `<key>=` label in text, read leniently enough that no browser finds a label where this finds none: controls, spaces and quotes before it are skipped
function encodingLabels(text: string, key: 'charset' | 'encoding'): string[] {
  const pattern = new RegExp(`${key}[\\x00-\\x20]*=[\\x00-\\x20"';>]*([^\\x00-\\x20"';>]*)`, 'gi');
  return [...text.matchAll(pattern)].map((m) => m[1]!);
}

function trimWith(s: string, isSpace: (c: string) => boolean): string {
  let start = 0;
  let end = s.length;
  while (start < end && isSpace(s[start]!)) start++;
  while (end > start && isSpace(s[end - 1]!)) end--;
  return s.slice(start, end);
}

// A sheet is inlined only when it is UTF-8, as a browser would decode it by its own BOM or @charset
function decodeSheet(buf: Buffer): string | undefined {
  if ((buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe)) return undefined;
  let text: string;
  try {
    // Drops a UTF-8 BOM, which inside <style> would cling to the first rule
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return undefined;
  }
  const charset = /^@charset "([^"]*)";/i.exec(text)?.[1];
  return charset && charset.toLowerCase() !== 'utf-8' ? undefined : text;
}

function escapeStyle(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style');
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// url() and @import refs outside comments and strings; an @import counts only as a statement of its own in the prelude, and a ref with a backslash comes back bad
export function cssRefs(css: string, imports = true): CssRef[] {
  const out: CssRef[] = [];
  let preludeOver = false;
  // Whether the next token starts a statement, as an @import must
  let statement = true;
  let i = 0;
  while (i < css.length) {
    const c = css[i]!;
    if (c === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2);
      i = close < 0 ? css.length : close + 2;
      continue;
    }
    if (isCssSpace(c)) {
      i++;
      continue;
    }
    // A sheet's top level drops <!-- and -->, left over from hiding <style> from old browsers
    if (css.startsWith('<!--', i) || css.startsWith('-->', i)) {
      i += css[i] === '<' ? 4 : 3;
      continue;
    }
    const starts = statement;
    statement = c === ';';
    if (c === '\\') {
      // An escape outside a string is part of an identifier, never a quote or a url(, and so is the rest of that identifier
      for (i += 2; i < css.length && (css[i] === '\\' || /[\w\-\u0080-￿]/.test(css[i]!)); i += css[i] === '\\' ? 2 : 1);
    } else if (c === '"' || c === "'") {
      i = readString(css, i).end;
    } else if (c === '{') {
      preludeOver = true;
      i++;
    } else if (isUrlAt(css, i)) {
      const u = readUrl(css, i);
      out.push(ref(i, u.end, 'url', u.ref, u.bad));
      i = u.end;
    } else if (c === '@') {
      let end = i + 1;
      while (end < css.length && /[\w-]/.test(css[end]!)) end++;
      const name = css.slice(i + 1, end).toLowerCase();
      const j = skipGap(css, end);
      if (name !== 'import' || !imports || preludeOver || !starts) {
        if (name !== 'import' && name !== 'charset' && name !== 'layer') preludeOver = true;
        // An @import browsers ignore loads nothing, so its url() isn't a reference
        i = name === 'import' && isUrlAt(css, j) ? readUrl(css, j).end : end;
        continue;
      }
      const u = css[j] === '"' || css[j] === "'" ? readString(css, j) : isUrlAt(css, j) ? readUrl(css, j) : undefined;
      if (!u) {
        i = j;
        continue;
      }
      out.push(ref(i, u.end, 'import', u.ref, u.bad));
      i = u.end;
    } else {
      i++;
    }
  }
  return out;
}

function ref(start: number, end: number, kind: CssRef['kind'], text: string, bad: boolean): CssRef {
  return { start, end, kind, ref: text, ...(bad || text.includes('\\') ? { bad: true } : {}) };
}

// Not when it ends a longer name, such as myurl(, @url(, #url( or one with a non-ASCII or escaped character before it
function isUrlAt(css: string, i: number): boolean {
  return css.slice(i, i + 4).toLowerCase() === 'url(' && !/[\w\-@#\\\u0080-￿]/.test(css[i - 1] ?? '');
}

function skipSpace(css: string, i: number): number {
  while (i < css.length && isCssSpace(css[i]!)) i++;
  return i;
}

function skipGap(css: string, i: number): number {
  for (i = skipSpace(css, i); css.startsWith('/*', i); i = skipSpace(css, i)) {
    const close = css.indexOf('*/', i + 2);
    i = close < 0 ? css.length : close + 2;
  }
  return i;
}

// An unescaped newline ends a string as a bad one, as CSS does, so a stray quote can't swallow the rest of the sheet
function readString(css: string, i: number): { ref: string; end: number; bad: boolean } {
  const quote = css[i];
  for (let j = i + 1; j < css.length; j++) {
    if (css[j] === '\\') j++;
    else if (css[j] === quote) return { ref: css.slice(i + 1, j), end: j + 1, bad: false };
    else if (css[j] === '\n' || css[j] === '\r' || css[j] === '\f') return { ref: css.slice(i + 1, j), end: j, bad: true };
  }
  return { ref: css.slice(i + 1), end: css.length, bad: true };
}

function readUrl(css: string, i: number): { ref: string; end: number; bad: boolean } {
  const j = skipSpace(css, i + 4);
  if (css[j] === '"' || css[j] === "'") {
    const s = readString(css, j);
    const k = skipSpace(css, s.end);
    if (css[k] === ')') return { ref: s.ref, end: k + 1, bad: s.bad };
    const close = css.indexOf(')', s.end);
    return { ref: s.ref, end: close < 0 ? css.length : close + 1, bad: true };
  }
  const close = css.indexOf(')', j);
  if (close < 0) return { ref: trimWith(css.slice(j), isCssSpace), end: css.length, bad: true };
  const ref = trimWith(css.slice(j, close), isCssSpace);
  // CSS reads an unquoted URL with inner whitespace, a quote or a ( as a bad url, which loads nothing
  return { ref, end: close + 1, bad: /[\t\n\f\r "'(\x00-\x08\x0b\x0e-\x1f\x7f]/.test(ref) };
}
