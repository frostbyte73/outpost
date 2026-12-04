// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { CONCERNS } from '../../src/projects/concerns.js';
import { applyProjectDraft, type ProjectOutput } from '../../src/projects/project-draft.js';
import { renderMap } from '../../src/projects/map-model.js';
import { STRUCTURE, apply, structuredMap } from './helpers/project-map.js';
// @ts-expect-error PWA modules are plain JS; tests import them at runtime.
import { authorDraftView } from '../../src/pwa/vm/author-draft.js';
// @ts-expect-error PWA modules are plain JS; tests import them at runtime.
import { changesView, checklistView, mockupsView, storyMapView } from '../../src/pwa/vm/project-draft.js';
// @ts-expect-error PWA modules are plain JS; tests import them at runtime.
import { bindMockups, changesHtml, triggersHtml, checklistHtml, mockupsHtml, storyMapHtml } from '../../src/pwa/components/work/project-draft-panels.js';

function draftOutput(): ProjectOutput {
  const base = new Map([['map.json', renderMap(structuredMap())], ['decisions/0001-stack.md', '# Stack'], ['experience.md', '## Flows\n### F1 — Read a book']]);
  const r = applyProjectDraft({
    spec: { levels: ['L2'], gate: 'L2', writes: ['{folder}/architecture.md'] }, slug: 'reader', base, catalog: CONCERNS,
    input: {
      ops: [
        { op: 'drop', kind: 'feature', id: 'F-004', reason: 'cut' },
        { op: 'upsert', kind: 'feature', fields: { activity: 'A2', summary: 'Night mode', screens: ['S-reader'] } },
        { op: 'upsert', kind: 'goal', id: 'G1', fields: { measure: '40%' }, upstream: { reason: 'raised the bar' } },
      ],
      files: [{ path: 'docs/projects/reader/architecture.md', content: '# Arch' }],
      summary: 'trimmed M2',
    },
  });
  if ('error' in r) throw new Error(r.error);
  return r.output;
}

const step = (output: ProjectOutput, state = 'waiting') => ({ state, authorDraft: { version: 3, output: JSON.stringify(output) } });

describe('project draft view-model', () => {
  it('leads with story map, changes and checklist, and drops the raw map.json tab', () => {
    const view = authorDraftView(step(draftOutput()), { working: false });
    expect(view.tabs.map((t: { name: string }) => t.name)).toEqual(['Story map', 'Changes', 'Checklist (2)', 'architecture.md']);
  });

  it('puts why-you-are-needed first when the step carries triggers', () => {
    const triggers = [{ kind: 'steer', detail: 'You asked to steer this milestone' }, { kind: 'warnings', detail: '2 checks open' }];
    const view = authorDraftView({ ...step(draftOutput()), triggers }, { working: false });
    expect(view.tabs.map((t: { name: string }) => t.name)).toEqual(["Why you're needed", 'Story map', 'Changes', 'Checklist (2)', 'architecture.md']);
    const html = triggersHtml(view.tabs[0].triggers);
    expect(html).toContain('You asked to steer this milestone');
    expect(html).toContain('2 checks open');
    expect(authorDraftView({ ...step(draftOutput()), triggers: [] }, { working: false }).tabs[0].name).toBe('Story map');
  });

  it('is not approvable while the gate has blockers, whatever the turn state', () => {
    const blocked = authorDraftView(step(draftOutput()), { working: false });
    expect(blocked).toMatchObject({ approvable: false, blockers: 2 });
    const clean = { ...draftOutput(), warnings: [] };
    expect(authorDraftView(step(clean), { working: false })).toMatchObject({ approvable: true, blockers: 0 });
  });

  it('lays features out by milestone and activity, with unsliced ones in their own row', () => {
    const m = storyMapView(JSON.parse(draftOutput().files.find((f) => f.path.endsWith('map.json'))!.content));
    expect(m.columns.map((c: { id: string }) => c.id)).toEqual(['A1', 'A2', 'A3']);
    expect(m.columns[0].goals).toEqual(['Readers finish more books']);
    expect(m.rows.map((r: { id: string }) => r.id)).toEqual(['M1', 'M2', 'M3', '']);
    const m2 = m.rows[1];
    expect(m2.cells[0]).toEqual([{ id: 'F-004', summary: 'Search by title', quality: false, dropped: true, specified: false }]);
    expect(m.rows[3].cells[1].map((f: { id: string }) => f.id)).toEqual(['F-006']);
    expect(m).toMatchObject({ appetite: 6, totalWeeks: 6, counts: { features: 5, dropped: 1 } });
  });

  it('lists upstream changes apart from the rest', () => {
    const c = changesView(draftOutput());
    expect(c.upstream).toEqual([{ reason: 'raised the bar', label: 'upsert goal G1' }]);
    expect(c.changes.map((x: { word: string; id: string }) => `${x.word} ${x.id}`)).toEqual(['Changed G1', 'Dropped F-004', 'Added F-006']);
  });

  it('groups the checklist by level with each concern\'s detail', () => {
    const c = checklistView(draftOutput());
    expect(c.blocking).toEqual(['F-006 is in no slice', 'M2 has no features']);
    expect(c.groups.map((g: { level: string }) => g.level)).toEqual(['L0', 'L1', 'L2', 'L3']);
    const tokens = c.groups[3].items[0];
    expect(tokens).toMatchObject({ id: 'tokens', state: 'deferred', detail: 'by M1' });
  });
});

