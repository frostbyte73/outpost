import { createStore } from './create-store.js';
import { workspace } from './workspace.js';
import { backends, servingId } from './backends.js';
import { daemonPrefs } from './daemon-prefs.js';
import { settings, syncThemeColorMeta, VALID_THEMES } from './settings.js';

// The last theme seen per peer, so a peer that hasn't loaded or is offline still shows its own colours.
const PEERS_KEY = 'outpost.theme.peers';

function loadPeers() {
  try {
    const raw = JSON.parse(localStorage.getItem(PEERS_KEY));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter(([, t]) => VALID_THEMES.includes(t)));
  } catch {
    return {};
  }
}

function savePeers(peers) {
  try {
    if (Object.keys(peers).length) localStorage.setItem(PEERS_KEY, JSON.stringify(peers));
    else localStorage.removeItem(PEERS_KEY);
  } catch {}
}

const mirror = createStore(loadPeers());

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === null || e.key === PEERS_KEY) mirror.set(loadPeers());
  });
}

const store = createStore(settings.get().theme);

const activeId = () => workspace.get().activeId;
const onServing = () => activeId() === servingId();
const remoteTheme = (id) => {
  const prefs = daemonPrefs.forBackend(id)?.get();
  return prefs?.loaded ? prefs.theme : undefined;
};

function writePeers(update) {
  const peers = update({ ...mirror.get(), ...loadPeers() });
  savePeers(peers);
  mirror.set(peers);
}

// Copied into the mirror only when a daemon's value changes here, so another window's write is never written back.
const seen = new Map();

function sync() {
  let theme = settings.get().theme;
  if (!onServing()) {
    const id = activeId();
    const remote = remoteTheme(id);
    if (remote && seen.get(id) !== remote) {
      seen.set(id, remote);
      if (mirror.get()[id] !== remote) writePeers((peers) => ({ ...peers, [id]: remote }));
    }
    theme = remote ?? mirror.get()[id] ?? theme;
  }
  store.set(theme);
  if (document.documentElement.getAttribute('data-theme') !== theme) {
    document.documentElement.setAttribute('data-theme', theme);
    syncThemeColorMeta();
  }
}

function set(theme) {
  if (!VALID_THEMES.includes(theme)) return;
  if (onServing()) {
    settings.setTheme(theme);
    return;
  }
  const id = activeId();
  const prefs = daemonPrefs.forBackend(id);
  if (prefs?.get().loaded) void prefs.set('theme', theme);
  writePeers((peers) => ({ ...peers, [id]: theme }));
}

function prune({ list }) {
  const ids = new Set(list.map((b) => b.id));
  for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
  const stale = Object.keys({ ...mirror.get(), ...loadPeers() }).filter((id) => !ids.has(id));
  if (stale.length) writePeers((peers) => Object.fromEntries(Object.entries(peers).filter(([id]) => ids.has(id))));
}

sync();
prune(backends.get());
backends.subscribe(prune);
for (const source of [workspace, daemonPrefs, settings, mirror]) source.subscribe(sync);

export const workspaceTheme = {
  get: store.get,
  subscribe: store.subscribe,
  set,
};
