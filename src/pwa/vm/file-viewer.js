// What the file viewer shows for a response: which renderer, the title, the size gate and the copy.
import { MAX_WINDOW } from '../net/files.js';

export function fileTitle(path) {
  const i = path.lastIndexOf('/');
  return { name: path.slice(i + 1) || path, dir: i > 0 ? path.slice(0, i) : '' };
}

// The daemon sniffs png/jpeg/pdf from bytes and markdown/html from the extension; an svg arrives as text.
export function pickRenderer(mediaType, path) {
  if (mediaType === 'text/markdown') return 'markdown';
  if (mediaType === 'image/png' || mediaType === 'image/jpeg') return 'image';
  if (mediaType.startsWith('text/')) return /\.svg$/i.test(path) ? 'svg' : 'source';
  return 'binary';
}

// Null when the first window held the whole file.
export function sizeGate({ size, more }) {
  return more ? { size, capped: size > MAX_WINDOW } : null;
}

export function lineTarget(line, totalLines) {
  if (!Number.isInteger(line) || line < 1) return null;
  return { line, past: line > totalLines };
}

export function errorCopy(err) {
  if (err?.name !== 'FileApiError') return "Couldn't reach the daemon";
  if (err.status < 500 && err.body) return err.body;
  return `Couldn't load this file (${err.status})`;
}

export function formatBytes(n) {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function binaryLabel(mediaType, size) {
  return `${mediaType === 'application/pdf' ? 'PDF' : 'Binary file'}, ${formatBytes(size)}`;
}
