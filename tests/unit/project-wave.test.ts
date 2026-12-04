import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWave, type WaveContext } from '../../src/projects/wave.js';
import { renderMap, type ProjectMap } from '../../src/projects/map-model.js';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import type { ActionStep, OrchestratedStep, ProposedStep } from '../../src/work/work-types.js';
import { structuredMap } from './helpers/project-map.js';

const M1_BRIEF = '# M1 — Open and read one book\n\nBuild the thin read path.\n';
const M2_BRIEF = '# M2 — Library\n\nBrowse.\n\n## Re-walk\n\n- F-002 — Open a book and read (unverified in M1)\n\n## Screens\n\n- S-library\n';
const BRIEF_MD = '# Reader\n\n## Problem\n\nP.\n\n## Goals\n\n- G1: Readers finish more books — 30% of started books finished\n\n## Appetite\n\n6 weeks.\n';

function mapWith(edit: (m: ProjectMap) => void): string {
  const m = structuredMap();
  edit(m);
  return renderMap(m);
}

const status = (m: ProjectMap, id: string, s: string) => { m.milestones.find((x) => x.id === id)!.status = s; };

function ctx(files: Record<string, string>): WaveContext {
  return { slug: 'reader', repoCwd: '/src/reader', repoName: 'acme/reader', folder: new Map(Object.entries(files)) };
}

function wave(files: Record<string, string>): ProposedStep[] {
  const r = buildWave(ctx(files));
  if (!r.ok) throw new Error(r.reason);
  return r.steps;
}

const action = (s: ProposedStep) => s as Extract<ProposedStep, { type: 'action' }>;
const orch = (s: ProposedStep) => s as Extract<ProposedStep, { type: 'orchestrated' }>;

