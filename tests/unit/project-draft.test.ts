import { describe, it, expect } from 'vitest';
import { CONCERNS } from '../../src/projects/concerns.js';
import { parseMap, renderMap } from '../../src/projects/map-model.js';
import {
  applyProjectDraft, finalizeProjectOutput, parseProjectModelSpec, writeAllowed,
  type ApplyDraftArgs, type ProjectModelSpec, type ProjectOutput,
} from '../../src/projects/project-draft.js';
import { framedMap, structuredMap } from './helpers/project-map.js';

const FRAME: ProjectModelSpec = { levels: ['L0', 'L1'], gate: 'L1', writes: ['{folder}/brief.md', '{folder}/architecture.md'] };
const STRUCTURE: ProjectModelSpec = { levels: ['L2'], gate: 'L2', writes: ['{folder}/architecture.md', '{folder}/decisions/*.md', 'scripts/fitness/*.sh'] };
const P = 'docs/projects/reader/';

function run(over: Partial<ApplyDraftArgs> & { input: ApplyDraftArgs['input'] }) {
  return applyProjectDraft({ spec: FRAME, slug: 'reader', base: new Map(), catalog: CONCERNS, ...over });
}
function ok(r: ReturnType<typeof run>): { output: ProjectOutput; ids: Record<string, string> } {
  if ('error' in r) throw new Error(r.error);
  return r;
}
const fileOf = (o: ProjectOutput, rel: string) => o.files.find((f) => f.path === P + rel)?.content;
const mapOf = (o: ProjectOutput) => {
  const parsed = parseMap(fileOf(o, 'map.json')!);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed.map;
};

describe('writeAllowed', () => {
  const writes = ['{folder}/brief.md', '{folder}/decisions/*.md', '{folder}/mockups/**', 'scripts/fitness/*.sh'];
  it('matches folder and root globs, * within a segment and ** across', () => {
    expect(writeAllowed(writes, 'reader', `${P}brief.md`)).toBe(true);
    expect(writeAllowed(writes, 'reader', `${P}decisions/0001-stack.md`)).toBe(true);
    expect(writeAllowed(writes, 'reader', `${P}decisions/old/0001.md`)).toBe(false);
    expect(writeAllowed(writes, 'reader', `${P}mockups/assets/font.woff2`)).toBe(true);
    expect(writeAllowed(writes, 'reader', 'scripts/fitness/no-cycles.sh')).toBe(true);
    expect(writeAllowed(writes, 'reader', 'docs/projects/other/brief.md')).toBe(false);
  });
  it('refuses traversal and absolute paths whatever the globs say', () => {
    for (const p of [`${P}../other/brief.md`, `/${P}brief.md`, `${P}./brief.md`, `${P}decisions//x.md`]) {
      expect(writeAllowed(['**'], 'reader', p)).toBe(false);
    }
  });
});

describe('parseProjectModelSpec', () => {
  it('accepts a valid spec and refuses bad ones', () => {
    expect(parseProjectModelSpec({ levels: ['L2'], gate: 'L2' }, ['{folder}/a.md'])).toEqual({ levels: ['L2'], gate: 'L2', writes: ['{folder}/a.md'] });
    expect(parseProjectModelSpec({ levels: ['L2'], gate: 'L2', owns: 'design' }, ['x']).owns).toBe('design');
    expect(() => parseProjectModelSpec({ levels: ['L2'], gate: 'L2', owns: 'code' }, ['x'])).toThrow(/owns must be "design"/);
    expect(parseProjectModelSpec({ levels: ['L3'], gate: 'L3', self_approve: true }, ['x']).selfApprove).toBe(true);
    expect(() => parseProjectModelSpec({ levels: ['L3'], gate: 'L3', self_approve: 'yes' }, ['x'])).toThrow(/self_approve must be a boolean/);
    expect(() => parseProjectModelSpec({ levels: ['L5'], gate: 'L2' }, ['x'])).toThrow(/levels/);
    expect(() => parseProjectModelSpec({ levels: [], gate: 'L4' }, ['x'])).toThrow(/gate/);
    expect(() => parseProjectModelSpec({ levels: [], gate: 'none' }, undefined)).toThrow(/writes/);
    expect(() => parseProjectModelSpec({ levels: [], gate: 'none' }, ['{folder}/map.json'])).toThrow(/map.json/);
  });
});

