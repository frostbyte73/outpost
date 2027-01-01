import { CONCERNS, applicableConcerns } from '../../../src/projects/concerns.js';
import { emptyMap, type ProjectMap } from '../../../src/projects/map-model.js';
import { applyOps, type Op, type OpContext } from '../../../src/projects/map-ops.js';
import type { FolderView } from '../../../src/projects/map-check.js';

export const FRAME: OpContext = { levels: ['L0', 'L1'] };
export const STRUCTURE: OpContext = { levels: ['L2'] };
export const elaborate = (milestone: string): OpContext => ({ levels: ['L3'], milestone });

export function apply(map: ProjectMap, ctx: OpContext, ops: Op[]): ProjectMap {
  const r = applyOps(map, ops, ctx, CONCERNS);
  if ('error' in r) throw new Error(r.error);
  return r.map;
}

/** A ui project that passes the L1 gate. */
export function framedMap(): ProjectMap {
  let map = apply(emptyMap('reader'), FRAME, [
    { op: 'upsert', kind: 'project', fields: { profiles: ['ui'], appetite: { weeks: 6, start: '2026-12-01' } } },
    { op: 'upsert', kind: 'goal', tempId: '$g', fields: { outcome: 'Readers finish more books', measure: '30% of started books finished' } },
    { op: 'upsert', kind: 'actor', tempId: '$u', fields: { name: 'Reader' } },
    { op: 'upsert', kind: 'activity', fields: { actor: '$u', name: 'Find a book', goals: ['$g'] } },
    { op: 'upsert', kind: 'activity', fields: { actor: '$u', name: 'Read', goals: ['$g'] } },
    { op: 'upsert', kind: 'activity', fields: { actor: '$u', name: 'Track progress', goals: ['$g'] } },
    { op: 'upsert', kind: 'screen', id: 'S-library', fields: { name: 'Library', purpose: 'Browse owned books' } },
    { op: 'upsert', kind: 'screen', id: 'S-reader', fields: { name: 'Reader', purpose: 'Read a book' } },
    { op: 'upsert', kind: 'container', id: 'C-web', fields: { name: 'Web app', repo: 'new', owns: ['reading position'] } },
    { op: 'upsert', kind: 'container', id: 'C-api', fields: { name: 'API', repo: 'new', owns: ['library'] } },
    { op: 'upsert', kind: 'risk', fields: { question: 'Can EPUB render fast enough on a phone?', severity: 'high' } },
    { op: 'upsert', kind: 'milestone', fields: { title: 'M1 — Open and read one book', kind: 'vertical-slice', intent: 'Thin end-to-end read' } },
    { op: 'upsert', kind: 'milestone', fields: { title: 'M2 — Library', kind: 'increment', intent: 'Browse and search', dependsOn: ['M1'] } },
    { op: 'upsert', kind: 'milestone', fields: { title: 'M3 — Progress', kind: 'increment', intent: 'Stats', dependsOn: ['M2'] } },
  ]);
  const l1 = applicableConcerns(CONCERNS, map.profiles).filter((d) => d.level === 'L0' || d.level === 'L1');
  map = apply(map, FRAME, l1.map((d) => (d.refPattern
    ? { op: 'concern', id: d.id, state: 'deferred', by: 'M1' }
    : { op: 'concern', id: d.id, state: 'decided', ref: 'brief.md' })));
  return map;
}

/** framedMap() carried through structure until it passes the L2 gate. */
export function structuredMap(): ProjectMap {
  let map = framedMap();
  map = apply(map, STRUCTURE, [
    { op: 'upsert', kind: 'component', id: 'K-book-row', fields: { name: 'Book row' } },
    { op: 'upsert', kind: 'component', id: 'K-page', fields: { name: 'Page' } },
    { op: 'upsert', kind: 'screen', id: 'S-library', fields: { entry: true, components: ['K-book-row'] } },
    { op: 'upsert', kind: 'screen', id: 'S-reader', fields: { reachedFrom: ['S-library'], components: ['K-page'] } },
    { op: 'upsert', kind: 'interface', id: 'I-books', fields: { from: 'C-web', to: 'C-api', style: 'http-json', ops: ['list books'] } },
    { op: 'upsert', kind: 'feature', fields: { activity: 'A1', slice: 'M1', summary: 'See my books', screens: ['S-library'], interfaces: ['I-books'] } },
    { op: 'upsert', kind: 'feature', fields: { activity: 'A2', slice: 'M1', summary: 'Open a book and read', screens: ['S-reader'] } },
    { op: 'upsert', kind: 'feature', fields: { activity: 'A3', slice: 'M3', summary: 'See pages read this week', screens: ['S-library'] } },
    { op: 'upsert', kind: 'feature', fields: { activity: 'A1', slice: 'M2', summary: 'Search by title', screens: ['S-library'] } },
    { op: 'upsert', kind: 'feature', fields: { activity: 'A2', slice: 'M1', summary: 'Library and reader match their mockups', screens: ['S-library', 'S-reader'], quality: true } },
    { op: 'upsert', kind: 'risk', id: 'R1', fields: { resolvedBy: { kind: 'spike', ref: 'spikes/R1.md' } } },
    ...['M1', 'M2', 'M3'].map((id): Op => ({ op: 'upsert', kind: 'milestone', id, fields: { sizeWeeks: 2 } })),
  ]);
  const rest = applicableConcerns(CONCERNS, map.profiles).filter((d) => d.level === 'L2' || d.level === 'L3');
  return apply(map, STRUCTURE, rest.map((d) => (d.level === 'L3'
    ? { op: 'concern', id: d.id, state: 'deferred', by: 'M1' }
    : { op: 'concern', id: d.id, state: 'decided', ref: 'architecture.md' })));
}

export function elaboratedM1(): { map: ProjectMap; files: Record<string, string> } {
  const structured = apply(structuredMap(), STRUCTURE, [
    { op: 'upsert', kind: 'screen', id: 'S-library', fields: { states: ['empty', 'populated'] } },
    { op: 'upsert', kind: 'screen', id: 'S-reader', fields: { states: ['loading', 'populated'] } },
  ]);
  const map = apply(structured, elaborate('M1'), [
    { op: 'upsert', kind: 'feature', id: 'F-001', fields: { steps: ['Open the app', 'Three books are listed'] } },
    { op: 'upsert', kind: 'feature', id: 'F-002', fields: { steps: ['Tap a book', 'Page 1 shows'] } },
    { op: 'upsert', kind: 'feature', id: 'F-005', fields: { steps: ['Compare each state to its mockup at 375 and 1440 px'] } },
    { op: 'concern', id: 'tokens', state: 'decided', ref: 'tokens.json' },
    // Deferred to M1 by framedMap(): settling it here keeps the schedule, so it isn't upstream.
    { op: 'concern', id: 'look-direction', state: 'decided', ref: 'spikes/look.md' },
  ]);
  const files = {
    'screens/S-library.md': '# Library', 'screens/S-reader.md': '# Reader',
    'interfaces/I-books.yaml': 'openapi: 3.1.0', 'milestones/M1.md': '# M1',
  };
  return { map, files };
}

export function folder(files: Record<string, string>): FolderView {
  return {
    read: (p) => files[p],
    list: (dir) => Object.keys(files).filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)),
  };
}
