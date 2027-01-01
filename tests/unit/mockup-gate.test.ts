import { describe, it, expect } from 'vitest';
import { CONCERNS } from '../../src/projects/concerns.js';
import { checkGate } from '../../src/projects/map-check.js';
import { renderMap, type ProjectMap } from '../../src/projects/map-model.js';
import { applyProjectDraft } from '../../src/projects/project-draft.js';
import { STRUCTURE, apply, elaborate, elaboratedM1, folder, structuredMap } from './helpers/project-map.js';

const kit = '<div data-component="K-book-row"></div><div data-component="K-page"></div><div data-component="K-stat"></div>';
const mock = (states: string[]) => states.map((s) => `<section data-state="${s}">Pride and Prejudice</section>`).join('');
const designGate = (map: ProjectMap, files: Record<string, string>) => checkGate(map, { level: 'design' }, folder(files), CONCERNS);

function threeScreens(): ProjectMap {
  const map = apply(structuredMap(), STRUCTURE, [
    { op: 'upsert', kind: 'component', id: 'K-stat', fields: { name: 'Stat' } },
    { op: 'upsert', kind: 'screen', id: 'S-library', fields: { states: ['populated', 'empty'] } },
    { op: 'upsert', kind: 'screen', id: 'S-reader', fields: { important: true, states: ['reading', 'loading'] } },
    { op: 'upsert', kind: 'screen', id: 'S-stats', fields: { name: 'Stats', reachedFrom: ['S-library'], components: ['K-stat'], states: ['week', 'empty'] }, upstream: { reason: 'a secondary screen' } },
  ]);
  const settled: Record<string, string> = { tokens: 'tokens.json', 'look-direction': 'spikes/look.md' };
  map.concerns = map.concerns.map((c) => (settled[c.id] ? { id: c.id, state: 'decided', ref: settled[c.id] } : c));
  return map;
}

const staged = {
  'mockups/_kit.html': kit,
  'mockups/S-library.html': mock(['populated']), 'screens/S-library.md': '# Library',
  'mockups/S-reader.html': mock(['reading']), 'screens/S-reader.md': '# Reader',
};

describe('design gate', () => {
  it('passes with only the entry and important screens drawn in their defining states', () => {
    expect(designGate(threeScreens(), staged)).toEqual([]);
  });

  it('fails while an important screen is undrawn', () => {
    const { 'mockups/S-reader.html': _, 'screens/S-reader.md': __, ...files } = staged;
    expect(designGate(threeScreens(), files)).toEqual([
      'S-reader isn\'t drawn — mockups/S-reader.html needs its defining state "reading"',
      'screens/S-reader.md is missing',
    ]);
  });

  it('still passes a design that drew every screen in every state', () => {
    const map = apply(threeScreens(), STRUCTURE, [{ op: 'upsert', kind: 'screen', id: 'S-reader', fields: { important: false } }]);
    expect(designGate(map, {
      ...staged,
      'mockups/S-library.html': mock(['populated', 'empty']),
      'mockups/S-reader.html': mock(['reading', 'loading']), 'mockups/S-stats.html': mock(['week', 'empty']), 'screens/S-stats.md': '# Stats',
    })).toEqual([]);
  });
});

describe('elaborate gate', () => {
  const UNDRAWN = '"S-library#empty" has no section in mockups/S-library.html — draw it in a conversation';

  function draft(files: Array<{ path: string; content: string }>, drop: string[] = []) {
    const { map, files: entityFiles } = elaboratedM1();
    const m = apply(map, elaborate('M1'), [{ op: 'upsert', kind: 'feature', id: 'F-001', fields: { screenStates: ['S-library#empty'] } }]);
    const base = new Map([
      ['map.json', renderMap(m)], ['mockups/S-library.html', mock(['populated'])], ['mockups/S-reader.html', mock(['loading'])],
      ...Object.entries(entityFiles),
    ].filter(([path]) => !drop.includes(path!)) as Array<[string, string]>);
    const r = applyProjectDraft({
      spec: { levels: ['L3'], gate: 'L3', writes: ['{folder}/**'] }, slug: 'reader', milestone: 'M1', base, input: { files }, catalog: CONCERNS,
    });
    if ('error' in r) throw new Error(r.error);
    return r.output.warnings;
  }

  it('warns on a screenState with no data-state section', () => {
    expect(draft([])).toContain(UNDRAWN);
  });

  it('clears the warning once the draft itself draws the section', () => {
    expect(draft([{ path: 'docs/projects/reader/mockups/S-library.html', content: mock(['populated', 'empty']) }])).not.toContain(UNDRAWN);
  });

  it('needs every screen the milestone builds drawn, even one no screenState names', () => {
    expect(draft([], ['mockups/S-reader.html'])).toContain('mockups/S-reader.html is missing — M1 builds S-reader: draw the states it needs and list them in screenStates');
  });

  it('holds a mockup the draft draws to the file checks', () => {
    const literal = '<style>p { color: #333 }</style>' + mock(['populated', 'empty']);
    expect(draft([{ path: 'docs/projects/reader/mockups/S-library.html', content: literal }]).join()).toMatch(/mockups\/S-library\.html sets .*#333/);
  });
});
