import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import type { Server } from '../server.js';
import { inlineAssets, type SkipReason } from '../files/inline.js';
import { isUtf8, MAX_CALL, MAX_TAIL, readRootsAsset, readSessionFile, type FileRead, type ReadWindow } from '../files/read.js';
import { FileError, sessionRoots, type Roots, type RootsDeps } from '../files/roots.js';

const ID = /^\/api\/sessions\/([\w-]+)\/file$/;
const UINT = /^\d+$/;
const META_HEADERS = ['x-outpost-realpath', 'x-outpost-size', 'x-outpost-offset', 'x-outpost-length', 'x-outpost-more', 'x-outpost-media-type',
  'x-outpost-inlined', 'x-outpost-inline-skipped', 'x-outpost-blocked', 'x-outpost-blocked-total'];
// A page can name thousands of refs; the header carries the first ones and the total says how many there were
const BLOCKED_HEADER_MAX = 8192;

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
  const inline = url.searchParams.get('inline') ?? '0';
  if (inline !== '0' && inline !== '1') return send(res, 400, 'inline must be 0 or 1');
  if (inline === '1' && (window.offset || window.tailLines)) return send(res, 400, 'inline needs the whole file; drop offset and tail_lines');
  const fragments = url.searchParams.get('fragments') ?? '0';
  if (fragments !== '0' && fragments !== '1') return send(res, 400, 'fragments must be 0 or 1');
  if (fragments === '1' && inline !== '1') return send(res, 400, 'fragments needs inline=1');
  const roots = sessionRoots(deps, id);
  if (!roots) return send(res, 404, 'Session not found');
  let file: FileRead;
  try {
    file = await readSessionFile(roots, path, window);
  } catch (e) {
    if (e instanceof FileError) return send(res, e.status, e.message);
    throw e;
  }
  const out = inline === '1' ? maybeInline(roots, file, fragments === '1') : undefined;
  writeFile(res, out?.file ?? file, out);
}

interface Inlined {
  file: FileRead;
  blocked: string[] | null;
  skipped?: SkipReason;
}

// The rewritten document replaces the file, so size and length describe what is sent
function maybeInline(roots: Roots, file: FileRead, fragments: boolean): Inlined {
  if (file.mediaType !== 'text/html' || file.offset !== 0 || file.more) return { file, blocked: null };
  // Decoded with replacement, as the PWA's own decoder would show a file that isn't valid UTF-8
  const out = inlineAssets(file.bytes.toString('utf8'), dirname(file.realpath), (p, max) => readRootsAsset(roots, p, max), MAX_CALL, isUtf8(file.bytes, false), fragments);
  if (out.html === undefined) return { file, blocked: null, skipped: out.skipped };
  const bytes = Buffer.from(out.html);
  return { file: { ...file, bytes, size: bytes.length, length: bytes.length }, blocked: out.skipped ? null : out.blocked, skipped: out.skipped };
}

// `blocked` is null when nothing was inlined; `inline` is undefined when inlining wasn't asked for
function writeFile(res: ServerResponse, file: FileRead, inline: Inlined | undefined): void {
  res.statusCode = 200;
  res.setHeader('content-type', file.mediaType.startsWith('text/') ? `${file.mediaType}; charset=utf-8` : file.mediaType);
  res.setHeader('x-outpost-realpath', encodeURIComponent(file.realpath));
  res.setHeader('x-outpost-size', String(file.size));
  res.setHeader('x-outpost-offset', String(file.offset));
  res.setHeader('x-outpost-length', String(file.length));
  res.setHeader('x-outpost-more', String(file.more));
  res.setHeader('x-outpost-media-type', file.mediaType);
  if (inline) res.setHeader('x-outpost-inlined', String(inline.blocked !== null));
  if (inline?.skipped) res.setHeader('x-outpost-inline-skipped', inline.skipped);
  if (inline?.blocked) {
    res.setHeader('x-outpost-blocked', blockedHeader(inline.blocked));
    res.setHeader('x-outpost-blocked-total', String(inline.blocked.length));
  }
  res.setHeader('access-control-expose-headers', META_HEADERS.join(', '));
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cache-control', 'no-store');
  // The daemon's own origin serves these bytes, so an HTML file opened by URL must not run scripts with the PWA's credentials
  res.setHeader('content-security-policy', "sandbox; default-src 'none'");
  res.end(file.bytes);
}

function blockedHeader(refs: string[]): string {
  const kept: string[] = [];
  for (const ref of refs) {
    if (encodeURIComponent(JSON.stringify([...kept, ref])).length > BLOCKED_HEADER_MAX) break;
    kept.push(ref);
  }
  return encodeURIComponent(JSON.stringify(kept));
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
