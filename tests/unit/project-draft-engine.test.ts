import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import { ActionRegistry } from '../../src/actions/registry.js';
import { parseMap, renderMap } from '../../src/projects/map-model.js';
import { parseProjectOutput, type ProjectModelSpec } from '../../src/projects/project-draft.js';
import type { ActionStep, JobRecord } from '../../src/work/work-types.js';
import { framedMap } from './helpers/project-map.js';

const P = 'docs/projects/reader/';
const SPECS: Record<string, { conversational: boolean; projectModel: ProjectModelSpec }> = {
  'project.frame': { conversational: true, projectModel: { levels: ['L0', 'L1'], gate: 'L1', writes: ['{folder}/brief.md', '{folder}/architecture.md'] } },
  'project.spike': { conversational: false, projectModel: { levels: [], gate: 'none', writes: ['{folder}/spikes/*.md'] } },
};
const actionRegistry = {
  getAction: (name: string) => ({ frontmatter: { outpost: { runner: 'claude', ...(SPECS[name] ?? {}) } } }),
  listActions: () => [],
} as never;

function repoWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'project-base-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'base', '--allow-empty');
  return dir;
}

function makeEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'project-draft-engine-'));
  const queue = new JobQueue(dir);
  let working = false;
  const engine = new WorkEngine({
    queue,
    sessionManager: { spawnDetached() {}, sendTurn() {}, sendOrResume() {}, isWorking: () => working, async close() {} } as never,
    worktreeManager: { get: () => undefined, provision: async () => ({ path: null }) } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1000,
    writeSystemPrompt: () => {},
  });
  return { engine, queue, setWorking: (v: boolean) => { working = v; } };
}

function step(id: string, action: string, repo: string, extra: Partial<ActionStep> = {}): ActionStep {
  return {
    id, type: 'action', title: id, description: '', goal: 'g', action, inputs: { slug: 'reader' },
    state: 'running', sessionId: `sess-${id}`, ...(SPECS[action]?.conversational ? { conversational: true } : {}),
    workspace: { kind: 'readonly', repoCwd: repo }, createdAt: 1000, updatedAt: 1000, ...extra,
  };
}

function seed(queue: JobQueue, engine: WorkEngine, steps: ActionStep[]): string {
  const job = engine.createJob({ source: 'manual', title: 't', description: 'd' });
  queue.mutate(job.id, (j): JobRecord => ({ ...j, state: 'executing', steps }));
  return job.id;
}

const stepIn = (queue: JobQueue, jobId: string, id: string) => queue.get(jobId)!.steps.find((s) => s.id === id) as ActionStep;
const draftOf = (queue: JobQueue, jobId: string, id: string) => parseProjectOutput(stepIn(queue, jobId, id).authorDraft?.output)!;

describe('project drafts through the engine', () => {
  it('builds on the base ref and earlier steps\' outputs, then on its own previous draft', async () => {
    const repo = repoWith({ [`${P}architecture.md`]: '# Arch on main' });
    const { engine, queue } = makeEngine();
    const earlier = step('a', 'project.spike', repo, {
      state: 'resolved', output: JSON.stringify({ slug: 'reader', files: [{ path: `${P}brief.md`, content: '# Brief from a' }] }),
    });
    const jobId = seed(queue, engine, [earlier, step('f', 'project.frame', repo)]);

    const r1 = await engine.onAuthorDraft(jobId, 'f', { ops: [{ op: 'upsert', kind: 'goal', tempId: '$g', fields: { outcome: 'o' } }], summary: 's1' });
    expect(r1).toMatchObject({ version: 1, ids: { $g: 'G1' }, files: [`${P}map.json`] });
    expect(r1.warnings!.length).toBeGreaterThan(0);

    const r2 = await engine.onAuthorDraft(jobId, 'f', { files: [{ path: `${P}brief.md`, content: '# Brief from f' }] });
    expect(r2).toMatchObject({ version: 2, files: [`${P}brief.md`, `${P}map.json`] });
    const d = draftOf(queue, jobId, 'f');
    expect(d.summary).toBe('s1');
    const map = parseMap(d.files.find((f) => f.path === `${P}map.json`)!.content);
    expect('map' in map && map.map.goals.map((g) => g.id)).toEqual(['G1']);
  });

  it('refuses a whole output on a project step, and a bad slug', async () => {
    const repo = repoWith({});
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, [step('f', 'project.frame', repo), step('g', 'project.frame', repo, { inputs: { slug: '../x' } })]);
    await expect(engine.onAuthorDraft(jobId, 'f', { output: '{}' })).rejects.toThrow(/send ops, files/);
    await expect(engine.onAuthorDraft(jobId, 'g', { ops: [] })).rejects.toThrow(/inputs.slug in kebab-case/);
  });

  it('refuses Approve while the gate fails, and records the level once it passes', async () => {
    const repo = repoWith({});
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, [step('f', 'project.frame', repo)]);
    await engine.onAuthorDraft(jobId, 'f', { ops: [{ op: 'upsert', kind: 'goal', fields: { outcome: 'o' } }] });
    expect(engine.approveAuthorDraft(jobId, 'f', 1)).toMatchObject({ ok: false, status: 409, reason: expect.stringMatching(/^the L1 gate isn't met: /) });

    const repo2 = repoWith({ [`${P}map.json`]: renderMap(framedMap()) });
    const jobId2 = seed(queue, engine, [step('f', 'project.frame', repo2)]);
    const receipt = await engine.onAuthorDraft(jobId2, 'f', { files: [{ path: `${P}brief.md`, content: '# Reader' }] });
    expect(receipt.warnings).toEqual([]);
    expect(engine.approveAuthorDraft(jobId2, 'f', 1)).toEqual({ ok: true });
    const resolved = stepIn(queue, jobId2, 'f');
    expect(resolved.state).toBe('resolved');
    const out = parseProjectOutput(resolved.output)!;
    const map = parseMap(out.files.find((f) => f.path === `${P}map.json`)!.content);
    expect('map' in map && map.map.approvedLevel).toBe('L1');
  });

  it('revises the draft a reset carried over instead of starting again', async () => {
    const repo = repoWith({});
    const { engine, queue } = makeEngine();
    const carried = JSON.stringify({ slug: 'reader', files: [{ path: `${P}brief.md`, content: '# Carried' }], summary: 'old', gate: 'L1', ops: [], upstream: [], warnings: [] });
    const jobId = seed(queue, engine, [step('f', 'project.frame', repo, { attempts: [{ failure: 'reset', at: 1, lastDraft: carried } as never] })]);
    await engine.onAuthorDraft(jobId, 'f', { files: [{ path: `${P}architecture.md`, content: '# Arch' }] });
    expect(draftOf(queue, jobId, 'f').files.map((f) => f.path)).toEqual([`${P}architecture.md`, `${P}brief.md`]);
  });

  it('materialises a headless project step\'s output and passes others through', async () => {
    const repo = repoWith({ [`${P}map.json`]: renderMap(framedMap()) });
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, [step('s', 'project.spike', repo), step('x', 'read.investigate', repo)]);
    const raw = JSON.stringify({
      ops: [{ op: 'upsert', kind: 'risk', id: 'R1', fields: { resolvedBy: { kind: 'spike', ref: 'spikes/R1.md' } } }],
      files: [{ path: `${P}spikes/R1.md`, content: '# Answer' }],
      answer: 'yes', confidence: 'high',
    });
    const out = JSON.parse((await engine.projectStepOutput(jobId, 's', raw))!);
    expect(out).toMatchObject({ slug: 'reader', answer: 'yes', confidence: 'high', files: [{ path: `${P}map.json` }, { path: `${P}spikes/R1.md` }] });
    await expect(engine.projectStepOutput(jobId, 's', JSON.stringify({ files: [{ path: `${P}brief.md`, content: '' }] }))).rejects.toThrow(/path not allowed/);
    expect(await engine.projectStepOutput(jobId, 'x', '{}')).toBeUndefined();
  });
});

