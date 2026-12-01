import { describe, it, expect, afterEach, vi } from 'vitest';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '../../src/server.js';
import { JobQueue } from '../../src/work/work-queue.js';
import type { ActionStep, JobRecord } from '../../src/work/work-types.js';
import { freePort } from '../e2e/harness/port.js';

const rendered: Array<{ html: string; width: number; height: number; scheme: string }> = [];
vi.mock('../../src/permissions/screenshot/render-tile.js', () => ({
  renderMockupCell: vi.fn(async (html: string, width: number, height: number, scheme: string, deps: { screenshotsDir: string }) => {
    rendered.push({ html, width, height, scheme });
    const out = join(deps.screenshotsDir, 'cell.png');
    writeFileSync(out, 'PNG');
    return { path: out };
  }),
}));
vi.mock('../../src/permissions/screenshot/fonts.js', () => ({ embedFonts: async (html: string) => ({ html, missing: [] }) }));
const { registerMockupRoutes } = await import('../../src/routes/mockups.js');

function get(port: number, path: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

let server: Server | undefined;
afterEach(async () => { await server?.close(); server = undefined; rendered.length = 0; });

const P = 'docs/projects/reader/';
const draft = JSON.stringify({
  slug: 'reader', gate: 'mockups', warnings: [], ops: [], upstream: [], summary: '',
  files: [
    { path: `${P}mockups/S-library.html`, content: '<head><link rel="stylesheet" href="_tokens.css"></head><section data-state="empty">a</section><section data-state="populated">b</section>' },
    { path: `${P}mockups/_tokens.css`, content: ':root{--color-bg:oklch(1 0 0)}' },
    { path: `${P}spikes/feel-dash.html`, content: '<canvas></canvas><script>loop()</script>' },
  ],
});

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'mockup-routes-'));
  const queue = new JobQueue(dir);
  const step: ActionStep = {
    id: 's1', type: 'action', title: 'Mockups', description: '', goal: 'g', action: 'design.mockups', inputs: { slug: 'reader' },
    state: 'waiting', sessionId: 'sess-1', conversational: true, workspace: { kind: 'none' }, createdAt: 1, updatedAt: 1,
    authorDraft: { version: 1, output: draft, at: 1 },
  };
  const job = queue.upsert({ id: 'job-1', source: 'manual', title: 't', description: 'd', state: 'executing', steps: [step], createdAt: 1, updatedAt: 1 } as unknown as JobRecord);
  const port = await freePort();
  server = new Server({ httpPort: port });
  registerMockupRoutes(server, { jobQueue: queue, screenshotsDir: dir, repoDir: dir });
  await server.listen();
  return { port, jobId: job.id };
}

describe('mockup routes', () => {
  it('renders one state at the asked viewport with the tokens inlined', async () => {
    const { port, jobId } = await start();
    const res = await get(port, `/api/work/jobs/${jobId}/steps/s1/mockup/S-library.png?state=populated&width=375&theme=dark`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(rendered).toHaveLength(1);
    expect(rendered[0]).toMatchObject({ width: 375, height: 812, scheme: 'dark' });
    expect(rendered[0]!.html).toContain('<style>:root{--color-bg:oklch(1 0 0)}</style>');
    expect(rendered[0]!.html).toContain('[data-state]:not([data-state="populated"])');
  });

  it('serves the click-through prototype with no origin and no network', async () => {
    const { port, jobId } = await start();
    const res = await get(port, `/api/work/jobs/${jobId}/steps/s1/mockup/S-library.html`);
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toMatch(/^sandbox allow-scripts; default-src 'none';/);
    expect(res.body).not.toContain('_tokens.css');
    expect(res.body).toContain('--color-bg');
  });

  it('serves an explore prototype for click-through only', async () => {
    const { port, jobId } = await start();
    const res = await get(port, `/api/work/jobs/${jobId}/steps/s1/prototype/feel-dash.html`);
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toMatch(/^sandbox allow-scripts;/);
    expect(res.body).toContain('loop()');
    expect((await get(port, `/api/work/jobs/${jobId}/steps/s1/prototype/feel-dash.png`)).status).toBe(404);
    expect((await get(port, `/api/work/jobs/${jobId}/steps/s1/prototype/S-library.html`)).status).toBe(404);
  });

  it('refuses unknown screens, bad names and bad viewports', async () => {
    const { port, jobId } = await start();
    expect((await get(port, `/api/work/jobs/${jobId}/steps/s1/mockup/S-nope.html`)).status).toBe(404);
    expect((await get(port, `/api/work/jobs/${jobId}/steps/s1/mockup/..%2Fbrief.html`)).status).toBe(404);
    expect((await get(port, `/api/work/jobs/${jobId}/steps/nope/mockup/S-library.html`)).status).toBe(404);
    expect((await get(port, `/api/work/jobs/${jobId}/steps/s1/mockup/S-library.png?width=1000`)).status).toBe(400);
    expect((await get(port, `/api/work/jobs/${jobId}/steps/s1/mockup/S-library.png?theme=sepia`)).status).toBe(400);
    expect(rendered).toHaveLength(0);
  });
});
