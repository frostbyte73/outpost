import { describe, it, expect } from 'vitest';
import { CONCERNS } from '../../src/projects/concerns.js';
import { legacySeed } from '../../src/projects/legacy.js';
import { parseMap } from '../../src/projects/map-model.js';
import { applyProjectDraft } from '../../src/projects/project-draft.js';

const features = JSON.stringify([
  { id: 'F-001', category: 'core', description: 'Open the app', steps: ['Open it', 'See the library'], passes: true },
  { id: 'F-002', category: 'quality', description: 'Library reads well at 375 px', steps: ['Open at 375 px'], passes: false },
  { id: 'F-003', category: 'core', description: 'Search', steps: [], passes: false, dropped: true },
  { id: 'F-004', category: 'core', description: 'Stats', steps: [], passes: false },
  { id: 'junk' },
]);
const roadmap = `# Roadmap

## M1 — Read one book
Depends on: none
Acceptance: F-001, F-002

## M2 — Library (dropped)
Depends on: M1
Acceptance: F-003
`;
const progress = `# Progress

- 2026-11-01 · M1 — Read one book · landed, commits [abc](x) (correct-course re-planning) · next: M2 — Library
- 2026-11-02 · correct-course · M2 dropped · roadmap: M2 dropped
`;

const mapOf = (text: string) => {
  const p = parseMap(text);
  if ('error' in p) throw new Error(p.error);
  return p.map;
};

describe('legacySeed', () => {
  it('turns features.json and roadmap.md into a valid map, keeping ids, slices, drops and steps', () => {
    const seed = legacySeed(new Map([['features.json', features], ['roadmap.md', roadmap], ['progress.md', progress]]), 'reader');
    const map = mapOf(seed.get('map.json')!);
    expect(map.activities).toEqual([{ id: 'A1', actor: 'U1', name: 'Unsorted (from features.json)', order: 1 }]);
    expect(map.features.map((f) => [f.id, f.slice ?? null, !!f.dropped])).toEqual([
      ['F-001', 'M1', false], ['F-002', 'M1', false], ['F-003', 'M2', true], ['F-004', null, false],
    ]);
    expect(map.features[0]).toMatchObject({ steps: ['Open it', 'See the library'] });
    expect(map.features[1]).toMatchObject({ quality: true });
    expect(map.milestones.map((m) => [m.id, m.kind, m.status, !!m.dropped])).toEqual([
      ['M1', 'vertical-slice', 'done', false], ['M2', 'increment', 'planned', true],
    ]);
    expect(map.milestones[1]!.dependsOn).toEqual(['M1']);
    expect(JSON.parse(seed.get('acceptance/legacy.json')!).results.map((r: { id: string }) => r.id)).toEqual(['F-001']);
  });

  it('seeds nothing for a folder that already has a map or never had features.json', () => {
    expect(legacySeed(new Map([['features.json', features], ['map.json', '{}']]), 'reader').size).toBe(0);
    expect(legacySeed(new Map([['brief.md', '# x']]), 'reader').size).toBe(0);
    expect(legacySeed(new Map([['features.json', '{']]), 'reader').size).toBe(0);
  });

  it('lands the converted map as a change, since the base has none', () => {
    const base = new Map([['features.json', features], ['roadmap.md', roadmap]]);
    const r = applyProjectDraft({
      spec: { levels: ['L0', 'L1'], gate: 'L1', writes: [] }, slug: 'reader', base, seed: legacySeed(base, 'reader'), catalog: CONCERNS, input: {},
    });
    if ('error' in r) throw new Error(r.error);
    expect(r.output.files.map((f) => f.path)).toEqual(['docs/projects/reader/acceptance/legacy.json', 'docs/projects/reader/map.json']);
    expect(r.output.changes!.filter((c) => c.kind === 'feature')).toHaveLength(4);
  });
});

describe('legacySeed on a damaged folder', () => {
  it('keeps the first of a duplicated feature or milestone and drops a dependsOn cycle, so the map still parses', () => {
    const dupFeatures = JSON.stringify([
      { id: 'F-001', description: 'First', steps: [] }, { id: 'F-001', description: 'Second', steps: [] },
    ]);
    const loop = '# Roadmap\n\n## M1 — A\nDepends on: M2\nAcceptance: F-001\n\n## M2 — B\nDepends on: M1\n\n## M2 — B again\n';
    const map = mapOf(legacySeed(new Map([['features.json', dupFeatures], ['roadmap.md', loop]]), 'reader').get('map.json')!);
    expect(map.features.map((f) => f.summary)).toEqual(['First']);
    expect(map.milestones.map((m) => [m.id, m.title, m.dependsOn ?? null])).toEqual([['M1', 'M1 — A', null], ['M2', 'M2 — B', null]]);
  });
});
