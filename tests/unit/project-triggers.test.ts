import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptanceStatus, computeTriggers, type TriggerInput } from '../../src/projects/triggers.js';
import { approvedEntityFiles, fetchBase, remoteBaseRef } from '../../src/projects/project-base.js';
import type { ProjectOutput } from '../../src/projects/project-draft.js';
import type { JobRecord } from '../../src/work/work-types.js';

const P = 'docs/projects/reader/';
const NOW = Date.parse('2026-03-01');

function output(over: Partial<ProjectOutput> = {}): ProjectOutput {
  return { slug: 'reader', files: [], summary: '', gate: 'L3', ops: [], upstream: [], warnings: [], ...over };
}
function input(over: Partial<TriggerInput> = {}): TriggerInput {
  const base = over.base ?? new Map();
  return { output: output(), milestone: 'M3', base, acceptance: base, approvedEntities: new Map(), now: NOW, steer: false, ...over };
}
const kinds = (i: TriggerInput) => computeTriggers(i).map((t) => t.kind);
const acc = (results: Array<Record<string, unknown>>) => JSON.stringify({ milestone: 'M', results });

describe('computeTriggers', () => {
  it('no triggers on a clean spec', () => {
    expect(computeTriggers(input())).toEqual([]);
  });

  it('acceptance-failed: the newest earlier acceptance file has a fail', () => {
    const base = new Map([
      ['acceptance/M1.json', acc([{ id: 'F-001', status: 'fail' }])],
      ['acceptance/M2.json', acc([{ id: 'F-002', status: 'fail' }])],
    ]);
    const t = computeTriggers(input({ base }));
    expect(t.map((x) => x.kind)).toEqual(['acceptance-failed']);
    expect(t[0]!.detail).toContain('F-002');
    expect(t[0]!.detail).not.toContain('F-001');
  });

  it('ignores acceptance files at or after the milestone and unparseable ones', () => {
    const base = new Map([
      ['acceptance/M3.json', acc([{ id: 'F-001', status: 'fail' }])],
      ['acceptance/M10.json', acc([{ id: 'F-001', status: 'fail' }])],
      ['acceptance/M2.json', '{nope'],
    ]);
    expect(kinds(input({ base }))).toEqual([]);
  });

  it('reads acceptance from the overlay, not the landed base alone', () => {
    const acceptance = new Map([['acceptance/M2.json', acc([{ id: 'F-002', status: 'fail' }])]]);
    expect(kinds(input({ base: new Map(), acceptance }))).toEqual(['acceptance-failed']);
  });

  it('a draft acceptance file cannot mask a failure on base', () => {
    const base = new Map([['acceptance/M2.json', acc([{ id: 'F-002', status: 'fail' }])]]);
    const files = [{ path: `${P}acceptance/M2.json`, content: acc([{ id: 'F-002', status: 'pass', passes: true }]) }];
    expect(kinds(input({ base, output: output({ files }) }))).toEqual(['acceptance-failed']);
  });

  it('unverified-twice: same id unverified in the two newest files', () => {
    const base = new Map([
      ['acceptance/M1.json', acc([{ id: 'F-005', status: 'unverified' }])],
      ['acceptance/M2.json', acc([{ id: 'F-005', status: 'unverified' }, { id: 'F-006', status: 'pass' }])],
    ]);
    const t = computeTriggers(input({ base }));
    expect(t.map((x) => x.kind)).toEqual(['unverified-twice']);
    expect(t[0]!.detail).toContain('F-005');
  });

  it('unverified once is not a trigger', () => {
    const base = new Map([
      ['acceptance/M1.json', acc([{ id: 'F-005', status: 'pass', passes: true }])],
      ['acceptance/M2.json', acc([{ id: 'F-005', status: 'unverified' }])],
    ]);
    expect(kinds(input({ base }))).toEqual([]);
  });

  it('legacy passes:false counts as unverified', () => {
    expect(acceptanceStatus({ passes: false })).toBe('unverified');
    expect(acceptanceStatus({ passes: true })).toBe('pass');
    expect(acceptanceStatus({ passes: false, status: 'fail' })).toBe('fail');
    const base = new Map([['acceptance/M2.json', acc([{ id: 'F-005', passes: false }])]]);
    expect(kinds(input({ base }))).toEqual([]);
  });

  it('entity-changed: an approved entity file differs from base', () => {
    const base = new Map([['screens/S-001.md', 'old'], ['interfaces/I-001.md', 'same']]);
    const approvedEntities = new Map([['screens/S-001.md', 'new'], ['interfaces/I-001.md', 'same']]);
    const t = computeTriggers(input({ base, approvedEntities }));
    expect(t.map((x) => x.kind)).toEqual(['entity-changed']);
    expect(t[0]!.detail).toContain('screens/S-001.md');
  });

  const mapWith = (appetite: unknown, milestones: unknown[]) =>
    JSON.stringify({ appetite, milestones });
  const withMap = (content: string) => output({ files: [{ path: `${P}map.json`, content }] });

  // start 2026-02-01 -> 4 weeks elapsed at NOW.
  const M1_DONE = { id: 'M1', sizeWeeks: 1, status: 'done' };

  it('out-of-time: elapsed plus remaining weeks exceed the appetite past its tolerance', () => {
    // 4 + 2 = 6 > 5 + 0.5; the done and dropped ones don't count as remaining.
    const map = mapWith({ weeks: 5, start: '2026-02-01' }, [M1_DONE, { id: 'M2', sizeWeeks: 2 }, { id: 'M3', sizeWeeks: 5, dropped: true }]);
    const t = computeTriggers(input({ output: withMap(map) }));
    expect(t.map((x) => x.kind)).toEqual(['out-of-time']);
    expect(t[0]!.detail).toContain('5');
  });

  it('out-of-time: quiet before any milestone is done, however long planning took', () => {
    const atM1 = mapWith({ weeks: 6, start: '2026-02-01' }, [{ id: 'M1', sizeWeeks: 2 }, { id: 'M2', sizeWeeks: 2 }, { id: 'M3', sizeWeeks: 2 }]);
    expect(kinds(input({ output: withMap(atM1) }))).toEqual([]);
    const droppedDone = mapWith({ weeks: 6, start: '2026-02-01' }, [{ ...M1_DONE, dropped: true }, { id: 'M2', sizeWeeks: 9 }]);
    expect(kinds(input({ output: withMap(droppedDone) }))).toEqual([]);
  });

  it('out-of-time: an overrun within the tolerance is quiet', () => {
    // 4 + 6.5 = 10.5 <= 10 + max(0.5, 1); 4 + 7.5 = 11.5 > 11.
    const within = mapWith({ weeks: 10, start: '2026-02-01' }, [M1_DONE, { id: 'M2', sizeWeeks: 6.5 }]);
    expect(kinds(input({ output: withMap(within) }))).toEqual([]);
    const beyond = mapWith({ weeks: 10, start: '2026-02-01' }, [M1_DONE, { id: 'M2', sizeWeeks: 7.5 }]);
    expect(kinds(input({ output: withMap(beyond) }))).toEqual(['out-of-time']);
    // A small appetite gets at least half a week: 4 + 1.4 = 5.4 <= 5.5.
    const small = mapWith({ weeks: 5, start: '2026-02-01' }, [M1_DONE, { id: 'M2', sizeWeeks: 1.4 }]);
    expect(kinds(input({ output: withMap(small) }))).toEqual([]);
  });

  it('out-of-time: no start is quiet; the overlaid map is the fallback', () => {
    const noStart = mapWith({ weeks: 1 }, [M1_DONE, { id: 'M2', sizeWeeks: 9 }]);
    expect(kinds(input({ output: withMap(noStart) }))).toEqual([]);
    const over = mapWith({ weeks: 5, start: '2026-02-01' }, [M1_DONE, { id: 'M2', sizeWeeks: 2 }]);
    expect(kinds(input({ acceptance: new Map([['map.json', over]]) }))).toEqual(['out-of-time']);
  });

  it('plan-changed: upstream ops list their reasons', () => {
    const t = computeTriggers(input({ output: output({ upstream: [{ reason: 'split M4', op: {} }, { reason: 'drop F-9', op: {} }] }) }));
    expect(t.map((x) => x.kind)).toEqual(['plan-changed']);
    expect(t[0]!.detail).toContain('split M4');
    expect(t[0]!.detail).toContain('drop F-9');
  });

  it('look-changed: mockups, screens, DESIGN.md or tokens.json in the draft', () => {
    for (const rel of ['mockups/S-001.html', 'screens/S-001.md', 'DESIGN.md', 'tokens.json']) {
      expect(kinds(input({ output: output({ files: [{ path: P + rel, content: 'x' }] }) }))).toEqual(['look-changed']);
    }
    for (const rel of ['mockups/_tokens.css', 'milestones/M3.md']) {
      expect(kinds(input({ output: output({ files: [{ path: P + rel, content: 'x' }] }) }))).toEqual([]);
    }
  });

  it('steer: the user asked to be in the step', () => {
    expect(kinds(input({ steer: true }))).toEqual(['steer']);
  });
});

