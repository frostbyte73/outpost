import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { chromium } from '@playwright/test';
import { RefusedError, isSameOrigin, openLocalPage } from '../../src/permissions/screenshot/capture.mjs';
import { probe } from '../../src/permissions/ux-probe/probe.mjs';
import { installScreenshotTool } from '../../src/permissions/screenshot/install.js';
import { installUxProbeTool } from '../../src/permissions/ux-probe/install.js';

const tmpDirs: string[] = [];
afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

describe('the installed outpost-ux-probe', () => {
  it('runs through its wrapper and refuses a non-local URL with exit 3', async () => {
    const rt = mkdtempSync(join(tmpdir(), 'uxp-'));
    tmpDirs.push(rt);
    installScreenshotTool(rt, process.cwd());
    installUxProbeTool(rt, process.cwd());
    const code = await new Promise<number | null>((resolve) => {
      execFile(join(rt, 'bin', 'outpost-ux-probe'), ['http://localhost@example.com/'], (err) => resolve(err ? (err.code as number) : 0));
    });
    expect(code).toBe(3);
  });
});

const canLaunch = await chromium.launch().then((b) => b.close().then(() => true), () => false);
if (!canLaunch) console.warn('ux-probe: chromium not installed — the probe cases are SKIPPED (npx playwright install chromium)');

// Tab and Shift+Tab wrap between the region's two children; Escape releases it only when `release`.
const trap = (release: boolean) => `
  <div id="trap"><a href="#">in1</a><button>in2</button></div>
  <script>
    const t = document.getElementById('trap');
    const onKey = (e) => {
      if (e.key === 'Escape' && ${release}) { t.removeEventListener('keydown', onKey); return; }
      if (e.key !== 'Tab') return;
      e.preventDefault();
      const [a, b] = t.children;
      (document.activeElement === a ? b : a).focus();
    };
    t.addEventListener('keydown', onKey);
  </script>`;

describe.skipIf(!canLaunch)('probe', () => {
  let server: Server;
  let base: string;
  const page = (body: string) => `<!doctype html><html lang="en"><head><title>t</title></head><body><main>${body}</main></body></html>`;
  const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

  beforeAll(async () => {
    server = createServer((req, res) => {
      const routes: Record<string, () => void> = {
        '/seeded': () => res.end(page(`<button id="before">before</button>
          <p id="low" style="color:#bbb;background:#fff">low contrast</p>
          <a id="noring" href="#" style="outline:none">no ring</a>${trap(false)}<button id="after">after</button>`)),
        '/dialog': () => res.end(page(`<button id="before">before</button>${trap(true)}<button id="after">after</button>`)),
        '/clean': () => res.end(page('<a id="a" href="#">a</a> <a id="b" href="#">b</a> <a id="c" href="#">c</a>')),
        '/shadow': () => res.end(page(`<x-pair id="pair"></x-pair><button id="after">after</button>
          <script>customElements.define('x-pair', class extends HTMLElement {
            connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<button>1</button><button>2</button><button>3</button><button>4</button><button>5</button>'; }
          });</script>`)),
        '/post': () => res.end(page(`<button id="x" onfocus="fetch('http://127.0.0.1:1/')">x</button>`)),
      };
      (routes[req.url ?? ''] ?? (() => { res.statusCode = 404; res.end(); }))();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const run = (path: string) => probe({ url: base + path, chromium, openLocalPage, isSameOrigin, RefusedError, axeSource, timeoutMs: 15_000 });

  it('reports a seeded contrast failure, keyboard trap and invisible focus', async () => {
    const { violations } = await run('/seeded');
    expect(violations).toContainEqual(expect.objectContaining({ criterion: '1.4.3', id: 'color-contrast', selector: expect.stringContaining('#low') }));
    expect(violations).toContainEqual(expect.objectContaining({ criterion: '2.1.2', id: 'keyboard-trap', selector: '#trap' }));
    expect(violations).toContainEqual(expect.objectContaining({ criterion: '2.4.7', id: 'focus-not-visible', selector: '#noring' }));
  });

  it('does not report a focus trap that Escape releases', async () => {
    const { violations } = await run('/dialog');
    expect(violations.map((v) => v.id)).not.toContain('keyboard-trap');
  });

  it('reads the natural wrap through body as no trap', async () => {
    const { violations, tabOrder } = await run('/clean');
    expect(violations.map((v) => v.id)).not.toContain('keyboard-trap');
    expect(violations.map((v) => v.id)).not.toContain('focus-not-visible');
    expect(tabOrder).toEqual(['#a', '#b', '#c']);
  });

  // Five shadow buttons outrun a Tab budget counted from the light DOM alone, which ended the walk early.
  it('walks through a shadow root instead of stopping at its host', async () => {
    const { tabOrder } = await run('/shadow');
    expect(tabOrder).toEqual([1, 2, 3, 4, 5].map((n) => `#pair >>> button:nth-of-type(${n})`).concat('#after'));
  });

  it('fails the probe when a focus handler requests another origin', async () => {
    await expect(run('/post')).rejects.toBeInstanceOf(RefusedError);
  });
});
