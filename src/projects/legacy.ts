import { dependsOnCycle, emptyMap, renderMap, type Entity, type ProjectMap } from './map-model.js';

// A folder shaped before map.json existed (docs/design/project-planning.md D14): features.json and
// roadmap.md, no map. The first planning step that touches it starts from a map built from them, so
// the old folder needs no hand migration. Every feature lands outline-or-specified under one
// "unsorted" activity for project.frame and project.structure to sort with the user.

interface LegacyFeature { id?: unknown; category?: unknown; description?: unknown; steps?: unknown; passes?: unknown; dropped?: unknown }
interface LegacyMilestone { id: string; title: string; dependsOn: string[]; acceptance: string[]; dropped: boolean }

const FEATURE_ID = /^F-\d+$/;

function parseRoadmap(text: string): LegacyMilestone[] {
  const out: LegacyMilestone[] = [];
  const sections = text.split(/^##\s+/m).slice(1);
  for (const section of sections) {
    const heading = section.split('\n', 1)[0]!.trim();
    const m = heading.match(/^(M\d+)\b/);
    if (!m) continue;
    const ids = (label: RegExp) => {
      const line = section.split('\n').find((l) => label.test(l));
      return line ? [...line.matchAll(/\b([MF]-?\d+)\b/g)].map((x) => x[1]!) : [];
    };
    out.push({
      id: m[1]!,
      title: heading.replace(/\s*\((?:dropped|DROPPED)[^)]*\)\s*$/, ''),
      dependsOn: ids(/depends on/i).filter((x) => /^M\d+$/.test(x) && x !== m[1]),
      acceptance: ids(/acceptance/i).filter((x) => FEATURE_ID.test(x)),
      dropped: /dropped/i.test(heading),
    });
  }
  return out;
}

// A landing is a top-level entry naming the milestone first (`- <date> · M2 — … · landed …`); a
// mention in another entry's "next:" or notes isn't one, and nor is a correct-course entry
// (`- <date> · correct-course · …`).
function landed(progress: string | undefined, id: string): boolean {
  if (!progress) return false;
  const entry = new RegExp(`^- [^·\\n]*·\\s*${id}\\b`);
  return progress.split('\n').some((l) => entry.test(l));
}

/** The files a legacy folder starts the new model from: map.json, and acceptance/legacy.json for its passes. */
export function legacySeed(folder: ReadonlyMap<string, string>, slug: string): Map<string, string> {
  const seed = new Map<string, string>();
  if (folder.has('map.json') || !folder.has('features.json')) return seed;
  let features: LegacyFeature[];
  try {
    const raw = JSON.parse(folder.get('features.json')!) as unknown;
    features = (Array.isArray(raw) ? raw : (raw as { features?: unknown })?.features) as LegacyFeature[];
    if (!Array.isArray(features)) return seed;
  } catch {
    return seed;
  }

  const map: ProjectMap = emptyMap(slug);
  map.actors.push({ id: 'U1', name: 'User' });
  map.activities.push({ id: 'A1', actor: 'U1', name: 'Unsorted (from features.json)', order: 1 });

  // A hand-edited roadmap can repeat a heading; the first one wins, as a reader would take it.
  const milestones = (folder.has('roadmap.md') ? parseRoadmap(folder.get('roadmap.md')!) : [])
    .filter((m, i, all) => all.findIndex((x) => x.id === m.id) === i);
  const sliceOf = new Map<string, string>();
  for (const m of milestones) for (const f of m.acceptance) if (!sliceOf.has(f)) sliceOf.set(f, m.id);
  const known = new Set(milestones.map((m) => m.id));
  milestones.forEach((m, i) => {
    const entity: Entity = {
      id: m.id, title: m.title, kind: i === 0 ? 'vertical-slice' : 'increment',
      ...(m.dependsOn.filter((d) => known.has(d)).length ? { dependsOn: m.dependsOn.filter((d) => known.has(d)) } : {}),
      status: landed(folder.get('progress.md'), m.id) ? 'done' : 'planned',
    };
    if (m.dropped) Object.assign(entity, { dropped: true, dropReason: 'dropped in roadmap.md' });
    map.milestones.push(entity);
  });

  // A dependsOn cycle would make the whole map unparseable, and no step could ever repair it.
  if (dependsOnCycle(map.milestones)) for (const m of map.milestones) delete m.dependsOn;

  const passed: string[] = [];
  const seen = new Set<string>();
  for (const f of features) {
    if (typeof f?.id !== 'string' || !FEATURE_ID.test(f.id) || typeof f.description !== 'string' || !f.description) continue;
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    const steps = Array.isArray(f.steps) ? f.steps.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];
    const entity: Entity = {
      id: f.id, activity: 'A1', summary: f.description,
      ...(sliceOf.has(f.id) ? { slice: sliceOf.get(f.id) } : {}),
      ...(f.category === 'quality' ? { quality: true } : {}),
      ...(steps.length ? { steps } : {}),
    };
    if (f.dropped === true) Object.assign(entity, { dropped: true, dropReason: 'dropped in features.json' });
    map.features.push(entity);
    if (f.passes === true) passed.push(f.id);
  }

  seed.set('map.json', renderMap(map));
  if (passed.length) {
    seed.set('acceptance/legacy.json', JSON.stringify({
      milestone: 'legacy',
      note: 'Passes recorded in features.json before the project map existed.',
      results: passed.map((id) => ({ id, passes: true, evidence: [{ kind: 'recorded-run', ref: 'features.json history', observed: 'passes: true in features.json' }] })),
    }, null, 2) + '\n');
  }
  return seed;
}
