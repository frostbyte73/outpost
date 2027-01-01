import { appliesTo, type ConcernCatalog } from './concerns.js';
import { diffMaps, type MapChange } from './map-query.js';
import { TOKENS_CSS, tokensCss } from './mockups.js';
import { checkGate, type FolderView, type Gate } from './map-check.js';
import { LEVELS, emptyMap, levelRank, parseMap, renderMap, type Level, type ProjectMap } from './map-model.js';
import { applyOps, type Op } from './map-ops.js';
import { canonical } from '../decisions/check.js';

// Operation-based drafts (docs/design/project-planning.md D5). A project-model step sends deltas —
// ops on map.json and whole-file writes of small prose files — and the daemon keeps the materialised
// result as the step's output, in the {slug, files} shape the landing step already writes byte for byte.

export type GateName = 'L1' | 'L2' | 'plan' | 'design' | 'L3' | 'mockups' | 'none';

export interface ProjectModelSpec {
  // The levels the action writes (map-ops ownership); empty for a step that only resolves risks.
  levels: Level[];
  // The completeness gate its Approve must pass.
  gate: GateName;
  // Repo-relative path globs it may write. `{folder}` is docs/projects/<slug>; `*` stays within a
  // segment, `**` crosses them. map.json is never in it: the daemon writes that one.
  writes: string[];
  // Its step closes inputs.milestone: the daemon marks it done, which freezes it. No op may, so a
  // milestone is done only once the step that judges it built has run (project.accept-milestone).
  completes?: boolean;
  // A design step: settles the design-owned concerns without an upstream mark.
  owns?: 'design';
  // Its session may approve its own draft when nothing needs the user (submit_draft_approval).
  selfApprove?: boolean;
}

export interface DraftFile { path: string; content: string }

export interface ProjectOutput {
  slug: string;
  files: DraftFile[];
  summary: string;
  gate: GateName;
  // Every op this step has applied, in order: the record the changed-since view and the
  // improvement loop read. map.json in files is the result; nothing replays these.
  ops: unknown[];
  upstream: Array<{ reason: string; op: unknown }>;
  warnings: string[];
  // For the draft pane, which sees only the draft: what changed against the base, and every
  // concern the project's profiles need with its state.
  changes?: MapChange[];
  checklist?: ChecklistItem[];
}

export interface ChecklistItem { id: string; title: string; level: Level; decides: string; state: string; ref?: string; by?: string; reason?: string }

function checklistOf(map: ProjectMap, catalog: ConcernCatalog): ChecklistItem[] {
  return [...catalog.values()].filter((d) => appliesTo(d, map.profiles)).map((d) => {
    const e = map.concerns.find((c) => c.id === d.id);
    return { id: d.id, title: d.title, level: d.level, decides: d.decides, state: e?.state ?? 'open', ...(e?.ref ? { ref: e.ref } : {}), ...(e?.by ? { by: e.by } : {}), ...(e?.reason ? { reason: e.reason } : {}) };
  });
}

// The folder files, relative to docs/projects/<slug>/.
export type Folder = ReadonlyMap<string, string>;

export const folderPrefix = (slug: string) => `docs/projects/${slug}/`;

export function folderView(folder: Folder): FolderView {
  return {
    read: (p) => folder.get(p),
    list: (dir) => [...folder.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)),
  };
}

export const GATES: readonly GateName[] = ['L1', 'L2', 'plan', 'design', 'L3', 'mockups', 'none'];

