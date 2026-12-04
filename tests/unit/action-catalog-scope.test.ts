import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { ActionRegistry } from '../../src/actions/index.js';
import { buildActionCatalog } from '../../src/work/envelope.js';
import groups from '../../config/permission-groups.default.json' with { type: 'json' };

// The catalog used to ship every action to every reader. That put a controller's internal
// rounds (code.implement, code.fix-ci, …) in front of meta.orchestrate as if they were job
// steps it could plan, and put both controllers' rosters in front of each other. These pin
// the two slices against the real bundled catalog.

const registry = new ActionRegistry(join(import.meta.dirname, '../../actions'), {
  permissionGroups: groups,
});
registry.load();

const names = (scope: Parameters<typeof buildActionCatalog>[1]) =>
  (buildActionCatalog(registry, scope) ?? []).map((e) => e.name).sort();

describe('plannable scope', () => {
  it('offers the orchestrator only what it may emit as a step', () => {
    expect(names({ kind: 'plannable' })).toEqual([
      'code.orchestrate-pr',
      'code.orchestrate-review',
      'code.review-diff',
      'code.review-ui',
      'code.security-review',
      'meta.job',
      'meta.session',
      'meta.wait',
      'project.accept-milestone',
      'project.design',
      'project.elaborate',
      'project.plan',
      'project.retro',
      'project.spike',
      'project.survey',
      'read.investigate',
      'write.add-project',
      'write.create-repo',
      'write.linear-comment',
      'write.linear-issue',
      'write.run-github-workflow',
    ]);
  });

  it('defaults to plannable, so a new action is visible without opting in', () => {
    const undeclared = registry.listActions()
      .filter((a) => a.frontmatter.outpost.plannable === undefined);
    expect(undeclared.length).toBeGreaterThan(0);
    const planned = new Set(names({ kind: 'plannable' }));
    for (const a of undeclared) expect(planned.has(a.name)).toBe(true);
  });
});

describe('controller scope', () => {
  it('gives each controller its own roster plus itself', () => {
    expect(names({ kind: 'controller', controller: 'code.orchestrate-pr' })).toEqual([
      'code.fix-ci',
      'code.fix-pr-comment',
      'code.implement',
      'code.implement-ui',
      'code.merge-pr',
      'code.orchestrate-pr',
      'code.plan',
      'code.reply-pr-comments',
      'code.resolve-conflicts',
      'code.review-diff',
      'code.review-ui',
      'code.review-ux',
      'code.review-visual',
      'code.security-review',
      'code.spec',
      'code.triage-pr-comments',
    ]);
    expect(names({ kind: 'controller', controller: 'code.orchestrate-review' })).toEqual([
      'code.orchestrate-review',
      'code.post-pr-review',
      'code.review-diff',
      'code.review-ui',
      'code.security-review',
      'code.submit-pr-verdict',
      'code.verify-resolutions',
    ]);
  });

  // Every row of code.orchestrate-pr's ladder binds a sub-action by name. A name the catalog
  // no longer carries is a step that strands at that row, so the ladder and the roster have
  // to move together.
  it('covers every action code.orchestrate-pr binds in its ladder', () => {
    const visible = new Set(names({ kind: 'controller', controller: 'code.orchestrate-pr' }));
    for (const bound of [
      'code.spec', 'code.plan', 'code.implement', 'code.resolve-conflicts', 'code.fix-ci',
      'code.triage-pr-comments', 'code.reply-pr-comments', 'code.fix-pr-comment', 'code.merge-pr',
      'code.review-diff', 'code.security-review', 'code.review-ui',
    ]) expect(visible.has(bound)).toBe(true);
  });

  it('falls back to the whole catalog rather than stranding an undeclared controller', () => {
    expect(names({ kind: 'controller', controller: 'code.review-diff' }))
      .toEqual(registry.listActions().map((a) => a.name).sort());
  });
});

describe('roster integrity', () => {
  it('is declared by every controller and names only real actions', () => {
    const controllers = registry.listActions()
      .filter((a) => a.frontmatter.outpost.kind === 'step-orchestrator');
    expect(controllers.length).toBeGreaterThan(0);
    for (const c of controllers) {
      const roster = c.frontmatter.outpost.roster;
      expect(roster, `${c.name} declares no roster`).toBeDefined();
      for (const entry of roster ?? []) expect(registry.getAction(entry), entry).toBeDefined();
    }
  });
});

// The project planning actions run as a live conversation the user approves, so a question is
// asked in the conversation, never handed back as a clarifications[] field for the planner to
// route through a follow-up session. The legacy ones stay conversational for the jobs still
// running them.
describe('conversational planning actions', () => {
  const planning = ['project.plan', 'project.design', 'project.elaborate', 'project.frame', 'project.structure', 'project.explore', 'design.language', 'design.mockups'];
  const legacy = ['arch.design', 'project.decompose'];
  // Replaced by project.plan and project.design, kept installed for the jobs whose plans hold them.
  const retired = ['project.frame', 'project.structure', 'project.explore', 'project.review', 'design.language', 'design.mockups'];

  it('are all conversational, edit the project map, and none returns clarifications', () => {
    for (const name of [...planning, ...legacy]) {
      const action = registry.getAction(name);
      expect(action, name).toBeDefined();
      expect(action!.frontmatter.outpost.conversational, name).toBe(true);
      const props = (action!.outputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(props, name).not.toHaveProperty('clarifications');
      expect(action!.body, name).not.toMatch(/NEEDS CLARIFICATION|clarifications\[\]|submit_step_output\(/);
    }
    for (const name of planning) expect(registry.getAction(name)!.frontmatter.outpost.projectModel, name).toBeDefined();
  });

  it('are the only conversational actions', () => {
    const conversational = registry.listActions()
      .filter((a) => a.frontmatter.outpost.conversational)
      .map((a) => a.name).sort();
    expect(conversational).toEqual([...planning, ...legacy].sort());
  });

  it('keeps the legacy chain out of the planner\'s reach', () => {
    for (const name of ['arch.design', 'arch.review', 'project.decompose', ...retired]) {
      expect(registry.getAction(name)!.frontmatter.outpost.plannable, name).toBe(false);
      expect(registry.getAction(name)!.frontmatter.description, name).toMatch(/^Legacy — /);
    }
  });

  it('gives the up-front steps their gates, and only the milestone spec self-approval', () => {
    const spec = (name: string) => registry.getAction(name)!.frontmatter.outpost.projectModel!;
    expect(spec('project.plan')).toMatchObject({ levels: ['L0', 'L1', 'L2'], gate: 'plan' });
    expect(spec('project.plan').owns).toBeUndefined();
    expect(spec('project.design')).toMatchObject({ levels: ['L2', 'L3'], gate: 'design', owns: 'design' });
    expect(spec('project.elaborate')).toMatchObject({ levels: ['L3'], gate: 'L3', selfApprove: true });
    const selfApproving = registry.listActions().filter((a) => a.frontmatter.outpost.projectModel?.selfApprove).map((a) => a.name);
    expect(selfApproving).toEqual(['project.elaborate']);
    expect(spec('project.elaborate').writes).toEqual(expect.arrayContaining(['{folder}/mockups/*.html', '{folder}/DESIGN.md', '{folder}/tokens.json']));
  });
});
