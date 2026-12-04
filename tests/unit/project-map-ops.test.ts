import { describe, it, expect } from 'vitest';
import { CONCERNS } from '../../src/projects/concerns.js';
import { emptyMap, findEntity, type ProjectMap } from '../../src/projects/map-model.js';
import { applyOps, type Op, type OpContext } from '../../src/projects/map-ops.js';
import { FRAME, STRUCTURE, apply, elaborate, framedMap, structuredMap } from './helpers/project-map.js';

const run = (map: ProjectMap, ctx: OpContext, ops: unknown) => applyOps(map, ops, ctx, CONCERNS);
const errorOf = (map: ProjectMap, ctx: OpContext, ops: unknown) => {
  const r = run(map, ctx, ops);
  return 'error' in r ? r.error : undefined;
};

describe('applyOps: ids', () => {
  it('issues numeric ids in sequence, padding features to three digits', () => {
    const map = structuredMap();
    expect(map.goals.map((g) => g.id)).toEqual(['G1']);
    expect(map.activities.map((a) => a.id)).toEqual(['A1', 'A2', 'A3']);
    expect(map.features.map((f) => f.id)).toEqual(['F-001', 'F-002', 'F-003', 'F-004', 'F-005']);
  });

  it('never reissues the id of a dropped entity', () => {
    let map = structuredMap();
    map = apply(map, STRUCTURE, [{ op: 'drop', kind: 'feature', id: 'F-005', reason: 'merged into F-002' }]);
    map = apply(map, STRUCTURE, [{ op: 'upsert', kind: 'feature', fields: { activity: 'A1', slice: 'M2', summary: 'Sort', screens: ['S-library'] } }]);
    expect(map.features.map((f) => f.id)).toContain('F-006');
    expect(findEntity(map, 'feature', 'F-005')).toMatchObject({ dropped: true, dropReason: 'merged into F-002' });
  });

  it('resolves tempIds within one call and reports what they became', () => {
    const r = run(emptyMap('x'), FRAME, [
      { op: 'upsert', kind: 'goal', tempId: '$g', fields: { outcome: 'o' } },
      { op: 'upsert', kind: 'actor', tempId: '$u', fields: { name: 'n' } },
      { op: 'upsert', kind: 'activity', tempId: '$a', fields: { actor: '$u', name: 'a', goals: ['$g'] } },
    ]);
    if ('error' in r) throw new Error(r.error);
    expect(r.ids).toEqual({ $g: 'G1', $u: 'U1', $a: 'A1' });
    expect(r.map.activities[0]).toMatchObject({ actor: 'U1', goals: ['G1'] });
  });

  it('refuses an invented numeric id and a missing slug id', () => {
    expect(errorOf(emptyMap('x'), FRAME, [{ op: 'upsert', kind: 'goal', id: 'G7', fields: { outcome: 'o' } }])).toMatch(/issued by the daemon/);
    expect(errorOf(emptyMap('x'), FRAME, [{ op: 'upsert', kind: 'screen', fields: { name: 'n' } }])).toMatch(/needs an id like S-/);
    expect(errorOf(emptyMap('x'), FRAME, [{ op: 'upsert', kind: 'screen', id: 'S-Bad Name', fields: { name: 'n' } }])).toMatch(/kebab-name/);
  });

  it('refuses a malformed or reused tempId', () => {
    expect(errorOf(emptyMap('x'), FRAME, [{ op: 'upsert', kind: 'goal', tempId: 'g', fields: { outcome: 'o' } }])).toMatch(/\$name/);
    expect(errorOf(emptyMap('x'), FRAME, [
      { op: 'upsert', kind: 'goal', tempId: '$g', fields: { outcome: 'o' } },
      { op: 'upsert', kind: 'goal', tempId: '$g', fields: { outcome: 'p' } },
    ])).toMatch(/already used/);
  });
});