describe('applyProjectDraft', () => {
  it('starts an empty map from ops and writes it beside the prose files', () => {
    const { output, ids } = ok(run({ input: {
      ops: [{ op: 'upsert', kind: 'goal', tempId: '$g', fields: { outcome: 'o' } }],
      files: [{ path: `${P}brief.md`, content: '# Reader' }],
      summary: 'first cut',
    } }));
    expect(ids).toEqual({ $g: 'G1' });
    expect(output.files.map((f) => f.path)).toEqual([`${P}brief.md`, `${P}map.json`]);
    expect(mapOf(output).goals).toEqual([{ id: 'G1', outcome: 'o' }]);
    expect(output).toMatchObject({ slug: 'reader', summary: 'first cut', gate: 'L1', ops: [expect.objectContaining({ op: 'upsert' })] });
    expect(output.warnings.length).toBeGreaterThan(0);
  });

  it('applies a delta on the previous draft and accumulates ops and upstream', () => {
    const base = new Map([['map.json', renderMap(framedMap())]]);
    const first = ok(run({ spec: STRUCTURE, base, input: { ops: [{ op: 'upsert', kind: 'component', id: 'K-row', fields: { name: 'Row' } }] } })).output;
    const second = ok(run({ spec: STRUCTURE, base, previous: first, input: {
      ops: [{ op: 'upsert', kind: 'goal', id: 'G1', fields: { measure: '40%' }, upstream: { reason: 'raised the bar' } }],
    } })).output;
    const map = mapOf(second);
    expect(map.components.map((c) => c.id)).toEqual(['K-row']);
    expect(map.goals[0]!.measure).toBe('40%');
    expect(second.ops).toHaveLength(2);
    expect(second.upstream).toEqual([{ reason: 'raised the bar', op: expect.objectContaining({ kind: 'goal' }) }]);

    const third = ok(run({ spec: STRUCTURE, base, previous: second, input: {
      ops: [{ op: 'upsert', kind: 'goal', id: 'G1', upstream: { reason: 'raised the bar' }, fields: { measure: '40%' } }],
    } })).output;
    expect(third.upstream).toHaveLength(1);
  });

  it('lists files that differ from the base, plus a gated step\'s map in its base bytes', () => {
    const handFormatted = JSON.stringify(JSON.parse(renderMap(framedMap())));
    const base = new Map([['map.json', handFormatted], ['brief.md', '# Reader']]);
    const out = ok(run({ base, input: { files: [{ path: `${P}brief.md`, content: '# Reader' }, { path: `${P}architecture.md`, content: '# Arch' }] } })).output;
    expect(out.files.map((f) => f.path)).toEqual([`${P}architecture.md`, `${P}map.json`]);
    expect(fileOf(out, 'map.json')).toBe(handFormatted);
    const spike = ok(run({ spec: { levels: [], gate: 'none', writes: ['{folder}/spikes/*.md'] }, base, input: {} })).output;
    expect(spike.files).toEqual([]);
  });

  it('rewrites a changed map canonically', () => {
    const base = new Map([['map.json', renderMap(framedMap())]]);
    const out = ok(run({ base, input: { ops: [{ op: 'upsert', kind: 'goal', id: 'G1', fields: { measure: 'm2' } }] } })).output;
    expect(fileOf(out, 'map.json')).toBe(renderMap({ ...framedMap(), goals: [{ ...framedMap().goals[0]!, measure: 'm2' }] }));
  });

  it('refuses map.json as a file, paths outside writes, and a refused op — storing nothing', () => {
    expect(run({ input: { files: [{ path: `${P}map.json`, content: '{}' }] } })).toEqual({ error: expect.stringMatching(/change it with ops/) });
    expect(run({ input: { files: [{ path: `${P}roadmap.md`, content: '' }] } })).toEqual({ error: `path not allowed for this step: ${P}roadmap.md` });
    expect(run({ input: { ops: [{ op: 'upsert', kind: 'goal', id: 'G9', fields: {} }] } })).toEqual({ error: expect.stringMatching(/^op 0: /) });
    expect(run({ input: { ops: {} } })).toEqual({ error: 'ops must be an array' });
    expect(run({ input: { files: [{ path: 1 }] } })).toEqual({ error: 'files must be [{path, content}] strings' });
  });

  it('removes only files this step created', () => {
    const base = new Map([['architecture.md', '# old']]);
    const first = ok(run({ spec: STRUCTURE, base, input: { files: [{ path: `${P}decisions/0001-stack.md`, content: '# ADR' }, { path: 'scripts/fitness/a.sh', content: 'true' }] } })).output;
    const second = ok(run({ spec: STRUCTURE, base, previous: first, input: { removeFiles: [`${P}decisions/0001-stack.md`, 'scripts/fitness/a.sh'] } })).output;
    expect(second.files).toEqual([]);
    expect(run({ spec: STRUCTURE, base, input: { removeFiles: [`${P}architecture.md`] } })).toEqual({ error: expect.stringMatching(/exists on the base/) });
  });

  it('refuses a corrupt base map and a draft for another project', () => {
    expect(run({ base: new Map([['map.json', '{']]), input: {} })).toEqual({ error: expect.stringMatching(/^the base docs\/projects\/reader\/map.json: /) });
    const other = ok(applyProjectDraft({ spec: FRAME, slug: 'other', base: new Map(), catalog: CONCERNS, input: {} })).output;
    expect(run({ previous: other, input: {} })).toEqual({ error: 'the draft is for other, this step for reader' });
  });

  it('checks the milestone gate only when the step names a milestone', () => {
    const base = new Map([['map.json', renderMap(structuredMap())]]);
    const L3: ProjectModelSpec = { levels: ['L3'], gate: 'L3', writes: ['{folder}/milestones/*.md'] };
    expect(ok(run({ spec: L3, base, input: {} })).output.warnings).toEqual(['this L3 step has no inputs.milestone to check']);
    expect(ok(run({ spec: L3, base, milestone: 'M1', input: {} })).output.warnings).toContain('F-001 has no test steps');
  });
});

