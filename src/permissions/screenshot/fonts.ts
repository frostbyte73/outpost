import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Renders and click-throughs allow no network, so a typeface a mockup names only shows if its bytes
// are inlined. The daemon fetches each family from Google Fonts once, keeps the latin subset as
// data: URIs, and caches the @font-face CSS under <runtime>/fonts.

const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif',
  'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong', 'inherit', 'initial', 'unset', 'revert']);
// Faces the render host already has; fetching them would only fail.
const LOCAL = new Set(['-apple-system', 'blinkmacsystemfont', 'segoe ui', 'helvetica', 'helvetica neue', 'arial', 'times',
  'times new roman', 'courier', 'courier new', 'georgia', 'menlo', 'monaco', 'sf mono', 'sf pro', 'sf pro text', 'sf pro display',
  'apple color emoji', 'segoe ui emoji', 'noto color emoji', 'consolas', 'verdana', 'tahoma', 'trebuchet ms', 'palatino',
  'palatino linotype', 'gill sans', 'optima', 'avenir', 'avenir next', 'futura', 'didot', 'baskerville', 'american typewriter',
  'lucida grande', 'menlo', 'arial black', 'impact', 'comic sans ms', 'garamond', 'cambria', 'calibri', 'monospace']);
const MAX_FAMILIES = 6;
const FETCH_TIMEOUT_MS = 8000;
// Chrome's UA gets woff2; Google serves TTF to an unknown one.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

export type Fetcher = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status?: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }>;

export interface EmbeddedFonts {
  html: string;
  /** Families the HTML names that no source could supply: they render in a fallback face. */
  missing: string[];
}

/** The non-generic, non-system font families an HTML document's CSS names, in order of first use. */
export function fontFamilies(html: string): string[] {
  const css = [
    ...[...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]!),
    ...[...html.matchAll(/\bstyle=(["'])([\s\S]*?)\1/gi)].map((m) => m[2]!),
  ].join(';').replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  for (const m of css.matchAll(/(?:^|[;{\s])(font-family|--[\w-]+)\s*:\s*([^;{}]+)/gi)) {
    const prop = m[1]!.toLowerCase();
    // A custom property holds a family only when it says so, or when its value is a font stack.
    if (prop !== 'font-family' && !prop.includes('family') && !(prop.startsWith('--font') && /["',]/.test(m[2]!))) continue;
    for (const raw of m[2]!.split(',')) {
      const name = raw.trim().replace(/^["']|["']$/g, '').trim();
      // A custom property can hold a size or a weight; only a name-shaped value is a family.
      if (!/^[A-Za-z][A-Za-z0-9 _-]*$/.test(name) || /^\d/.test(name)) continue;
      if (/^var$|^(?:normal|bold|italic|\d+(?:px|rem|em)?)$/i.test(name)) continue;
      const key = name.toLowerCase();
      if (GENERIC.has(key) || LOCAL.has(key) || out.some((f) => f.toLowerCase() === key)) continue;
      out.push(name);
    }
  }
  return out;
}

const misses = new Set<string>();

/** Inlines every family the HTML names as @font-face rules with data: URIs. */
export async function embedFonts(html: string, fontsDir: string, fetcher: Fetcher = fetch as unknown as Fetcher): Promise<EmbeddedFonts> {
  const missing: string[] = [];
  const rules: string[] = [];
  const families = fontFamilies(html);
  missing.push(...families.slice(MAX_FAMILIES));
  for (const family of families.slice(0, MAX_FAMILIES)) {
    const css = await familyCss(family, fontsDir, fetcher);
    if (css) rules.push(css);
    else missing.push(family);
  }
  if (!rules.length) return { html, missing };
  const style = `<style>${rules.join('\n')}</style>`;
  const out = /<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, (h) => h + style) : style + html;
  return { html: out, missing };
}

async function familyCss(family: string, fontsDir: string, fetcher: Fetcher): Promise<string | undefined> {
  const key = family.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const file = join(fontsDir, `${key}.css`);
  try { return readFileSync(file, 'utf8'); } catch { /* not cached yet */ }
  if (misses.has(key)) return undefined;
  let css: string | undefined;
  // Only Google saying the family doesn't exist is remembered; a network failure is retried next render.
  try { css = await fetchFamily(family, fetcher); } catch { return undefined; }
  if (!css) { misses.add(key); return undefined; }
  mkdirSync(fontsDir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, css);
  renameSync(tmp, file);
  return css;
}

async function fetchFamily(family: string, fetcher: Fetcher): Promise<string | undefined> {
  const name = encodeURIComponent(family).replace(/%20/g, '+');
  // Variable axes first; a static family answers 400 to an axis range it lacks.
  for (const spec of [`${name}:ital,wght@0,100..900;1,100..900`, `${name}:wght@100..900`, `${name}:ital,wght@0,400;0,700;1,400`, name]) {
    const res = await fetcher(`https://fonts.googleapis.com/css2?family=${spec}&display=swap`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if ((res.status ?? 0) >= 500) throw new Error(`fonts.googleapis.com answered ${res.status}`);
    if (!res.ok) continue;
    return inlineSources(latinOnly(await res.text()), fetcher);
  }
  return undefined;
}

// Google splits a family into one @font-face per script; latin keeps the inlined CSS small.
function latinOnly(css: string): string {
  const blocks = [...css.matchAll(/\/\*\s*([\w-]+)\s*\*\/\s*(@font-face\s*\{[^}]*\})/g)];
  if (!blocks.length) return css;
  return blocks.filter((b) => b[1] === 'latin').map((b) => b[2]).join('\n');
}

async function inlineSources(css: string, fetcher: Fetcher): Promise<string | undefined> {
  const urls = [...new Set([...css.matchAll(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/g)].map((m) => m[1]!))];
  if (!urls.length) return undefined;
  let out = css;
  for (const url of urls) {
    const res = await fetcher(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const b64 = Buffer.from(await res.arrayBuffer()).toString('base64');
    out = out.split(url).join(`data:font/woff2;base64,${b64}`);
  }
  return out;
}
