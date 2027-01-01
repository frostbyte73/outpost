import { closeSync, constants, createReadStream, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from '../server.js';
import type { JobQueue } from '../work/work-queue.js';
import type { Step } from '../work/work-types.js';
import { folderPrefix, parseProjectOutput } from '../projects/project-draft.js';
import { stepFolderBase } from '../projects/project-base.js';
import { TOKENS_CSS, inlineTokens, stateHtml } from '../projects/mockups.js';
import { renderMockupCell, type RenderedCell, type RenderTileDeps } from '../permissions/screenshot/render-tile.js';
import { embedFonts } from '../permissions/screenshot/fonts.js';
import { mockupMatches } from '../decisions/refs.js';

type BaseFiles = ReadonlyMap<string, string>;

export interface MockupRoutesDeps extends RenderTileDeps {
  jobQueue: JobQueue;
}

/** A request the route refuses outright (400), as against a render that failed (422). */
export class MockupRequestError extends Error {}

// The viewports of the mockup matrix (D15) — the same widths code.review-visual judges.
const VIEWPORTS: Record<string, number> = { 375: 812, 768: 1024, 1440: 900 };
const SCREEN = /^(?:_kit|[A-Za-z0-9][A-Za-z0-9_-]*)$/;
const ROUTE = /^\/api\/work\/jobs\/([\w-][\w.-]*)\/steps\/([\w-]+)\/(mockup|prototype)\/([^/]+)\.(png|html)$/;

// Model-written HTML: no origin, no network, nothing it can reach. `sandbox` in the CSP makes the
// origin opaque even if someone opens the URL top-level rather than in the pane's iframe.
const PROTOTYPE_CSP = "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:";

const notFound = (res: ServerResponse): void => { res.statusCode = 404; res.end('not found'); };

const stepOutput = (step: Step | undefined) =>
  (step?.type === 'action' ? parseProjectOutput(step.authorDraft?.output) ?? parseProjectOutput(step.output) : undefined);

/** The mockup and its tokens from the step's newest draft, else from what it resolved with, else from the folder it stands on. */
export function mockupForStep(
  step: Step | undefined, screen: string, dir: 'mockups' | 'spikes' = 'mockups', base?: BaseFiles,
): { html: string; css?: string } | undefined {
  const out = stepOutput(step);
  if (!out || !SCREEN.test(screen)) return undefined;
  const prefix = folderPrefix(out.slug);
  const file = (path: string) => out.files.find((f) => f.path === prefix + path)?.content ?? base?.get(path);
  const html = file(`${dir}/${screen}.html`);
  if (html === undefined) return undefined;
  const css = file(TOKENS_CSS);
  return { html, ...(css !== undefined ? { css } : {}) };
}

export interface MockupCellOpts {
  state?: string;
  width: string;
  theme: string;
  /** A mockup: ref's selector: the render is of the data-state its first match sits in, cropped to its matches unless `whole`. */
  select?: string;
  whole?: boolean;
  base?: BaseFiles;
}

/** Renders one cell of a step's mockup matrix, or one region of it; the route and the render_mockup tool share it. */
export async function renderStepMockup(step: Step | undefined, screen: string, opts: MockupCellOpts, deps: RenderTileDeps): Promise<RenderedCell> {
  const files = mockupForStep(step, screen, 'mockups', opts.base);
  if (!files) throw new Error(`no mockups/${screen}.html in this step's draft`);
  const height = VIEWPORTS[opts.width];
  if (!height || (opts.theme !== 'light' && opts.theme !== 'dark')) throw new Error('width must be 375, 768 or 1440; theme light or dark');
  let { state } = opts;
  let clip: string | undefined;
  if (opts.select !== undefined) {
    const found = mockupMatches(inlineTokens(files.html, files.css), opts.select);
    if (!found) throw new MockupRequestError('select must be a selector a mockup: ref accepts');
    if ('miss' in found) throw new Error(found.miss);
    state ??= found.state;
    if (!opts.whole) clip = found.paths.join(', ');
  }
  return renderMockupCell(stateHtml(files.html, state, files.css), Number(opts.width), height, opts.theme, deps, { clip });
}

export function registerMockupRoutes(server: Server, deps: MockupRoutesDeps): void {
  const { jobQueue } = deps;

  // As intake resolves refs: a screen or tokens the draft didn't rewrite come from the folder it stands on. A prototype stays self-contained.
  async function baseFor(jobId: string, step: Step | undefined, screen: string, dir: 'mockups' | 'spikes'): Promise<BaseFiles | undefined> {
    const slug = stepOutput(step)?.slug;
    const job = jobQueue.get(jobId);
    if (dir !== 'mockups' || !slug || !job || !step || mockupForStep(step, screen, dir)?.css !== undefined) return undefined;
    return stepFolderBase(job, step, slug).catch(() => undefined);
  }

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '', 'http://internal');
    const m = url.pathname.match(ROUTE);
    if (!m) return notFound(res);
    const [, jobId, stepId, kind, screen, ext] = m as unknown as [string, string, string, 'mockup' | 'prototype', string, 'png' | 'html'];
    // A prototype (an explore spike's spikes/<name>.html) is only ever clicked through, never rendered.
    if (kind === 'prototype' && ext !== 'html') return notFound(res);
    const step = jobQueue.get(jobId)?.steps.find((s) => s.id === stepId);
    const dir = kind === 'prototype' ? 'spikes' : 'mockups';
    const base = await baseFor(jobId, step, screen, dir);
    const files = mockupForStep(step, screen, dir, base);
    if (!files) return notFound(res);

    if (ext === 'html') {
      const page = inlineTokens(files.html, files.css);
      const html = await embedFonts(page, join(deps.screenshotsDir, '..', 'fonts')).then((f) => f.html, () => page);
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('content-security-policy', PROTOTYPE_CSP);
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('cache-control', 'no-store');
      res.end(html);
      return;
    }

    const width = url.searchParams.get('width') ?? '1440';
    const theme = url.searchParams.get('theme') ?? 'light';
    if (!VIEWPORTS[width] || (theme !== 'light' && theme !== 'dark')) { res.statusCode = 400; res.end('width must be 375, 768 or 1440; theme light or dark'); return; }
    const state = url.searchParams.get('state') ?? undefined;
    // A decision's mockup:<path>#<selector> ref: its region, or with whole=1 the screen it sits in
    const select = url.searchParams.get('select') ?? undefined;
    const opts: MockupCellOpts = {
      width, theme, ...(state ? { state } : {}), ...(base ? { base } : {}),
      ...(select !== undefined ? { select, whole: url.searchParams.get('whole') === '1' } : {}),
    };
    let path: string;
    try {
      ({ path } = await renderStepMockup(step, screen, opts, deps));
    } catch (e) {
      res.statusCode = e instanceof MockupRequestError ? 400 : 422;
      res.end(`${e instanceof MockupRequestError ? '' : 'render failed: '}${(e as Error).message}`);
      return;
    }
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return notFound(res); }
    if (!fstatSync(fd).isFile()) { closeSync(fd); return notFound(res); }
    res.statusCode = 200;
    res.setHeader('content-type', 'image/png');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'none'");
    res.setHeader('cache-control', 'private, no-cache');
    pipeline(createReadStream('', { fd }), res, () => {});
  }

  server.route('GET', '/api/work/jobs/:id/steps/:stepId/mockup/:file', serve);
  server.route('GET', '/api/work/jobs/:id/steps/:stepId/prototype/:file', serve);
}