export function parseProjectModelSpec(raw: unknown, writes: unknown): ProjectModelSpec {
  const r = raw as { levels?: unknown; gate?: unknown; completes?: unknown; owns?: unknown; self_approve?: unknown } | null;
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('outpost.project_model must be {levels, gate}');
  if (!Array.isArray(r.levels) || !r.levels.every((l) => LEVELS.includes(l as Level))) throw new Error(`outpost.project_model.levels must be a list of ${LEVELS.join(', ')}`);
  if (!GATES.includes(r.gate as GateName)) throw new Error(`outpost.project_model.gate must be one of ${GATES.join(', ')}`);
  if (!Array.isArray(writes) || !writes.every((w) => typeof w === 'string' && w.length > 0)) throw new Error('outpost.project_model needs outpost.writes: a list of path globs');
  if ((writes as string[]).some((w) => w.endsWith('map.json'))) throw new Error('outpost.writes must not name map.json — the daemon writes it from ops');
  if (r.completes !== undefined && typeof r.completes !== 'boolean') throw new Error('outpost.project_model.completes must be a boolean');
  if (r.owns !== undefined && r.owns !== 'design') throw new Error('outpost.project_model.owns must be "design"');
  if (r.self_approve !== undefined && typeof r.self_approve !== 'boolean') throw new Error('outpost.project_model.self_approve must be a boolean');
  return {
    levels: r.levels as Level[], gate: r.gate as GateName, writes: writes as string[],
    ...(r.completes ? { completes: true } : {}), ...(r.owns ? { owns: 'design' as const } : {}), ...(r.self_approve ? { selfApprove: true } : {}),
  };
}

function safePath(path: string): boolean {
  if (path.startsWith('/') || path.includes('\\')) return false;
  return !path.split('/').some((s) => s === '' || s === '.' || s === '..');
}

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; } else if (c === '*') re += '[^/]*';
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function writeAllowed(writes: readonly string[], slug: string, path: string): boolean {
  if (!safePath(path)) return false;
  const folder = folderPrefix(slug).slice(0, -1);
  return writes.some((w) => globToRegExp(w.replaceAll('{folder}', folder)).test(path));
}

export interface DraftInput { ops?: unknown; files?: unknown; removeFiles?: unknown; summary?: unknown }

export interface ApplyDraftArgs {
  spec: ProjectModelSpec;
  slug: string;
  milestone?: string;
  base: Folder;
  // Files the step starts from that aren't on the base, so they land as changes: a legacy folder's
  // converted map (legacy.ts).
  seed?: Folder;
  // The draft this call revises: this attempt's newest, else the last attempt's lastDraft.
  previous?: ProjectOutput;
  input: DraftInput;
  catalog: ConcernCatalog;
}

export function parseProjectOutput(text: unknown): ProjectOutput | undefined {
  if (typeof text !== 'string') return undefined;
  try {
    const o = JSON.parse(text) as ProjectOutput;
    if (!o || typeof o.slug !== 'string' || !Array.isArray(o.files)) return undefined;
    return { ...o, ops: o.ops ?? [], upstream: o.upstream ?? [], warnings: o.warnings ?? [], summary: o.summary ?? '', gate: o.gate ?? 'none' };
  } catch { return undefined; }
}

const DRAFT_BOOKKEEPING = new Set(['gate', 'ops', 'upstream', 'warnings', 'changes', 'checklist']);

// Draft-pane bookkeeping is dropped always; file contents too when the reader has query_project_map
export function forwardedOutput(output: string, pathsOnly: boolean): string {
  const parsed = parseProjectOutput(output);
  if (!parsed) return output;
  const raw = JSON.parse(output) as Record<string, unknown>;
  const kept = Object.fromEntries(Object.entries(raw).filter(([k]) => !DRAFT_BOOKKEEPING.has(k)));
  if (pathsOnly) kept.files = parsed.files.map((f) => f.path);
  return JSON.stringify(kept);
}

function readMap(folder: Folder, slug: string): ProjectMap | string {
  const text = folder.get('map.json');
  if (text === undefined) return emptyMap(slug);
  const parsed = parseMap(text);
  return 'error' in parsed ? `docs/projects/${slug}/map.json: ${parsed.error}` : parsed.map;
}

