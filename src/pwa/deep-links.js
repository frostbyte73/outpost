// Cold-start deep-link handling. A URL like `?session=abc&approval=xyz` opens
// the session and highlights the approval card once it hydrates. `?job=`
// `?schedule=` `?run=` `?skill=` route into the nav surfaces (D8) — mobile's
// tab bar reads the same nav store (P3), so these now apply on both layouts.
// The initial link is captured on module import BEFORE the URL is stripped,
// so navigation (reload / back / forward) doesn't re-fire the highlight.
// `?backend=` (a push's sending daemon) switches workspace before any of that.

import { sessions } from './state/sessions.js';
import { backends, getBackend, normalizeOrigin, servingId } from './state/backends.js';
import { workspace } from './state/workspace.js';
import { usage } from './state/usage.js';
import { leaveSession, openSession } from './app-bridge.js';

const PROJECTS_WAIT_MS = 5000;

const SURFACE_PARAMS = {
  job: 'tracked',
  schedule: 'schedules',
  run: 'runs',
  skill: 'skills',
  // `?settings=mcp` — the id is the section key, which is what settings reads its selection as.
  settings: 'settings',
};

export function readDeepLinkFromUrl() {
  const params = new URLSearchParams(location.search);
  const sessionId = params.get('session');
  const approvalId = params.get('approval');
  const backend = params.get('backend') || undefined;
  for (const [param, surface] of Object.entries(SURFACE_PARAMS)) {
    const id = params.get(param);
    if (id) return { surface, id, backend };
  }
  if (sessionId) return { sessionId, approvalId, backend };
  return backend ? { backend } : null;
}

// Registry id, then a backend added under another address; an unknown daemon opens the serving workspace.
export function resolveBackendId(raw) {
  if (!raw) return null;
  if (getBackend(raw)) return raw;
  const origin = normalizeOrigin(raw);
  if (!origin) return servingId();
  if (getBackend(origin)) return origin;
  const alias = backends.get().list.find((b) => normalizeOrigin(usage.forBackend(b.id)?.get().daemonInfo?.origin ?? '') === origin);
  return alias ? alias.id : servingId();
}

// Leaves the session first: nav and approvals rebind to the new backend before app.js's switch handler runs.
export function enterBackend(id) {
  if (!getBackend(id)) return Promise.resolve(false);
  if (id !== workspace.get().activeId) {
    if (sessions.get().currentSessionId) leaveSession();
    workspace.switchTo(id);
  }
  return projectsLoaded(id);
}

// Opening before the target's projects load loses cwd/title; bounded for offline backends, false if the user moves on.
function projectsLoaded(id) {
  const settled = () => {
    if (workspace.get().activeId !== id) return false;
    return sessions.get().projectsLoaded ? true : null;
  };
  const now = settled();
  if (now !== null) return Promise.resolve(now);
  return new Promise((resolve) => {
    const check = () => {
      const result = settled();
      if (result !== null) finish(result);
    };
    const finish = (result) => {
      clearTimeout(timer);
      unsubSessions();
      unsubWorkspace();
      resolve(result);
    };
    const timer = setTimeout(() => finish(workspace.get().activeId === id), PROJECTS_WAIT_MS);
    const unsubSessions = sessions.subscribe(check);
    const unsubWorkspace = workspace.subscribe(check);
  });
}

export function highlightApprovalCard(approvalId) {
  const el = document.querySelector(`.approval-card[data-approval-id="${CSS.escape(approvalId)}"]`);
  if (!el) return false;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('approval-card-highlight');
  setTimeout(() => el.classList.remove('approval-card-highlight'), 2000);
  return true;
}

async function applySurfaceDeepLink(target) {
  const { nav } = await import('./state/nav.js');
  nav.select(target.surface, target.id);
}

export async function applyDeepLink(target) {
  if (!target) return;
  const backendId = resolveBackendId(target.backend);
  if (backendId && !(await enterBackend(backendId))) return;
  if (target.surface) {
    applySurfaceDeepLink(target);
    return;
  }
  if (!target.sessionId) return;
  const go = () => {
    if (sessions.get().currentSessionId !== target.sessionId) {
      openSession({ id: target.sessionId });
    }
    if (!target.approvalId) return;
    // Approval card may not be in the DOM until openSession finishes hydrating.
    // Retry briefly before giving up.
    let tries = 0;
    const tick = () => {
      if (highlightApprovalCard(target.approvalId)) return;
      if (++tries > 30) return;
      setTimeout(tick, 100);
    };
    tick();
  };
  if (sessions.get().projects.length === 0) setTimeout(go, 0);
  else go();
}

// Capture at module-import time and strip the URL so a reload doesn't re-fire.
export const initialDeepLink = readDeepLinkFromUrl();
if (initialDeepLink) {
  history.replaceState(null, '', location.pathname + location.hash);
}
