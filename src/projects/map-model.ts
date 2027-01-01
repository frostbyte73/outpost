// The project map (docs/design/project-planning.md D2a): the tree every planning level writes into.
// The field specs here are the single source of what a map may hold; ops, parsing and the gates all read them.

export const SCHEMA_VERSION = 1;

export type Level = 'L0' | 'L1' | 'L2' | 'L3';
export const LEVELS: readonly Level[] = ['L0', 'L1', 'L2', 'L3'];
export const levelRank = (l: Level): number => LEVELS.indexOf(l);

export const PROFILES = ['ui', 'game', 'service'] as const;
export type Profile = (typeof PROFILES)[number];

export type Kind =
  | 'goal' | 'actor' | 'activity' | 'screen' | 'component' | 'container'
  | 'interface' | 'feature' | 'risk' | 'milestone' | 'prerequisite';

export type FieldType =
  | { t: 'string' }
  | { t: 'strings' }
  | { t: 'number' }
  | { t: 'boolean' }
  | { t: 'enum'; values: readonly string[]; writable?: readonly string[] }
  | { t: 'ref'; kind: Kind }
  | { t: 'refs'; kind: Kind }
  | { t: 'resolution' };

// level null: any planning step may write it (a spike resolving its risk, a prerequisite ticked off).
export interface FieldSpec { type: FieldType; level: Level | null; required?: boolean }

export interface KindSpec {
  key: CollectionKey;
  level: Level;
  // Numeric ids are allocated by the daemon; slug ids name a file (screens/<id>.md), so the author picks them.
  id: { prefix: string; numeric: true; pad: number } | { prefix: string; numeric: false };
  fields: Record<string, FieldSpec>;
}

const s = (level: Level | null, required = false): FieldSpec => ({ type: { t: 'string' }, level, required });
const ss = (level: Level | null): FieldSpec => ({ type: { t: 'strings' }, level });
const ref = (kind: Kind, level: Level | null, required = false): FieldSpec => ({ type: { t: 'ref', kind }, level, required });
const refs = (kind: Kind, level: Level | null): FieldSpec => ({ type: { t: 'refs', kind }, level });

export const MILESTONE_STATUSES = ['planned', 'specified', 'building', 'done'] as const;
export const RESOLUTION_KINDS = ['spike', 'explore', 'adr', 'accepted'] as const;

export const KINDS: Record<Kind, KindSpec> = {
  goal: {
    key: 'goals', level: 'L0', id: { prefix: 'G', numeric: true, pad: 0 },
    fields: { outcome: s('L0', true), measure: s('L0') },
  },
  actor: {
    key: 'actors', level: 'L1', id: { prefix: 'U', numeric: true, pad: 0 },
    fields: { name: s('L1', true), has: s('L1') },
  },
  activity: {
    key: 'activities', level: 'L1', id: { prefix: 'A', numeric: true, pad: 0 },
    fields: { actor: ref('actor', 'L1', true), name: s('L1', true), goals: refs('goal', 'L1'), order: { type: { t: 'number' }, level: 'L1' } },
  },
  screen: {
    key: 'screens', level: 'L1', id: { prefix: 'S-', numeric: false },
    fields: {
      name: s('L1', true), purpose: s('L1'),
      entry: { type: { t: 'boolean' }, level: 'L2' },
      important: { type: { t: 'boolean' }, level: 'L2' },
      reachedFrom: refs('screen', 'L2'), components: refs('component', 'L2'),
      states: ss('L2'),
    },
  },
  component: {
    key: 'components', level: 'L2', id: { prefix: 'K-', numeric: false },
    fields: { name: s('L2', true), purpose: s('L2') },
  },
  container: {
    key: 'containers', level: 'L1', id: { prefix: 'C-', numeric: false },
    fields: { name: s('L1', true), tech: s('L1'), repo: s('L1'), owns: ss('L1') },
  },
  interface: {
    key: 'interfaces', level: 'L2', id: { prefix: 'I-', numeric: false },
    fields: {
      from: ref('container', 'L2', true), to: ref('container', 'L2', true), style: s('L2'),
      ops: ss('L2'), owner: ref('container', 'L2'), onFailure: s('L2'),
    },
  },
  feature: {
    key: 'features', level: 'L2', id: { prefix: 'F-', numeric: true, pad: 3 },
    fields: {
      activity: ref('activity', 'L2', true), slice: ref('milestone', 'L2'), summary: s('L2', true),
      screens: refs('screen', 'L2'), interfaces: refs('interface', 'L2'),
      quality: { type: { t: 'boolean' }, level: 'L2' },
      steps: ss('L3'), screenStates: ss('L3'),
    },
  },
  risk: {
    key: 'risks', level: 'L1', id: { prefix: 'R', numeric: true, pad: 0 },
    fields: {
      question: s('L1', true),
      severity: { type: { t: 'enum', values: ['high', 'medium', 'low'] }, level: 'L1', required: true },
      resolvedBy: { type: { t: 'resolution' }, level: null },
    },
  },
  milestone: {
    key: 'milestones', level: 'L1', id: { prefix: 'M', numeric: true, pad: 0 },
    fields: {
      title: s('L1', true),
      kind: { type: { t: 'enum', values: ['vertical-slice', 'risk', 'increment'] }, level: 'L1', required: true },
      intent: s('L1'), dependsOn: refs('milestone', 'L1'),
      sizeWeeks: { type: { t: 'number' }, level: 'L2' },
      // building and done belong to the engine: a landed milestone is frozen, so no op may claim it.
      status: { type: { t: 'enum', values: MILESTONE_STATUSES, writable: ['planned', 'specified'] }, level: 'L3' },
    },
  },
  prerequisite: {
    key: 'prerequisites', level: 'L1', id: { prefix: 'X', numeric: true, pad: 0 },
    fields: {
      what: s('L1', true), neededBy: ref('milestone', 'L1'),
      state: { type: { t: 'enum', values: ['todo', 'done'] }, level: null },
    },
  },
};