describe('project_model frontmatter', () => {
  function load(frontmatter: string): () => void {
    const dir = mkdtempSync(join(tmpdir(), 'project-model-reg-'));
    const actionDir = join(dir, 'project', 'frame');
    mkdirSync(actionDir, { recursive: true });
    writeFileSync(join(actionDir, 'SKILL.md'), `---\nname: project.frame\ndescription: d\noutpost:\n  category: project\n  side_effects: none\n  runner: claude\n${frontmatter}---\n\n# body\n`);
    writeFileSync(join(actionDir, 'input.schema.json'), '{"type":"object"}');
    writeFileSync(join(actionDir, 'output.schema.json'), '{"type":"object"}');
    const reg = new ActionRegistry(dir);
    return () => {
      reg.load();
      return reg.getAction('project.frame')!.frontmatter.outpost.projectModel;
    };
  }

  it('parses project_model and writes', () => {
    const get = load('  project_model:\n    levels: [L0, L1]\n    gate: L1\n  writes: ["{folder}/brief.md"]\n') as unknown as () => unknown;
    expect(get()).toEqual({ levels: ['L0', 'L1'], gate: 'L1', writes: ['{folder}/brief.md'] });
  });

  it('refuses writes without project_model, and a bad spec', () => {
    expect(load('  writes: ["{folder}/brief.md"]\n')).toThrow(/only meaningful with outpost.project_model/);
    expect(load('  project_model:\n    levels: [L9]\n    gate: L1\n  writes: ["x"]\n')).toThrow(/levels/);
  });
});

describe('query_project_map through the engine', () => {
  it('answers from the newest draft and diffs it against the base', async () => {
    const repo = repoWith({ [`${P}map.json`]: renderMap(framedMap()) });
    const { engine, queue } = makeEngine();
    const jobId = seed(queue, engine, [step('f', 'project.frame', repo), step('x', 'read.investigate', repo)]);
    expect(await engine.queryProjectMap(jobId, 'f', { query: 'changed' })).toEqual([]);
    await engine.onAuthorDraft(jobId, 'f', { ops: [{ op: 'upsert', kind: 'goal', id: 'G1', fields: { measure: '40%' } }] });
    expect(await engine.queryProjectMap(jobId, 'f', { query: 'changed' })).toEqual([{ kind: 'goal', id: 'G1', change: 'changed', fields: ['measure'] }]);
    expect(await engine.queryProjectMap(jobId, 'f', { query: 'summary' })).toMatchObject({ slug: 'reader', gateWarnings: [] });
    await expect(engine.queryProjectMap(jobId, 'x', { query: 'summary' })).rejects.toThrow('only for project steps');
    await expect(engine.queryProjectMap(jobId, 'f', { query: 'nope' })).rejects.toThrow(/query must be one of/);
  });
});