describe('finalizeProjectOutput', () => {
  const framed = () => ok(run({ base: new Map(), input: { ops: [] } })).output;

  it('refuses while the gate has warnings, naming the first few', () => {
    const out = { ...framed(), warnings: ['a', 'b', 'c', 'd', 'e'] };
    expect(finalizeProjectOutput(out, undefined)).toEqual({ refusal: 'the L1 gate isn\'t met: a; b; c (+2 more)' });
  });

  it('records the approved level, and marks an L3 milestone specified', () => {
    const l1 = { slug: 'reader', files: [{ path: `${P}map.json`, content: renderMap(framedMap()) }], summary: '', gate: 'L1' as const, ops: [], upstream: [], warnings: [] };
    const r = finalizeProjectOutput(l1, undefined);
    if ('refusal' in r) throw new Error(r.refusal);
    expect(mapOf(r.output).approvedLevel).toBe('L1');

    const l3 = { ...l1, gate: 'L3' as const, files: [{ path: `${P}map.json`, content: renderMap(structuredMap()) }] };
    const r3 = finalizeProjectOutput(l3, 'M1');
    if ('refusal' in r3) throw new Error(r3.refusal);
    expect(mapOf(r3.output).milestones.find((m) => m.id === 'M1')!.status).toBe('specified');
  });

  it('the plan gate sets L2, the design gate changes no level', () => {
    const out = { slug: 'reader', files: [{ path: `${P}map.json`, content: renderMap(framedMap()) }], summary: '', gate: 'plan' as const, ops: [], upstream: [], warnings: [] };
    const r = finalizeProjectOutput(out, undefined);
    if ('refusal' in r) throw new Error(r.refusal);
    expect(mapOf(r.output).approvedLevel).toBe('L2');
    const d = finalizeProjectOutput({ ...out, gate: 'design' as const }, undefined);
    if ('refusal' in d) throw new Error(d.refusal);
    expect(mapOf(d.output).approvedLevel).toBeNull();
  });

  it('never lowers the approved level', () => {
    const map = structuredMap();
    map.approvedLevel = 'L2';
    const out = { slug: 'reader', files: [{ path: `${P}map.json`, content: renderMap(map) }], summary: '', gate: 'L1' as const, ops: [], upstream: [], warnings: [] };
    const r = finalizeProjectOutput(out, undefined);
    if ('refusal' in r) throw new Error(r.refusal);
    expect(mapOf(r.output).approvedLevel).toBe('L2');
  });
});

describe('a step that closes a milestone', () => {
  const ACCEPT: ProjectModelSpec = { levels: [], gate: 'none', writes: ['{folder}/acceptance/*.json'], completes: true };

  it('marks its milestone done in the map it lands, and refuses one that is not live', () => {
    const base = new Map([['map.json', renderMap(structuredMap())]]);
    const r = ok(run({ spec: ACCEPT, base, milestone: 'M1', input: { files: [{ path: `${P}acceptance/M1.json`, content: '{}' }] } }));
    expect(mapOf(r.output).milestones.find((m) => m.id === 'M1')!.status).toBe('done');
    expect(r.output.files.map((f) => f.path)).toEqual([`${P}acceptance/M1.json`, `${P}map.json`]);
    expect(run({ spec: ACCEPT, base, milestone: 'M9', input: {} })).toEqual({ error: expect.stringMatching(/M9 isn't a live one/) });
    expect(run({ spec: ACCEPT, base, input: {} })).toEqual({ error: expect.stringMatching(/\(none\)/) });
  });

  it('parses completes from the frontmatter', () => {
    expect(parseProjectModelSpec({ levels: [], gate: 'none', completes: true }, [])).toEqual({ levels: [], gate: 'none', writes: [], completes: true });
    expect(() => parseProjectModelSpec({ levels: [], gate: 'none', completes: 'yes' }, [])).toThrow(/completes/);
  });
});

describe('daemon-owned paths', () => {
  const WIDE: ProjectModelSpec = { levels: ['L0', 'L1'], gate: 'none', writes: ['{folder}/**'] };

  it('refuses map.json and _tokens.css in any case, in files and in removeFiles', () => {
    for (const path of [`${P}Map.json`, `${P}MAP.JSON`, `${P}mockups/_Tokens.css`]) {
      expect(run({ spec: WIDE, input: { files: [{ path, content: '{}' }] } })).toEqual({ error: expect.stringMatching(/written by the daemon|generated from tokens.json/) });
      expect(run({ spec: WIDE, input: { removeFiles: [path] } })).toEqual({ error: expect.stringMatching(/written by the daemon|generated from tokens.json/) });
    }
  });

  it('refuses a path that differs from an existing one only in case', () => {
    expect(run({ spec: WIDE, base: new Map([['brief.md', '# x']]), input: { files: [{ path: `${P}Brief.md`, content: '# y' }] } }))
      .toEqual({ error: `${P}Brief.md differs from the existing ${P}brief.md only in case — use that path` });
  });
});