export function applyProjectDraft(args: ApplyDraftArgs): { output: ProjectOutput; ids: Record<string, string> } | { error: string } {
  const { spec, slug, base, previous, input, catalog } = args;
  const prefix = folderPrefix(slug);
  if (input.summary !== undefined && typeof input.summary !== 'string') return { error: 'summary must be a string' };
  if (input.ops !== undefined && !Array.isArray(input.ops)) return { error: 'ops must be an array' };
  if (input.files !== undefined && !(Array.isArray(input.files) && input.files.every(isDraftFile))) return { error: 'files must be [{path, content}] strings' };
  if (input.removeFiles !== undefined && !(Array.isArray(input.removeFiles) && input.removeFiles.every((p) => typeof p === 'string'))) return { error: 'removeFiles must be a list of paths' };
  if (previous && previous.slug !== slug) return { error: `the draft is for ${previous.slug}, this step for ${slug}` };

  const folder = new Map([...base, ...(args.seed ?? [])]);
  const root = new Map<string, string>();
  for (const f of previous?.files ?? []) {
    if (f.path.startsWith(prefix)) folder.set(f.path.slice(prefix.length), f.content);
    else root.set(f.path, f.content);
  }

  const baseMap = readMap(base, slug);
  if (typeof baseMap === 'string') return { error: `the base ${baseMap}` };
  const current = readMap(folder, slug);
  if (typeof current === 'string') return { error: current };

  let map = current;
  let ids: Record<string, string> = {};
  const newUpstream: ProjectOutput['upstream'] = [];
  const ops = (input.ops ?? []) as Op[];
  if (ops.length) {
    const r = applyOps(current, ops, { levels: spec.levels, ...(spec.owns ? { owns: spec.owns } : {}), ...(args.milestone ? { milestone: args.milestone } : {}) }, catalog);
    if ('error' in r) return { error: r.error };
    map = r.map;
    ids = r.ids;
    for (const u of r.upstream) newUpstream.push({ reason: u.reason, op: ops[u.index] });
  }

  for (const f of (input.files ?? []) as DraftFile[]) {
    const reserved = reservedPath(f.path, prefix);
    if (reserved) return { error: reserved };
    if (!writeAllowed(spec.writes, slug, f.path)) return { error: `path not allowed for this step: ${f.path}` };
    if (f.path.startsWith(prefix)) {
      // On a case-insensitive filesystem two spellings are one file, and the landing would let one clobber the other.
      const rel = f.path.slice(prefix.length);
      const clash = [...folder.keys()].find((k) => k !== rel && k.toLowerCase() === rel.toLowerCase());
      if (clash) return { error: `${f.path} differs from the existing ${prefix}${clash} only in case — use that path` };
    }
    if (f.path.startsWith(prefix)) folder.set(f.path.slice(prefix.length), f.content);
    else root.set(f.path, f.content);
  }
  for (const p of (input.removeFiles ?? []) as string[]) {
    const reserved = reservedPath(p, prefix);
    if (reserved) return { error: reserved };
    if (!writeAllowed(spec.writes, slug, p)) return { error: `path not allowed for this step: ${p}` };
    const rel = p.startsWith(prefix) ? p.slice(prefix.length) : undefined;
    if (rel !== undefined && base.has(rel)) return { error: `${p} exists on the base; only a file this step created can be removed` };
    if (rel !== undefined) folder.delete(rel); else root.delete(p);
  }

  if (spec.completes) {
    const m = args.milestone ? map.milestones.find((x) => x.id === args.milestone && x.dropped !== true) : undefined;
    if (!m) return { error: `this step closes a milestone, and inputs.milestone ${args.milestone ?? '(none)'} isn't a live one in the map` };
    if (m.status !== 'done') {
      if (map === current) map = structuredClone(current);
      map.milestones.find((x) => x.id === m.id)!.status = 'done';
    }
  }

  // Keep the base's own bytes when the map didn't change, so a hand-formatted base isn't a diff.
  const rendered = renderMap(map);
  if (base.has('map.json') && rendered === renderMap(baseMap)) folder.set('map.json', base.get('map.json')!);
  else if (base.has('map.json') || ops.length || spec.completes || previous?.files.some((f) => f.path === `${prefix}map.json`)) folder.set('map.json', rendered);

  if (folder.has('tokens.json')) {
    try { folder.set(TOKENS_CSS, tokensCss(folder.get('tokens.json')!)); } catch (e) { return { error: (e as Error).message }; }
  }

  const files: DraftFile[] = [];
  const changed = (rel: string) => base.get(rel) !== folder.get(rel);
  // A draft that renders mockups carries the tokens they render with, changed or not.
  const drawsMockups = [...folder.keys()].some((rel) => rel.startsWith('mockups/') && rel.endsWith('.html') && changed(rel));
  for (const [rel, content] of [...folder].sort(([a], [b]) => a.localeCompare(b))) {
    // A gated step carries the map even unchanged: its Approve records the level it approved there.
    const carry = (rel === 'map.json' && spec.gate !== 'none') || (rel === TOKENS_CSS && drawsMockups);
    if (changed(rel) || carry) files.push({ path: prefix + rel, content });
  }
  for (const [path, content] of [...root].sort(([a], [b]) => a.localeCompare(b))) files.push({ path, content });

  // A delta resends the ops behind its map: refs, so the same upstream op arrives once per revision
  const upstream = [...(previous?.upstream ?? [])];
  const seen = new Set(upstream.map((u) => canonical(u.op)));
  for (const u of newUpstream) {
    const k = canonical(u.op);
    if (!seen.has(k)) { seen.add(k); upstream.push(u); }
  }

  const warnings = gateWarnings(spec.gate, map, args.milestone, folder, catalog);
  const output: ProjectOutput = {
    slug,
    files,
    summary: (input.summary as string | undefined) ?? previous?.summary ?? '',
    gate: spec.gate,
    ops: [...(previous?.ops ?? []), ...ops],
    upstream,
    warnings,
    changes: diffMaps(baseMap, map),
    checklist: checklistOf(map, catalog),
  };
  return { output, ids };
}

