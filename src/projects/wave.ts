import { live, parseMap, type Entity, type ProjectMap } from './map-model.js';
import { folderPrefix, type Folder } from './project-draft.js';
import type { ProposedStep } from '../work/work-types.js';

// The next milestone's wave, built from the merged folder when a project landing merges (spec D-F).
// It is a template, so the daemon appends it without a planner or an approval.

export interface WaveContext { slug: string; repoCwd: string; repoName: string; folder: Folder }

export type WaveResult = { ok: true; steps: ProposedStep[] } | { ok: false; reason: string };

const LANDING_PREAPPROVALS = { spec: 'skip', push: true, openPr: true, merge: true } as const;

const ACCEPTANCE_RULES = 'In the PR body (the commit message under a `direct` landing), list each accept-milestone '
  + '`results[]` entry with `passes: true` and no `previously_passed`, giving its id and every `evidence[]` `ref` and '
  + '`observed`, then each `passes: false` with its `unverified_reason`.';

export function buildWave(ctx: WaveContext): WaveResult {
  const mapText = ctx.folder.get('map.json');
  if (mapText === undefined) return { ok: false, reason: 'no map.json at base' };
  const parsed = parseMap(mapText);
  if ('error' in parsed) return { ok: false, reason: parsed.error };
  const map = parsed.map;

  const order = buildOrder(map.milestones.filter(live)).filter((m) => m.status !== 'done');
  const current = order.find((m) => m.status === 'specified' && ctx.folder.has(`milestones/${m.id}.md`));
  if (!current) return { ok: false, reason: 'no specified milestone with a brief at base' };
  const next = order[order.indexOf(current) + 1];
  const brief = ctx.folder.get(`milestones/${current.id}.md`)!;

  const n = current.id;
  const sliceIds = map.features.filter((f) => live(f) && f.slice === n).map((f) => f.id);
  const featureIds = [...new Set([...sliceIds, ...reWalkIds(brief)])];
  const readonly = { kind: 'readonly' as const, repoCwd: ctx.repoCwd };

  const steps: ProposedStep[] = [
    {
      type: 'action', action: 'meta.job', title: String(current.title), description: `Build milestone ${n} as a child job.`,
      goal: sliceIds.length ? `${n} is built: ${sliceIds.join(', ')}.` : `${n} is built.`,
      inputs: { title: String(current.title), brief: withRepoLine(brief, ctx) },
      childPlanReview: 'auto-initial', workspace: { kind: 'none' },
    },
    {
      type: 'action', action: 'project.accept-milestone', title: `Accept ${n}`,
      description: `Judge which of ${n}'s features work in the running app.`,
      goal: `acceptance/${n}.json records a verdict for every feature ${n} must pass.`,
      inputs: { slug: ctx.slug, milestone: n, ...(featureIds.length ? { feature_ids: featureIds } : {}) },
      workspace: readonly,
    },
  ];

  if (next) {
    const m = next.id;
    const setup = setupSession(map, m, ctx);
    if (setup) steps.push(setup);
    steps.push(
      {
        type: 'action', action: 'project.elaborate', title: `Elaborate ${m}`,
        description: `Specify ${m} from the approved plan and design; pulls you in only if something needs you.`,
        goal: `${m} is specified at L3 with its brief.`,
        inputs: { slug: ctx.slug, milestone: m }, workspace: readonly,
      },
      landing(ctx, `Land ${n} acceptance and ${m} spec`, `${n}'s acceptance and ${m}'s spec are merged.`,
        `docs/${ctx.slug}-${n.toLowerCase()}-${m.toLowerCase()}`,
        'Write every `files[]` entry of the `project.accept-milestone` and `project.elaborate` outputs since the last '
        + 'landing to its `path`, byte for byte, later winning, and change nothing else. ' + ACCEPTANCE_RULES),
    );
  } else {
    steps.push(
      landing(ctx, `Land ${n} acceptance`, `${n}'s acceptance is merged.`, `docs/accept-${ctx.slug}-${n.toLowerCase()}`,
        'Write every `files[]` entry of the `project.accept-milestone` output since the last landing to its `path`, '
        + 'byte for byte, later winning, and change nothing else. ' + ACCEPTANCE_RULES),
      checkSession(ctx),
    );
  }
  return { ok: true, steps };
}

