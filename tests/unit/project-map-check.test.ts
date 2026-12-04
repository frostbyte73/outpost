import { describe, it, expect } from 'vitest';
import { CONCERNS } from '../../src/projects/concerns.js';
import { checkGate, touchedScreens, type Gate } from '../../src/projects/map-check.js';
import { findEntity, type ProjectMap } from '../../src/projects/map-model.js';
import { FRAME, STRUCTURE, apply, elaborate, folder, framedMap, structuredMap } from './helpers/project-map.js';

const none = folder({});
const structured = folder({ 'decisions/0001-stack.md': '# Stack', 'experience.md': '## Flows\n### F1 — Read a book' });
const check = (map: ProjectMap, gate: Gate, files = gate.level === 'L2' || gate.level === 'plan' ? structured : none) => checkGate(map, gate, files, CONCERNS);

describe('L1 gate', () => {
  it('passes a framed map', () => {
    expect(check(framedMap(), { level: 'L1' })).toEqual([]);
  });

  it('reports each missing piece of the shape', () => {
    let map = framedMap();
    map = apply(map, FRAME, [
      { op: 'upsert', kind: 'goal', id: 'G1', fields: { measure: null } },
      { op: 'drop', kind: 'activity', id: 'A3', reason: 'r' },
      { op: 'upsert', kind: 'container', id: 'C-web', fields: { repo: null } },
      { op: 'upsert', kind: 'milestone', id: 'M1', fields: { kind: 'increment', intent: null } },
      { op: 'concern', id: 'stack', state: 'open' },
    ]);
    map.appetite = null;
    expect(check(map, { level: 'L1' })).toEqual([
      'G1 has no measure',
      'no appetite — set project.appetite.weeks',
      '2 activities — the backbone needs 3-10',
      'C-web has no repo — name owner/repo, or "new"',
      'M1 has no intent',
      'M1 must be the vertical slice (kind: vertical-slice)',
      expect.stringMatching(/^concern stack \(L1\) is open/),
    ]);
  });

  it('counts a concern missing from the map as open, and ignores ones for other profiles', () => {
    const map = framedMap();
    map.concerns = map.concerns.filter((c) => c.id !== 'kill-criteria');
    const problems = check(map, { level: 'L1' });
    expect(problems).toEqual([expect.stringMatching(/^concern kill-criteria \(L0\) is open/)]);
    expect(problems.join()).not.toMatch(/core-loop|consumers/);
  });

  it('needs screens for a ui project only', () => {
    const map = apply(framedMap(), FRAME, [
      { op: 'drop', kind: 'screen', id: 'S-library', reason: 'r' },
      { op: 'drop', kind: 'screen', id: 'S-reader', reason: 'r' },
    ]);
    expect(check(map, { level: 'L1' })).toContain('no screens — a ui or game project names its main screens at L1');
    map.profiles = ['service'];
    expect(check(map, { level: 'L1' }).join()).not.toMatch(/no screens/);
  });
});

