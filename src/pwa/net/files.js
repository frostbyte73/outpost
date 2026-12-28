// Reads a file a session touched, one window at a time, from GET /api/sessions/:id/file.
// A refusal carries the daemon's plain-text reason in `body`, shown to the user verbatim.

import { apiFetch } from './backend.js';

export const FIRST_WINDOW = 1024 * 1024;
export const MAX_WINDOW = 10 * 1024 * 1024;

export class FileApiError extends Error {
  constructor(status, body) {
    super(body || `file api ${status}`);
    this.name = 'FileApiError';
    this.status = status;
    this.body = body;
  }
}

export const filesApi = {
  async read(sessionId, path, { length = FIRST_WINDOW } = {}) {
    const q = new URLSearchParams({ path, length: String(length) });
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/file?${q}`);
    if (!res.ok) throw new FileApiError(res.status, (await res.text().catch(() => '')).trim());
    const header = (k) => res.headers.get(`x-outpost-${k}`);
    return {
      bytes: await res.arrayBuffer(),
      size: Number(header('size')),
      length: Number(header('length')),
      more: header('more') === 'true',
      mediaType: header('media-type') ?? '',
    };
  },
};
