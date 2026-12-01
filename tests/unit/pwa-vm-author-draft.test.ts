import { describe, it, expect } from 'vitest';
// @ts-expect-error PWA modules are plain JS; tests import them at runtime.
import { authorDraftView, conversationalLabel, conversationWorking } from '../../src/pwa/vm/author-draft.js';

const out = (files: Array<{ path: string; content: string }>, extra: object = {}) =>
  JSON.stringify({ slug: 's', files, summary: 'sum', ...extra });
const step = (files: Array<{ path: string; content: string }>, state = 'waiting', version = 1, extra: object = {}) =>
  ({ state, authorDraft: { version, output: out(files, extra), at: 1 } });
const opts = { working: false };

describe('authorDraftView', () => {
  it('before a draft: no version and not approvable', () => {
    const v = authorDraftView({ state: 'waiting' }, opts);
    expect(v).toEqual({ version: null, summary: '', approvable: false, tabs: [] });
  });

  it('builds tabs by kind', () => {
    const v = authorDraftView(step([
      { path: 'docs/projects/s/brief.md', content: '# hi' },
      { path: 'docs/projects/s/features.json', content: JSON.stringify({ features: [{ id: 'F1', category: 'ui', description: 'd', steps: ['a'], dropped: true }, { id: 'F2' }] }) },
      { path: 'docs/projects/s/tokens.json', content: '{"a":1}' },
      { path: 'scripts/fitness/x.sh', content: 'echo' },
    ], 'waiting', 3), opts);
    expect(v.version).toBe(3);
    expect(v.summary).toBe('sum');
    expect(v.approvable).toBe(true);
    expect(v.tabs.map((t: { kind: string }) => t.kind)).toEqual(['markdown', 'features', 'json', 'text']);
    expect(v.tabs[0].name).toBe('brief.md');
    expect(v.tabs[1].rows).toEqual([
      { id: 'F1', category: 'ui', description: 'd', steps: ['a'], dropped: true },
      { id: 'F2', category: '', description: '', steps: [], dropped: false },
    ]);
    expect(v.tabs[2].content).toBe('{\n  "a": 1\n}');
  });

  it('accepts a bare array of features', () => {
    const v = authorDraftView(step([{ path: 'a/features.json', content: '[{"id":"F1"}]' }]), opts);
    expect(v.tabs[0].rows).toHaveLength(1);
  });

  it('cited tile screenshots become one image tab', () => {
    const v = authorDraftView(step([{ path: 'x/DESIGN.md', content: '![l](/api/screenshots/a-light.png) ![d](/api/screenshots/a-dark.png)' }]), opts);
    const imgs = v.tabs.filter((t: { kind: string }) => t.kind === 'image');
    expect(imgs).toHaveLength(1);
    expect(imgs[0].images).toEqual(['/api/screenshots/a-light.png', '/api/screenshots/a-dark.png']);
  });

  it('approvable is false while working, when resolved', () => {
    expect(authorDraftView(step([]), { working: true }).approvable).toBe(false);
    expect(authorDraftView(step([], 'resolved'), opts).approvable).toBe(false);
    expect(authorDraftView(step([], 'running'), opts).approvable).toBe(false);
  });

  it('malformed output becomes one raw text tab, not approvable', () => {
    const v = authorDraftView({ state: 'waiting', authorDraft: { version: 2, output: 'not json', at: 1 } }, opts);
    expect(v.approvable).toBe(false);
    expect(v.tabs).toEqual([expect.objectContaining({ kind: 'text', content: 'not json' })]);
  });
});

describe('conversationalLabel', () => {
  it('names the draft or the wait', () => {
    expect(conversationalLabel({ authorDraft: { version: 2, output: '', at: 1 } })).toBe('Draft v2 ready');
    expect(conversationalLabel({})).toBe('Your turn');
  });
});

describe('conversationWorking', () => {
  it('is the running step, or a session slice already thinking', () => {
    expect(conversationWorking({ state: 'running' })).toBe(true);
    expect(conversationWorking({ state: 'waiting' })).toBe(false);
    expect(conversationWorking({ state: 'waiting' }, { thinking: true })).toBe(true);
    expect(conversationWorking({ state: 'waiting' }, { thinking: false })).toBe(false);
  });
});
