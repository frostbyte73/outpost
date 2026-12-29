import { activeBackend } from '../state/workspace.js';

export function apiUrl(path, backend = activeBackend()) {
  return `${backend.origin}${path}`;
}

export function apiFetch(path, init, backend) {
  return fetch(apiUrl(path, backend), init);
}

const PROBE_TIMEOUT_MS = 8000;

// A CORS refusal and an unreachable host are the same TypeError to the page, so they share a kind.
// AbortController + setTimeout rather than AbortSignal.timeout, which needs Safari 16.
export async function probeBackend(origin) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await apiFetch('/api/info', { signal: ctrl.signal }, { origin });
    const info = res.ok ? await res.json().catch(() => null) : null;
    if (ctrl.signal.aborted) return { ok: false, kind: 'unreachable' };
    if (typeof info?.version === 'string') return { ok: true, info };
    return { ok: false, kind: 'not-outpost', status: res.status };
  } catch {
    return { ok: false, kind: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

export function wsUrl(path, backend = activeBackend()) {
  return `${backend.origin.replace(/^http/, 'ws')}${path}`;
}
