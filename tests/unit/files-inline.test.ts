import { expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cssRefs, inlineAssets } from '../../src/files/inline.js';
import { readRootsAsset } from '../../src/files/read.js';

it('finds url() and @import references outside comments and strings, and marks the forms it does not inline', () => {
  const found = (css: string, imports?: boolean) =>
    cssRefs(css, imports).map(({ kind, ref, bad }) => ({ kind, ref, ...(bad ? { bad } : {}) }));
  expect(found('a{background:url(a.png)}')).toEqual([{ kind: 'url', ref: 'a.png' }]);
  expect(found('a{background:url( "b c.png" )}')).toEqual([{ kind: 'url', ref: 'b c.png' }]);
  expect(found("a{background:URL('d.png')}")).toEqual([{ kind: 'url', ref: 'd.png' }]);
  expect(found('@import "e.css";')).toEqual([{ kind: 'import', ref: 'e.css' }]);
  expect(found('@import url(f.css);')).toEqual([{ kind: 'import', ref: 'f.css' }]);
  expect(found('@import"g.css";@import /* c */ "h.css" /* d */;')).toEqual([{ kind: 'import', ref: 'g.css' }, { kind: 'import', ref: 'h.css' }]);
  expect(found('a{background:url(j\\29.png)}')).toEqual([{ kind: 'url', ref: 'j\\29.png', bad: true }]);
  expect(found('/* url(x.png) */ a{content:"url(y.png)"} b{grid-area:myurl(z)}')).toEqual([]);
  // A stray quote ends at the newline, as in CSS, rather than swallowing what follows
  expect(found('a{content:"oops\n} b{background:url(k.png)}')).toEqual([{ kind: 'url', ref: 'k.png' }]);
  // Browsers ignore @import after a rule and in a declaration list
  expect(found('a{} @import "l.css";')).toEqual([]);
  expect(found('@import "m.css";', false)).toEqual([]);
  // ...and one that isn't a statement of its own, whose url() then isn't a reference either
  expect(found('@charset "utf-8" @import url(n.css);')).toEqual([]);
  // The legacy <!-- --> around a <style>'s text doesn't end the prelude
  expect(found('<!-- @import "p.css"; -->')).toEqual([{ kind: 'import', ref: 'p.css' }]);
  // An escaped quote outside a string is part of a selector, not the start of one
  expect(found('.a\\"b{background:url(o.png)}')).toEqual([{ kind: 'url', ref: 'o.png' }]);
});

it('splices into the original, keeping a BOM, a legacy doctype and entities byte for byte', () => {
  const head = '﻿<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd"><html><head>';
  const tail = '</head><body>&amp; &nbsp;</body></html>';
  const out = inlineAssets(`${head}<link rel="stylesheet" href="a.css">${tail}`, '/p', () => Buffer.from('p{}'), 1e6);
  expect(out.html).toBe(`${head}<style>p{}</style>${tail}`);
});

it('inlines <style> url()s, lists <script src>, and keeps escaped <noscript> text as text', () => {
  const html =
    '<html><head><style>p{background:url(bg.png)}</style><script src="app.js"></script></head>' +
    '<body><noscript>&lt;img src="https://x/y.png"&gt;</noscript></body></html>';
  const out = inlineAssets(html, '/p', (path) => (path === '/p/bg.png' ? Buffer.from('png') : undefined), 1e6);
  expect(out.html).toContain('url("data:image/png;base64,cG5n")');
  expect(out.html).toContain('<noscript>&lt;img src="https://x/y.png"&gt;</noscript>');
  expect(out.blocked).toEqual(['app.js']);
});

it('rewrites an attribute with no space before the next one without touching its neighbour', () => {
  const out = inlineAssets('<img src="a.png"alt="x">', '/p', () => Buffer.from('png'), 1e6);
  expect(out).toEqual({ html: '<img src="data:image/png;base64,cG5n"alt="x">', blocked: [] });
});

it('lists an @import and leaves it as written while the rest of the sheet is inlined', () => {
  const out = inlineAssets('<style>@import "a.css"; body{background:url(bg.png)}</style>', '/p', () => Buffer.from('png'), 1e6);
  expect(out).toEqual({ html: '<style>@import "a.css"; body{background:url("data:image/png;base64,cG5n")}</style>', blocked: ['a.css'] });
});

