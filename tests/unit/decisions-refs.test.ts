import { describe, it, expect } from 'vitest';
import { fileResolver, mockupResolver, stepResolver } from '../../src/decisions/refs.js';

const doc = [
  '---',
  '# not a heading',
  '---',
  '# Top',
  '## Alpha',
  'a',
  '### Nested',
  'n',
  '## Beta',
  '```',
  '# inside a fence',
  '```',
  '## Alpha',
  '## The `canonical` [link](x)',
].join('\n');

describe('fileResolver sections', () => {
  const resolve = fileResolver([{ path: 'docs/a.md', content: doc }]);
  it('ends a section at the next heading as deep or shallower', () => {
    expect(resolve('file:docs/a.md#alpha')).toEqual({ text: '## Alpha\na\n### Nested\nn', path: 'docs/a.md', line: 5 });
    expect(resolve('file:docs/a.md#nested')?.text).toBe('### Nested\nn');
  });
  it('numbers a duplicate heading and ignores front matter and fenced lines', () => {
    expect(resolve('file:docs/a.md#alpha-1')?.line).toBe(13);
    expect(resolve('file:docs/a.md#beta')?.text).toBe('## Beta\n```\n# inside a fence\n```');
    expect(resolve('file:docs/a.md#inside-a-fence')).toBeUndefined();
    expect(resolve('file:docs/a.md#not-a-heading')).toBeUndefined();
  });
  it('slugs code spans and link text as GitHub does', () => {
    expect(resolve('file:docs/a.md#the-canonical-link')?.line).toBe(14);
  });
});

describe('mockupResolver selectors', () => {
  const page = '<link rel="stylesheet" href="_tokens.css"><style>.a{}</style>'
    + '<div class="a"><p class="b">child</p><span><p class="b">grandchild</p></span></div>'
    + '<section data-state="empty"><p class="row">e</p></section><section data-state="full"><p class="row">f</p></section>';
  const files = (tokens: string) => [{ path: 'm/S-1.html', content: page }, { path: 'm/_tokens.css', content: tokens }];
  const resolve = mockupResolver(files(':root{--x:1}'));
  it('tells a child combinator from a descendant', () => {
    expect(resolve('mockup:m/S-1.html#.a > .b')).toContain('child</p>');
    expect(resolve('mockup:m/S-1.html#.a > .b')).not.toContain('grandchild');
    expect(resolve('mockup:m/S-1.html#.a .b')).toContain('grandchild');
  });
  it('scopes to a state section by attribute', () => {
    const got = resolve('mockup:m/S-1.html#section[data-state="empty"] .row') as string;
    expect(got).toContain('>e</p>');
    expect(got).not.toContain('>f</p>');
  });
  it('refuses an unsupported or unmatched selector', () => {
    expect(resolve('mockup:m/S-1.html#div:hover')).toEqual({ miss: '`div:hover` isn\'t a supported selector: use tag, #id, .class and [attr] or [attr="v"], joined by spaces or >.' });
    expect(resolve('mockup:m/S-1.html##a#b')).toHaveProperty('miss');
    expect(resolve('mockup:m/S-1.html#.zzz')).toEqual({ miss: '`.zzz` matches nothing in m/S-1.html.' });
  });
  it('matches SVG camelCase names', () => {
    const svg = mockupResolver([{ path: 'm/S-2.html', content: '<svg viewBox="0 0 1 1"><linearGradient id="g"></linearGradient></svg>' }]);
    expect(svg('mockup:m/S-2.html#svg[viewBox] linearGradient')).toContain('id="g"');
  });
  it('fails a deep non-matching descendant chain quickly', () => {
    const deep = `${'<div>'.repeat(60)}x${'</div>'.repeat(60)}`;
    const r = mockupResolver([{ path: 'm/S-3.html', content: deep }]);
    expect(r(`mockup:m/S-3.html#p ${'div '.repeat(10)}div`)).toHaveProperty('miss');
  });
  it('hashes the linked tokens, so a token change changes the text', () => {
    expect(mockupResolver(files(':root{--x:2}'))('mockup:m/S-1.html#.a')).not.toEqual(resolve('mockup:m/S-1.html#.a'));
  });
});

describe('stepResolver gaps', () => {
  const resolve = stepResolver([{ id: 'x', title: 'one' }, { id: 'y', title: 'two' }]);
  it('resolves the gaps before the first and after the last step only', () => {
    expect(resolve('step:after-0')).toBe('[null,{"title":"one"}]');
    expect(resolve('step:after-2')).toBe('[{"title":"two"},null]');
    expect(resolve('step:after-3')).toBeUndefined();
    expect(resolve('step:0')).toBeUndefined();
  });
});
