// All aliases, so this fallback never goes stale
export const BUILTIN_MODELS = [
  { value: 'fable', displayName: 'Fable' },
  { value: 'opus', displayName: 'Opus' },
  { value: 'sonnet', displayName: 'Sonnet' },
  { value: 'haiku', displayName: 'Haiku' },
];

// An alias tracks new versions; an exact id (`claude-opus-5-5`, every Mythos entry) stays pinned.
const isAlias = (m) => !m.resolvedModel || m.resolvedModel !== m.value;

// A saved choice the list lacks stays visible, flagged unavailable only once the real list has loaded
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