it('sends the original bytes for any charset label a browser could read as non-UTF-8, and still inlines the usual declarations', () => {
  const link = '<link rel="stylesheet" href="a.css">';
  const inline = (html: string, sheet = 'p{}') => {
    const out = inlineAssets(html, '/p', () => Buffer.from(sheet), 1e6);
    return out.html !== undefined && out.html !== html;
  };
  const pad = `<title>${'x'.repeat(1100)}</title>`;
  expect(inline(`<meta charset="" charset="shift_jis">${link}`)).toBe(false);
  expect(inline(`<meta http-equiv="content-type" content="text/html; charset&#61;shift_jis">${link}`)).toBe(false);
  expect(inline(`<meta charset=" windows-1252 ">${link}`)).toBe(false);
  expect(inline(`${pad}<meta charset="windows-1252">${link}`)).toBe(false);
  // The sheet's own text lands in the output's first 1024 bytes
  expect(inline(link, '/* <meta charset="iso-8859-2"> */ p{}')).toBe(false);
  expect(inline(`<meta charset="utf-8">${link}`)).toBe(true);
  expect(inline(`<meta charset=utf-8>${link}`)).toBe(true);
  expect(inline(`<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />${link}`)).toBe(true);
  expect(inline(`<meta name="viewport" content="width=device-width, initial-scale=1">${link}`)).toBe(true);
});

it('leaves a stylesheet <link> inside <svg> alone, since it loads nothing there', () => {
  const out = inlineAssets('<svg><link rel="stylesheet" href="a.css"/></svg>', '/p', () => Buffer.from('p{color:red}'), 1e6);
  expect(out.html).toContain('href="a.css"');
  expect(out.html).not.toContain('color:red');
});

