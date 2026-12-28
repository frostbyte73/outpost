import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { checkPath, FileError, resolvePath, type Roots } from './roots.js';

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

type ReadAt = (pos: number, len: number) => Promise<Buffer>;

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

// The first byte of the last n lines (at most 10 MB back); a final newline ends the last line, not starts one.
async function tailStart(read: ReadAt, size: number, n: number): Promise<number> {
  const floor = Math.max(0, size - MAX_CALL);
  let end = size;
  if (end > 0 && (await read(end - 1, 1))[0] === 0x0a) end--;
  let seen = 0;
  for (let pos = end; pos > floor; ) {
    const from = Math.max(floor, pos - TAIL_BLOCK);
    const block = await read(from, pos - from);
    for (let i = block.length - 1; i >= 0; i--) {
      if (block[i] === 0x0a && ++seen === n) return from + i + 1;
    }
    pos = from;
  }
  return floor;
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
function isUtf8(head: Buffer, cut: boolean): boolean {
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
