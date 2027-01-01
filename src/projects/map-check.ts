import { applicableConcerns, type ConcernCatalog } from './concerns.js';
import { findEntity, levelRank, live, type Entity, type Level, type ProjectMap } from './map-model.js';
import { literalProblems } from './mockups.js';

// The completeness gates (docs/design/project-planning.md D3): reported as warnings on every draft,
// and an Approve is refused while the gate for the level being approved has any. One module so the
// engine and the draft pane apply the same rules.

export type Gate =
  | { level: 'L1' }
  | { level: 'L2' }
  | { level: 'plan' }
  | { level: 'design' }
  | { level: 'L3'; milestone: string }
  | { level: 'mockups'; milestone: string };

// The project folder as the step sees it: the draft's files over the checkout. Paths are relative to
// docs/projects/<slug>/.
export interface FolderView {
  read(path: string): string | undefined;
  list(dir: string): string[];
}

const PLACEHOLDER = /\blorem ipsum\b|\bTODO\b|\bTBD\b|\bplaceholder\b/i;

export function checkGate(map: ProjectMap, gate: Gate, folder: FolderView, catalog: ConcernCatalog): string[] {
  const problems = [...overdueConcerns(map)];
  switch (gate.level) {
    case 'L1': problems.push(...checkL1(map, catalog)); break;
    case 'L2': problems.push(...checkL2(map, catalog, folder)); break;
    case 'plan': problems.push(...checkPlan(map, catalog, folder)); break;
    case 'design': problems.push(...checkDesign(map, folder, catalog)); break;
    case 'L3': problems.push(...checkL3(map, gate.milestone, folder)); break;
    case 'mockups': problems.push(...checkMockups(map, gate.milestone, folder)); break;
  }
  return problems;
}

const liveOf = (list: Entity[]) => list.filter(live);
const strs = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : []);
const visual = (map: ProjectMap) => map.profiles.includes('ui') || map.profiles.includes('game');

function unsettledConcerns(map: ProjectMap, catalog: ConcernCatalog, upTo: Level, skipDesign = false): string[] {
  const out: string[] = [];
  for (const def of applicableConcerns(catalog, map.profiles)) {
    if (skipDesign && def.owner === 'design') continue;
    if (levelRank(def.level) > levelRank(upTo)) continue;
    const entry = map.concerns.find((c) => c.id === def.id);
    if (!entry || entry.state === 'open') out.push(`concern ${def.id} (${def.level}) is open — decide it, defer it to a milestone, or mark it n/a: ${def.decides}`);
  }
  return out;
}

function overdueConcerns(map: ProjectMap): string[] {
  const out: string[] = [];
  for (const c of map.concerns) {
    if (c.state !== 'deferred' || !c.by) continue;
    const m = findEntity(map, 'milestone', c.by);
    if (!m || m.dropped) out.push(`concern ${c.id} is deferred to ${c.by}, which is dropped — defer it to a live milestone`);
    else if (m.status === 'done') out.push(`concern ${c.id} was due by ${c.by}, which is done — settle it now`);
  }
  return out;
}

function checkL1(map: ProjectMap, catalog: ConcernCatalog, skipDesign = false): string[] {
  const out: string[] = [];
  const goals = liveOf(map.goals);
  if (!goals.length) out.push('no goals — add at least one, with a measure');
  for (const g of goals) if (!g.measure) out.push(`${g.id} has no measure`);
  if (!map.appetite) out.push('no appetite — set project.appetite.weeks');
  if (!map.profiles.length) out.push('no profiles — set project.profiles (ui, game, service)');

  const activities = liveOf(map.activities);
  if (activities.length < 3 || activities.length > 10) out.push(`${activities.length} activities — the backbone needs 3-10`);
  for (const a of activities) if (!strs(a.goals).length) out.push(`${a.id} serves no goal`);

  for (const c of liveOf(map.containers)) {
    if (!c.repo) out.push(`${c.id} has no repo — name owner/repo, or "new"`);
    if (!strs(c.owns).length) out.push(`${c.id} owns no data — say what it owns`);
  }
  if (!liveOf(map.containers).length) out.push('no containers — name at least the one the project builds');
  if (visual(map) && !liveOf(map.screens).length) out.push('no screens — a ui or game project names its main screens at L1');

  const milestones = liveOf(map.milestones);
  if (milestones.length < 3 || milestones.length > 8) out.push(`${milestones.length} milestones — the arc needs 3-8`);
  for (const m of milestones) if (!m.intent) out.push(`${m.id} has no intent`);
  const first = [...milestones].sort(byNumericId)[0];
  if (first && first.kind !== 'vertical-slice') out.push(`${first.id} must be the vertical slice (kind: vertical-slice)`);

  if (!liveOf(map.risks).length) out.push('no risks — name the top unknowns');
  out.push(...unsettledConcerns(map, catalog, 'L1', skipDesign));
  return out;
}