// Topological by dependsOn, ties broken by numeric id. A dependency on a dropped milestone counts as met.
function buildOrder(milestones: Entity[]): Entity[] {
  const ids = new Set(milestones.map((m) => m.id));
  const pending = [...milestones].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const placed = new Set<string>();
  const out: Entity[] = [];
  while (pending.length) {
    const i = pending.findIndex((m) => ((m.dependsOn as string[] | undefined) ?? []).every((d) => placed.has(d) || !ids.has(d)));
    const [m] = pending.splice(Math.max(i, 0), 1);
    out.push(m!);
    placed.add(m!.id);
  }
  return out;
}

function section(md: string, heading: string): string | undefined {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^##\\s+${heading}\\s*$`, 'i').test(l));
  if (start < 0) return undefined;
  const end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim();
}

function reWalkIds(brief: string): string[] {
  return section(brief, 'Re-walk')?.match(/\bF-\d{3}\b/g) ?? [];
}

// A child's planner sees only its brief.
function withRepoLine(brief: string, ctx: WaveContext): string {
  const folder = folderPrefix(ctx.slug);
  const missing = [
    /^Repo:/m.test(brief) ? undefined : `Repo: ${ctx.repoName} (${ctx.repoCwd}).`,
    brief.includes(folder) ? undefined : `Project folder: ${folder}.`,
  ].filter(Boolean);
  return missing.length ? `${brief.trimEnd()}\n\n${missing.join(' ')}` : brief;
}

function setupSession(map: ProjectMap, m: string, ctx: WaveContext): ProposedStep | undefined {
  const todo = map.prerequisites.filter((p) => live(p) && p.neededBy === m && p.state !== 'done');
  if (!todo.length) return undefined;
  const list = todo.map((p) => `- ${p.id}: ${String(p.what)}`).join('\n');
  return {
    type: 'action', action: 'meta.session', title: `Set up for ${m}`,
    description: `Prerequisites ${m} needs before it can be built.`,
    goal: `Every prerequisite ${m} needs is in place.`,
    inputs: {
      prompt: `Before ${m} of docs/projects/${ctx.slug}/ can be built, these need setting up:\n\n${list}\n\n`
        + 'Walk me through creating each one, exactly what and where. Any secret goes in `~/.outpost/.env`, never the repo. '
        + 'Mark this step done once every one is in place.',
    },
    workspace: { kind: 'readonly', repoCwd: ctx.repoCwd },
  };
}

function landing(ctx: WaveContext, title: string, goal: string, branch: string, approach: string): ProposedStep {
  return {
    type: 'orchestrated', controller: 'code.orchestrate-pr', title,
    description: `Commit the project folder's new files for docs/projects/${ctx.slug}/.`,
    goal, inputs: { approach, projectLanding: ctx.slug },
    proposedPreapprovals: { ...LANDING_PREAPPROVALS },
    workspace: { kind: 'writable', repoCwd: ctx.repoCwd, branch },
  };
}

function checkSession(ctx: WaveContext): ProposedStep {
  const goals = section(ctx.folder.get('brief.md') ?? '', 'Goals') ?? '(brief.md has no Goals section)';
  return {
    type: 'action', action: 'meta.session', title: 'Check the project',
    description: 'Walk the finished project against its goals with the user.',
    goal: 'The user has checked every goal and feature and said what does not hold.',
    inputs: {
      prompt: `docs/projects/${ctx.slug}/ has built its last milestone. Its goals and measures, from brief.md:\n\n${goals}\n\n`
        + `When you start, read docs/projects/${ctx.slug}/map.json and acceptance/. Walk me through every goal's measure `
        + 'and every `quality` feature or feature without a recorded pass, and ask me what doesn\'t hold.',
    },
    workspace: { kind: 'readonly', repoCwd: ctx.repoCwd },
  };
}