// Files the daemon writes itself, matched without case: on macOS `Map.json` is map.json.
function reservedPath(path: string, prefix: string): string | undefined {
  const p = path.toLowerCase();
  if (p === `${prefix}map.json`.toLowerCase()) return 'map.json is written by the daemon — change it with ops';
  if (p === (prefix + TOKENS_CSS).toLowerCase()) return `${TOKENS_CSS} is generated from tokens.json — change the tokens instead`;
  return undefined;
}

function isDraftFile(f: unknown): f is DraftFile {
  return !!f && typeof f === 'object' && typeof (f as DraftFile).path === 'string' && typeof (f as DraftFile).content === 'string';
}

function gateWarnings(gate: GateName, map: ProjectMap, milestone: string | undefined, folder: Folder, catalog: ConcernCatalog): string[] {
  if (gate === 'none') return [];
  let g: Gate;
  if (gate === 'L1' || gate === 'L2' || gate === 'plan' || gate === 'design') g = { level: gate };
  else if (!milestone) return [`this ${gate} step has no inputs.milestone to check`];
  else g = { level: gate, milestone };
  return checkGate(map, g, folderView(folder), catalog);
}

/**
 * The output an Approve resolves the step with: the draft, with the map recording what was approved.
 * Refuses while the gate has warnings, so an incomplete level can't be waved through.
 */
export function finalizeProjectOutput(output: ProjectOutput, milestone: string | undefined): { output: ProjectOutput } | { refusal: string } {
  if (output.warnings.length) {
    return { refusal: `the ${output.gate} gate isn't met: ${output.warnings.slice(0, 3).join('; ')}${output.warnings.length > 3 ? ` (+${output.warnings.length - 3} more)` : ''}` };
  }
  const path = `${folderPrefix(output.slug)}map.json`;
  const i = output.files.findIndex((f) => f.path === path);
  if (i < 0) return { output };
  const parsed = parseMap(output.files[i]!.content);
  if ('error' in parsed) return { refusal: `map.json: ${parsed.error}` };
  const map = parsed.map;
  if ((output.gate === 'L1' || output.gate === 'L2') && (map.approvedLevel === null || levelRank(map.approvedLevel) < levelRank(output.gate))) {
    map.approvedLevel = output.gate;
  }
  if (output.gate === 'plan' && (map.approvedLevel === null || levelRank(map.approvedLevel) < levelRank('L2'))) map.approvedLevel = 'L2';
  if (output.gate === 'L3' && milestone) {
    const m = map.milestones.find((x) => x.id === milestone);
    if (m && m.status !== 'done') m.status = 'specified';
  }
  const files = [...output.files];
  files[i] = { path, content: renderMap(map) };
  return { output: { ...output, files } };
}