function byNumericId(a: Entity, b: Entity): number {
  return Number(a.id.replace(/\D/g, '')) - Number(b.id.replace(/\D/g, ''));
}

function checkL2(map: ProjectMap, catalog: ConcernCatalog, folder: FolderView, skipDesign = false): string[] {
  const out: string[] = [];
  const features = liveOf(map.features);
  const milestones = liveOf(map.milestones);
  const liveMilestone = new Set(milestones.map((m) => m.id));

  for (const a of liveOf(map.activities)) {
    if (!features.some((f) => f.activity === a.id)) out.push(`${a.id} (${String(a.name)}) has no features`);
  }
  for (const f of features) {
    if (!f.slice) out.push(`${f.id} is in no slice`);
    else if (!liveMilestone.has(f.slice as string)) out.push(`${f.id} is in ${String(f.slice)}, which is dropped`);
    if (visual(map) && !f.quality && !strs(f.screens).length) out.push(`${f.id} names no screen`);
  }
  for (const m of milestones) {
    if (!features.some((f) => f.slice === m.id)) out.push(`${m.id} has no features`);
    if (m.sizeWeeks === undefined) out.push(`${m.id} has no sizeWeeks`);
  }

  if (visual(map)) {
    const screens = liveOf(map.screens);
    const entries = screens.filter((s) => s.entry === true);
    if (entries.length !== 1) out.push(`${entries.length} entry screens — mark exactly one screen entry: true`);
    for (const s of screens) {
      if (s.entry !== true && !strs(s.reachedFrom).length) out.push(`${s.id} isn't reached from any screen`);
      if (!strs(s.components).length) out.push(`${s.id} lists no components`);
    }
    if (entries.length === 1) {
      const reached = new Set([entries[0]!.id]);
      for (let grew = true; grew;) {
        grew = false;
        for (const s of screens) {
          if (!reached.has(s.id) && strs(s.reachedFrom).some((r) => reached.has(r))) { reached.add(s.id); grew = true; }
        }
      }
      for (const s of screens) {
        if (!reached.has(s.id) && strs(s.reachedFrom).length) out.push(`${s.id} can't be reached from the entry screen ${entries[0]!.id}`);
      }
    }
  }

  if (!folder.list('decisions').some((f) => f.endsWith('.md'))) out.push('no ADR in decisions/ — record the stack decision as decisions/NNNN-<slug>.md');
  if (map.profiles.includes('ui') && !/^## Flows\b/m.test(folder.read('experience.md') ?? '')) {
    out.push('experience.md has no ## Flows — write one task flow per core activity');
  }

  const containers = liveOf(map.containers);
  if (containers.length > 1) {
    const linked = new Set(liveOf(map.interfaces).flatMap((i) => [i.from, i.to]));
    for (const c of containers) if (!linked.has(c.id)) out.push(`${c.id} is in no interface`);
  }

  for (const r of liveOf(map.risks)) {
    if (r.severity === 'high' && !r.resolvedBy) out.push(`${r.id} is high severity and unresolved — spike it, decide it in an ADR, or accept it`);
  }

  if (map.appetite) {
    const total = milestones.reduce((n, m) => n + (typeof m.sizeWeeks === 'number' ? m.sizeWeeks : 0), 0);
    if (total > map.appetite.weeks) out.push(`milestones total ${total} weeks against an appetite of ${map.appetite.weeks} — cut scope, or change the appetite upstream`);
  }

  out.push(...unsettledConcerns(map, catalog, 'L3', skipDesign));
  return out;
}