describe('buildWave', () => {
  it('builds a mid-project wave for the specified milestone', () => {
    const steps = wave({
      'map.json': mapWith((m) => { status(m, 'M1', 'specified'); }),
      'milestones/M1.md': M1_BRIEF,
    });
    expect(steps.map((s) => s.title)).toEqual([
      'M1 — Open and read one book', 'Accept M1', 'Elaborate M2', 'Land M1 acceptance and M2 spec',
    ]);
    const job = action(steps[0]!);
    expect(job.action).toBe('meta.job');
    expect(job.childPlanReview).toBe('auto-initial');
    expect(job.workspace).toEqual({ kind: 'none' });
    expect(job.inputs).toEqual({
      title: 'M1 — Open and read one book',
      brief: `${M1_BRIEF.trimEnd()}\n\nRepo: acme/reader (/src/reader). Project folder: docs/projects/reader/.`,
    });
    expect(job.goal).toContain('F-001');

    const accept = action(steps[1]!);
    expect(accept.action).toBe('project.accept-milestone');
    expect(accept.inputs).toEqual({ slug: 'reader', milestone: 'M1', feature_ids: ['F-001', 'F-002', 'F-005'] });
    expect(accept.workspace).toEqual({ kind: 'readonly', repoCwd: '/src/reader' });

    const elaborate = action(steps[2]!);
    expect(elaborate.action).toBe('project.elaborate');
    expect(elaborate.inputs).toEqual({ slug: 'reader', milestone: 'M2' });
    expect(elaborate.description).toBe('Specify M2 from the approved plan and design; pulls you in only if something needs you.');
    expect(elaborate.workspace).toEqual({ kind: 'readonly', repoCwd: '/src/reader' });

    const land = orch(steps[3]!);
    expect(land.controller).toBe('code.orchestrate-pr');
    expect(land.workspace).toEqual({ kind: 'writable', repoCwd: '/src/reader', branch: 'docs/reader-m1-m2' });
    expect(land.proposedPreapprovals).toEqual({ spec: 'skip', push: true, openPr: true, merge: true });
    expect(land.inputs?.projectLanding).toBe('reader');
    expect(land.inputs?.approach).toContain('`project.accept-milestone` and `project.elaborate` outputs');
    expect(land.inputs?.approach).not.toContain('design.mockups');
    expect(land.inputs?.approach).toContain('`previously_passed`');
  });

  it('keeps a brief that already names the repo and folder verbatim', () => {
    const brief = 'Do M1.\n\nRepo: acme/reader (/src/reader). Project folder: docs/projects/reader/.\n';
    const steps = wave({ 'map.json': mapWith((m) => status(m, 'M1', 'specified')), 'milestones/M1.md': brief });
    expect(action(steps[0]!).inputs?.brief).toBe(brief);
  });

  it('lists every todo prerequisite of the next milestone in one set-up session', () => {
    const steps = wave({
      'map.json': mapWith((m) => {
        status(m, 'M1', 'specified');
        m.prerequisites = [
          { id: 'X1', what: 'A Google Books API key', neededBy: 'M2', state: 'todo' },
          { id: 'X2', what: 'A Postgres database', neededBy: 'M2' },
          { id: 'X3', what: 'An S3 bucket', neededBy: 'M2', state: 'done' },
          { id: 'X4', what: 'A Stripe account', neededBy: 'M3', state: 'todo' },
        ];
      }),
      'milestones/M1.md': M1_BRIEF,
    });
    const setups = steps.filter((s) => s.title.startsWith('Set up'));
    expect(setups).toHaveLength(1);
    const setup = action(setups[0]!);
    expect(setup.title).toBe('Set up for M2');
    expect(setup.action).toBe('meta.session');
    expect(steps.indexOf(setups[0]!)).toBe(2);
    const prompt = String(setup.inputs?.prompt);
    expect(prompt).toContain('X1: A Google Books API key');
    expect(prompt).toContain('X2: A Postgres database');
    expect(prompt).not.toContain('S3');
    expect(prompt).not.toContain('Stripe');
    expect(prompt).toContain('~/.outpost/.env');
  });

  it('plans no set-up session when no prerequisite is todo', () => {
    const steps = wave({
      'map.json': mapWith((m) => {
        status(m, 'M1', 'specified');
        m.prerequisites = [{ id: 'X1', what: 'A key', neededBy: 'M2', state: 'done' }];
      }),
      'milestones/M1.md': M1_BRIEF,
    });
    expect(steps.some((s) => s.title.startsWith('Set up'))).toBe(false);
  });

  it('closes the project after the last milestone', () => {
    const steps = wave({
      'map.json': mapWith((m) => { status(m, 'M1', 'done'); status(m, 'M2', 'done'); status(m, 'M3', 'specified'); }),
      'milestones/M3.md': '# M3\n',
      'brief.md': BRIEF_MD,
    });
    expect(steps.map((s) => s.title)).toEqual(['M3 — Progress', 'Accept M3', 'Land M3 acceptance', 'Check the project']);
    const land = orch(steps[2]!);
    expect(land.workspace).toEqual({ kind: 'writable', repoCwd: '/src/reader', branch: 'docs/accept-reader-m3' });
    expect(land.inputs?.projectLanding).toBe('reader');
    const check = action(steps[3]!);
    expect(check.action).toBe('meta.session');
    expect(check.workspace).toEqual({ kind: 'readonly', repoCwd: '/src/reader' });
    expect(String(check.inputs?.prompt)).toContain('- G1: Readers finish more books — 30% of started books finished');
    expect(String(check.inputs?.prompt)).toContain('acceptance/');
  });

  it('adds the brief\'s Re-walk carry-overs to the acceptance feature ids', () => {
    const steps = wave({
      'map.json': mapWith((m) => { status(m, 'M1', 'done'); status(m, 'M2', 'specified'); }),
      'milestones/M2.md': M2_BRIEF,
    });
    expect(steps.map((s) => s.title)).toEqual(['M2 — Library', 'Accept M2', 'Elaborate M3', 'Land M2 acceptance and M3 spec']);
    expect(action(steps[1]!).inputs?.feature_ids).toEqual(['F-004', 'F-002']);
    expect(orch(steps[3]!).workspace).toEqual({ kind: 'writable', repoCwd: '/src/reader', branch: 'docs/reader-m2-m3' });
  });

  it('falls back to step-review when the brief is missing', () => {
    expect(buildWave(ctx({ 'map.json': mapWith((m) => status(m, 'M1', 'specified')) })).ok).toBe(false);
    expect(buildWave(ctx({ 'milestones/M1.md': M1_BRIEF })).ok).toBe(false);
    expect(buildWave(ctx({ 'map.json': '{not json', 'milestones/M1.md': M1_BRIEF })).ok).toBe(false);
  });
});

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });

