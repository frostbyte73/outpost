import { describe, it, expect } from 'vitest';
import { CONCERNS, applicableConcerns, parseCatalog } from '../../src/projects/concerns.js';
import { SCHEMA_VERSION, emptyMap, parseMap, renderMap } from '../../src/projects/map-model.js';
import { structuredMap } from './helpers/project-map.js';

const withMap = (edit: (raw: Record<string, unknown>) => void) => {
  const raw = JSON.parse(renderMap(structuredMap())) as Record<string, unknown>;
  edit(raw);
  return parseMap(JSON.stringify(raw));
};
const errorOf = (r: ReturnType<typeof parseMap>) => ('error' in r ? r.error : undefined);

describe('renderMap / parseMap', () => {
  it('round-trips a map', () => {
    const map = structuredMap();
    const text = renderMap(map);
    const parsed = parseMap(text);
    if ('error' in parsed) throw new Error(parsed.error);
    expect(renderMap(parsed.map)).toBe(text);
  });

  it('writes two-space JSON with a trailing newline and keys in spec order', () => {
    const map = emptyMap('x');
    map.goals.push({ measure: 'm', outcome: 'o', id: 'G1' } as never);
    const text = renderMap(map);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text).toContain('{\n      "id": "G1",\n      "outcome": "o",\n      "measure": "m"\n    }');
    expect(Object.keys(JSON.parse(text))).toEqual([
      'schemaVersion', 'slug', 'profiles', 'approvedLevel', 'appetite', 'goals', 'actors', 'activities', 'screens',
      'components', 'containers', 'interfaces', 'features', 'risks', 'milestones', 'prerequisites', 'concerns',
    ]);
  });

  it('keeps a dropped entity and its reason', () => {
    const map = structuredMap();
    map.features[0] = { ...map.features[0]!, dropped: true, dropReason: 'cut' };
    expect(JSON.parse(renderMap(map)).features[0]).toMatchObject({ id: 'F-001', dropped: true, dropReason: 'cut' });
  });

  it('refuses unreadable and unversioned maps', () => {
    expect(errorOf(parseMap('{'))).toMatch(/not JSON/);
    expect(errorOf(parseMap('[]'))).toBe('map.json must be an object');
    expect(errorOf(withMap((r) => { delete r.schemaVersion; }))).toMatch(/integer schemaVersion/);
    expect(errorOf(withMap((r) => { r.schemaVersion = SCHEMA_VERSION + 1; }))).toMatch(/newer than this daemon/);
  });

  it('refuses structural damage a hand edit could cause', () => {
    const cases: Array<[(r: Record<string, any>) => void, RegExp]> = [
      [(r) => { r.extra = 1; }, /unknown top-level keys: extra/],
      [(r) => { r.slug = 'Not Kebab'; }, /kebab-case/],
      [(r) => { r.profiles = ['cli']; }, /profiles/],
      [(r) => { r.appetite = { weeks: -1 }; }, /weeks/],
      [(r) => { r.features = {}; }, /features must be an array/],
      [(r) => { r.goals[0].id = 'goal-1'; }, /not a valid goal id/],
      [(r) => { r.features[1].id = 'F-001'; }, /duplicate id F-001/],
      [(r) => { r.features[0].colour = 'red'; }, /unknown field colour/],
      [(r) => { delete r.features[0].summary; }, /summary is required/],
      [(r) => { r.features[0].activity = 'A9'; }, /A9 doesn't exist/],
      [(r) => { r.milestones[0].dependsOn = ['M3']; }, /dependsOn cycle/],
      [(r) => { r.concerns[0] = { id: r.concerns[0].id, state: 'decided' }; }, /needs a ref/],
      [(r) => { r.concerns.push({ ...r.concerns[0] }); }, /duplicate concern/],
      [(r) => { r.concerns[0] = { id: r.concerns[0].id, state: 'deferred', by: 'M9' }; }, /M9 doesn't exist/],
    ];
    for (const [edit, msg] of cases) expect(errorOf(withMap(edit))).toMatch(msg);
  });
});

describe('concern catalog', () => {
  it('loads the shipped catalog', () => {
    expect(CONCERNS.size).toBeGreaterThan(40);
    expect(CONCERNS.get('look-direction')).toMatchObject({ level: 'L1', owner: 'design', refPattern: '^(spikes/|DESIGN\\.md)' });
  });

  it('picks concerns by profile, with * applying to all', () => {
    const service = applicableConcerns(CONCERNS, ['service']).map((d) => d.id);
    expect(service).toContain('slo');
    expect(service).toContain('stack');
    expect(service).not.toContain('navigation');
    const game = applicableConcerns(CONCERNS, ['game']).map((d) => d.id);
    expect(game).toEqual(expect.arrayContaining(['core-loop', 'look-direction', 'tokens']));
    expect(game).not.toContain('states-policy');
  });

  it('refuses a malformed catalog', () => {
    const one = (c: Record<string, unknown>) => () => parseCatalog({ concerns: [{ id: 'x', title: 'X', level: 'L1', profiles: ['*'], decides: 'd', ...c }] });
    expect(() => parseCatalog({})).toThrow(/must be an array/);
    expect(one({ id: 'Bad Id' })).toThrow(/bad id/);
    expect(one({ level: 'L9' })).toThrow(/bad level/);
    expect(one({ profiles: ['cli'] })).toThrow(/bad profiles/);
    expect(one({ decides: '' })).toThrow(/needs decides/);
    expect(one({ refPattern: '(' })).toThrow();
    expect(() => parseCatalog({ concerns: [
      { id: 'x', title: 'X', level: 'L1', profiles: ['*'], decides: 'd' },
      { id: 'x', title: 'X', level: 'L1', profiles: ['*'], decides: 'd' },
    ] })).toThrow(/duplicate id x/);
  });
});