// The design step settles the design-owned concerns, so the plan gate leaves them alone.
function checkPlan(map: ProjectMap, catalog: ConcernCatalog, folder: FolderView): string[] {
  return [...new Set([...checkL1(map, catalog, true), ...checkL2(map, catalog, folder, true)])];
}

// Staged mockups (majula ADR 0015): the entry and important screens in their defining state, the first listed.
function checkDesign(map: ProjectMap, folder: FolderView, catalog: ConcernCatalog): string[] {
  if (!visual(map)) return [];
  const out: string[] = [];
  if (!liveOf(map.screens).some((s) => s.entry === true)) out.push('no entry screen — mark one screen entry: true');
  const kit = folder.read('mockups/_kit.html');
  if (kit === undefined) out.push('mockups/_kit.html is missing');
  else for (const l of literalProblems(kit)) out.push(`mockups/_kit.html sets ${l} — use a token`);
  for (const s of liveOf(map.screens)) {
    const states = strs(s.states);
    if (!states.length) out.push(`${s.id} lists no states`);
    const drawn = folder.read(`mockups/${s.id}.html`) !== undefined;
    if (s.entry === true || s.important === true) {
      if (!drawn) out.push(`${s.id} isn't drawn — mockups/${s.id}.html needs its defining state${states[0] ? ` "${states[0]}"` : ''}`);
      else out.push(...checkScreenMockup(map, s.id, kit, folder, states.slice(0, 1)));
      if (folder.read(`screens/${s.id}.md`) === undefined) out.push(`screens/${s.id}.md is missing`);
    } else if (drawn) {
      out.push(...checkScreenMockup(map, s.id, kit, folder, []));
    }
  }
  for (const def of applicableConcerns(catalog, map.profiles)) {
    if (def.owner !== 'design') continue;
    const state = map.concerns.find((c) => c.id === def.id)?.state;
    if (state !== 'decided' && state !== 'n/a') out.push(`concern ${def.id} (${def.level}) isn't decided — settle it in the design step: ${def.decides}`);
  }
  return out;
}

export function sliceFeatures(map: ProjectMap, milestone: string): Entity[] {
  return liveOf(map.features).filter((f) => f.slice === milestone);
}

/** The screens a milestone's features use — what its elaborate specifies and its mockups draw. */
export function touchedScreens(map: ProjectMap, milestone: string): string[] {
  return [...new Set(sliceFeatures(map, milestone).flatMap((f) => strs(f.screens)))];
}

export function touchedInterfaces(map: ProjectMap, milestone: string): string[] {
  return [...new Set(sliceFeatures(map, milestone).flatMap((f) => strs(f.interfaces)))];
}

function milestoneProblem(map: ProjectMap, milestone: string): string | undefined {
  const m = findEntity(map, 'milestone', milestone);
  if (!m) return `${milestone} doesn't exist`;
  if (m.dropped) return `${milestone} is dropped`;
  if (m.status === 'done') return `${milestone} is already done`;
  return undefined;
}

