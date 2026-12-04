import { folderPrefix, type Folder, type ProjectOutput } from './project-draft.js';

// When a milestone spec step may not approve itself (spec D-D). Each trigger names its evidence so the
// user sees why the step stopped for them.

export type TriggerKind = 'acceptance-failed' | 'unverified-twice' | 'entity-changed' | 'out-of-time' | 'plan-changed' | 'look-changed' | 'steer';
export interface Trigger { kind: TriggerKind; detail: string }
export interface TriggerInput {
  output: ProjectOutput;
  milestone: string;
  base: Folder;
  // The base overlaid with earlier steps' unlanded output: elaborate M<n+1> runs before the landing
  // that carries acceptance/M<n>.json and M<n>'s done status, so the base alone is a milestone behind.
  acceptance: Folder;
  approvedEntities: Folder;
  now: number;
  steer: boolean;
}

const WEEK_MS = 7 * 24 * 3600 * 1000;
const ACCEPTANCE = /^acceptance\/M(\d+)\.json$/;
const LOOK_PATH = /^(mockups\/(?!_tokens\.css$)|screens\/|DESIGN\.md$|tokens\.json$)/;

/** A result written before `status` existed has only `passes`, and a false there never proved a failure. */
export function acceptanceStatus(r: { passes?: boolean; status?: string }): 'pass' | 'fail' | 'unverified' {
  if (r.status === 'pass' || r.status === 'fail' || r.status === 'unverified') return r.status;
  return r.passes === true ? 'pass' : 'unverified';
}

function parseJson(text: string | undefined): any {
  if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

function milestoneNumber(id: string): number | undefined {
  const m = id.match(/\d+/);
  return m ? Number(m[0]) : undefined;
}

function earlierAcceptance(folder: Folder, milestone: string): Array<{ k: number; path: string; results: Array<{ id: string; status: string }> }> {
  const limit = milestoneNumber(milestone);
  if (limit === undefined) return [];
  const found: ReturnType<typeof earlierAcceptance> = [];
  for (const [path, content] of folder) {
    const m = path.match(ACCEPTANCE);
    if (!m || Number(m[1]) >= limit) continue;
    const doc = parseJson(content);
    if (!doc || !Array.isArray(doc.results)) continue;
    const results = doc.results.filter((r: any) => r && typeof r.id === 'string').map((r: any) => ({ id: r.id as string, status: acceptanceStatus(r) }));
    found.push({ k: Number(m[1]), path, results });
  }
  return found.sort((a, b) => b.k - a.k);
}

function draftFolder(output: ProjectOutput, base: Folder): Map<string, string> {
  const folder = new Map(base);
  const prefix = folderPrefix(output.slug);
  for (const f of output.files) if (f.path.startsWith(prefix)) folder.set(f.path.slice(prefix.length), f.content);
  return folder;
}

export function computeTriggers(i: TriggerInput): Trigger[] {
  const out: Trigger[] = [];
  const draft = draftFolder(i.output, i.acceptance);
  const [latest, previous] = earlierAcceptance(i.acceptance, i.milestone);

  const failed = latest?.results.filter((r) => r.status === 'fail').map((r) => r.id) ?? [];
  if (latest && failed.length) out.push({ kind: 'acceptance-failed', detail: `${latest.path} records a failed feature: ${failed.join(', ')}.` });

  if (latest && previous) {
    const before = new Set(previous.results.filter((r) => r.status === 'unverified').map((r) => r.id));
    const twice = latest.results.filter((r) => r.status === 'unverified' && before.has(r.id)).map((r) => r.id);
    if (twice.length) out.push({ kind: 'unverified-twice', detail: `${twice.join(', ')} stayed unverified in ${previous.path} and ${latest.path}.` });
  }

  const changed = [...i.approvedEntities].filter(([path, content]) => i.base.get(path) !== content).map(([path]) => path);
  if (changed.length) out.push({ kind: 'entity-changed', detail: `Entity files changed since base: ${changed.join(', ')}.` });

  const overrun = overAppetite(draft, i.now);
  if (overrun) out.push({ kind: 'out-of-time', detail: overrun });

  if (i.output.upstream.length) out.push({ kind: 'plan-changed', detail: `The draft changed a level above its own: ${i.output.upstream.map((u) => u.reason).join('; ')}.` });

  const prefix = folderPrefix(i.output.slug);
  const look = i.output.files.map((f) => f.path).filter((p) => p.startsWith(prefix) && LOOK_PATH.test(p.slice(prefix.length)));
  if (look.length) out.push({ kind: 'look-changed', detail: `The draft changes the look: ${look.join(', ')}.` });

  if (i.steer) out.push({ kind: 'steer', detail: 'The user asked to be in this step.' });
  return out;
}

function overAppetite(folder: Folder, now: number): string | undefined {
  const map = parseJson(folder.get('map.json'));
  const appetite = map?.appetite;
  if (!appetite || typeof appetite.weeks !== 'number' || typeof appetite.start !== 'string') return undefined;
  const start = Date.parse(appetite.start);
  if (Number.isNaN(start)) return undefined;
  const elapsed = (now - start) / WEEK_MS;
  const milestones: any[] = Array.isArray(map.milestones) ? map.milestones : [];
  const live = milestones.filter((m) => m && m.dropped !== true);
  // Before any milestone is done, elapsed time is planning, not a build running late.
  if (!live.some((m) => m.status === 'done')) return undefined;
  const remaining = live
    .filter((m) => m.status !== 'done')
    .reduce((n, m) => n + (typeof m.sizeWeeks === 'number' ? m.sizeWeeks : 0), 0);
  const total = elapsed + remaining;
  if (total <= appetite.weeks + Math.max(0.5, 0.1 * appetite.weeks)) return undefined;
  return `${elapsed.toFixed(1)} weeks elapsed plus ${remaining} weeks of remaining milestones is ${total.toFixed(1)}, over the ${appetite.weeks}-week appetite.`;
}
