import { apiFetch } from './backend.js';

async function call(backend, method, path, body) {
  try {
    const init = body
      ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { method };
    const r = await apiFetch(path, init, backend);
    if (r.ok) return { ok: true };
    const j = await r.json().catch(() => null);
    return { ok: false, error: j?.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

export const registerPush = (backend, subscription) =>
  call(backend, 'POST', '/api/push/subscribe', { subscription, userAgent: navigator.userAgent });

export const unregisterPush = (backend, endpoint) => call(backend, 'DELETE', '/api/push/subscribe', { endpoint });

export const testPush = (backend) => call(backend, 'POST', '/api/push/test');
