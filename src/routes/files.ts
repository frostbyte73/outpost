import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from '../server.js';
import { MAX_CALL, MAX_TAIL, readSessionFile, type FileRead, type ReadWindow } from '../files/read.js';
import { FileError, sessionRoots, type RootsDeps } from '../files/roots.js';

const ID = /^\/api\/sessions\/([\w-]+)\/file$/;
const UINT = /^\d+$/;
const META_HEADERS = ['x-outpost-realpath', 'x-outpost-size', 'x-outpost-offset', 'x-outpost-length', 'x-outpost-more', 'x-outpost-media-type'];

export function registerFileRoutes(server: Server, deps: RootsDeps): void {
  server.route('GET', '/api/sessions/:id/file', (req, res) => serveSessionFile(deps, req, res));
}

async function serveSessionFile(deps: RootsDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '', 'http://internal');
  const id = url.pathname.match(ID)?.[1];
  if (!id) return send(res, 404, 'not found');
  const path = url.searchParams.get('path');
  if (!path) return send(res, 400, 'path is required');
  const window = parseWindow(url.searchParams);
  if (typeof window === 'string') return send(res, 400, window);
  const roots = sessionRoots(deps, id);
  if (!roots) return send(res, 404, 'Session not found');
  let file: FileRead;
  try {
    file = await readSessionFile(roots, path, window);
  } catch (e) {
    if (e instanceof FileError) return send(res, e.status, e.message);
    throw e;
  }
  res.statusCode = 200;
  res.setHeader('content-type', file.mediaType.startsWith('text/') ? `${file.mediaType}; charset=utf-8` : file.mediaType);
  res.setHeader('x-outpost-realpath', encodeURIComponent(file.realpath));
  res.setHeader('x-outpost-size', String(file.size));
  res.setHeader('x-outpost-offset', String(file.offset));
  res.setHeader('x-outpost-length', String(file.length));
  res.setHeader('x-outpost-more', String(file.more));
  res.setHeader('x-outpost-media-type', file.mediaType);
  res.setHeader('access-control-expose-headers', META_HEADERS.join(', '));
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cache-control', 'no-store');
  // The daemon's own origin serves these bytes, so an HTML file opened by URL must not run scripts with the PWA's credentials
  res.setHeader('content-security-policy', "sandbox; default-src 'none'");
  res.end(file.bytes);
}

function parseWindow(q: URLSearchParams): ReadWindow | string {
  const num = (k: string) => q.get(k) ?? '0';
  const [offset, length, tail] = [num('offset'), num('length'), num('tail_lines')];
  if (!UINT.test(offset) || !UINT.test(length)) return 'offset and length must be non-negative integers';
  if (Number(length) > MAX_CALL) return `length must be at most ${MAX_CALL}`;
  if (!UINT.test(tail) || Number(tail) > MAX_TAIL) return `tail_lines must be 0-${MAX_TAIL}`;
  if (Number(tail) && (Number(offset) || Number(length))) return 'tail_lines replaces offset and length';
  return { offset: Number(offset), length: Number(length), tailLines: Number(tail) };
}

function send(res: ServerResponse, status: number, text: string): void {
  res.statusCode = status;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end(text);
}
