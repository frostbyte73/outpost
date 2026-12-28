import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, sep } from 'node:path';
import { checkPath, FileError, insideRoots, resolvePath, type Roots } from './roots.js';

export const MAX_CALL = 10 * 1024 * 1024;
export const MAX_TAIL = 2000;
const SNIFF = 8192;
const TAIL_BLOCK = 64 * 1024;

// 0 means unset; tailLines replaces offset and length.
export interface ReadWindow {
  offset: number;
  length: number;
  tailLines: number;
}

export interface FileRead {
  realpath: string;
  size: number;
  offset: number;
  length: number;
  more: boolean;
  mediaType: string;
  bytes: Buffer;
}

export type ReadAt = (pos: number, len: number) => Promise<Buffer>;

// One window (≤ 10 MB) of a regular file inside the session's roots.
export async function readSessionFile(roots: Roots, requested: string, w: ReadWindow): Promise<FileRead> {
  const missing = () => new FileError(404, `There's no file at ${requested}`);
  const abs = resolvePath(roots.cwd, requested);
  if (!abs) throw missing();
  const { real, stat } = checkPath(roots, requested, abs);
  if (stat.isDirectory()) throw new FileError(400, `${requested} is a directory.`);
  if (!stat.isFile()) throw new FileError(400, `${requested} isn't a regular file.`);
  // O_NONBLOCK: a FIFO swapped in after the check can't hang the open
  const fh = await open(real, constants.O_RDONLY | constants.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'ELOOP') throw missing();
    if (e.code === 'EACCES' || e.code === 'EPERM') throw new FileError(403, `${requested} can't be read.`);
    throw e;
  });
  try {
    // Checked again after the open: a file swapped onto the path in between shows as a different inode
    const opened = await fh.stat();
    const again = checkPath(roots, requested, abs);
    if (!opened.isFile() || opened.dev !== again.stat.dev || opened.ino !== again.stat.ino) throw missing();
    const changed = () => new FileError(409, `${requested} changed while it was being read.`);
    const read: ReadAt = async (pos, len) => {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (bytesRead < len) throw changed();
      return buf;
    };
    const { size } = opened;
    let start: number;
    let end: number;
    if (w.tailLines) {
      start = await tailStart(read, size, w.tailLines);
      end = size;
    } else {
      if (w.offset > size) throw new FileError(400, `offset ${w.offset} is past the end (${size} bytes).`);
      start = w.offset;
      end = Math.min(size, start + (w.length || MAX_CALL));
    }
    const bytes = end > start ? await read(start, end - start) : Buffer.alloc(0);
    const headLen = Math.min(SNIFF, size);
    const head = start === 0 && bytes.length >= headLen ? bytes.subarray(0, headLen) : await read(0, headLen);
    const now = await fh.stat();
    if (now.size !== opened.size || now.mtimeMs !== opened.mtimeMs) throw changed();
    return {
      realpath: again.real,
      size,
      offset: start,
      length: end - start,
      more: end < size,
      mediaType: sniff(basename(again.real), head, size > SNIFF),
      bytes,
    };
  } finally {
    await fh.close();
  }
}

// An asset an inlined page names: a regular file inside the roots, at most maxBytes; undefined for anything else, so outside and missing look the same
export function readRootsAsset(roots: Roots, abs: string, maxBytes: number): Buffer | undefined {
  let real: string;
  try {
    real = realpathSync.native(abs);
  } catch {
    return undefined;
  }
  if (!insideRoots(roots, real)) return undefined;
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes) return undefined;
    // O_NOFOLLOW guards only the last component: a directory above it swapped for a link around the open would have led elsewhere
    if (hasLink(real)) return undefined;
    const now = statSync(real, { throwIfNoEntry: false });
    if (!now || now.dev !== opened.dev || now.ino !== opened.ino || realpathSync.native(real) !== real) return undefined;
    // Read by count, not to EOF, so a file still being appended to ends; one that changed size since the open is refused
    const buf = Buffer.alloc(opened.size + 1);
    let n = 0;
    for (let got = 1; got > 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, n);
    return n === opened.size ? buf.subarray(0, n) : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

function hasLink(real: string): boolean {
  let path = '';
  for (const part of real.split(sep).filter(Boolean)) {
    path += sep + part;
    if (lstatSync(path).isSymbolicLink()) return true;
  }
  return false;
}

// The first byte of the last n lines (at most 10 MB back), always on a line's start unless the last line alone passes 10 MB; a final newline ends the last line, not starts one.
export async function tailStart(read: ReadAt, size: number, n: number): Promise<number> {
  const floor = Math.max(0, size - MAX_CALL);
  let end = size;
  if (end > 0 && (await read(end - 1, 1))[0] === 0x0a) end--;
  let seen = 0;
  let first = -1;
  for (let pos = end; pos > floor; ) {
    const from = Math.max(floor, pos - TAIL_BLOCK);
    const block = await read(from, pos - from);
    for (let i = block.length - 1; i >= 0; i--) {
      if (block[i] !== 0x0a) continue;
      if (++seen === n) return from + i + 1;
      first = from + i;
    }
    pos = from;
  }
  if (floor === 0 || first < 0) return floor;
  return (await read(floor - 1, 1))[0] === 0x0a ? floor : first + 1;
}

// `cut`: the sample stops before the end of the file
function sniff(name: string, head: Buffer, cut: boolean): string {
  if (head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (head.includes(0) || !isUtf8(head, cut)) return 'application/octet-stream';
  const ext = extname(name).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'text/markdown';
  if (ext === '.html' || ext === '.htm') return 'text/html';
  return 'text/plain';
}

// A cut sample may end mid-character, so up to 3 trailing bytes are forgiven
export function isUtf8(head: Buffer, cut: boolean): boolean {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let drop = 0; drop <= (cut ? 3 : 0); drop++) {
    try {
      decoder.decode(head.subarray(0, head.length - drop));
      return true;
    } catch {
      continue;
    }
  }
  return false;
}