describe('approvedEntityFiles', () => {
  const out = (files: Record<string, string>) => JSON.stringify(output({ files: Object.entries(files).map(([p, content]) => ({ path: P + p, content })) }));
  const step = (id: string, action: string, text: string, state = 'resolved') =>
    ({ id, type: 'action', action, state, output: text }) as unknown;
  const job = (steps: unknown[]) => ({ steps }) as unknown as JobRecord;

  const landing = (id: string) => ({ id, type: 'orchestrated', state: 'resolved' }) as unknown;

  it('keeps entity paths, skips accept-milestone output and _tokens.css, latest wins, stops at self', () => {
    const j = job([
      step('a', 'project.design', out({ 'screens/S-1.md': 'v1', 'mockups/_tokens.css': 'x', 'map.json': '{}', 'DESIGN.md': 'd' })),
      step('b', 'project.accept-milestone', out({ 'screens/S-1.md': 'accept', 'interfaces/I-1.md': 'acc' })),
      step('c', 'project.elaborate', out({ 'screens/S-1.md': 'v2', 'tokens.json': 't' })),
      landing('land'),
      step('self', 'project.elaborate', ''),
      landing('late'),
    ]);
    const got = approvedEntityFiles(j, 'self', 'reader');
    expect([...got.keys()].sort()).toEqual(['DESIGN.md', 'screens/S-1.md', 'tokens.json']);
    expect(got.get('screens/S-1.md')).toBe('v2');
  });

  it('is empty when no landing precedes the step', () => {
    const j = job([step('a', 'project.design', out({ 'screens/S-1.md': 'v1' })), step('self', 'project.elaborate', '')]);
    expect(approvedEntityFiles(j, 'self', 'reader').size).toBe(0);
  });

  it('ignores an output after the last landing', () => {
    const j = job([
      step('a', 'project.design', out({ 'screens/S-1.md': 'v1' })),
      landing('land'),
      step('b', 'project.design', out({ 'screens/S-2.md': 'v2' })),
      step('self', 'project.elaborate', ''),
    ]);
    expect([...approvedEntityFiles(j, 'self', 'reader').keys()]).toEqual(['screens/S-1.md']);
  });
});

