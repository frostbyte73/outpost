// The palette prompt's autocomplete sources: which token the caret is in, the `/` command list,
// and the debounced `@` file search. No DOM; index.js owns the panel.
import { usage } from '../../state/usage.js';
import { actions } from '../../state/actions.js';
import { apiFetch } from '../../net/backend.js';

let fileFetchToken = 0;
let fileDebounceTimer = null;

// Drops a search still waiting out its debounce, so a closed palette gets no late callback.
export function cancelFileSearch() {
  fileFetchToken++;
  clearTimeout(fileDebounceTimer);
}

// `/` or `@` triggers autocomplete only when it's the first character of the
// token the caret is currently inside (i.e. right after whitespace/newline or
// at the very start of the text) — typing an email or a path with an `@`
// deeper in a word doesn't pop the panel.
export function computeAutocompleteToken(text, caret) {
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1])) start--;
  const token = text.slice(start, caret);
  if (token.startsWith('/')) return { kind: 'skill', start, query: token.slice(1) };
  if (token.startsWith('@')) return { kind: 'file', start, query: token.slice(1) };
  return null;
}

// Merges native slash commands (usage.slashCommands, already loaded at boot
// via /api/info) with the action catalog (state/actions.js — lazily loaded
// on step-2 entry) so `/` surfaces both Claude's built-in commands and every
// Outpost skill by name.
export function skillItems(query) {
  const q = query.toLowerCase();
  const seen = new Set();
  const out = [];
  for (const c of usage.get().slashCommands ?? []) {
    if (!c?.name) continue;
    const name = c.name.startsWith('/') ? c.name : `/${c.name}`;
    const bare = name.slice(1).toLowerCase();
    if (q && !bare.includes(q)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, description: c.description ?? '' });
  }
  for (const a of actions.get().catalog ?? []) {
    if (!a?.name) continue;
    const name = `/${a.name}`;
    if (seen.has(name)) continue;
    const bare = a.name.toLowerCase();
    if (q && !bare.includes(q)) continue;
    seen.add(name);
    out.push({ name, description: a.description ?? a.category ?? '' });
  }
  out.sort((x, y) => {
    const xs = x.name.slice(1).toLowerCase().startsWith(q) ? 0 : 1;
    const ys = y.name.slice(1).toLowerCase().startsWith(q) ? 0 : 1;
    return xs !== ys ? xs - ys : x.name.localeCompare(y.name);
  });
  return out.slice(0, 20);
}

export function debouncedFileSearch(cwd, q, cb) {
  const token = ++fileFetchToken;
  clearTimeout(fileDebounceTimer);
  fileDebounceTimer = setTimeout(async () => {
    try {
      const r = await apiFetch(`/api/files?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(q)}&limit=20`);
      if (token !== fileFetchToken) return;
      if (!r.ok) { cb([]); return; }
      const data = await r.json();
      cb(Array.isArray(data.files) ? data.files : []);
    } catch {
      if (token === fileFetchToken) cb([]);
    }
  }, 180);
}
