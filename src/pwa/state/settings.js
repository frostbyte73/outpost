import { createStore } from './create-store.js';
import { register, push } from './preferences.js';

export const VALID_THEMES = ['halcyon', 'almanac', 'terminal', 'nordic', 'ink', 'botanical', 'plasma', 'atlas', 'library'];
export const VALID_MODES = ['light', 'dark', 'system'];
// 'system' is stored as-is but never reaches <html data-mode>: CSS only knows
// light/dark, so it's resolved here and re-resolved when the OS flips.
const lightQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: light)') : null;
function resolveMode(mode) {
  if (mode !== 'system') return mode;
  return lightQuery?.matches ? 'light' : 'dark';
}

// Keep <meta name="theme-color"> in sync with the active theme's --bg so the iOS
// Safari address bar / PWA status bar tint matches when the user switches palette.
export function syncThemeColorMeta() {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && bg) meta.setAttribute('content', bg);
}
// 'default' defers to whatever the `claude` binary picks (the daemon passes no --model flag);
// anything else is an alias or exact id from the daemon's model list. Same shape check as the
// daemon's isModelId (src/runtime/claude/models.ts), which is what actually guards the spawn.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,99}$/;
export const isValidDefaultModel = (v) => typeof v === 'string' && MODEL_ID.test(v);
// The command the DAEMON runs to open a checkout — it's the host that has the files, so
// this is a binary on that machine, not a URL scheme this browser can handle. Kept in sync
// with DEFAULT_EDITOR_COMMAND in src/git/open-in-editor.ts (the daemon's own fallback,
// used until a value is saved).
export const DEFAULT_EDITOR_COMMAND = 'code';

function loadTheme() {
  const v = localStorage.getItem('cr:theme');
  return VALID_THEMES.includes(v) ? v : 'halcyon';
}
function loadMode() {
  const v = localStorage.getItem('cr:mode');
  return VALID_MODES.includes(v) ? v : 'dark';
}
function loadDefaultApprovalMode() {
  const v = localStorage.getItem('cr:defaultApprovalMode');
  if (v === 'ask' || v === 'accept-edits' || v === 'plan' || v === 'bypass') return v;
  if (localStorage.getItem('cr:acceptEdits') === 'true') {
    localStorage.removeItem('cr:acceptEdits');
    localStorage.setItem('cr:defaultApprovalMode', 'accept-edits');
    return 'accept-edits';
  }
  return 'ask';
}
function loadDefaultModel() {
  const v = localStorage.getItem('cr:defaultModel');
  return isValidDefaultModel(v) ? v : 'default';
}
const store = createStore({
  theme: loadTheme(),
  mode: loadMode(),
  defaultApprovalMode: loadDefaultApprovalMode(),
  defaultModel: loadDefaultModel(),
  acceptEdits: false,
  modePopoverOpen: false,
  pushPermission: typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  pushSubscribed: false,
  pushBusy: false,
  pushLastStatus: '',
});

// data-theme is workspace-theme.js's, since a peer workspace shows its own theme.
document.documentElement.setAttribute('data-mode', resolveMode(store.get().mode));
lightQuery?.addEventListener?.('change', () => {
  if (store.get().mode !== 'system') return;
  document.documentElement.setAttribute('data-mode', resolveMode('system'));
  syncThemeColorMeta();
});

function applyTheme(theme) {
  if (!VALID_THEMES.includes(theme)) return;
  try { localStorage.setItem('cr:theme', theme); } catch {}
  store.set((s) => (s.theme === theme ? s : { ...s, theme }));
}
function applyMode(mode) {
  if (!VALID_MODES.includes(mode)) return;
  document.documentElement.setAttribute('data-mode', resolveMode(mode));
  try { localStorage.setItem('cr:mode', mode); } catch {}
  store.set((s) => (s.mode === mode ? s : { ...s, mode }));
}
function applyDefaultApprovalMode(mode) {
  if (mode !== 'ask' && mode !== 'accept-edits' && mode !== 'plan' && mode !== 'bypass') return;
  try { localStorage.setItem('cr:defaultApprovalMode', mode); } catch {}
  store.set((s) => (s.defaultApprovalMode === mode ? s : { ...s, defaultApprovalMode: mode }));
}
function applyDefaultModel(model) {
  if (!isValidDefaultModel(model)) return;
  try { localStorage.setItem('cr:defaultModel', model); } catch {}
  store.set((s) => (s.defaultModel === model ? s : { ...s, defaultModel: model }));
}
register({ key: 'theme', apply: applyTheme, current: () => store.get().theme });
register({ key: 'mode', apply: applyMode, current: () => store.get().mode });
register({ key: 'defaultApprovalMode', apply: applyDefaultApprovalMode, current: () => store.get().defaultApprovalMode });
register({ key: 'defaultModel', apply: applyDefaultModel, current: () => store.get().defaultModel });

export const settings = {
  get: store.get,
  set: store.set,
  subscribe: store.subscribe,

  setTheme(theme) {
    applyTheme(theme);
    push('theme', store.get().theme);
  },
  setMode(mode) {
    applyMode(mode);
    push('mode', store.get().mode);
  },
  setDefaultApprovalMode(mode) {
    applyDefaultApprovalMode(mode);
    push('defaultApprovalMode', store.get().defaultApprovalMode);
  },
  setDefaultModel(model) {
    applyDefaultModel(model);
    push('defaultModel', store.get().defaultModel);
  },
  setAcceptEdits(v) {
    store.set((s) => ({ ...s, acceptEdits: !!v }));
  },
  setModePopoverOpen(v) {
    store.set((s) => ({ ...s, modePopoverOpen: !!v }));
  },
  setPushState(patch) {
    store.set((s) => ({ ...s, ...patch }));
  },
};