function checkL3(map: ProjectMap, milestone: string, folder: FolderView): string[] {
  const bad = milestoneProblem(map, milestone);
  if (bad) return [bad];
  const out: string[] = [];
  const features = sliceFeatures(map, milestone);
  if (!features.length) out.push(`${milestone} has no features`);
  for (const f of features) if (!strs(f.steps).length) out.push(`${f.id} has no test steps`);

  if (visual(map)) {
    const quality = features.filter((f) => f.quality === true);
    if (!quality.length) out.push(`${milestone} has no quality feature`);
    const covered = new Set(quality.flatMap((f) => strs(f.screens)));
    for (const id of touchedScreens(map, milestone)) {
      if (!covered.has(id)) out.push(`${id} has no quality feature in ${milestone} checking it against its mockup`);
    }
  }
  const drawn = visual(map) && features.some((f) => strs(f.screenStates).length);
  if (drawn) {
    const refs = [...new Set(features.flatMap((f) => strs(f.screenStates)))];
    for (const ref of refs) {
      const [id = '', state = ''] = ref.split('#');
      if (!folder.read(`mockups/${id}.html`)?.includes(`data-state="${state}"`)) out.push(`"${ref}" has no section in mockups/${id}.html — draw it in a conversation`);
    }
    const kit = folder.read('mockups/_kit.html');
    for (const id of touchedScreens(map, milestone)) {
      const screen = findEntity(map, 'screen', id);
      if (!screen || !live(screen)) continue;
      if (folder.read(`screens/${id}.md`) === undefined) out.push(`screens/${id}.md is missing`);
      if (folder.read(`mockups/${id}.html`) !== undefined) out.push(...checkScreenMockup(map, id, kit, folder, []));
      else if (!refs.some((r) => r.startsWith(`${id}#`))) out.push(`mockups/${id}.html is missing — ${milestone} builds ${id}: draw the states it needs and list them in screenStates`);
    }
  } else {
    for (const id of touchedScreens(map, milestone)) {
      if (folder.read(`screens/${id}.md`) === undefined) out.push(`screens/${id}.md is missing`);
      if (!strs(findEntity(map, 'screen', id)?.states).length) out.push(`${id} lists no states`);
    }
  }
  const contracts = folder.list('interfaces');
  for (const id of touchedInterfaces(map, milestone)) {
    if (!contracts.some((p) => p.startsWith(`${id}.`))) out.push(`interfaces/${id}.* is missing`);
  }

  const brief = folder.read(`milestones/${milestone}.md`);
  if (brief === undefined) out.push(`milestones/${milestone}.md is missing`);
  for (const c of map.concerns) {
    if (c.state === 'deferred' && c.by === milestone) out.push(`concern ${c.id} is due by ${milestone} — settle it now`);
  }
  for (const x of liveOf(map.prerequisites)) {
    if (x.neededBy === milestone && brief !== undefined && !brief.includes(x.id)) out.push(`milestones/${milestone}.md doesn't list prerequisite ${x.id}`);
  }
  return out;
}

function checkMockups(map: ProjectMap, milestone: string, folder: FolderView): string[] {
  const bad = milestoneProblem(map, milestone);
  if (bad) return [bad];
  if (!visual(map)) return [];
  const out: string[] = [];
  const kit = folder.read('mockups/_kit.html');
  if (kit === undefined) out.push('mockups/_kit.html is missing');
  else for (const l of literalProblems(kit)) out.push(`mockups/_kit.html sets ${l} — use a token`);
  for (const id of touchedScreens(map, milestone)) out.push(...checkScreenMockup(map, id, kit, folder));
  return out;
}

export function checkScreenMockup(map: ProjectMap, id: string, kit: string | undefined, folder: FolderView, states?: string[]): string[] {
  const out: string[] = [];
  const screen = findEntity(map, 'screen', id);
  const html = folder.read(`mockups/${id}.html`);
  if (html === undefined) return [`mockups/${id}.html is missing`];
  for (const state of states ?? strs(screen?.states)) {
    if (!html.includes(`data-state="${state}"`)) out.push(`mockups/${id}.html has no data-state="${state}" section`);
  }
  if (kit !== undefined) {
    for (const k of strs(screen?.components)) {
      if (!kit.includes(`data-component="${k}"`)) out.push(`${k}, used on ${id}, isn't in mockups/_kit.html`);
    }
  }
  for (const l of literalProblems(html)) out.push(`mockups/${id}.html sets ${l} — use a token`);
  const ph = html.match(PLACEHOLDER);
  if (ph) out.push(`mockups/${id}.html has placeholder text ("${ph[0]}") — use real copy`);
  return out;
}