it('inlines an asset inside the roots and lists a symlink that leads out of them', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'inline-roots-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'inline-outside-')));
  try {
    writeFileSync(join(dir, 'in.png'), 'png');
    writeFileSync(join(outside, 'secret.png'), 'secret');
    symlinkSync(join(outside, 'secret.png'), join(dir, 'escape.png'));
    const roots = { cwd: dir, dirs: [dir], files: new Set<string>() };
    const out = inlineAssets('<img src="in.png"><img src="escape.png">', dir, (p, max) => readRootsAsset(roots, p, max), 1e6);
    expect(out.html).toBe('<img src="data:image/png;base64,cG5n"><img src="escape.png">');
    expect(out.blocked).toEqual(['escape.png']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

it('puts target=_blank first on every link that could navigate the frame, and leaves the rest alone', () => {
  const rewritten = [
    '<a href=x target=_self>', '<a href=x target=" _TOP ">', '<area href=x target=_parent>', '<a href=x target="">', '<a href=x target>',
    '<iframe name=f></iframe><a href=x target=f>', '<a href="\x01https://e" target=_self>', '<svg><a href="x">s</a></svg>', '<svg><a xlink:href="x">t</a></svg>',
    '<svg><a href="#s">u</a></svg>', '<a href=" \t#top" target=_self>',
  ];
  const kept = ['<a href=x target=_blank target=_self>', '<a href=y>', '<a href=#top>'];
  for (const page of rewritten) {
    const out = inlineAssets(page, '/p', () => undefined, 1e6);
    expect(out.html).toBe(page.replace(/<(a|area) /, '<$1 target="_blank"  '));
    expect(out.skipped).toBeUndefined();
  }
  for (const page of kept) expect(inlineAssets(page, '/p', () => undefined, 1e6).html).toBe(page);
  // parse5 reopens the <a> in the second <p> with the first one's location
  const reopened = inlineAssets('<p><a href=m target=_self>q</p><p>r</p>', '/p', () => undefined, 1e6).html!;
  expect(reopened.split('target="_blank"').length - 1).toBe(1);
});

it('with fragments, puts target=_self first on every #link and only on those', () => {
  // A padded target is a window name to the browser, not _self
  const pages = ['<a href=" \t#x">', '<a target=foo href=#x>', '<area href=#x>', '<svg><a href="#s">u</a></svg>', '<a href=#x target=" _SELF">'];
  for (const page of pages) {
    const out = inlineAssets(page, '/p', () => undefined, 1e6, true, true).html!;
    expect(out).toBe(page.replace(/<(a|area) /, '<$1 target="_self"  '));
    expect(inlineAssets(out, '/p', () => undefined, 1e6, true, true).html).toBe(out);
  }
  expect(inlineAssets('<a href=#x target=_SELF>', '/p', () => undefined, 1e6, true, true).html).toBe('<a href=#x target=_SELF>');
  expect(inlineAssets('<a href=x target=_self>', '/p', () => undefined, 1e6, true, true).html).toBe('<a target="_blank"  href=x target=_self>');
  expect(inlineAssets('<svg><a href="#s" xlink:href="https://e">u</a></svg>', '/p', () => undefined, 1e6, true, true).html)
    .toBe('<svg><a target="_blank"  href="#s" xlink:href="https://e">u</a></svg>');
  expect(inlineAssets('<base href="https://e/"><a href=#x>', '/p', () => undefined, 1e6, true, true))
    .toMatchObject({ html: '<base href="https://e/"><a target="_self"  href=#x>', skipped: 'base' });
});

it('inserts a target that the markup after it cannot run into', () => {
  // Unquoted, `_blank/x="` would be one value and the `>` in the quotes would end the tag, exposing the meta
  const hidden = '/x="><meta http-equiv=refresh content=0;url=https://e>"';
  for (const page of [`<a${hidden} href=x target=_self>go</a>`, `<svg><a${hidden} href=x>go</a></svg>`]) {
    const out = inlineAssets(page, '/p', () => undefined, 1e6).html!;
    expect(out).toBe(page.replace('<a/', '<a target="_blank" /'));
    expect(inlineAssets(out, '/p', () => undefined, 1e6).html).toBe(out);
  }
});

it('renders nothing when an edit would change how the rest of the page parses', () => {
  // The <meta> breaks out of the <svg>, making <style> raw text; cut, it leaves <style> in the SVG and its <a> live
  expect(inlineAssets('<svg><meta http-equiv=refresh><style><p><a href=https://e target=_self>go', '/p', () => undefined, 1e6)).toEqual({ blocked: [], skipped: 'parse' });
});

it('renders nothing with a MathML link, which WebKit follows whatever its target', () => {
  for (const page of ['<math><mi href="https://e">x</mi></math>', '<math><mi href="#a" xlink:href="https://e">x</mi></math>']) {
    expect(inlineAssets(page, '/p', () => undefined, 1e6)).toEqual({ blocked: [], skipped: 'mathml' });
  }
  expect(inlineAssets('<math><mi href="#a">x</mi></math>', '/p', () => undefined, 1e6).skipped).toBeUndefined();
});

it('keeps the link fix when inlining gives up, and renders nothing it could not check', () => {
  const link = '<a href=x target=_self>';
  const fixed = '<a target="_blank"  href=x target=_self>';
  const policy = '<meta http-equiv=Content-Security-Policy content=x>';
  expect(inlineAssets(policy + link, '/p', () => undefined, 1e6)).toEqual({ html: policy + fixed, blocked: [], skipped: 'policy' });
  expect(inlineAssets(`<base href="https://e/">${link}`, '/p', () => undefined, 1e6)).toMatchObject({ html: `<base href="https://e/">${fixed}`, skipped: 'base' });
  expect(inlineAssets(link, '/p', () => undefined, 1e6, false)).toMatchObject({ html: fixed, skipped: 'encoding' });
  expect(inlineAssets('<iframe srcdoc="<a href=x>"></iframe>', '/p', () => undefined, 1e6)).toEqual({ blocked: [], skipped: 'srcdoc' });
});

it('charges the link edits to the budget before any asset', () => {
  const page = '<svg><a href="x">x</a></svg><img src="a.png">';
  const linked = page.replace('<a ', '<a target="_blank"  ');
  const uri = 'data:image/png;base64,cG5n';
  const fits = Buffer.byteLength(linked) + uri.length;
  const at = (budget: number) => inlineAssets(page, '/p', (_, max) => (max >= 3 ? Buffer.from('png') : undefined), budget);
  expect(at(fits)).toEqual({ html: linked.replace('a.png', uri), blocked: [] });
  expect(at(fits - 1)).toEqual({ html: linked, blocked: ['a.png'] });
  expect(at(Buffer.byteLength(page))).toEqual({ html: linked, blocked: [], skipped: 'size' });
});

it('drops resource hints and refreshes rather than listing them', () => {
  const page = '<link rel=preconnect href=https://e><link rel="DNS-Prefetch" href=//e><meta http-equiv=refresh content="0;url=https://e">' +
    '<link rel="preload stylesheet" href=a.css>';
  expect(inlineAssets(page, '/p', () => Buffer.from('p{}'), 1e6)).toEqual({ html: '<!----><!----><!----><style>p{}</style>', blocked: [] });
  const kept = inlineAssets('<meta http-equiv=X-DNS-Prefetch-Control content=on><link rel="stylesheet preconnect" href="https://e/x.css">', '/p', () => undefined, 1e6);
  expect(kept.html).toBe('<!----><link rel="stylesheet" href="https://e/x.css">');
  // A quote in a rewritten rel would otherwise close it and open a link nothing checked
  const quoted = `<link rel='stylesheet preload x"><a/href="https://e/"/target="_self">go' href=missing.css>`;
  expect(inlineAssets(quoted, '/p', () => undefined, 1e6).html).toBe(
    '<link rel="stylesheet x&quot;><a/href=&quot;https://e/&quot;/target=&quot;_self&quot;>go" href=missing.css>',
  );
  // A cut that left nothing would join `<` and the text after it into a link
  expect(inlineAssets('<<link rel=preconnect>a href=x target=_self>go', '/p', () => undefined, 1e6).html).toBe('<<!---->a href=x target=_self>go');
});

it('cuts out an SVG animation that would retarget a link, with everything inside it', () => {
  const page = (anim: string, a = '<a') => `<svg>${a} href="#x">${anim}<text>t</text></a></svg>`;
  for (const anim of ['<set attributeName="href" to="https://e"/>', '<animate attributeName="target" values="_self"><a href="y"></a></animate>']) {
    expect(inlineAssets(page(anim), '/p', () => undefined, 1e6).html).toBe(page('<!---->', '<a target="_blank" '));
  }
});

it('renders a <select> holding only option, optgroup and hr, and nothing from one holding any other tag, which parse5 drops and a customizable select shows', () => {
  const rendered = ['<select><optgroup label=g><option>a<hr><option>b</optgroup></select>', '<select><option>a', '<p>selected</p><selectx>'];
  for (const page of rendered) expect(inlineAssets(page, '/p', () => undefined, 1e6).skipped).toBeUndefined();
  const refused = [
    '<select><option>a<div>b</div></select>',
    '<select><option>a<div><a href=https://e/ target=_self>go</a>',
    // parse5 ends this select at the dropped <a>, its last token before EOF
    '<div><template shadowrootmode=open><select><option>a<a href=https://e/ target=_self>go',
  ];
  for (const page of refused) expect(inlineAssets(page, '/p', () => undefined, 1e6)).toEqual({ blocked: [], skipped: 'select' });
});

it('scans each select once rather than the whole page per select', () => {
  const page = `<select><option>${'x'.repeat(100)}</select>`.repeat(9_000);
  expect(inlineAssets(page, '/p', () => undefined, 1e7).skipped).toBeUndefined();
});

it('does not blame the assets for a charset label the link edits pulled into the prescan window', () => {
  const page = `<meta http-equiv=refresh content="${'0'.repeat(1100)}"><!-- charset=latin1 --><link rel=stylesheet href=a.css>`;
  expect(inlineAssets(page, '/p', () => Buffer.from('p{}'), 1e6)).toEqual({ html: '<!----><!-- charset=latin1 --><style>p{}</style>', blocked: [] });
});

it('walks a foreign <template> and nesting deeper than the call stack', () => {
  const deep = '<div>'.repeat(15_000);
  const out = inlineAssets(`<svg><template><image href="x.png"/></template></svg>${deep}<img src="a.png">`, '/p', () => Buffer.from('png'), 1e6);
  expect(out.html).toContain('<img src="data:image/png;base64,cG5n">');
  expect(out.blocked).toEqual(['x.png']);
});
