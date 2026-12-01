// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/pwa/state/work.js', () => ({
  work: {
    approveAuthorDraft: vi.fn(async () => { throw Object.assign(new Error('x'), { reason: 'draft v3 is newer — review it first' }); }),
    loadOne: vi.fn(async () => undefined),
  },
}));

// @ts-expect-error PWA modules are plain JS; tests import them at runtime.
const { authorDraftPaneHtml, bindAuthorDraftPane } = await import('../../src/pwa/components/work/author-draft-pane.js');

const view = (version: number) => ({
  version, label: 'Draft', summary: '', approvable: true,
  tabs: [{ name: 'brief.md', path: 'docs/projects/x/brief.md', kind: 'text', content: `v${version}` }],
});
const ids = { jobId: 'j', stepId: 's', settled: false, approved: false };

function paint(v: number): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = `<div class="ad-pane">${authorDraftPaneHtml(view(v), ids)}</div>`;
  bindAuthorDraftPane(root, 'j', 's');
  return root;
}

describe('author draft pane refusal note', () => {
  it('survives a repaint of the same draft but clears once a newer draft renders', async () => {
    const first = paint(2);
    first.querySelector<HTMLButtonElement>('[data-author-draft="approve"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(first.querySelector('.ad-error')?.textContent).toBe('draft v3 is newer — review it first');

    expect(paint(2).querySelector('.ad-error')?.textContent).toBe('draft v3 is newer — review it first');
    expect(paint(3).querySelector('.ad-error')).toBeNull();
    expect(paint(3).querySelector('.ad-error')).toBeNull();
  });
});
