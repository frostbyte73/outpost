import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserType } from '@playwright/test';
import { renderHtml, resolveOutputPath } from './capture.mjs';
import { embedFonts } from './fonts.js';

const MAX_HTML_BYTES = 256 * 1024;
const RENDER_TIMEOUT_MS = 15_000;

export interface RenderTileDeps {
  screenshotsDir: string;
  repoDir: string;
}

export interface RenderedTile {
  light: string;
  dark: string;
  /** Families the HTML names that couldn't be embedded: the PNGs show a fallback face. */
  missingFonts?: string[];
}

export interface RenderedCell {
  path: string;
  missingFonts?: string[];
}

const fontsDir = (screenshotsDir: string) => join(screenshotsDir, '..', 'fonts');

let chromium: Promise<BrowserType> | undefined;
// One render at a time: every concurrent call would otherwise launch its own Chromium.
let queue: Promise<unknown> = Promise.resolve();

/** Renders a self-contained HTML tile in light and dark, returning the PNGs' /api/screenshots paths. */
export function renderTile(args: Record<string, unknown>, deps: RenderTileDeps): Promise<RenderedTile> {
  const { html, width, height } = parseArgs(args);
  // Read before the font fetch: by the time it settles, `queue` is this call's own tail and would wait on itself.
  const prev = queue;
  const run = embedFonts(html, fontsDir(deps.screenshotsDir)).then((fonts) => prev.then(async () => {
    const tile = await renderBoth(fonts.html, width, height, deps);
    return fonts.missing.length ? { ...tile, missingFonts: fonts.missing } : tile;
  }));
  queue = run.catch(() => {});
  return run;
}

function parseArgs(args: Record<string, unknown>): { html: string; width: number; height: number } {
  const { html, width = 1200, height = 900 } = args;
  if (typeof html !== 'string' || html === '') throw new Error('html must be a non-empty string');
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) throw new Error('html exceeds 256 KiB');
  if (!Number.isInteger(width) || (width as number) < 320 || (width as number) > 1920) throw new Error('width must be an integer 320-1920');
  if (!Number.isInteger(height) || (height as number) < 200 || (height as number) > 2400) throw new Error('height must be an integer 200-2400');
  return { html, width: width as number, height: height as number };
}

async function renderBoth(html: string, width: number, height: number, { screenshotsDir, repoDir }: RenderTileDeps): Promise<RenderedTile> {
  mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });
  const written: string[] = [];
  try {
    const browser = await loadChromium(repoDir);
    for (const colorScheme of ['light', 'dark'] as const) {
      const out = resolveOutputPath(undefined, screenshotsDir);
      written.push(out);
      await renderHtml({ html, out, width, height, colorScheme, chromium: browser, timeoutMs: RENDER_TIMEOUT_MS });
    }
  } catch (e) {
    for (const path of written) {
      try { unlinkSync(path); } catch { /* never written */ }
    }
    if ((e as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') {
      throw new Error('@playwright/test missing — run `npm install` in the outpost checkout');
    }
    if (/Executable doesn't exist/.test((e as Error).message)) {
      throw new Error('chromium missing — run `npx playwright install chromium` in the outpost checkout');
    }
    throw e;
  }
  const [light, dark] = written.map((p) => `/api/screenshots/${basename(p)}`);
  return { light: light!, dark: dark! };
}

const MAX_MOCKUP_BYTES = 1024 * 1024;

/**
 * One cell of a mockup matrix: a single viewport and colour scheme, cached by content hash so a
 * repaint of the same draft costs nothing. Returns the PNG's path on disk.
 */
export async function renderMockupCell(
  html: string, width: number, height: number, colorScheme: 'light' | 'dark', { screenshotsDir, repoDir }: RenderTileDeps,
  { clip }: { clip?: string } = {},
): Promise<RenderedCell> {
  if (Buffer.byteLength(html, 'utf8') > MAX_MOCKUP_BYTES) throw new Error('mockup exceeds 1 MiB');
  const fonts = await embedFonts(html, fontsDir(screenshotsDir));
  const cell = (path: string): RenderedCell => (fonts.missing.length ? { path, missingFonts: fonts.missing } : { path });
  const dir = join(screenshotsDir, 'mockups');
  // Keyed on the HTML with its fonts, so a render that fell back is redone once the face is fetchable.
  const key = createHash('sha256').update(`${width}x${height}:${colorScheme}:${clip === undefined ? '' : `clip=${clip}:`}`)
    .update(fonts.html).digest('hex').slice(0, 40);
  const out = join(dir, `${key}.png`);
  if (existsSync(out)) return cell(out);
  const run = queue.then(async () => {
    if (existsSync(out)) return out;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const browser = await loadChromium(repoDir);
    await renderHtml({ html: fonts.html, out, width, height, colorScheme, chromium: browser, timeoutMs: RENDER_TIMEOUT_MS, clip });
    return out;
  });
  queue = run.catch(() => {});
  return cell(await run);
}

function loadChromium(repoDir: string): Promise<BrowserType> {
  chromium ??= (async () => {
    const path = createRequire(join(repoDir, 'package.json')).resolve('@playwright/test');
    const pw = await import(pathToFileURL(path).href);
    return (pw.chromium ?? pw.default.chromium) as BrowserType;
  })();
  // A failed load isn't cached, so installing Playwright later needs no restart.
  chromium.catch(() => { chromium = undefined; });
  return chromium;
}