function commitFolder(repo: string, files: Record<string, string>, msg: string): void {
  for (const [p, c] of Object.entries(files)) {
    const abs = join(repo, 'docs/projects/reader', p);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, c);
  }
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', msg);
}

function gitRepo(files: Record<string, string>): { origin: string; clone: string } {
  const origin = mkdtempSync(join(tmpdir(), 'wave-origin-'));
  execFileSync('git', ['init', '-q', '-b', 'main', origin]);
  git(origin, 'config', 'user.email', 't@e'); git(origin, 'config', 'user.name', 'T');
  commitFolder(origin, files, 'seed');
  const clone = mkdtempSync(join(tmpdir(), 'wave-clone-'));
  execFileSync('git', ['clone', '-q', origin, clone]);
  return { origin, clone };
}

function engineWithLanding(repoCwd: string, landingExtra: Record<string, unknown> = {}, jobExtra: Record<string, unknown> = {}, before: Record<string, unknown>[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'wave-engine-'));
  const queue = new JobQueue(dir);
  const engine = new WorkEngine({
    queue,
    sessionManager: { spawnDetached() {}, isWorking() { return false; }, send() {}, sendTurn() {}, sendOrResume() {} } as never,
    worktreeManager: { provision: async () => ({ path: dir }), get: () => undefined } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry: { getAction: () => ({ frontmatter: { outpost: {} } }), gatedFor: () => undefined, listActions: () => [] } as never,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1000,
  });
  const job = engine.createJob({ source: 'manual', title: 'Reader', description: 'd' });
  const landing = {
    id: 'land-1', type: 'orchestrated', title: 'Land docs/projects/reader/', description: 'd', controller: 'code.orchestrate-pr',
    goal: 'g', inputs: { approach: 'a', projectLanding: 'reader' },
    workspace: { kind: 'writable', repoCwd, branch: 'docs/project-reader' }, baseBranch: 'main',
    pr: { prUrl: 'https://github.com/acme/reader/pull/1', prState: 'merged' },
    state: 'resolved', dispatches: [], inbox: [], roundsSpent: 0, consecutiveSelfRounds: 0, createdAt: 1, updatedAt: 1,
    ...landingExtra,
  } as unknown as OrchestratedStep;
  queue.mutate(job.id, (j) => ({ ...j, ...jobExtra, state: 'executing', steps: [...(before as never[]), landing] }));
  const tick = () => (engine as unknown as { tickOne(id: string): Promise<void> }).tickOne(job.id);
  return { queue, engine, jobId: job.id, tick };
}

async function settle(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
}