describe('L2 gate', () => {
  it('passes a structured map', () => {
    expect(check(structuredMap(), { level: 'L2' })).toEqual([]);
  });

  it('enforces coverage both ways between activities, features and slices', () => {
    let map = structuredMap();
    map = apply(map, STRUCTURE, [
      { op: 'drop', kind: 'feature', id: 'F-003', reason: 'cut' },
      { op: 'upsert', kind: 'feature', id: 'F-004', fields: { slice: null } },
    ]);
    expect(check(map, { level: 'L2' })).toEqual([
      'A3 (Track progress) has no features',
      'F-004 is in no slice',
      'M2 has no features',
      'M3 has no features',
    ]);
  });

  it('flags a feature in a dropped milestone', () => {
    const map = apply(structuredMap(), STRUCTURE, [{ op: 'drop', kind: 'milestone', id: 'M3', reason: 'r', upstream: { reason: 'cut' } }]);
    expect(check(map, { level: 'L2' })).toContain('F-003 is in M3, which is dropped');
  });

  it('checks navigation, components, interfaces, risks and the appetite', () => {
    let map = structuredMap();
    map = apply(map, STRUCTURE, [
      { op: 'upsert', kind: 'screen', id: 'S-reader', fields: { reachedFrom: null, components: null } },
      { op: 'drop', kind: 'interface', id: 'I-books', reason: 'r' },
      { op: 'upsert', kind: 'feature', id: 'F-001', fields: { interfaces: null, screens: null } },
      { op: 'upsert', kind: 'milestone', id: 'M3', fields: { sizeWeeks: 3 } },
    ]);
    findEntity(map, 'risk', 'R1')!.resolvedBy = undefined;
    expect(check(map, { level: 'L2' })).toEqual([
      'F-001 names no screen',
      'S-reader isn\'t reached from any screen',
      'S-reader lists no components',
      'C-web is in no interface',
      'C-api is in no interface',
      'R1 is high severity and unresolved — spike it, decide it in an ADR, or accept it',
      'milestones total 7 weeks against an appetite of 6 — cut scope, or change the appetite upstream',
    ]);
  });

  it('needs exactly one entry screen', () => {
    const map = apply(structuredMap(), STRUCTURE, [{ op: 'upsert', kind: 'screen', id: 'S-reader', fields: { entry: true } }]);
    expect(check(map, { level: 'L2' })).toContain('2 entry screens — mark exactly one screen entry: true');
  });

  it('needs a decision record, and for a ui project task flows and every screen reachable from the entry', () => {
    const map = apply(structuredMap(), STRUCTURE, [
      { op: 'upsert', kind: 'screen', id: 'S-stats', fields: { name: 'Stats', purpose: 'Pages read', components: ['K-page'], reachedFrom: ['S-reader'] }, upstream: { reason: 'r' } },
      { op: 'upsert', kind: 'screen', id: 'S-reader', fields: { reachedFrom: ['S-stats'] } },
    ]);
    expect(check(map, { level: 'L2' }, none)).toEqual([
      'S-reader can\'t be reached from the entry screen S-library',
      'S-stats can\'t be reached from the entry screen S-library',
      'no ADR in decisions/ — record the stack decision as decisions/NNNN-<slug>.md',
      'experience.md has no ## Flows — write one task flow per core activity',
    ]);
    map.profiles = ['service'];
    expect(check(map, { level: 'L2' }, folder({ 'decisions/0001-stack.md': '# Stack' })).join()).not.toMatch(/ADR|Flows|reached/);
  });

  it('leaves no concern open, deeper ones included', () => {
    const map = structuredMap();
    map.concerns = map.concerns.filter((c) => c.id !== 'tokens' && c.id !== 'cost');
    expect(check(map, { level: 'L2' })).toEqual([
      expect.stringMatching(/^concern cost \(L2\) is open/),
      expect.stringMatching(/^concern tokens \(L3\) is open/),
    ]);
  });
});