export type CollectionKey =
  | 'goals' | 'actors' | 'activities' | 'screens' | 'components' | 'containers'
  | 'interfaces' | 'features' | 'risks' | 'milestones' | 'prerequisites';

export const COLLECTIONS: readonly CollectionKey[] = [
  'goals', 'actors', 'activities', 'screens', 'components', 'containers',
  'interfaces', 'features', 'risks', 'milestones', 'prerequisites',
];

export const KIND_BY_KEY = Object.fromEntries(
  (Object.keys(KINDS) as Kind[]).map((k) => [KINDS[k].key, k]),
) as Record<CollectionKey, Kind>;

export interface Entity { id: string; dropped?: boolean; dropReason?: string; [field: string]: unknown }

export const CONCERN_STATES = ['decided', 'deferred', 'n/a', 'open'] as const;
export type ConcernState = (typeof CONCERN_STATES)[number];
export interface ConcernEntry { id: string; state: ConcernState; ref?: string; by?: string; reason?: string }

export interface Appetite { weeks: number; start?: string }

export type ProjectMap = {
  schemaVersion: number;
  slug: string;
  profiles: Profile[];
  approvedLevel: Level | null;
  appetite: Appetite | null;
  concerns: ConcernEntry[];
} & Record<CollectionKey, Entity[]>;

export function emptyMap(slug: string): ProjectMap {
  const map = { schemaVersion: SCHEMA_VERSION, slug, profiles: [], approvedLevel: null, appetite: null, concerns: [] } as unknown as ProjectMap;
  for (const key of COLLECTIONS) map[key] = [];
  return map;
}

export function idPattern(kind: Kind): RegExp {
  const { id } = KINDS[kind];
  return id.numeric ? new RegExp(`^${id.prefix}\\d+$`) : new RegExp(`^${id.prefix}[a-z0-9]+(?:-[a-z0-9]+)*$`);
}

export function findEntity(map: ProjectMap, kind: Kind, id: string): Entity | undefined {
  return map[KINDS[kind].key].find((e) => e.id === id);
}

export const live = (e: Entity): boolean => e.dropped !== true;

/** Checks one value against its field type, ignoring whether a ref resolves. */
export function fieldTypeError(field: string, spec: FieldSpec, value: unknown): string | undefined {
  const t = spec.type;
  const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
  switch (t.t) {
    case 'string': case 'ref': return isStr(value) ? undefined : `${field} must be a non-empty string`;
    case 'strings': case 'refs':
      return Array.isArray(value) && value.every(isStr) ? undefined : `${field} must be an array of non-empty strings`;
    case 'number': return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? undefined : `${field} must be a number ≥ 0`;
    case 'boolean': return typeof value === 'boolean' ? undefined : `${field} must be true or false`;
    case 'enum': return typeof value === 'string' && t.values.includes(value) ? undefined : `${field} must be one of ${t.values.join(', ')}`;
    case 'resolution': {
      const r = value as { kind?: unknown; ref?: unknown } | null;
      if (!r || typeof r !== 'object' || Array.isArray(r)) return `${field} must be {kind, ref}`;
      if (!RESOLUTION_KINDS.includes(r.kind as (typeof RESOLUTION_KINDS)[number])) return `${field}.kind must be one of ${RESOLUTION_KINDS.join(', ')}`;
      if (!isStr(r.ref)) return `${field}.ref must be a non-empty string`;
      const extra = Object.keys(r).filter((k) => k !== 'kind' && k !== 'ref');
      return extra.length ? `${field} has unknown keys: ${extra.join(', ')}` : undefined;
    }
  }
}