describe('applyOps: fields and refs', () => {
  it('refuses unknown kinds, unknown fields and wrong types', () => {
    const map = framedMap();
    expect(errorOf(map, FRAME, [{ op: 'upsert', kind: 'epic', fields: {} }])).toMatch(/unknown kind/);
    expect(errorOf(map, FRAME, [{ op: 'upsert', kind: 'goal', id: 'G1', fields: { colour: 'red' } }])).toMatch(/no field colour/);
    expect(errorOf(map, FRAME, [{ op: 'upsert', kind: 'risk', id: 'R1', fields: { severity: 'extreme' } }])).toMatch(/one of high, medium, low/);
    expect(errorOf(map, FRAME, [{ op: 'upsert', kind: 'activity', id: 'A1', fields: { goals: 'G1' } }])).toMatch(/array/);
  });

  it('requires required fields on create and refuses clearing them', () => {
    expect(errorOf(emptyMap('x'), FRAME, [{ op: 'upsert', kind: 'goal', fields: { measure: 'm' } }])).toMatch(/needs outcome/);
    expect(errorOf(framedMap(), FRAME, [{ op: 'upsert', kind: 'goal', id: 'G1', fields: { outcome: null } }])).toMatch(/can't be cleared/);
  });

  it('clears an optional field with null', () => {
    const map = apply(framedMap(), FRAME, [{ op: 'upsert', kind: 'goal', id: 'G1', fields: { measure: null } }]);
    expect(map.goals[0]!.measure).toBeUndefined();
  });

  it('refuses refs that are missing, dropped or point at the entity itself', () => {
    let map = structuredMap();
    expect(errorOf(map, STRUCTURE, [{ op: 'upsert', kind: 'feature', id: 'F-001', fields: { activity: 'A9' } }])).toMatch(/A9 doesn't exist/);
    map = apply(map, STRUCTURE, [{ op: 'drop', kind: 'component', id: 'K-page', reason: 'r' }]);
    expect(errorOf(map, STRUCTURE, [{ op: 'upsert', kind: 'screen', id: 'S-reader', fields: { components: ['K-page'] } }])).toMatch(/K-page is dropped/);
    expect(errorOf(map, STRUCTURE, [{ op: 'upsert', kind: 'screen', id: 'S-reader', fields: { reachedFrom: ['S-reader'] } }])).toMatch(/itself/);
  });

  it('refuses a dependsOn cycle', () => {
    expect(errorOf(framedMap(), FRAME, [{ op: 'upsert', kind: 'milestone', id: 'M1', fields: { dependsOn: ['M3'] } }])).toBe('op 0: dependsOn cycle: M1 → M3 → M2 → M1');
  });

  it('keeps the engine-only milestone statuses away from ops', () => {
    expect(errorOf(structuredMap(), elaborate('M1'), [{ op: 'upsert', kind: 'milestone', id: 'M1', fields: { status: 'done' } }])).toMatch(/planned or specified/);
  });
});

describe('applyOps: level ownership', () => {
  it('refuses writing deeper than the step\'s level', () => {
    expect(errorOf(framedMap(), FRAME, [{ op: 'upsert', kind: 'milestone', id: 'M1', fields: { sizeWeeks: 2 } }])).toMatch(/L2; this step writes L0\+L1 and can't go deeper/);
  });

  it('requires upstream to write above the step\'s level, and reports it', () => {
    const map = structuredMap();
    const op: Op = { op: 'upsert', kind: 'goal', id: 'G1', fields: { measure: '40% finished' } };
    expect(errorOf(map, STRUCTURE, [op])).toMatch(/mark the op upstream/);
    const r = run(map, STRUCTURE, [{ op: 'upsert', kind: 'feature', id: 'F-001', fields: { summary: 's' } }, { ...op, upstream: { reason: 'user raised the bar' } }]);
    if ('error' in r) throw new Error(r.error);
    expect(r.upstream).toEqual([{ index: 1, reason: 'user raised the bar' }]);
  });

  it('treats creating a shallower kind as upstream', () => {
    expect(errorOf(structuredMap(), STRUCTURE, [{ op: 'upsert', kind: 'screen', id: 'S-settings', fields: { name: 'Settings' } }])).toMatch(/upstream/);
  });

  it('refuses an upstream marker on an op that changes nothing above', () => {
    expect(errorOf(structuredMap(), STRUCTURE, [{ op: 'upsert', kind: 'feature', id: 'F-001', fields: { summary: 's' }, upstream: { reason: 'r' } }])).toMatch(/changes nothing above/);
    expect(errorOf(structuredMap(), STRUCTURE, [{ op: 'upsert', kind: 'goal', id: 'G1', fields: { measure: 'm' }, upstream: {} }])).toMatch(/upstream must be/);
  });

  it('lets any step write level-free fields', () => {
    const spike: OpContext = { levels: [] };
    const map = apply(framedMap(), spike, [{ op: 'upsert', kind: 'risk', id: 'R1', fields: { resolvedBy: { kind: 'spike', ref: 'spikes/R1.md' } } }]);
    expect(map.risks[0]!.resolvedBy).toEqual({ kind: 'spike', ref: 'spikes/R1.md' });
    expect(errorOf(map, spike, [{ op: 'upsert', kind: 'risk', id: 'R1', fields: { question: 'q' } }])).toMatch(/writes no planning level/);
  });
});

describe('applyOps: screen states', () => {
  it('screen states are L2', () => {
    const r = run(structuredMap(), STRUCTURE, [{ op: 'upsert', kind: 'screen', id: 'S-library', fields: { states: ['empty'] } }]);
    expect('error' in r).toBe(false);
  });

  it('screenStates refs are checked', () => {
    const map = apply(structuredMap(), STRUCTURE, [{ op: 'upsert', kind: 'screen', id: 'S-library', fields: { states: ['empty'] } }]);
    const on = (screenStates: string[]) => errorOf(map, elaborate('M1'), [{ op: 'upsert', kind: 'feature', id: 'F-001', fields: { screenStates } }]);
    expect(on(['S-library#empty'])).toBeUndefined();
    expect(on(['S-library#nope'])).toMatch(/S-library has no state "nope"/);
    expect(on(['S-reader#empty'])).toMatch(/S-reader/);
    expect(on(['S-library'])).toMatch(/<S-id>#<state>/);
  });
});

describe('applyOps: L3 is for the next milestone only', () => {
  it('writes steps only on the milestone being specified', () => {
    const map = structuredMap();
    expect(apply(map, elaborate('M1'), [{ op: 'upsert', kind: 'feature', id: 'F-001', fields: { steps: ['Open the app', 'See three books'] } }])
      .features[0]!.steps).toEqual(['Open the app', 'See three books']);
    expect(errorOf(map, elaborate('M1'), [{ op: 'upsert', kind: 'feature', id: 'F-003', fields: { steps: ['x'] } }])).toMatch(/F-003 is in M3; this step specifies M1 only/);
    expect(errorOf(map, { levels: ['L3'] }, [{ op: 'upsert', kind: 'feature', id: 'F-001', fields: { steps: ['x'] } }])).toMatch(/specifying one milestone/);
  });
});

describe('applyOps: landed milestones are frozen', () => {
  const landed = () => {
    const map = structuredMap();
    findEntity(map, 'milestone', 'M1')!.status = 'done';
    return map;
  };

  it('refuses editing or dropping a done milestone or its features', () => {
    const map = landed();
    const up = { upstream: { reason: 'r' } };
    expect(errorOf(map, FRAME, [{ op: 'upsert', kind: 'milestone', id: 'M1', fields: { intent: 'x' } }])).toMatch(/frozen/);
    expect(errorOf(map, FRAME, [{ op: 'drop', kind: 'milestone', id: 'M1', reason: 'r' }])).toMatch(/frozen/);
    expect(errorOf(map, STRUCTURE, [{ op: 'upsert', kind: 'feature', id: 'F-001', fields: { summary: 'x' } }])).toMatch(/frozen/);
    expect(errorOf(map, STRUCTURE, [{ op: 'drop', kind: 'feature', id: 'F-001', reason: 'r' }])).toMatch(/frozen/);
    expect(errorOf(map, STRUCTURE, [{ op: 'upsert', kind: 'feature', id: 'F-003', fields: { slice: 'M1' } }])).toMatch(/can't take new features/);
    expect(errorOf(map, FRAME, [{ op: 'concern', id: 'stack', state: 'deferred', by: 'M1', ...up }])).toMatch(/already done/);
  });
});

describe('applyOps: drop and restore', () => {
  it('needs a reason, and dropping twice is a no-op', () => {
    const map = structuredMap();
    expect(errorOf(map, STRUCTURE, [{ op: 'drop', kind: 'feature', id: 'F-004', reason: ' ' }])).toMatch(/needs a reason/);
    const once = apply(map, STRUCTURE, [{ op: 'drop', kind: 'feature', id: 'F-004', reason: 'cut' }]);
    expect(apply(once, STRUCTURE, [{ op: 'drop', kind: 'feature', id: 'F-004', reason: 'again' }])).toEqual(once);
  });

  it('refuses editing a dropped entity unless the edit restores it', () => {
    const map = apply(structuredMap(), STRUCTURE, [{ op: 'drop', kind: 'feature', id: 'F-004', reason: 'cut' }]);
    expect(errorOf(map, STRUCTURE, [{ op: 'upsert', kind: 'feature', id: 'F-004', fields: { summary: 's' } }])).toMatch(/dropped; restore/);
    const back = apply(map, STRUCTURE, [{ op: 'upsert', kind: 'feature', id: 'F-004', fields: { dropped: false } }]);
    expect(findEntity(back, 'feature', 'F-004')).not.toHaveProperty('dropped');
  });
});

describe('applyOps: concerns', () => {
  it('refuses an unknown concern or a state missing its companion field', () => {
    const map = framedMap();
    expect(errorOf(map, FRAME, [{ op: 'concern', id: 'vibes', state: 'decided', ref: 'x' }])).toMatch(/unknown concern/);
    expect(errorOf(map, FRAME, [{ op: 'concern', id: 'stack', state: 'decided' }])).toMatch(/needs a ref/);
    expect(errorOf(map, FRAME, [{ op: 'concern', id: 'stack', state: 'deferred' }])).toMatch(/by: <milestone>/);
    expect(errorOf(map, FRAME, [{ op: 'concern', id: 'stack', state: 'n/a' }])).toMatch(/needs a reason/);
    expect(errorOf(map, FRAME, [{ op: 'concern', id: 'stack', state: 'deferred', by: 'M9' }])).toMatch(/M9 doesn't exist/);
  });

  it('settles look-direction only from a spike', () => {
    const map = framedMap();
    expect(errorOf(map, FRAME, [{ op: 'concern', id: 'look-direction', state: 'decided', ref: 'experience.md' }])).toMatch(/\^\(spikes\//);
    expect(errorOf(map, FRAME, [{ op: 'concern', id: 'look-direction', state: 'decided', ref: 'spikes/look.md' }])).toBeUndefined();
  });

  it('lets a step settle a deeper concern early, but a shallower one only upstream', () => {
    expect(errorOf(framedMap(), FRAME, [{ op: 'concern', id: 'data-model', state: 'decided', ref: 'architecture.md' }])).toBeUndefined();
    expect(errorOf(structuredMap(), STRUCTURE, [{ op: 'concern', id: 'stack', state: 'decided', ref: 'decisions/0002.md' }])).toMatch(/upstream/);
  });

  it('an elaborate step settles a shallower concern deferred to its own milestone without upstream', () => {
    const toM1 = apply(structuredMap(), STRUCTURE, [{ op: 'concern', id: 'data-model', state: 'deferred', by: 'M1' }]);
    const settle: Op = { op: 'concern', id: 'data-model', state: 'decided', ref: 'architecture.md' };
    const r = run(toM1, elaborate('M1'), [settle]);
    if ('error' in r) throw new Error(r.error);
    expect(r.upstream).toEqual([]);
    expect(r.map.concerns.find((c) => c.id === 'data-model')).toMatchObject({ state: 'decided' });

    const toM2 = apply(structuredMap(), STRUCTURE, [{ op: 'concern', id: 'data-model', state: 'deferred', by: 'M2' }]);
    expect(errorOf(toM2, elaborate('M1'), [settle])).toMatch(/upstream/);
    expect(errorOf(toM1, elaborate('M1'), [{ op: 'concern', id: 'data-model', state: 'deferred', by: 'M2' }])).toMatch(/upstream/);
  });

  it('design-owned concern needs no upstream from a design step', () => {
    const ctx: OpContext = { levels: ['L2', 'L3'], owns: 'design' };
    const op: Op = { op: 'concern', id: 'look-direction', state: 'decided', ref: 'DESIGN.md#direction' };
    const r = run(structuredMap(), ctx, [op]);
    if ('error' in r) throw new Error(r.error);
    expect(r.upstream).toEqual([]);
  });

  it('design-owned concern from a non-design L2 step still needs upstream', () => {
    expect(errorOf(structuredMap(), { levels: ['L2'] }, [{ op: 'concern', id: 'look-direction', state: 'decided', ref: 'DESIGN.md#direction' }])).toMatch(/mark the op upstream/);
  });

  it('replaces a concern in place', () => {
    const map = apply(framedMap(), FRAME, [{ op: 'concern', id: 'stack', state: 'n/a', reason: 'no code' }]);
    expect(map.concerns.filter((c) => c.id === 'stack')).toEqual([{ id: 'stack', state: 'n/a', reason: 'no code' }]);
  });
});

describe('applyOps: atomicity and project fields', () => {
  it('leaves the base untouched and names the failing op', () => {
    const map = framedMap();
    const before = structuredClone(map);
    const r = run(map, FRAME, [
      { op: 'upsert', kind: 'goal', fields: { outcome: 'second goal' } },
      { op: 'upsert', kind: 'goal', id: 'G1', fields: { nope: 1 } },
    ]);
    expect(r).toEqual({ error: expect.stringMatching(/^op 1: /) });
    expect(map).toEqual(before);
  });

  it('refuses a non-array ops and a non-object op', () => {
    expect(errorOf(framedMap(), FRAME, {})).toBe('ops must be an array');
    expect(errorOf(framedMap(), FRAME, [null])).toMatch(/op 0: op must be an object/);
    expect(errorOf(framedMap(), FRAME, [{ op: 'rename' }])).toMatch(/unknown op rename/);
  });

  it('validates appetite and profiles', () => {
    expect(errorOf(emptyMap('x'), FRAME, [{ op: 'upsert', kind: 'project', fields: { appetite: { weeks: 0 } } }])).toMatch(/weeks/);
    expect(errorOf(emptyMap('x'), FRAME, [{ op: 'upsert', kind: 'project', fields: { profiles: ['cli'] } }])).toMatch(/subset/);
    expect(errorOf(emptyMap('x'), FRAME, [{ op: 'upsert', kind: 'project', fields: { slug: 'y' } }])).toMatch(/no field slug/);
    expect(errorOf(structuredMap(), STRUCTURE, [{ op: 'upsert', kind: 'project', fields: { appetite: { weeks: 8 } } }])).toMatch(/upstream/);
  });
});

describe('applyOps: inherited keys', () => {
  it('refuses them as unknown instead of throwing', () => {
    expect(errorOf(framedMap(), FRAME, [{ op: 'upsert', kind: 'constructor', fields: {} }])).toBe('op 0: unknown kind constructor');
    expect(errorOf(framedMap(), FRAME, [{ op: 'drop', kind: 'toString', id: 'x', reason: 'r' }])).toBe('op 0: unknown kind toString');
    expect(errorOf(framedMap(), FRAME, [{ op: 'upsert', kind: 'goal', id: 'G1', fields: { constructor: 1 } }])).toMatch(/^op 0: goal has no field constructor/);
    expect(errorOf(framedMap(), FRAME, [{ op: 'concern', id: 'toString', state: 'open' }])).toBe('op 0: unknown concern toString');
  });
});