describe('a merged project landing', () => {
  it('appends the next wave with no plan review', async () => {
    const { clone: repo } = gitRepo({ 'map.json': mapWith((m) => status(m, 'M1', 'specified')), 'milestones/M1.md': M1_BRIEF });
    const { queue, jobId, tick } = engineWithLanding(repo);
    await tick();
    await settle(() => queue.get(jobId)!.steps.length > 1);
    const j = queue.get(jobId)!;
    expect(j.state).not.toBe('plan_pending_review');
    expect(j.pendingReconciliation).toBeUndefined();
    expect(j.steps.map((s) => s.title)).toEqual([
      'Land docs/projects/reader/', 'M1 — Open and read one book', 'Accept M1', 'Elaborate M2', 'Land M1 acceptance and M2 spec',
    ]);
    expect(j.steps[0]!.reviewed).toBe(true);
    expect((j.steps[1] as ActionStep).childPlanReview).toBe('auto-initial');
    expect(new Set(j.steps.map((s) => s.id)).size).toBe(5);
    expect(j.steps.slice(1).every((s) => !s.reviewed)).toBe(true);
    const posted = (j.events ?? []).find((e) => e.kind === 'plan_posted');
    expect(posted).toMatchObject({ who: 'orchestrator', body: 'wave appended: M1 — Open and read one book, Accept M1, Elaborate M2, Land M1 acceptance and M2 spec' });
    expect((j.events ?? []).some((e) => e.kind === 'orchestrator_reviewed')).toBe(false);
  });

  it('falls back to step-review when the brief is missing at base', async () => {
    const { clone: repo } = gitRepo({ 'map.json': mapWith((m) => status(m, 'M1', 'specified')) });
    const { queue, jobId, tick } = engineWithLanding(repo);
    await tick();
    await settle(() => (queue.get(jobId)!.events ?? []).some((e) => e.kind === 'orchestrator_reviewed'));
    const j = queue.get(jobId)!;
    expect(j.steps).toHaveLength(1);
    expect(j.reviewingStepId).toBe('land-1');
    expect((j.events ?? []).some((e) => e.kind === 'orchestrator_reviewed')).toBe(true);
  });

  const M1_SPECIFIED = () => ({ 'map.json': mapWith((m) => status(m, 'M1', 'specified')), 'milestones/M1.md': M1_BRIEF });
  const reviewed = (q: JobQueue, id: string) => (q.get(id)!.events ?? []).some((e) => e.kind === 'orchestrator_reviewed');

  it('falls back to step-review while the landing\'s PR is approved but unmerged', async () => {
    const { clone } = gitRepo(M1_SPECIFIED());
    const { queue, jobId, tick } = engineWithLanding(clone, { pr: { prUrl: 'https://github.com/acme/reader/pull/1', prState: 'open' } });
    await tick();
    await settle(() => reviewed(queue, jobId));
    expect(reviewed(queue, jobId)).toBe(true);
    expect(queue.get(jobId)!.steps).toHaveLength(1);
  });

  it('builds for a direct landing that never opened a PR', async () => {
    const { clone } = gitRepo(M1_SPECIFIED());
    const { queue, jobId, tick } = engineWithLanding(clone, { pr: undefined });
    await tick();
    await settle(() => queue.get(jobId)!.steps.length > 1);
    expect(queue.get(jobId)!.steps).toHaveLength(5);
  });

  it('reads origin/<base branch>, not an unpulled local HEAD', async () => {
    const { origin, clone } = gitRepo(M1_SPECIFIED());
    git(clone, 'remote', 'set-head', 'origin', '-d');
    commitFolder(origin, {
      'map.json': mapWith((m) => { status(m, 'M1', 'done'); status(m, 'M2', 'specified'); }),
      'milestones/M2.md': M2_BRIEF,
    }, 'land M1');
    const { queue, jobId, tick } = engineWithLanding(clone);
    await tick();
    await settle(() => queue.get(jobId)!.steps.length > 1);
    expect(queue.get(jobId)!.steps[1]!.title).toBe('M2 — Library');
  });

  it('falls back when the plan already builds that milestone', async () => {
    const { clone } = gitRepo(M1_SPECIFIED());
    const existing = {
      id: 'accept-m1', type: 'action', title: 'Judge the reading slice', description: 'd', action: 'project.accept-milestone', goal: 'g',
      inputs: { slug: 'reader', milestone: 'M1' }, workspace: { kind: 'none' },
      state: 'resolved', reviewed: true, createdAt: 1, updatedAt: 1,
    };
    const { queue, jobId, tick } = engineWithLanding(clone, {}, {}, [existing]);
    await tick();
    await settle(() => reviewed(queue, jobId));
    expect(reviewed(queue, jobId)).toBe(true);
    expect(queue.get(jobId)!.steps).toHaveLength(2);
  });

  it('keeps the job executing when a second tick lands mid-fetch', async () => {
    const { clone } = gitRepo(M1_SPECIFIED());
    const { queue, jobId, tick } = engineWithLanding(clone);
    await tick();
    await tick();
    expect(queue.get(jobId)!.state).toBe('executing');
    await settle(() => queue.get(jobId)!.steps.length > 1);
    const j = queue.get(jobId)!;
    expect(j.state).toBe('executing');
    expect(j.steps).toHaveLength(5);
    expect(j.reviewingStepId).toBeUndefined();
  });

  it('applies the landing\'s proposed preapprovals, clamped to the job\'s ceiling', async () => {
    const { clone } = gitRepo(M1_SPECIFIED());
    const { queue, jobId, tick } = engineWithLanding(clone, {}, { preapprovals: { spec: 'auto', push: true } });
    await tick();
    await settle(() => queue.get(jobId)!.steps.length > 1);
    const land = queue.get(jobId)!.steps[4] as OrchestratedStep;
    expect(land.title).toBe('Land M1 acceptance and M2 spec');
    expect(land.preapprovals).toEqual({ spec: 'auto', push: true, openPr: false, merge: false });
  });

  it('carries the landing\'s proposed merge through when the ceiling allows it', async () => {
    const { clone } = gitRepo(M1_SPECIFIED());
    const { queue, jobId, tick } = engineWithLanding(clone, {}, { preapprovals: { spec: 'skip', push: true, openPr: true, merge: true } });
    await tick();
    await settle(() => queue.get(jobId)!.steps.length > 1);
    const land = queue.get(jobId)!.steps[4] as OrchestratedStep;
    expect(land.preapprovals).toMatchObject({ spec: 'skip', push: true, openPr: true, merge: true });
  });

  it('keys "already planned" on the milestone id, not a title prefix', async () => {
    const { clone } = gitRepo({
      'map.json': mapWith((m) => { status(m, 'M1', 'specified'); m.milestones.find((x) => x.id === 'M1')!.title = 'Open and read one book'; }),
      'milestones/M1.md': M1_BRIEF,
    });
    const other = {
      id: 'job-x', type: 'action', title: 'Open and read one book', description: 'd', action: 'meta.job', goal: 'g',
      inputs: { title: 'Open and read one book', brief: 'b' }, workspace: { kind: 'none' },
      state: 'resolved', reviewed: true, createdAt: 1, updatedAt: 1,
    };
    const { queue, jobId, tick } = engineWithLanding(clone, {}, {}, [other]);
    await tick();
    await settle(() => queue.get(jobId)!.steps.length > 2);
    expect(queue.get(jobId)!.steps.map((s) => s.title)).toContain('Accept M1');
  });

  it('appends nothing when the user marks the job done mid-fetch', async () => {
    const { clone } = gitRepo(M1_SPECIFIED());
    const { queue, engine, jobId, tick } = engineWithLanding(clone);
    await tick();
    expect(queue.get(jobId)!.reviewingStepId).toBe('land-1');
    await engine.markJobDone(jobId);
    await settle(() => !queue.get(jobId)!.reviewingStepId);
    const j = queue.get(jobId)!;
    expect(j.state).toBe('done');
    expect(j.steps).toHaveLength(1);
    expect(j.reviewingStepId).toBeUndefined();
    expect(reviewed(queue, jobId)).toBe(false);
  });
});