describe('fetchBase', () => {
  it('is false on a directory that is not a repo', async () => {
    expect(await fetchBase(mkdtempSync(join(tmpdir(), 'nogit-')))).toBe(false);
  });
});

describe('remoteBaseRef', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe' }).toString();
  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'base-ref-'));
    execFileSync('git', ['init', '-q', '-b', 'trunk', dir]);
    writeFileSync(join(dir, 'a'), 'a');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'a');
    return dir;
  }

  it('is origin/HEAD in a clone', async () => {
    const work = mkdtempSync(join(tmpdir(), 'base-ref-clone-'));
    execFileSync('git', ['clone', '-q', repo(), work]);
    expect(await remoteBaseRef(work, undefined)).toBe('origin/HEAD');
  });

  it("is origin's default branch when origin/HEAD isn't set", async () => {
    const work = repo();
    git(work, 'remote', 'add', 'origin', repo());
    git(work, 'fetch', '-q', 'origin');
    expect(await remoteBaseRef(work, undefined)).toBe('origin/trunk');
  });

  it('is undefined with no remote rather than the local HEAD, and checks an explicit ref', async () => {
    const work = repo();
    expect(await remoteBaseRef(work, undefined)).toBeUndefined();
    expect(await remoteBaseRef(work, 'trunk')).toBe('trunk');
    expect(await remoteBaseRef(work, 'origin/nope')).toBeUndefined();
  });
});
