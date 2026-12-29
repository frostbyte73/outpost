import type { DefaultTreeAdapterTypes as T } from 'parse5';

export const HTML_NS = 'http://www.w3.org/1999/xhtml';
export const SVG_NS = 'http://www.w3.org/2000/svg';
export const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

export interface Edit {
  start: number;
  end: number;
  text: string;
}
export interface Range {
  startOffset: number;
  endOffset: number;
}

// Pre-order, as a selector walk visits them; a <template>'s content follows the template itself. A stack, since MAX_TAGS allows nesting deeper than the call stack
export function elements(doc: T.Document): T.Element[] {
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
export function attr(el: T.Element, name: string): string | undefined {
  return el.attrs.find((a) => (a.prefix ? `${a.prefix}:${a.name}` : a.name) === name)?.value;
}

// An attribute's `name=value` range, measured from the source: parse5 ends it at the name when no space follows the value
export function attrRange(html: string, bom: number, loc: T.Element['sourceCodeLocation'], name: string): Range | undefined {
  const start = loc?.attrs?.[name]?.startOffset;
  const tagEnd = loc?.startTag?.endOffset;
  if (start === undefined || tagEnd === undefined) return undefined;
  const source = html.slice(start + bom, tagEnd + bom);
  const m = new RegExp(`^${name}[\\t\\n\\f\\r ]*=[\\t\\n\\f\\r ]*(?:"[^"]*"|'[^']*'|[^\\t\\n\\f\\r >]+)`, 'i').exec(source);
  return m ? { startOffset: start, endOffset: start + m[0].length } : undefined;
}

// `spans` sorted by start and never overlapping: whether [start, end) lies inside one of them
export function within(spans: { start: number; end: number }[], start: number, end: number): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.start <= start) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 && end <= spans[found]!.end;
}

export function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// One forward pass; at the same start an insertion goes ahead of a replacement
export function splice(html: string, edits: Edit[]): string {
  const parts: string[] = [];
  let pos = 0;
  for (const e of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) {
    parts.push(html.slice(pos, e.start), e.text);
    pos = e.end;
  }
  parts.push(html.slice(pos));
  return parts.join('');
}

// JS trim() and \s also take U+00A0 and U+FEFF, which URLs and CSS keep
export const isUrlSpace = (c: string) => c <= ' ';
export const isCssSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
export const isHtmlSpace = isCssSpace;
export const isHttpSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r';
export const HTML_SPACE = /[\t\n\f\r ]+/;

export function trimWith(s: string, isSpace: (c: string) => boolean): string {
  let start = 0;
  let end = s.length;
  while (start < end && isSpace(s[start]!)) start++;
  while (end > start && isSpace(s[end - 1]!)) end--;
  return s.slice(start, end);
}
