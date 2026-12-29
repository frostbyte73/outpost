import { activeBackend } from '../state/workspace.js';
import { backendReadOnly } from '../state/conn.js';

export function apiUrl(path, backend = activeBackend()) {
  return `${backend.origin}${path}`;
}

const SAFE_METHODS = new Set(['GET', 'HEAD']);

export function offlineMessage(backend) {
  return `${backend?.name ?? 'This backend'} is offline — read-only until it reconnects`;
}

// Refused here rather than left to fail, so a write to a sleeping daemon can't land half-applied on wake.
export function apiFetch(path, init, backend = activeBackend()) {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (!SAFE_METHODS.has(method) && backend?.id && backendReadOnly(backend.id)) {
    return Promise.resolve(new Response(JSON.stringify({ error: offlineMessage(backend) }), {
      status: 503, headers: { 'content-type': 'application/json' },
    }));
  }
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
