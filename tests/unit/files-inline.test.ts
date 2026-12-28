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

it('walks a foreign <template> and nesting deeper than the call stack', () => {
  const deep = '<div>'.repeat(15_000);
  const out = inlineAssets(`<svg><template><image href="x.png"/></template></svg>${deep}<img src="a.png">`, '/p', () => Buffer.from('png'), 1e6);
  expect(out.html).toContain('<img src="data:image/png;base64,cG5n">');
  expect(out.blocked).toEqual(['x.png']);
});
