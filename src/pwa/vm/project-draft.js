// View-model for a project-planning draft (docs/design/project-planning.md D10): the story map, what
// the draft changed, and the checklist that gates Approve. Pure: callers pass the parsed draft output.

export function isProjectDraft(o) {
  return !!o && typeof o.gate === 'string' && Array.isArray(o.warnings);
}

const live = (e) => e && e.dropped !== true;
const num = (id) => Number(String(id).replace(/\D/g, '')) || 0;

export function mapFromDraft(o) {
  const f = (o.files ?? []).find((x) => x.path === `docs/projects/${o.slug}/map.json`);
  if (!f) return null;
  try { return JSON.parse(f.content); } catch { return null; }
}

// Activities across, milestones down, features in the cells — Patton's story map. Dropped features
// stay visible, struck through, so a cut is something the user sees rather than something missing.
export function storyMapView(map) {
  if (!map || !Array.isArray(map.activities)) return null;
  const goals = new Map((map.goals ?? []).map((g) => [g.id, g.outcome]));
  const columns = map.activities.filter(live)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || num(a.id) - num(b.id))
    .map((a) => ({ id: a.id, name: a.name, goals: (a.goals ?? []).map((g) => goals.get(g) ?? g) }));
  const liveMilestones = (map.milestones ?? []).filter(live).sort((a, b) => num(a.id) - num(b.id));
  const sliced = new Set(liveMilestones.map((m) => m.id));
  const card = (f) => ({
    id: f.id, summary: f.summary, quality: f.quality === true, dropped: !live(f),
    specified: Array.isArray(f.steps) && f.steps.length > 0,
  });
  const features = map.features ?? [];
  const rows = liveMilestones.map((m) => ({
    id: m.id, title: m.title, kind: m.kind, status: m.status ?? 'planned', sizeWeeks: m.sizeWeeks,
    cells: columns.map((c) => features.filter((f) => f.slice === m.id && f.activity === c.id).map(card)),
  }));
  const loose = features.filter((f) => live(f) && !sliced.has(f.slice));
  if (loose.length) {
    rows.push({ id: '', title: 'No slice yet', kind: '', status: '', cells: columns.map((c) => loose.filter((f) => f.activity === c.id).map(card)) });
  }
  const totalWeeks = liveMilestones.reduce((n, m) => n + (typeof m.sizeWeeks === 'number' ? m.sizeWeeks : 0), 0);
  return {
    columns, rows,
    appetite: map.appetite?.weeks ?? null, totalWeeks,
    counts: { features: features.filter(live).length, dropped: features.filter((f) => !live(f)).length },
  };
}

const CHANGE_WORD = { added: 'Added', changed: 'Changed', dropped: 'Dropped', restored: 'Restored' };

export function changesView(o) {
  const upstream = (o.upstream ?? []).map((u) => ({ reason: String(u.reason ?? ''), label: opLabel(u.op) }));
  const changes = (o.changes ?? []).map((c) => ({
    word: CHANGE_WORD[c.change] ?? c.change, kind: c.kind, id: c.id,
    fields: Array.isArray(c.fields) ? c.fields : [], change: c.change,
  }));
  return { upstream, changes, empty: !upstream.length && !changes.length };
}

function opLabel(op) {
  if (!op || typeof op !== 'object') return '';
  if (op.op === 'concern') return `concern ${op.id} → ${op.state}`;
  const target = op.id ?? op.tempId ?? '';
  return `${op.op} ${op.kind}${target ? ` ${target}` : ''}`;
}

const LEVEL_NAME = { L0: 'Intent', L1: 'Shape', L2: 'Structure', L3: 'Spec' };

export function checklistView(o) {
  const items = Array.isArray(o.checklist) ? o.checklist : [];
  const groups = ['L0', 'L1', 'L2', 'L3'].map((level) => ({
    level, name: LEVEL_NAME[level],
    items: items.filter((c) => c.level === level).map((c) => ({
      id: c.id, title: c.title, decides: c.decides, state: c.state,
      detail: c.state === 'decided' ? c.ref : c.state === 'deferred' ? `by ${c.by}` : c.state === 'n/a' ? c.reason : '',
    })),
  })).filter((g) => g.items.length);
  const open = items.filter((c) => c.state === 'open').length;
  return { blocking: o.warnings ?? [], groups, open, gate: o.gate };
}

// Every mockup this draft drew, with the states it has — the matrix rows and columns. The kit
// comes first and has no states: it is one page of components.
export function mockupsView(o) {
  const prefix = `docs/projects/${o.slug}/mockups/`;
  const screens = (o.files ?? [])
    .filter((f) => f.path.startsWith(prefix) && f.path.endsWith('.html') && !f.path.slice(prefix.length).includes('/'))
    .map((f) => {
      const id = f.path.slice(prefix.length, -'.html'.length);
      const states = [];
      for (const m of f.content.matchAll(/<section\b[^>]*\bdata-state=["']([^"']+)["']/gi)) if (!states.includes(m[1])) states.push(m[1]);
      return { id, kit: id === '_kit', states };
    })
    .sort((a, b) => (a.kit === b.kit ? a.id.localeCompare(b.id) : a.kit ? -1 : 1));
  // An explore spike's playable or clickable prototypes: clicked through, never rendered as cells.
  const protoPrefix = `docs/projects/${o.slug}/spikes/`;
  const prototypes = (o.files ?? [])
    .filter((f) => f.path.startsWith(protoPrefix) && f.path.endsWith('.html') && !f.path.slice(protoPrefix.length).includes('/'))
    .map((f) => f.path.slice(protoPrefix.length, -'.html'.length)).sort();
  return screens.length || prototypes.length ? { screens, prototypes } : null;
}

// What pulled the user into a spec step that would otherwise have approved itself.
export function triggersView(triggers) {
  return (Array.isArray(triggers) ? triggers : []).map((t) => String(t?.detail ?? '')).filter(Boolean);
}
