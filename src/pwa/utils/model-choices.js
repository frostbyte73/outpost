// The pickers' list until the daemon answers GET /api/runtimes/claude/models, and what stays
// if it can't. All aliases: the CLI resolves them to the current version at every spawn, so
// this list never goes stale.
export const BUILTIN_MODELS = [
  { value: 'fable', displayName: 'Fable' },
  { value: 'opus', displayName: 'Opus' },
  { value: 'sonnet', displayName: 'Sonnet' },
  { value: 'haiku', displayName: 'Haiku' },
];

// An alias tracks new versions; an exact id (`claude-opus-5-5`, every Mythos entry) stays pinned.
const isAlias = (m) => !m.resolvedModel || m.resolvedModel !== m.value;

// { latest, pinned } of { id, label }. 'default' is left out: the pickers' own Default entry
// (id null) sends no model at all. A saved choice the list lacks is kept under pinned so a
// picker can still show it — flagged unavailable only once the daemon's list has loaded, since
// before that the built-in aliases lack every exact id.
export function modelChoices(models, saved, { loaded = false } = {}) {
  const list = models.filter((m) => m.value !== 'default');
  const latest = list.filter(isAlias).map((m) => ({
    id: m.value,
    label: m.resolvedModel ? `${m.displayName} (latest)` : m.displayName,
  }));
  const pinned = list.filter((m) => !isAlias(m)).map((m) => ({ id: m.value, label: m.displayName }));
  if (saved && saved !== 'default' && !list.some((m) => m.value === saved)) {
    pinned.push(loaded ? { id: saved, label: `${saved} (unavailable)`, unavailable: true } : { id: saved, label: saved });
  }
  return { latest, pinned };
}
