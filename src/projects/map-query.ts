import { appliesTo, type ConcernCatalog } from './concerns.js';
import { sliceFeatures, touchedInterfaces, touchedScreens } from './map-check.js';
import {
  COLLECTIONS, KINDS, KIND_BY_KEY, findEntity, live, refTargets,
  type ConcernEntry, type Entity, type Kind, type ProjectMap,
} from './map-model.js';

// Read-only views of a project map (docs/design/project-planning.md D13), so a planning session asks
// for the slice it needs instead of loading map.json whole. Pure: the engine supplies the draft and base.

export type MapQuery =
  | { query: 'summary' }
  | { query: 'slice'; milestone: string }
  | { query: 'activity'; id: string }
  | { query: 'entity'; id: string }
  | { query: 'concerns'; state?: ConcernEntry['state'] | 'unsettled'; due?: string }
  | { query: 'changed' }
  | { query: 'map' }
  | { query: 'files' }
  | { query: 'file'; path: string };

// `folder` is the draft over the base, folder-relative, so prose files read as current as the map.
export interface QueryContext { map: ProjectMap; base: ProjectMap; folder: ReadonlyMap<string, string>; catalog: ConcernCatalog; warnings: string[] }

export function queryMap(q: MapQuery, ctx: QueryContext): unknown {
  const { map } = ctx;
  switch (q.query) {
    case 'summary': return summary(ctx);
    case 'slice': {
      const m = findEntity(map, 'milestone', q.milestone);
      if (!m) throw new Error(`no milestone ${q.milestone}`);
      return {
        milestone: m,
        features: sliceFeatures(map, q.milestone),
        screens: touchedScreens(map, q.milestone).map((id) => findEntity(map, 'screen', id)),
        interfaces: touchedInterfaces(map, q.milestone).map((id) => findEntity(map, 'interface', id)),
        concernsDue: map.concerns.filter((c) => c.state === 'deferred' && c.by === q.milestone),
        prerequisites: map.prerequisites.filter((x) => live(x) && x.neededBy === q.milestone),
      };
    }
    case 'activity': {
      const a = findEntity(map, 'activity', q.id);
      if (!a) throw new Error(`no activity ${q.id}`);
      return { activity: a, features: map.features.filter((f) => f.activity === q.id) };
    }
    case 'entity': {
      const hit = entityById(map, q.id);
      if (!hit) throw new Error(`no entity ${q.id}`);
      return { kind: hit.kind, entity: hit.entity, referencedBy: referencesTo(map, q.id) };
    }
    case 'concerns': return concerns(ctx, q.state, q.due);
    case 'changed': return diffMaps(ctx.base, map);
    case 'map': return map;
    case 'files': return [...ctx.folder.keys()].sort();
    case 'file': {
      const text = ctx.folder.get(q.path);
      if (text === undefined) throw new Error(`no file ${q.path}; query files lists them`);
      return text;
    }
    default: throw new Error(`unknown query ${String((q as { query?: unknown }).query)}; use summary, slice, activity, entity, concerns, changed, map, files or file`);
  }
}

function summary({ map, catalog, warnings }: QueryContext) {
  const counts: Record<string, { live: number; dropped: number }> = {};
  for (const key of COLLECTIONS) {
    counts[key] = { live: map[key].filter(live).length, dropped: map[key].filter((e) => !live(e)).length };
  }
  const applicable = [...catalog.values()].filter((d) => appliesTo(d, map.profiles));
  const states: Record<string, number> = { decided: 0, deferred: 0, 'n/a': 0, open: 0 };
  for (const d of applicable) states[map.concerns.find((c) => c.id === d.id)?.state ?? 'open']! += 1;
  return {
    slug: map.slug, profiles: map.profiles, appetite: map.appetite, approvedLevel: map.approvedLevel,
    counts, concerns: states,
    milestones: map.milestones.map((m) => ({ id: m.id, title: m.title, status: m.status ?? 'planned', dropped: !live(m) })),
    gateWarnings: warnings,
  };
}

function concerns({ map, catalog }: QueryContext, state: string | undefined, due: string | undefined) {
  return [...catalog.values()]
    .filter((d) => appliesTo(d, map.profiles))
    .map((d) => {
      const entry = map.concerns.find((c) => c.id === d.id) ?? { id: d.id, state: 'open' as const };
      return { ...entry, title: d.title, level: d.level, decides: d.decides, ...(d.refPattern ? { refPattern: d.refPattern } : {}) };
    })
    .filter((c) => !state || (state === 'unsettled' ? c.state === 'open' || c.state === 'deferred' : c.state === state))
    .filter((c) => !due || (c.state === 'deferred' && c.by === due));
}