/** Every id a field value points at, for ref checks. */
export function refTargets(spec: FieldSpec, value: unknown): { kind: Kind; ids: string[] } | undefined {
  if (spec.type.t === 'ref') return { kind: spec.type.kind, ids: [value as string] };
  if (spec.type.t === 'refs') return { kind: spec.type.kind, ids: value as string[] };
  return undefined;
}

export function dependsOnCycle(milestones: Entity[]): string | undefined {
  const deps = new Map(milestones.map((m) => [m.id, (m.dependsOn as string[] | undefined) ?? []]));
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, path: string[]): string | undefined => {
    if (state.get(id) === 'done') return undefined;
    if (state.get(id) === 'visiting') return [...path.slice(path.indexOf(id)), id].join(' → ');
    state.set(id, 'visiting');
    for (const d of deps.get(id) ?? []) {
      const cycle = visit(d, [...path, id]);
      if (cycle) return cycle;
    }
    state.set(id, 'done');
    return undefined;
  };
  for (const id of deps.keys()) {
    const cycle = visit(id, []);
    if (cycle) return cycle;
  }
  return undefined;
}

// Migrations from schemaVersion n to n+1. Empty while only version 1 exists.
const MIGRATIONS: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {};

/** Parses and fully validates a map.json read from a checkout or a stored draft. */
export function parseMap(text: string): { map: ProjectMap } | { error: string } {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { return { error: `map.json is not JSON: ${(e as Error).message}` }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'map.json must be an object' };
  let obj = raw as Record<string, unknown>;
  let version = obj.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return { error: 'map.json needs an integer schemaVersion' };
  if (version > SCHEMA_VERSION) return { error: `map.json schemaVersion ${version} is newer than this daemon's ${SCHEMA_VERSION}` };
  while (version < SCHEMA_VERSION) {
    const step = MIGRATIONS[version];
    if (!step) return { error: `no migration from schemaVersion ${version}` };
    obj = step(obj);
    version += 1;
  }
  const error = validateMap(obj);
  return error ? { error } : { map: obj as unknown as ProjectMap };
}

function validateMap(obj: Record<string, unknown>): string | undefined {
  const known = new Set(['schemaVersion', 'slug', 'profiles', 'approvedLevel', 'appetite', 'concerns', ...COLLECTIONS]);
  const unknown = Object.keys(obj).filter((k) => !known.has(k));
  if (unknown.length) return `unknown top-level keys: ${unknown.join(', ')}`;
  if (typeof obj.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(obj.slug)) return 'slug must be kebab-case';
  if (!Array.isArray(obj.profiles) || !obj.profiles.every((p) => PROFILES.includes(p as Profile))) return `profiles must be a subset of ${PROFILES.join(', ')}`;
  if (obj.approvedLevel !== null && !LEVELS.includes(obj.approvedLevel as Level)) return 'approvedLevel must be null or L0-L3';
  const appetiteError = obj.appetite === null ? undefined : appetiteTypeError(obj.appetite);
  if (appetiteError) return appetiteError;
  for (const key of COLLECTIONS) {
    if (!Array.isArray(obj[key])) return `${key} must be an array`;
  }
  const map = obj as unknown as ProjectMap;
  for (const key of COLLECTIONS) {
    const kind = KIND_BY_KEY[key];
    const spec = KINDS[kind];
    const seen = new Set<string>();
    for (const e of map[key]) {
      if (!e || typeof e !== 'object' || typeof e.id !== 'string') return `${key}: every entry needs an id`;
      if (!idPattern(kind).test(e.id)) return `${key}: ${e.id} is not a valid ${kind} id`;
      if (seen.has(e.id)) return `${key}: duplicate id ${e.id}`;
      seen.add(e.id);
      for (const [field, value] of Object.entries(e)) {
        if (field === 'id') continue;
        if (field === 'dropped') { if (typeof value !== 'boolean') return `${e.id}.dropped must be a boolean`; continue; }
        if (field === 'dropReason') { if (typeof value !== 'string') return `${e.id}.dropReason must be a string`; continue; }
        const f = spec.fields[field];
        if (!f) return `${e.id}: unknown field ${field}`;
        const err = fieldTypeError(field, f, value);
        if (err) return `${e.id}: ${err}`;
      }
      for (const [field, f] of Object.entries(spec.fields)) {
        if (f.required && e[field] === undefined) return `${e.id}: ${field} is required`;
      }
    }
  }
  for (const key of COLLECTIONS) {
    const spec = KINDS[KIND_BY_KEY[key]];
    for (const e of map[key]) {
      for (const [field, f] of Object.entries(spec.fields)) {
        if (e[field] === undefined) continue;
        const targets = refTargets(f, e[field]);
        if (!targets) continue;
        for (const id of targets.ids) {
          if (!findEntity(map, targets.kind, id)) return `${e.id}.${field}: ${id} doesn't exist`;
        }
      }
    }
  }
  const cycle = dependsOnCycle(map.milestones);
  if (cycle) return `milestone dependsOn cycle: ${cycle}`;
  if (!Array.isArray(map.concerns)) return 'concerns must be an array';
  const seenConcerns = new Set<string>();
  for (const c of map.concerns) {
    const err = concernEntryError(c);
    if (err) return err;
    if (seenConcerns.has(c.id)) return `duplicate concern ${c.id}`;
    seenConcerns.add(c.id);
    if (c.by && !findEntity(map, 'milestone', c.by)) return `concern ${c.id}: milestone ${c.by} doesn't exist`;
  }
  return undefined;
}

