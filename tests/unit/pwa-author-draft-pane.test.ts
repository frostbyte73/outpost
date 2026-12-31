// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/pwa/state/work.js', () => ({
  work: {
    approveAuthorDraft: vi.fn(async () => { throw Object.assign(new Error('x'), { reason: 'draft v3 is newer — review it first' }); }),
    loadOne: vi.fn(async () => undefined),
    get: () => ({ byId: new Map() }),
    forBackend: () => null,
  },
}));

// @ts-expect-error PWA modules are plain JS; tests import them at runtime.
const { authorDraftPaneHtml, bindAuthorDraftPane } = await import('../../src/pwa/components/work/author-draft-pane.js');

const view = (version: number) => ({
  version, summary: '', approvable: true,
  tabs: [{ name: 'brief.md', path: 'docs/projects/x/brief.md', kind: 'text', content: `v${version}` }],
});
const ids = { jobId: 'j', stepId: 's', settled: false, approved: false };

function paint(v: number): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = authorDraftPaneHtml(view(v), ids);
  bindAuthorDraftPane(root, 'j', 's');
  return root;
}

describe('author draft pane refusal note', () => {
  it('survives a repaint of the same draft but clears once a newer draft renders', async () => {
    const first = paint(2);
    first.querySelector<HTMLButtonElement>('[data-author-draft="approve"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(first.querySelector('.work-error')?.textContent).toBe('draft v3 is newer — review it first');

    expect(paint(2).querySelector('.work-error')?.textContent).toBe('draft v3 is newer — review it first');
    expect(paint(3).querySelector('.work-error')).toBeNull();
    expect(paint(3).querySelector('.work-error')).toBeNull();
  });
});

describe('author draft pane', () => {
  const md = (path: string, content: string) => ({ name: path.split('/').pop(), path, kind: 'markdown', content });

  it('numbers d2 blocks across markdown tabs in file order, as the diagram route does', () => {
    const v = {
      version: 1, summary: '', approvable: true,
      tabs: [
        md('docs/projects/x/a.md', '# A\n\n```d2\na -> b\n```\n\n```ts\nconst x = 1;\n```\n'),
        { name: 'tokens.json', path: 'docs/projects/x/tokens.json', kind: 'json', content: '{}' },
        md('docs/projects/x/b.md', '```d2\nc\n```\n\ntext\n\n```d2\nd\n```\n'),
      ],
    };
    const root = document.createElement('div');
    root.innerHTML = authorDraftPaneHtml(v, ids);
    const imgs = [...root.querySelectorAll('img[data-diagram-url]')];
    expect(imgs.map((i) => i.getAttribute('data-diagram-url')))
      .toEqual([0, 1, 2].map((n) => `${location.origin}/api/work/jobs/j/steps/s/draft-diagram/${n}.svg`));
    expect(imgs[2]!.getAttribute('alt')).toBe('Diagram 3');
    expect(root.querySelector('code.lang-ts')?.textContent).toBe('const x = 1;');
  });

  it('carries the warn rail only while the draft is approvable', () => {
    const at = (approvable: boolean, settled = false) => {
      const root = document.createElement('div');
      root.innerHTML = authorDraftPaneHtml({ ...view(2), approvable }, { ...ids, settled });
      return root.querySelector('.ad-pane')!.classList.contains('is-approvable');
    };
    expect(at(true)).toBe(true);
    expect(at(false)).toBe(false);
    expect(at(true, true)).toBe(false);
  });

  it('renders features with the shared markdown table', () => {
    const root = document.createElement('div');
    root.innerHTML = authorDraftPaneHtml({
      version: 1, summary: '', approvable: true,
      tabs: [{ name: 'features.json', path: 'x/features.json', kind: 'features', content: '', rows: [
        { id: 'F1', category: 'ui', description: 'd', steps: ['a'], dropped: true },
      ] }],
    }, ids);
    expect(root.querySelector('.md-table-wrap > table.md-table tr.ad-dropped')).not.toBeNull();
  });
});