function elaboratedM1(): { map: ProjectMap; files: Record<string, string> } {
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

describe('L3 gate', () => {
  it('passes a fully elaborated milestone', () => {
    const { map, files } = elaboratedM1();
    expect(check(map, { level: 'L3', milestone: 'M1' }, folder(files))).toEqual([]);
  });

  it('reports missing steps, entity files, the brief and due concerns', () => {
    const { map } = elaboratedM1();
    const m = apply(map, elaborate('M1'), [{ op: 'upsert', kind: 'feature', id: 'F-002', fields: { steps: null } }]);
    m.concerns = m.concerns.map((c) => (c.id === 'tokens' ? { id: 'tokens', state: 'deferred', by: 'M1' } : c));
    expect(check(m, { level: 'L3', milestone: 'M1' }, folder({ 'screens/S-library.md': '#' }))).toEqual([
      'F-002 has no test steps',
      'screens/S-reader.md is missing',
      'interfaces/I-books.* is missing',
      'milestones/M1.md is missing',
      'concern tokens is due by M1 — settle it now',
    ]);
  });

  it('needs a quality feature covering every screen the slice touches', () => {
    const { map, files } = elaboratedM1();
    const m = apply(map, STRUCTURE, [{ op: 'upsert', kind: 'feature', id: 'F-005', fields: { screens: ['S-library'] } }]);
    expect(check(m, { level: 'L3', milestone: 'M1' }, folder(files))).toEqual(['S-reader has no quality feature in M1 checking it against its mockup']);
  });

  it('needs states on every touched screen', () => {
    const { map, files } = elaboratedM1();
    const m = apply(map, STRUCTURE, [{ op: 'upsert', kind: 'screen', id: 'S-reader', fields: { states: null } }]);
    expect(check(m, { level: 'L3', milestone: 'M1' }, folder(files))).toEqual(['S-reader lists no states']);
  });

  it('checks the brief lists the milestone\'s prerequisites', () => {
    const { map, files } = elaboratedM1();
    const m = apply(map, FRAME, [{ op: 'upsert', kind: 'prerequisite', fields: { what: 'Create the storage bucket', neededBy: 'M1' } }]);
    expect(check(m, { level: 'L3', milestone: 'M1' }, folder(files))).toEqual(['milestones/M1.md doesn\'t list prerequisite X1']);
    expect(check(m, { level: 'L3', milestone: 'M1' }, folder({ ...files, 'milestones/M1.md': 'Needs X1 done' }))).toEqual([]);
  });

  it('refuses a gate on a missing, dropped or done milestone', () => {
    const { map } = elaboratedM1();
    expect(check(map, { level: 'L3', milestone: 'M9' })).toEqual(['M9 doesn\'t exist']);
    findEntity(map, 'milestone', 'M1')!.status = 'done';
    expect(check(map, { level: 'mockups', milestone: 'M1' })).toEqual(['M1 is already done']);
  });
});

describe('mockups gate', () => {
  const kit = '<div data-component="K-book-row"></div><div data-component="K-page"></div>';
  const mock = (states: string[]) => states.map((s) => `<section data-state="${s}">Pride and Prejudice</section>`).join('');

  it('passes when every touched screen has every state and its components are in the kit', () => {
    const { map } = elaboratedM1();
    const files = { 'mockups/_kit.html': kit, 'mockups/S-library.html': mock(['empty', 'populated']), 'mockups/S-reader.html': mock(['loading', 'populated']) };
    expect(touchedScreens(map, 'M1')).toEqual(['S-library', 'S-reader']);
    expect(check(map, { level: 'mockups', milestone: 'M1' }, folder(files))).toEqual([]);
  });

  it('reports a missing kit, mockup, state, kit component and placeholder text', () => {
    const { map } = elaboratedM1();
    expect(check(map, { level: 'mockups', milestone: 'M1' }, folder({ 'mockups/S-library.html': mock(['empty']) }))).toEqual([
      'mockups/_kit.html is missing',
      'mockups/S-library.html has no data-state="populated" section',
      'mockups/S-reader.html is missing',
    ]);
    const files = {
      'mockups/_kit.html': '<div data-component="K-book-row"></div>',
      'mockups/S-library.html': mock(['empty', 'populated']) + '<p>Lorem ipsum dolor</p>',
      'mockups/S-reader.html': mock(['loading', 'populated']),
    };
    expect(check(map, { level: 'mockups', milestone: 'M1' }, folder(files))).toEqual([
      'mockups/S-library.html has placeholder text ("Lorem ipsum") — use real copy',
      'K-page, used on S-reader, isn\'t in mockups/_kit.html',
    ]);
  });

  it('is empty for a project with no ui', () => {
    const { map } = elaboratedM1();
    map.profiles = ['service'];
    expect(check(map, { level: 'mockups', milestone: 'M1' })).toEqual([]);
  });
});

describe('overdue concerns', () => {
  it('flags, at any gate, a concern deferred to a milestone that has landed or been dropped', () => {
    const map = structuredMap();
    findEntity(map, 'milestone', 'M1')!.status = 'done';
    const dropped = apply(map, FRAME, [{ op: 'drop', kind: 'milestone', id: 'M3', reason: 'cut' }]);
    dropped.concerns = dropped.concerns.map((c) => (c.id === 'cost' ? { id: 'cost', state: 'deferred', by: 'M3' } : c));
    const overdue = check(dropped, { level: 'L1' }).filter((p) => p.startsWith('concern'));
    expect(overdue).toEqual([
      'concern look-direction was due by M1, which is done — settle it now',
      'concern cost is deferred to M3, which is dropped — defer it to a live milestone',
      'concern tokens was due by M1, which is done — settle it now',
    ]);
  });
});

describe('plan and design gates', () => {
  const kit = '<div data-component="K-book-row"></div><div data-component="K-page"></div>';
  const mock = (states: string[]) => states.map((s) => `<section data-state="${s}">Pride and Prejudice</section>`).join('');
  const withStates = () => apply(structuredMap(), STRUCTURE, [
    { op: 'upsert', kind: 'screen', id: 'S-library', fields: { states: ['populated'] } },
    { op: 'upsert', kind: 'screen', id: 'S-reader', fields: { states: ['populated'] } },
  ]);

  it('plan gate = L1 + L2 minus design concerns', () => {
    const map = structuredMap();
    map.concerns = map.concerns.map((c) => (c.id === 'look-direction' ? { id: 'look-direction', state: 'open' } : c));
    expect(check(map, { level: 'plan' }).join()).not.toMatch(/look-direction/);
    map.concerns = map.concerns.map((c) => (c.id === 'stack' ? { id: 'stack', state: 'open' } : c));
    expect(check(map, { level: 'plan' }).join()).toMatch(/concern stack/);
  });

  it('plan gate warns once for an open L1 concern', () => {
    const map = structuredMap();
    map.concerns = map.concerns.map((c) => (c.id === 'stack' ? { id: 'stack', state: 'open' } : c));
    expect(check(map, { level: 'plan' }).filter((p) => p.startsWith('concern stack'))).toHaveLength(1);
  });

  it('design gate accepts an n/a design concern and warns on a deferred one', () => {
    const map = withStates();
    const files = folder({ 'mockups/_kit.html': kit, 'mockups/S-library.html': mock(['populated']), 'mockups/S-reader.html': mock(['populated']) });
    map.concerns = map.concerns.map((c) => (c.id === 'tokens' ? { id: 'tokens', state: 'n/a', reason: 'r' } : c));
    expect(check(map, { level: 'design' }, files).join()).not.toMatch(/concern tokens/);
    map.concerns = map.concerns.map((c) => (c.id === 'tokens' ? { id: 'tokens', state: 'deferred', by: 'M1' } : c));
    expect(check(map, { level: 'design' }, files).join()).toMatch(/concern tokens/);
  });

  it('design gate covers every live screen', () => {
    const map = withStates();
    map.concerns = map.concerns.map((c) => (c.id === 'tokens' ? { id: 'tokens', state: 'decided', ref: 'tokens.json' } : c));
    const files = { 'mockups/_kit.html': kit, 'mockups/S-library.html': mock(['populated']) };
    expect(check(map, { level: 'design' }, folder(files))).toContain('mockups/S-reader.html is missing');
    const dropped = apply(map, STRUCTURE, [{ op: 'drop', kind: 'screen', id: 'S-reader', reason: 'cut', upstream: { reason: 'cut' } }]);
    expect(check(dropped, { level: 'design' }, folder(files)).join()).not.toMatch(/S-reader\.html/);
  });

  it('design gate needs design concerns decided and every screen to have states', () => {
    const map = withStates();
    const files = folder({ 'mockups/_kit.html': kit, 'mockups/S-library.html': mock(['populated']), 'mockups/S-reader.html': mock(['populated']) });
    map.concerns = map.concerns.map((c) => (c.id === 'tokens' ? { id: 'tokens', state: 'open' } : c));
    expect(check(map, { level: 'design' }, files).join()).toMatch(/concern tokens/);
    const noStates = apply(map, STRUCTURE, [{ op: 'upsert', kind: 'screen', id: 'S-reader', fields: { states: null } }]);
    expect(check(noStates, { level: 'design' }, files)).toContain('S-reader lists no states');
  });

  it('L3 checks screenStates against the mockup', () => {
    const { map, files } = elaboratedM1();
    const m = apply(map, elaborate('M1'), [{ op: 'upsert', kind: 'feature', id: 'F-001', fields: { screenStates: ['S-library#empty'] } }]);
    const noScreens = Object.fromEntries(Object.entries(files).filter(([k]) => !k.startsWith('screens/')));
    const bad = check(m, { level: 'L3', milestone: 'M1' }, folder({ ...noScreens, 'mockups/S-library.html': mock(['populated']) }));
    expect(bad).toEqual(['"S-library#empty" has no section in mockups/S-library.html — draw it in a conversation']);
    expect(check(m, { level: 'L3', milestone: 'M1' }, folder({ ...noScreens, 'mockups/S-library.html': mock(['empty']) }))).toEqual([]);
  });

  it('legacy gates still check', () => {
    const { map } = elaboratedM1();
    expect(check(map, { level: 'mockups', milestone: 'M1' }, none)).toContain('mockups/S-library.html is missing');
  });
});
