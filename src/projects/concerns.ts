import catalogJson from '../../config/project-concerns.json' with { type: 'json' };
import { LEVELS, PROFILES, type Level, type Profile } from './map-model.js';

// The checklist each planning level must settle (docs/design/project-planning.md D4). It's data so the
// daemon can refuse an Approve that skipped one; a checklist in skill prose gets skimmed.

export interface ConcernDef {
  id: string;
  title: string;
  level: Level;
  profiles: Array<Profile | '*'>;
  decides: string;
  // A concern only a particular kind of evidence may settle (look-direction: a spike the user judged).
  refPattern?: string;
  // A concern only a design step settles: it may do so without marking the op upstream.
  owner?: 'design';
}

export type ConcernCatalog = ReadonlyMap<string, ConcernDef>;

export function parseCatalog(raw: unknown): ConcernCatalog {
  const list = (raw as { concerns?: unknown })?.concerns;
  if (!Array.isArray(list)) throw new Error('project-concerns: concerns must be an array');
  const out = new Map<string, ConcernDef>();
  for (const c of list as ConcernDef[]) {
    if (!c || typeof c.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(c.id)) throw new Error(`project-concerns: bad id ${String(c?.id)}`);
    if (out.has(c.id)) throw new Error(`project-concerns: duplicate id ${c.id}`);
    if (typeof c.title !== 'string' || !c.title) throw new Error(`project-concerns: ${c.id} needs a title`);
    if (!LEVELS.includes(c.level)) throw new Error(`project-concerns: ${c.id} has bad level ${String(c.level)}`);
    if (!Array.isArray(c.profiles) || !c.profiles.length || !c.profiles.every((p) => p === '*' || PROFILES.includes(p))) {
      throw new Error(`project-concerns: ${c.id} has bad profiles`);
    }
    if (typeof c.decides !== 'string' || !c.decides) throw new Error(`project-concerns: ${c.id} needs decides`);
    if (c.owner !== undefined && c.owner !== 'design') throw new Error(`project-concerns: ${c.id} has bad owner ${String(c.owner)}`);
    if (c.refPattern !== undefined) new RegExp(c.refPattern);
    out.set(c.id, c);
  }
  return out;
}

export const CONCERNS: ConcernCatalog = parseCatalog(catalogJson);

export function appliesTo(def: ConcernDef, profiles: readonly Profile[]): boolean {
  return def.profiles.includes('*') || def.profiles.some((p) => p !== '*' && profiles.includes(p));
}

export function applicableConcerns(catalog: ConcernCatalog, profiles: readonly Profile[]): ConcernDef[] {
  return [...catalog.values()].filter((d) => appliesTo(d, profiles));
}
