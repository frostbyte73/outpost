import { describe, it, expect } from 'vitest';
import { CONCERNS } from '../../src/projects/concerns.js';
import { checkGate } from '../../src/projects/map-check.js';
import { inlineTokens, literalProblems, mockupStates, stateHtml, tokensCss } from '../../src/projects/mockups.js';
import { applyProjectDraft } from '../../src/projects/project-draft.js';
import { renderMap } from '../../src/projects/map-model.js';
import { STRUCTURE, apply, elaborate, folder, structuredMap } from './helpers/project-map.js';

const TOKENS = JSON.stringify({
  color: {
    $type: 'color',
    light: { bg: { $value: { colorSpace: 'oklch', components: [0.98, 0.005, 250] } }, text: { $value: { colorSpace: 'oklch', components: [0.2, 0.02, 250], alpha: 0.9 } } },
    dark: { bg: { $value: { colorSpace: 'oklch', components: [0.18, 0.01, 250] } } },
  },
  font: {
    family: { $type: 'fontFamily', body: { $value: ['Inter Tight', 'system-ui', 'sans-serif'] } },
    size: { $type: 'dimension', body: { $value: { value: 16, unit: 'px' } }, lead: { $value: '{font.size.body}' } },
    lineHeight: { $type: 'number', body: { $value: 1.5 } },
  },
  space: { $type: 'dimension', 1: { $value: { value: 4, unit: 'px' } } },
});

describe('tokensCss', () => {
  it('turns DTCG tokens into custom properties, dark colours under prefers-color-scheme', () => {
    const css = tokensCss(TOKENS);
    expect(css).toContain('--color-bg: oklch(0.98 0.005 250);');
    expect(css).toContain('--color-text: oklch(0.2 0.02 250 / 0.9);');
    expect(css).toContain('--font-family-body: "Inter Tight", system-ui, sans-serif;');
    expect(css).toContain('--font-size-body: 16px;');
    expect(css).toContain('--font-size-lead: var(--font-size-body);');
    expect(css).toContain('--font-lineHeight-body: 1.5;');
    expect(css).toContain('--space-1: 4px;');
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\) \{\n {2}:root \{\n {4}--color-bg: oklch\(0\.18 0\.01 250\);/);
  });

  it('refuses tokens it can\'t express', () => {
    expect(() => tokensCss('{')).toThrow(/not JSON/);
    expect(() => tokensCss(JSON.stringify({ color: { light: { bg: { $value: { colorSpace: 'srgb', components: [1, 1, 1] } } } } }))).toThrow(/oklch/);
  });
});

describe('mockup html', () => {
  const html = '<html><head><link rel="stylesheet" href="_tokens.css"></head><body><section data-state="empty">a</section><section data-state="populated">b</section><section data-state="empty">c</section></body></html>';

  it('finds each state once, in order', () => {
    expect(mockupStates(html)).toEqual(['empty', 'populated']);
  });

  it('inlines the tokens in place of the link, and hides every other state', () => {
    expect(inlineTokens(html, ':root{}')).toContain('<head><style>:root{}</style></head>');
    expect(inlineTokens(inlineTokens(html, 'a'), 'b')).not.toContain('_tokens.css');
    const one = stateHtml(html, 'populated', ':root{}');
    expect(one).toContain('[data-state]:not([data-state="populated"]){display:none!important}');
    expect(stateHtml(html, 'x"]{}*{color:red', '')).toContain('[data-state="x]{}*{color:red"]');
  });

  it('flags literal colours and type, including behind a var() fallback', () => {
    const page = `<style>
      .a { color: var(--color-text); background: var(--color-bg); font-family: var(--font-family-body); font-size: var(--font-size-body); }
      .b { color: #333; border: 1px solid rgb(0 0 0); font-family: Arial; }
      .c { background: var(--color-bg, #fff); --local: #abc; }
    </style><p style="font-size: 14px">x</p>`;
    expect(literalProblems(page)).toEqual([
      'color: #333', 'border: 1px solid rgb(0 0 0)', 'font-family: Arial', 'background: var(--color-bg, #fff)', 'font-size: 14px',
    ]);
    expect(literalProblems('<style>.a{color:transparent;font-size:inherit}</style>')).toEqual([]);
  });
});

describe('tokens in project drafts', () => {
  const spec = { levels: ['L3' as const], gate: 'none' as const, writes: ['{folder}/tokens.json', '{folder}/mockups/*.html', '{folder}/mockups/_tokens.css'] };
  const P = 'docs/projects/reader/';

  it('generates _tokens.css from tokens.json and carries it with any changed mockup', () => {
    const base = new Map([['tokens.json', TOKENS], ['mockups/_tokens.css', tokensCss(TOKENS)]]);
    const r = applyProjectDraft({ spec, slug: 'reader', base, catalog: CONCERNS, input: { files: [{ path: `${P}mockups/S-library.html`, content: '<p>x</p>' }] } });
    if ('error' in r) throw new Error(r.error);
    expect(r.output.files.map((f) => f.path)).toEqual([`${P}mockups/_tokens.css`, `${P}mockups/S-library.html`]);
  });

  it('refuses a hand-written _tokens.css and unreadable tokens', () => {
    expect(applyProjectDraft({ spec, slug: 'reader', base: new Map(), catalog: CONCERNS, input: { files: [{ path: `${P}mockups/_tokens.css`, content: '' }] } }))
      .toEqual({ error: 'mockups/_tokens.css is generated from tokens.json — change the tokens instead' });
    expect(applyProjectDraft({ spec, slug: 'reader', base: new Map(), catalog: CONCERNS, input: { files: [{ path: `${P}tokens.json`, content: '{' }] } }))
      .toEqual({ error: expect.stringMatching(/tokens.json is not JSON/) });
  });
});

describe('mockups gate: literals', () => {
  it('blocks a mockup or kit that styles outside the tokens', () => {
    const map = apply(structuredMap(), STRUCTURE, [
      { op: 'upsert', kind: 'screen', id: 'S-library', fields: { states: ['populated'] } },
      { op: 'upsert', kind: 'screen', id: 'S-reader', fields: { states: ['populated'] } },
    ]);
    const files = folder({
      'mockups/_kit.html': '<div data-component="K-book-row"></div><div data-component="K-page" style="color: #000"></div>',
      'mockups/S-library.html': '<section data-state="populated" style="font-family: Georgia">Emma</section>',
      'mockups/S-reader.html': '<section data-state="populated">Emma</section>',
    });
    expect(checkGate(map, { level: 'mockups', milestone: 'M1' }, files, CONCERNS)).toEqual([
      'mockups/_kit.html sets color: #000 — use a token',
      'mockups/S-library.html sets font-family: Georgia — use a token',
    ]);
    void renderMap;
  });
});

describe('replacement strings', () => {
  it('inlines tokens and state names containing $ verbatim', () => {
    expect(inlineTokens('<head><link rel="stylesheet" href="_tokens.css"></head>', ':root{--font:"$& Sans"}')).toContain(':root{--font:"$& Sans"}');
    expect(stateHtml('<head></head>', "a$'b", '')).toContain(`[data-state="a$'b"]`);
  });
});
