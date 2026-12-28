import { apiFetch, apiUrl } from './backend.js';

const BASE = '/api/runs';

async function request(path, init = {}, backend) {
  const res = await apiFetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  }, backend);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`runs api ${res.status}: ${text.slice(0, 200)}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

// Mirrors src/routes/runs.ts's filtersFromQuery/paginationFromQuery: window is
// "24h"/"7d"/"90m"/a bare ms count/"all" (server-parsed), not a client-computed sinceMs.
function queryString(filters = {}) {
  const params = new URLSearchParams();
  if (filters.window) params.set('window', filters.window);
  if (filters.kind) params.set('kind', filters.kind);
  if (filters.repo) params.set('repo', filters.repo);
  if (filters.verdict) params.set('verdict', filters.verdict);
  if (filters.q) params.set('q', filters.q);
  if (filters.limit != null) params.set('limit', String(filters.limit));
  if (filters.offset != null) params.set('offset', String(filters.offset));
  const s = params.toString();
  return s ? `?${s}` : '';
}

// Without a backend, every call targets whichever backend is active when it's made.
export function createRunsApi(backend) {
  const req = (path, init) => request(path, init, backend);
  return {
    list(filters)          { return req(`${BASE}${queryString(filters)}`); },
    csvUrl(filters)         { return apiUrl(`${BASE}.csv${queryString(filters)}`, backend); },
    usageBreakdown(window)  { return req(`/api/usage/breakdown${window ? `?window=${encodeURIComponent(window)}` : ''}`); },
  };
}

export const runsApi = createRunsApi();