export function appetiteTypeError(value: unknown): string | undefined {
  const a = value as Partial<Appetite> | null;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return 'appetite must be {weeks, start?}';
  if (typeof a.weeks !== 'number' || !(a.weeks > 0)) return 'appetite.weeks must be a number > 0';
  if (a.start !== undefined && (typeof a.start !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.start))) return 'appetite.start must be YYYY-MM-DD';
  const extra = Object.keys(a).filter((k) => k !== 'weeks' && k !== 'start');
  return extra.length ? `appetite has unknown keys: ${extra.join(', ')}` : undefined;
}

export function concernEntryError(c: unknown): string | undefined {
  const e = c as Partial<ConcernEntry> | null;
  if (!e || typeof e !== 'object' || typeof e.id !== 'string') return 'every concern needs an id';
  if (!CONCERN_STATES.includes(e.state as ConcernState)) return `concern ${e.id}: state must be one of ${CONCERN_STATES.join(', ')}`;
  const extra = Object.keys(e).filter((k) => !['id', 'state', 'ref', 'by', 'reason'].includes(k));
  if (extra.length) return `concern ${e.id}: unknown keys ${extra.join(', ')}`;
  const nonEmpty = (v: unknown) => typeof v === 'string' && v.length > 0;
  if (e.state === 'decided' && !nonEmpty(e.ref)) return `concern ${e.id}: decided needs a ref saying where`;
  if (e.state === 'deferred' && !nonEmpty(e.by)) return `concern ${e.id}: deferred needs by: <milestone>`;
  if (e.state === 'n/a' && !nonEmpty(e.reason)) return `concern ${e.id}: n/a needs a reason`;
  return undefined;
}

/** map.json as written to disk: two-space JSON, every entity's keys in spec order, so a diff shows only real changes. */
export function renderMap(map: ProjectMap): string {
  const ordered: Record<string, unknown> = {
    schemaVersion: map.schemaVersion, slug: map.slug, profiles: map.profiles,
    approvedLevel: map.approvedLevel, appetite: map.appetite,
  };
  for (const key of COLLECTIONS) {
    const spec = KINDS[KIND_BY_KEY[key]];
    ordered[key] = map[key].map((e) => {
      const out: Record<string, unknown> = { id: e.id };
      for (const field of Object.keys(spec.fields)) if (e[field] !== undefined) out[field] = e[field];
      if (e.dropped) { out.dropped = true; if (e.dropReason) out.dropReason = e.dropReason; }
      return out;
    });
  }
  ordered.concerns = map.concerns.map((c) => {
    const out: Record<string, unknown> = { id: c.id, state: c.state };
    for (const k of ['ref', 'by', 'reason'] as const) if (c[k] !== undefined) out[k] = c[k];
    return out;
  });
  return JSON.stringify(ordered, null, 2) + '\n';
}