export function entityById(map: ProjectMap, id: string): { kind: Kind; entity: Entity } | undefined {
  for (const key of COLLECTIONS) {
    const e = map[key].find((x) => x.id === id);
    if (e) return { kind: KIND_BY_KEY[key], entity: e };
  }
  return undefined;
}

function referencesTo(map: ProjectMap, id: string): Array<{ id: string; field: string }> {
  const out: Array<{ id: string; field: string }> = [];
  for (const key of COLLECTIONS) {
    const spec = KINDS[KIND_BY_KEY[key]];
    for (const e of map[key]) {
      for (const [field, f] of Object.entries(spec.fields)) {
        const t = e[field] === undefined ? undefined : refTargets(f, e[field]);
        if (t?.ids.includes(id)) out.push({ id: e.id, field });
      }
    }
  }
  return out;
}

export interface MapChange { kind: Kind | 'concern' | 'project'; id: string; change: 'added' | 'changed' | 'dropped' | 'restored'; fields?: string[] }

/** What a draft changed relative to its base, entity by entity — the changed-since-approved view. */
export function diffMaps(base: ProjectMap, next: ProjectMap): MapChange[] {
  const out: MapChange[] = [];
  const projectFields = (['profiles', 'appetite'] as const).filter((k) => JSON.stringify(base[k]) !== JSON.stringify(next[k]));
  if (projectFields.length) out.push({ kind: 'project', id: next.slug, change: 'changed', fields: [...projectFields] });
  for (const key of COLLECTIONS) {
    const kind = KIND_BY_KEY[key];
    for (const e of next[key]) {
      const was = base[key].find((x) => x.id === e.id);
      if (!was) { out.push({ kind, id: e.id, change: live(e) ? 'added' : 'dropped' }); continue; }
      if (live(was) && !live(e)) { out.push({ kind, id: e.id, change: 'dropped' }); continue; }
      if (!live(was) && live(e)) { out.push({ kind, id: e.id, change: 'restored' }); continue; }
      const fields = [...new Set([...Object.keys(was), ...Object.keys(e)])]
        .filter((f) => f !== 'id' && JSON.stringify(was[f]) !== JSON.stringify(e[f]));
      if (fields.length) out.push({ kind, id: e.id, change: 'changed', fields });
    }
  }
  for (const c of next.concerns) {
    const was = base.concerns.find((x) => x.id === c.id);
    if (!was) out.push({ kind: 'concern', id: c.id, change: 'added' });
    else if (JSON.stringify(was) !== JSON.stringify(c)) out.push({ kind: 'concern', id: c.id, change: 'changed', fields: ['state', 'ref', 'by', 'reason'].filter((k) => was[k as keyof ConcernEntry] !== c[k as keyof ConcernEntry]) });
  }
  return out;
}

export function parseMapQuery(raw: Record<string, unknown>): MapQuery {
  const str = (k: string) => {
    const v = raw[k];
    if (typeof v !== 'string' || !v) throw new Error(`query ${String(raw.query)} needs ${k}`);
    return v;
  };
  switch (raw.query) {
    case 'summary': case 'changed': case 'map': case 'files': return { query: raw.query };
    case 'file': return { query: 'file', path: str('path') };
    case 'slice': return { query: 'slice', milestone: str('milestone') };
    case 'activity': return { query: 'activity', id: str('id') };
    case 'entity': return { query: 'entity', id: str('id') };
    case 'concerns': {
      const state = raw.state as string | undefined;
      if (state !== undefined && !['decided', 'deferred', 'n/a', 'open', 'unsettled'].includes(state)) throw new Error('state must be decided, deferred, n/a, open or unsettled');
      if (raw.due !== undefined && typeof raw.due !== 'string') throw new Error('due must be a milestone id');
      return { query: 'concerns', ...(state ? { state: state as 'open' } : {}), ...(raw.due ? { due: raw.due as string } : {}) };
    }
    default: throw new Error('query must be one of summary, slice, activity, entity, concerns, changed, map, files, file');
  }
}