describe('project draft panels', () => {
  it('render the views with every value escaped', () => {
    const out = draftOutput();
    const map = storyMapView(JSON.parse(out.files.find((f) => f.path.endsWith('map.json'))!.content));
    map.columns[0].name = '<img src=x onerror=alert(1)>';
    const root = document.createElement('div');
    root.innerHTML = storyMapHtml(map) + changesHtml(changesView(out)) + checklistHtml(checklistView(out));
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelectorAll('.pd-map tbody tr')).toHaveLength(4);
    expect(root.querySelector('.pd-card.is-dropped')?.textContent).toContain('Search by title');
    expect(root.querySelector('.pd-upstream')?.textContent).toContain('raised the bar');
    expect(root.querySelector('.pd-blocking .o-microhead')?.textContent).toBe('Blocks approve · 2');
  });

  it('says nothing blocks approve once the gate is met, and flags sizes over the appetite', () => {
    const root = document.createElement('div');
    root.innerHTML = checklistHtml({ blocking: [], groups: [], open: 0, gate: 'L2' });
    expect(root.textContent).toContain('Nothing blocks approve for the L2 gate.');
    const over = apply(structuredMap(), STRUCTURE, [{ op: 'upsert', kind: 'milestone', id: 'M3', fields: { sizeWeeks: 5 } }]);
    root.innerHTML = storyMapHtml(storyMapView(over));
    expect(root.querySelector('.pd-over')?.textContent).toBe('Milestones 9 of 6 weeks');
  });
});

describe('mockup matrix', () => {
  const P = 'docs/projects/reader/mockups/';
  const out = {
    slug: 'reader', gate: 'mockups', warnings: [], summary: '', ops: [], upstream: [],
    files: [
      { path: `${P}S-reader.html`, content: '<section data-state="loading"></section><section data-state="populated"></section>' },
      { path: `${P}_kit.html`, content: '<div data-component="K-page"></div>' },
      { path: `${P}_tokens.css`, content: ':root{}' },
      { path: `${P}assets/x.html`, content: '' },
    ],
  };

  it('lists the kit first, then each screen with its states, and hides the files behind it', () => {
    expect(mockupsView(out)).toEqual({ screens: [{ id: '_kit', kit: true, states: [] }, { id: 'S-reader', kit: false, states: ['loading', 'populated'] }], prototypes: [] });
    const view = authorDraftView({ state: 'waiting', authorDraft: { version: 1, output: JSON.stringify(out) } }, { working: false });
    expect(view.tabs.map((t: { name: string }) => t.name)).toEqual(['Mockups', 'Checklist', 'x.html']);
  });

  it('switches every cell to the chosen viewport, and opens a sandboxed click-through', () => {
    const pane = document.createElement('div');
    pane.innerHTML = mockupsHtml(mockupsView(out), { jobId: 'j', stepId: 's' });
    bindMockups(pane);
    const imgs = () => [...pane.querySelectorAll('img')].map((i) => i.getAttribute('src'));
    expect(imgs()).toEqual([
      '/api/work/jobs/j/steps/s/mockup/_kit.png?width=1440&theme=light',
      '/api/work/jobs/j/steps/s/mockup/S-reader.png?width=1440&theme=light&state=loading',
      '/api/work/jobs/j/steps/s/mockup/S-reader.png?width=1440&theme=light&state=populated',
    ]);
    pane.querySelector<HTMLButtonElement>('[data-mock-width="375"]')!.click();
    pane.querySelector<HTMLButtonElement>('[data-mock-theme="dark"]')!.click();
    expect(imgs()[1]).toBe('/api/work/jobs/j/steps/s/mockup/S-reader.png?width=375&theme=dark&state=loading');
    pane.querySelector<HTMLButtonElement>('[data-mock-proto="S-reader"]')!.click();
    const frame = pane.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('src')).toBe('/api/work/jobs/j/steps/s/mockup/S-reader.html');
  });
});

describe('explore prototypes', () => {
  it('offers a prototype to try in the sandboxed frame, with no matrix when there are no mockups', () => {
    const out = {
      slug: 'reader', gate: 'none', warnings: [], summary: '', ops: [], upstream: [],
      files: [
        { path: 'docs/projects/reader/spikes/feel-dash.html', content: '<canvas></canvas><script>/* loop */</script>' },
        { path: 'docs/projects/reader/spikes/feel.md', content: '# Feel' },
      ],
    };
    const view = authorDraftView({ state: 'waiting', authorDraft: { version: 1, output: JSON.stringify(out) } }, { working: false });
    expect(view.tabs.map((t: { name: string }) => t.name)).toEqual(['Mockups', 'Checklist', 'feel.md']);
    const pane = document.createElement('div');
    pane.innerHTML = mockupsHtml(mockupsView(out), { jobId: 'j', stepId: 's' });
    bindMockups(pane);
    expect(pane.querySelector('.pd-mock-bar')).toBeNull();
    pane.querySelector<HTMLButtonElement>('[data-mock-proto="feel-dash"]')!.click();
    expect(pane.querySelector('iframe')!.getAttribute('src')).toBe('/api/work/jobs/j/steps/s/prototype/feel-dash.html');
  });
});
