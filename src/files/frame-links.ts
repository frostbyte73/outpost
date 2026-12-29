import type { DefaultTreeAdapterTypes as T } from 'parse5';
import { attr, attrRange, escapeAttr, HTML_NS, HTML_SPACE, isHtmlSpace, isUrlSpace, MATHML_NS, SVG_NS, trimWith, within, type Edit } from './html-source.js';

// `removed(offset)`: whether an element starting there was cut out, alone or inside another
export type LinkCheck = { edits: Edit[]; delta: number; removed: (offset: number) => boolean } | { unsafe: 'srcdoc' | 'parse' | 'select' | 'mathml' };

const HINTS = new Set(['dns-prefetch', 'preconnect', 'prefetch', 'preload', 'modulepreload', 'prerender']);
const REMOVED_EQUIV = new Set(['refresh', 'x-dns-prefetch-control']);
const ANIMATIONS = new Set(['set', 'animate', 'animatetransform', 'animatemotion']);
const LINK_ATTRS = new Set(['href', 'xlink:href', 'target']);
// Quoted and followed by a space, so the source after it can't extend the value
const TARGET = ' target="_blank" ';
const TARGET_SELF = ' target="_self" ';
// A cut element leaves this behind, so the text on either side can't join into a tag
const CUT = '<!---->';
// parse5 drops every other tag inside <select>, but a customizable select renders them
const SELECT_CONTENT = new Set(['option', 'optgroup', 'hr']);
// Longer than any allowed name, so a prefix like <optgroupx> can't pass
const NAME_MAX = 9;
const isAlpha = (c: string | undefined) => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'));
const endsName = (c: string) => c === '/' || c === '>' || isHtmlSpace(c);

// Every start tag from a select to its </select>, or to the end without one (parse5 can end it at a dropped tag), must be option, optgroup or hr
function selectUnsafe(html: string, bom: number, all: T.Element[]): boolean {
  for (const el of all) {
    if (el.namespaceURI !== HTML_NS || el.tagName !== 'select') continue;
    const loc = el.sourceCodeLocation;
    if (!loc?.startTag) return true;
    const end = loc.endTag ? loc.endOffset + bom : html.length;
    for (let i = loc.startTag.endOffset + bom; i < end; i++) {
      if (html[i] !== '<' || !isAlpha(html[i + 1])) continue;
      let j = i + 1;
      while (j < html.length && j - i <= NAME_MAX && !endsName(html[j]!)) j++;
      if (!SELECT_CONTENT.has(html.slice(i + 1, j).toLowerCase())) return true;
    }
  }
  return false;
}

// Edits that stop an authored link, a resource hint or a refresh from reaching past the frame
export function linkEdits(html: string, bom: number, all: T.Element[], fragments = false): LinkCheck {
  if (selectUnsafe(html, bom, all)) return { unsafe: 'select' };
  const edits: Edit[] = [];
  const cut: { start: number; end: number }[] = [];
  const removed = (offset: number) => within(cut, offset, offset + 1);
  const seen = new Set<number>();
  for (const el of all) {
    const loc = el.sourceCodeLocation;
    if (!loc || seen.has(loc.startOffset) || removed(loc.startOffset)) continue;
    seen.add(loc.startOffset);
    const isHtml = el.namespaceURI === HTML_NS;
    const isSvg = el.namespaceURI === SVG_NS;
    const tag = el.tagName;
    if (isHtml && tag === 'iframe' && attr(el, 'srcdoc') !== undefined) return { unsafe: 'srcdoc' };
    // WebKit follows a MathML href and ignores its target
    if (el.namespaceURI === MATHML_NS && [attr(el, 'href'), attr(el, 'xlink:href')].some((h) => h !== undefined && !trimWith(h, isUrlSpace).startsWith('#'))) {
      return { unsafe: 'mathml' };
    }
    let href: string | undefined;
    if (isHtml && (tag === 'a' || tag === 'area')) href = attr(el, 'href');
    // <base target> doesn't reach an SVG <a>, so every one that leaves the page needs its own
    else if (isSvg && tag === 'a') href = attr(el, 'href') ?? attr(el, 'xlink:href');
    if (href !== undefined) {
      // Browsers match _self and _blank without stripping whitespace
      const target = attr(el, 'target')?.toLowerCase();
      const isFragment = (h: string | undefined) => h === undefined || trimWith(h, isUrlSpace).startsWith('#');
      // An engine might follow either of an SVG link's hrefs
      const fragment = isFragment(href) && (!isSvg || (isFragment(attr(el, 'href')) && isFragment(attr(el, 'xlink:href'))));
      let text: string | undefined;
      // The frame's URL is about:srcdoc, so a #fragment only scrolls; it still adds a history entry
      if (fragment && fragments) text = target === '_self' ? undefined : TARGET_SELF;
      // <base target="_blank"> covers an HTML link with no target of its own
      else text = (isSvg || target !== undefined) && target !== '_blank' ? TARGET : undefined;
      if (text === undefined) continue;
      const at = loc.startOffset + bom + 1 + tag.length;
      if (html.slice(at - tag.length - 1, at).toLowerCase() !== `<${tag}`) return { unsafe: 'parse' };
      // First, since browsers and parse5 both keep the first of a repeated attribute
      edits.push({ start: at, end: at, text });
      continue;
    }
    const rels = isHtml && tag === 'link' ? (attr(el, 'rel') ?? '').toLowerCase().split(HTML_SPACE) : [];
    if (rels.includes('stylesheet') && rels.some((r) => HINTS.has(r))) {
      const range = attrRange(html, bom, loc, 'rel');
      if (!range) return { unsafe: 'parse' };
      edits.push({ start: range.startOffset + bom, end: range.endOffset + bom, text: `rel="${escapeAttr(rels.filter((r) => r && !HINTS.has(r)).join(' '))}"` });
      continue;
    }
    // SMIL runs without scripts, and a link follows its animated href and target
    const remove = (rels.length && rels.some((r) => HINTS.has(r))) ||
      (isHtml && tag === 'meta' && REMOVED_EQUIV.has(trimWith(attr(el, 'http-equiv') ?? '', isHtmlSpace).toLowerCase())) ||
      (isSvg && ANIMATIONS.has(tag.toLowerCase()) && LINK_ATTRS.has(trimWith(attr(el, 'attributeName') ?? '', isHtmlSpace).toLowerCase()));
    if (remove) {
      edits.push({ start: loc.startOffset + bom, end: loc.endOffset + bom, text: CUT });
      let i = cut.length;
      while (i > 0 && cut[i - 1]!.start > loc.startOffset) i--;
      cut.splice(i, 0, { start: loc.startOffset, end: loc.endOffset });
    }
  }
  const delta = edits.reduce((sum, e) => sum + Buffer.byteLength(e.text) - Buffer.byteLength(html.slice(e.start, e.end)), 0);
  return { edits, delta, removed };
}
