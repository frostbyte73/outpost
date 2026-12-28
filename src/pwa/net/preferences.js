// Thin fetch wrapper for the daemon-backed preferences blob (Spec A).

import { apiFetch } from './backend.js';
import { getBackend, servingId } from '../state/backends.js';

async function request(path, opts, backend) {
  const res = await apiFetch(path, opts, backend);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`preferences api ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

export function createPreferencesApi(backend) {
  return {
    get(init) { return request('/api/preferences', init, backend); },
    patch(patch, init) {
      return request('/api/preferences', {
        ...init,
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      }, backend);
    },
  };
}

// The shared keys left in settings.js sync with the daemon serving this PWA, not whichever is active.
export const preferencesApi = {
  get: () => createPreferencesApi(getBackend(servingId())).get(),
  patch: (patch) => createPreferencesApi(getBackend(servingId())).patch(patch),
};
