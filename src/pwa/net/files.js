// Reads a file a session touched, one window at a time, from GET /api/sessions/:id/file: `offset`/`length`,
// or `tail_lines`; `inline` asks for an HTML file with its relative assets inlined, and `fragments` lets its #links scroll the frame.
// A refusal carries the daemon's plain-text reason in `body`, shown to the user verbatim.

import { apiFetch } from './backend.js';

export const FIRST_WINDOW = 1024 * 1024;
export const MAX_WINDOW = 10 * 1024 * 1024;
export const TAIL_LINES = 2000;

export class FileApiError extends Error {
  constructor(status, body) {
    super(body || `file api ${status}`);
    this.name = 'FileApiError';
    this.status = status;
    this.body = body;
  }
}

export const filesApi = {
  async read(sessionId, path, { length = FIRST_WINDOW, offset = 0, tailLines = 0, inline = false, fragments = false } = {}) {
    const q = new URLSearchParams({ path });
    if (tailLines) q.set('tail_lines', String(tailLines));
    else {
      q.set('length', String(length));
      if (offset) q.set('offset', String(offset));
    }
    if (inline) q.set('inline', '1');
    if (inline && fragments) q.set('fragments', '1');
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/file?${q}`);
    if (!res.ok) throw new FileApiError(res.status, (await res.text().catch(() => '')).trim());
    const header = (k) => res.headers.get(`x-outpost-${k}`);
    const inlined = header('inlined');
    const blocked = parseBlocked(header('blocked'));
    return {
      bytes: await res.arrayBuffer(),
      size: Number(header('size')),
      offset: Number(header('offset')) || 0,
      length: Number(header('length')),
      more: header('more') === 'true',
      mediaType: header('media-type') ?? '',
      inlined: inlined === null ? null : inlined === 'true',
      inlineSkipped: header('inline-skipped'),
      blocked,
      blockedTotal: Number(header('blocked-total')) || blocked.length,
    };
  },
};

function parseBlocked(raw) {
  if (!raw) return [];
  try {
    const list = JSON.parse(decodeURIComponent(raw));
    return Array.isArray(list) && list.every((r) => typeof r === 'string') ? list : [];
  } catch {
    return [];
  }
}
