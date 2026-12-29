// What the file viewer shows for a response: which renderer, the title, the size gate and the copy.
import { MAX_WINDOW } from '../net/files.js';

// Every link opens a popup the sandbox (no allow-popups) refuses, except a #link the daemon marked _self, which only scrolls the frame.
const FRAME_HEAD = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'">` +
  '<base href="about:srcdoc" target="_blank"><style>:where(:root){color-scheme:light}</style>';

export function fileTitle(path) {
  const i = path.lastIndexOf('/');
  return { name: path.slice(i + 1) || path, dir: i > 0 ? path.slice(0, i) : '' };
}

// The daemon sniffs png/jpeg/pdf from bytes and markdown/html from the extension; an svg arrives as text.
export function pickRenderer(mediaType, path) {
  if (mediaType === 'text/markdown') return 'markdown';
  if (mediaType === 'text/html') return 'html';
  if (mediaType === 'application/pdf') return 'pdf';
  if (mediaType === 'image/png' || mediaType === 'image/jpeg') return 'image';
  if (mediaType.startsWith('text/')) return /\.svg$/i.test(path) ? 'svg' : 'source';
  return 'binary';
}

// A meta policy covers only what follows it, so it goes first; a srcdoc document is never in quirks mode.
export function frameDoc(html) {
  const at = html.startsWith('﻿') ? 1 : 0;
  return html.slice(0, at) + FRAME_HEAD + html.slice(at);
}

// How many bytes of a window to show while more follows: whole lines, or with no newline, whole UTF-8 characters.
export function pageCut(bytes, more) {
  if (!more) return bytes.length;
  const i = bytes.lastIndexOf(10);
  if (i >= 0) return i + 1;
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] & 0xc0) === 0x80) end--;
  return end > 0 && bytes[end - 1] >= 0xc0 ? end - 1 : bytes.length;
}

// Why the daemon sent a page without its assets (it still renders) or couldn't check its links (it doesn't)
const WITHOUT_ASSETS = {
  base: 'the page sets a <base> URL', policy: 'the page sets its own Content-Security-Policy',
  charset: 'the page declares a charset other than UTF-8', encoding: "the file isn't valid UTF-8",
  escapes: 'its CSS uses backslash escapes', size: 'with them inlined it would pass 10 MB',
};
const UNRENDERED = {
  tags: 'it has more than 20,000 tags', parse: "it couldn't be parsed", srcdoc: 'it embeds a page in an <iframe srcdoc>',
  select: "it has a <select> holding, or left open before, markup other than options, which some browsers render where this check can't read it",
  mathml: 'it has a MathML link, which some browsers follow out of the frame',
};

const reason = (table, key) => (key && Object.hasOwn(table, key) ? table[key] : null);

export function unrenderedReason({ inlined, inlineSkipped }) {
  return inlined === false ? reason(UNRENDERED, inlineSkipped) : null;
}

export function blockedNote({ inlined, inlineSkipped, blocked, blockedTotal }) {
  if (inlined === false) return { failed: true, why: reason(WITHOUT_ASSETS, inlineSkipped) };
  if (!blockedTotal) return null;
  return { count: blockedTotal, refs: blocked, more: blockedTotal - blocked.length };
}

export function pageLabel(offset, length, size) {
  return `Showing ${offset ? formatBytes(offset) : '0'}–${formatBytes(offset + length)} of ${formatBytes(size)}`;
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

export function binaryLabel(size) {
  return `Binary file, ${formatBytes(size)}`;
}
