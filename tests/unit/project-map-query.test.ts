import { describe, it, expect } from 'vitest';
import { CONCERNS } from '../../src/projects/concerns.js';
import { diffMaps, parseMapQuery, queryMap, type MapQuery } from '../../src/projects/map-query.js';
import type { ProjectMap } from '../../src/projects/map-model.js';
import { FRAME, STRUCTURE, apply, framedMap, structuredMap } from './helpers/project-map.js';

const q = (map: ProjectMap, query: MapQuery, base = map, warnings: string[] = []) => queryMap(query, { map, base, folder: new Map(), catalog: CONCERNS, warnings }) as any;

describe('queryMap', () => {
  it('summarises counts, milestones, concern states and the gate', () => {
    const s = q(structuredMap(), { query: 'summary' }, structuredMap(), ['x']);
    expect(s.counts.features).toEqual({ live: 5, dropped: 0 });
    expect(s.milestones.map((m: { id: string }) => m.id)).toEqual(['M1', 'M2', 'M3']);
    expect(s.concerns.open).toBe(0);
    expect(s.gateWarnings).toEqual(['x']);
  });

  it('returns a slice with what it touches', () => {
    const s = q(structuredMap(), { query: 'slice', milestone: 'M1' });
    expect(s.features.map((f: { id: string }) => f.id)).toEqual(['F-001', 'F-002', 'F-005']);
    expect(s.screens.map((x: { id: string }) => x.id)).toEqual(['S-library', 'S-reader']);
    expect(s.interfaces.map((x: { id: string }) => x.id)).toEqual(['I-books']);
    expect(s.concernsDue.map((c: { id: string }) => c.id)).toEqual(['look-direction', 'tokens']);
    expect(() => q(structuredMap(), { query: 'slice', milestone: 'M9' })).toThrow('no milestone M9');
  });

  it('finds an entity and everything that points at it', () => {
    const e = q(structuredMap(), { query: 'entity', id: 'S-library' });
    expect(e.kind).toBe('screen');
    expect(e.referencedBy).toEqual(expect.arrayContaining([{ id: 'S-reader', field: 'reachedFrom' }, { id: 'F-001', field: 'screens' }]));
  });

  it('lists an activity\'s features', () => {
    expect(q(structuredMap(), { query: 'activity', id: 'A1' }).features.map((f: { id: string }) => f.id)).toEqual(['F-001', 'F-004']);
  });

  it('filters concerns by state and due milestone, with the catalog text', () => {
    const map = framedMap();
    const open = q(map, { query: 'concerns', state: 'open' });
    expect(open.every((c: { state: string; level: string }) => c.state === 'open' && c.level !== 'L0')).toBe(true);
    expect(open[0]).toHaveProperty('decides');
    expect(q(map, { query: 'concerns', due: 'M1' }).map((c: { id: string }) => c.id)).toEqual(['look-direction']);
  });
});

describe('diffMaps', () => {
  it('reports added, changed, dropped and restored entities, and concern and project changes', () => {
    const base = structuredMap();
    let next = apply(base, STRUCTURE, [
      { op: 'upsert', kind: 'feature', fields: { activity: 'A1', slice: 'M2', summary: 'Sort', screens: ['S-library'] } },
      { op: 'upsert', kind: 'feature', id: 'F-001', fields: { summary: 'See all my books' } },
      { op: 'drop', kind: 'feature', id: 'F-004', reason: 'cut' },
      { op: 'concern', id: 'cost', state: 'n/a', reason: 'free tier' },
    ]);
    next = apply(next, FRAME, [{ op: 'upsert', kind: 'project', fields: { appetite: { weeks: 8 } } }]);
    expect(diffMaps(base, next)).toEqual([
      { kind: 'project', id: 'reader', change: 'changed', fields: ['appetite'] },
      { kind: 'feature', id: 'F-001', change: 'changed', fields: ['summary'] },
      { kind: 'feature', id: 'F-004', change: 'dropped' },
      { kind: 'feature', id: 'F-006', change: 'added' },
      { kind: 'concern', id: 'cost', change: 'changed', fields: ['state', 'ref', 'reason'] },
    ]);
    const restored = apply(next, STRUCTURE, [{ op: 'upsert', kind: 'feature', id: 'F-004', fields: { dropped: false } }]);
    expect(diffMaps(next, restored)).toEqual([{ kind: 'feature', id: 'F-004', change: 'restored' }]);
  });
});

describe('parseMapQuery', () => {
  it('requires each query\'s argument and refuses unknown ones', () => {
    expect(parseMapQuery({ query: 'slice', milestone: 'M1' })).toEqual({ query: 'slice', milestone: 'M1' });
    expect(() => parseMapQuery({ query: 'slice' })).toThrow('query slice needs milestone');
    expect(() => parseMapQuery({ query: 'concerns', state: 'maybe' })).toThrow(/state must be/);
    expect(() => parseMapQuery({ query: 'everything' })).toThrow(/query must be one of/);
    expect(parseMapQuery({ query: 'concerns', state: 'unsettled', due: 'M2' })).toEqual({ query: 'concerns', state: 'unsettled', due: 'M2' });
  });
});
