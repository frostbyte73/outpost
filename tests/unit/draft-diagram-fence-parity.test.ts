// @vitest-environment jsdom
// The draft pane numbers d2 blocks as renderMarkdown's fence hook meets them; the daemon serves
// /draft-diagram/<n>.svg by draftDiagramSources' order. Both must find the same blocks, or a
// pane image shows another block's diagram.
import { describe, it, expect } from 'vitest';
// @ts-expect-error PWA modules are plain JS.
import { renderMarkdown } from '../../src/pwa/markdown.js';
import { draftDiagramSources } from '../../src/work/author-draft.js';

function rendererSources(contents: string[]): string[] {
  const out: string[] = [];
  for (const c of contents) {
    renderMarkdown(c, { fence: (lang: string, code: string) => { if (lang === 'd2') out.push(code); return undefined; } });
  }
  return out;
}

const FIXTURES: Record<string, string[]> = {
  plain: ['# A\n\n```d2\na -> b\n```\n\ntext'],
  'two files, numbered across them': ['```d2\na\n```\n', 'x\n\n```d2\nb\n```\n\n```d2\nc\n```\n'],
  'indented fence': ['  ```d2\na -> b\n  ```\n'],
  'info string after the language': ['```d2 title="x"\na -> b\n```\n\n```d2\nc\n```\n'],
  'trailing space after the language': ['```d2 \na -> b\n```\n'],
  'CRLF line endings': ['```d2\r\na -> b\r\n```\r\n'],
  'd2 inside another fence': ['```md\n```d2\nnot a diagram\n```\n```\n\n```d2\nreal\n```\n'],
  'closing fence mid-line': ['```d2\na -> b ```\n'],
  'unterminated': ['```d2\na -> b\n'],
  'other languages only': ['```ts\nconst a = 1;\n```\n'],
  'ANSI escape between backticks': ['``\x1b[0m`d2\na\n```\n'],
};

describe('draft diagram fence parity', () => {
  for (const [name, contents] of Object.entries(FIXTURES)) {
    it(name, () => {
      const files = contents.map((content, i) => ({ path: `docs/projects/x/f${i}.md`, content }));
      expect(draftDiagramSources(files)).toEqual(rendererSources(contents));
    });
  }

  it('pins what each case finds', () => {
    const found = (k: string) => rendererSources(FIXTURES[k]!);
    expect(found('two files, numbered across them')).toEqual(['a', 'b', 'c']);
    expect(found('indented fence')).toEqual(['a -> b\n  ']);
    // Not a fence to either side, so its closing backticks open the next block and the pairing shifts.
    expect(found('info string after the language')).toEqual([]);
    expect(found('trailing space after the language')).toEqual([]);
    expect(found('d2 inside another fence')).toEqual(['real']);
  });

  it('only markdown files carry diagrams', () => {
    expect(draftDiagramSources([{ path: 'docs/projects/x/a.json', content: '```d2\na\n```' }])).toEqual([]);
  });
});
