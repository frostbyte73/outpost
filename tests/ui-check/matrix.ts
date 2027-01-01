import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Route, type WebSocketRoute } from '@playwright/test';
import { resolveOutputPath, writePngAtomic } from '../../src/permissions/screenshot/capture.mjs';
import { startDaemon, type DaemonHandle } from '../e2e/harness/daemon.js';
import { click, DESKTOP_SURFACES, FIRST_ROW, HarnessError, MOBILE_TABS, overflowScan } from './rendered.js';
import {
  DECISION_JOB, DECISION_KINDS, DECISION_STATES, DECISION_STEP, DECISION_THREAD, decisionSnapshot, KIND_JOB, KIND_STATES, kindSnapshot, MOCKUP_STATES, seedOpts,
  type DecisionKind, type DecisionState,
} from './seed.js';

const STATES = ['empty', 'loading', 'error', 'long-text'] as const;
const VIEWPORTS = [{ width: 375, height: 812 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }];
const SCHEMES = ['light', 'dark'] as const;
const USAGE = 'usage: npm run ui:matrix -- --surface <sessions|tracked|skills|cockpit|runs|schedules|settings> [--detail] [--open <selector>] [--peer | --peer-offline] [--decisions [plan|gate|write_draft]] [--json]';

type State = (typeof STATES)[number] | DecisionState;
// `open`: a selector clicked after navigation, for an overlay only reachable from inside a surface.
// `peer`: register a second seeded daemon as another backend, so the workspace rail and switcher render.
// `peerOffline`: boot into the peer's workspace, then drop its sockets so it goes read-only.
// `decisions`: a Tracked draft with a decision sequence — the conversational step in DECISION_STATES,
// or a plan, gate or write draft (`decisionKind`) in KIND_STATES — instead of STATES.
type Args = { surface: string; detail: boolean; open: string; json: boolean; peer: boolean; peerOffline: boolean; decisions: boolean; decisionKind: DecisionKind };

const statesFor = (args: Args): readonly State[] => (!args.decisions ? STATES : args.decisionKind === 'author_draft' ? DECISION_STATES : KIND_STATES);
const isDecisionState = (s: State): s is DecisionState => ([...DECISION_STATES, ...KIND_STATES] as readonly string[]).includes(s);
type Scheme = (typeof SCHEMES)[number];
type Raw = { rule: string; locator: string; detail: string };

interface Probes {
  overflow: Raw[];
  overlap: Raw[];
  fontFamilies: string[];
  allowedFamilies: string[];
  console: string[];
}

interface Cell {
  id: string;
  state: State;
  width: number;
  scheme: Scheme;
  shot?: string;
  error?: string;
  probes?: Probes;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
  let surface = '';
  let detail = false;
  let open = '';
  let json = false;
  let peer = false;
  let peerOffline = false;
  let decisions = false;
  let decisionKind: DecisionKind = 'author_draft';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--surface') surface = argv[++i] ?? '';
    else if (a === '--detail') detail = true;
    else if (a === '--open') open = argv[++i] ?? '';
    else if (a === '--json') json = true;
    else if (a === '--peer') peer = true;
    else if (a === '--peer-offline') { peer = true; peerOffline = true; }
    else if (a === '--decisions') {
      decisions = true;
      const kind = argv[i + 1];
      if (kind && !kind.startsWith('--')) {
        if (!(DECISION_KINDS as readonly string[]).includes(kind)) throw new UsageError(`unknown decision kind ${kind}`);
        decisionKind = kind as DecisionKind;
        i++;
      }
    } else throw new UsageError(`unknown argument ${a}`);
  }
  if (!DESKTOP_SURFACES.includes(surface)) throw new UsageError(surface ? `unknown surface ${surface}` : '--surface is required');
  if (argv.includes('--open') && (!open || open.startsWith('--'))) throw new UsageError('--open needs a selector');
  if (decisions && surface !== 'tracked') throw new UsageError('--decisions needs --surface tracked');
  return { surface, detail: detail || decisions, open, json, peer, peerOffline, decisions, decisionKind };
}

// Runs in the page. Line boxes, not the bounding box: a wrapped inline's bounding box covers its neighbours.
function overlapScan(): Raw[] {
  const short = (el: Element) => {
    const tag = el.tagName.toLowerCase();
    if (el.id) return `${tag}#${el.id}`;
    return tag + [...el.classList].slice(0, 2).map((c) => `.${c}`).join('');
  };
  const hasOwnText = (el: Element) =>
    [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim());
  const boxed = (el: Element) => {
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return hasOwnText(el) && r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'
      && s.position !== 'absolute' && s.position !== 'fixed';
  };
  const intersection = (as: DOMRectList, bs: DOMRectList) => {
    for (const a of as) for (const b of bs) {
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (w > 2 && h > 2) return `${Math.round(w)}×${Math.round(h)}px`;
    }
    return undefined;
  };
  const out: Raw[] = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (!boxed(el)) continue;
    const lines = el.getClientRects();
    for (let sib = el.nextElementSibling; sib; sib = sib.nextElementSibling) {
      if (!boxed(sib)) continue;
      const hit = intersection(lines, sib.getClientRects());
      if (hit) out.push({ rule: 'overlap', locator: `${short(el)} × ${short(sib)}`, detail: hit });
    }
  }
  return out;
}

// Runs in the page. First family of each text element's computed font, against the --font-* tokens of the active theme.
function fontScan(): { used: string[]; allowed: string[] } {
  const first = (stack: string) => (stack.split(',')[0] ?? '').trim().replace(/["']/g, '');
  const root = getComputedStyle(document.documentElement);
  const allowed = ['--font-body', '--font-mono', '--font-display'].map((v) => first(root.getPropertyValue(v))).filter(Boolean);
  const used = new Set<string>();
  for (const el of document.body.querySelectorAll('*')) {
    const hasText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim());
    if (!hasText || el.getBoundingClientRect().width <= 1) continue;
    used.add(first(getComputedStyle(el).fontFamily));
  }
  return { used: [...used].sort(), allowed: [...new Set(allowed)] };
}

// The sequence rides the job snapshot, so it's added to the daemon's own job list rather than seeded in its store
async function routeDecisions(context: BrowserContext, state: DecisionState, kind: DecisionKind): Promise<void> {
  const snapshot = () => (kind === 'author_draft' ? decisionSnapshot(state) : kindSnapshot(kind, state));
  const add = (j: { id?: string } | undefined) => (j?.id === KIND_JOB[kind] ? { ...j, decisions: snapshot() } : j);
  await context.route(/\/api\/work\/jobs(\/[\w.-]+)?(\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: Array.isArray(body?.jobs) ? { ...body, jobs: body.jobs.map(add) } : { ...body, job: add(body?.job) } });
  });
  await context.route('**/decisions/*/thread', (route) => route.fulfill({ json: { itemId: 'd3', messages: DECISION_THREAD } }));
  const items = snapshot().sequences[0]!.items as Record<string, unknown>[];
  await context.route(/\/decisions\/[\w-]+$/, (route) => {
    if (route.request().method() === 'POST') return route.fulfill({ json: {} });
    const item = items.find((i) => route.request().url().endsWith(`/decisions/${i.id}`));
    return item ? route.fulfill({ json: { item } }) : route.fallback();
  });
}

// What each decision state does once the card is on screen
async function decisionInteraction(page: Page, state: DecisionState, scheme: string): Promise<string | undefined> {
  const card = page.locator('.dc-card').locator('visible=true').first();
  try {
    await card.waitFor({ timeout: 5000 });
  } catch {
    return 'no decision card';
  }
  if (state === 'accepted') {
    await card.focus();
    await page.keyboard.press('a');
    await page.locator('.dc-toast').first().waitFor({ timeout: 3000 }).catch(() => {});
  } else if (state === 'reject-open') {
    await card.locator('[data-dc="reject"]').click();
    await page.keyboard.type('Tablets come out at the reservoir sites.');
  } else if (state === 'ask') {
    await page.locator('.dc-msg').first().waitFor({ timeout: 3000 }).catch(() => {});
  } else if (state === 'whole') {
    await page.locator('[data-dc-whole]').locator('visible=true').first().click();
  } else if (MOCKUP_STATES.includes(state)) {
    // The first render launches Chromium in the daemon
    const loaded = () => page.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('.dc-card img[data-dc-mock]');
      return !!img && img.complete && img.naturalWidth > 0;
    }, undefined, { timeout: 20_000 });
    // A failed render swaps the image for the text passage, so the route is asked again for its reason
    const why = (query: string) => page.evaluate(async (url) => {
      const res = await fetch(url);
      return `${res.status} ${res.headers.get('content-type')?.startsWith('image/') ? 'image' : await res.text()}`;
    }, `/api/work/jobs/${DECISION_JOB}/steps/${DECISION_STEP}/mockup/S-home.png?width=768&theme=${scheme}&select=.hero${query}`);
    if (await loaded().then(() => false, () => true)) return `mockup region never rendered: ${await why('')}`;
    if (state === 'mockup-whole') {
      await card.focus();
      await page.keyboard.press('f');
      if (await loaded().then(() => false, () => true)) return `whole mockup never rendered: ${await why('&whole=1')}`;
    }
  }
  // At 375 the card starts below the fold; wider, scrolling would tuck its head under the sticky job header
  await card.evaluate((el) => { if (el.getBoundingClientRect().top > innerHeight * 0.6) el.scrollIntoView({ block: 'start' }); });
  return undefined;
}

async function navigate(page: Page, surface: string, detail: boolean, decisionJob?: string): Promise<string | undefined> {
  const mobile = (await page.locator('.m-tab').count()) > 0;
  if (mobile) {
    if (MOBILE_TABS.includes(surface)) await click(page, `.m-tab[data-tab="${surface}"]`);
    else {
      await click(page, '.m-tab[data-tab="more"]');
      await click(page, `[data-more-key="${surface}"]`);
    }
  } else {
    await click(page, `.o-sidebar-item[data-surface="${surface}"]`);
  }
  if (!detail) return undefined;
  // Mobile lists aren't inside .o-frame-list; :visible skips the More screen's rows left in the DOM.
  const row = decisionJob
    ? page.locator(`[data-job-id="${decisionJob}"]`).locator('visible=true').first()
    : page.locator(mobile ? '.o-row:visible, .settings-nav-item:visible' : FIRST_ROW).first();
  if (!(await row.count())) return 'no row for --detail';
  await row.click();
  return undefined;
}

// hydrate() lets the daemon's stored mode beat cr:mode, and a state's first cell seeds it for the rest.
async function setDaemonMode(baseUrl: string, scheme: Scheme): Promise<void> {
  const res = await fetch(`${baseUrl}/api/preferences`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: scheme }),
  });
  if (!res.ok) throw new HarnessError(`could not set daemon mode: ${res.status}`);
}

async function captureCell(
  browser: Browser, baseUrl: string, dir: string, args: Args,
  state: State, viewport: { width: number; height: number }, scheme: Scheme, peerUrl?: string,
): Promise<Cell> {
  const cell: Cell = { id: `${state}-${viewport.width}-${scheme}`, state, width: viewport.width, scheme };
  const context = await browser.newContext({ viewport, colorScheme: scheme });
  // tsx's keepNames helper (see rendered.ts), and the PWA's own mode key, which wins over colorScheme.
  await context.addInitScript('window.__name = (f) => f');
  // Init scripts run in every frame, and a sandboxed one has no storage to write.
  await context.addInitScript(`try { localStorage.setItem('cr:mode', '${scheme}'); } catch {}`);
  if (peerUrl) {
    // Named as a tailnet host would be; both daemons are 127.0.0.1, which would otherwise name them alike.
    const list = JSON.stringify([{ origin: new URL(baseUrl).origin, name: 'Mac mini' }, { origin: new URL(peerUrl).origin, name: 'Build box' }]);
    await context.addInitScript(`try { localStorage.setItem('outpost:backends:v1', ${JSON.stringify(list)}); } catch {}`);
  }
  const held: Route[] = [];
  const settlesOffline = state === 'loading' || state === 'error';
  // Proxied until the page has hydrated, then closed and refused: the peer is seen once, then lost, as a lid closing.
  const dropPeer = Boolean(args.peerOffline && peerUrl && !settlesOffline);
  const peerSockets: WebSocketRoute[] = [];
  let peerDown = false;
  if (dropPeer && peerUrl) {
    const peerOrigin = new URL(peerUrl).origin;
    await context.addInitScript(`try { localStorage.setItem('outpost:active-backend:v1', ${JSON.stringify(peerOrigin)}); } catch {}`);
    const wsOrigin = peerOrigin.replace(/^http/, 'ws');
    await context.routeWebSocket((url) => url.origin === wsOrigin, (ws) => {
      if (peerDown) { ws.close(); return; }
      ws.connectToServer();
      peerSockets.push(ws);
    });
  }
  if (state === 'loading') {
    await context.route('**/api/**', (route) => { held.push(route); });
    await context.routeWebSocket(/.*/, () => {});
  } else if (state === 'error') {
    await context.route('**/api/**', (route) => route.fulfill({ status: 500, body: 'error' }));
    await context.routeWebSocket(/.*/, (ws) => ws.close());
  }
  if (isDecisionState(state)) await routeDecisions(context, state, args.decisionKind);
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  page.on('console', (m) => {
    // The held and 500'd requests are this harness's own doing; anything else the page logs still counts.
    if (m.type() !== 'error' || (settlesOffline && m.text().startsWith('Failed to load resource'))) return;
    consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(e.message));
  try {
    if (!settlesOffline) await setDaemonMode(baseUrl, scheme);
    await page.goto(baseUrl, { waitUntil: settlesOffline ? 'domcontentloaded' : 'networkidle' });
    cell.error = await navigate(page, args.surface, args.detail, args.decisions ? KIND_JOB[args.decisionKind] : undefined);
    if (isDecisionState(state) && !cell.error) cell.error = await decisionInteraction(page, state, cell.scheme);
    if (args.open && !cell.error) {
      // The detail pane paints its transcript after the row click resolves, so wait for the target rather than count it.
      const target = page.locator(args.open).locator('visible=true').first();
      try {
        await target.click({ timeout: 5000 });
      } catch {
        cell.error = `no match for --open ${args.open}`;
      }
      // Whatever opened may still be fetching its content; it marks itself aria-busy until it lands.
      await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'), undefined, { timeout: 5000 }).catch(() => {});
    }
    if (settlesOffline) await page.waitForTimeout(500);
    // A sandboxed frame (the file viewer's HTML page) may never report idle; an opened overlay already said it landed.
    else if (args.open) await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    else await page.waitForLoadState('networkidle');
    if (dropPeer) {
      peerDown = true;
      for (const ws of peerSockets) await ws.close().catch(() => {});
      // Three refused reconnects take the notify socket to `failed`, which the bar reads as Offline.
      try {
        await page.waitForFunction(() => document.getElementById('staleness')?.textContent?.includes(' offline'), undefined, { timeout: 15_000 });
      } catch {
        cell.error = 'peer never read as offline';
      }
    }
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const mode = await page.evaluate(() => document.documentElement.dataset.mode);
    if (mode !== scheme) throw new HarnessError(`rendered data-mode=${mode}, expected ${scheme}`);
    const fonts = await page.evaluate(fontScan);
    cell.probes = {
      overflow: await page.evaluate(overflowScan),
      overlap: await page.evaluate(overlapScan),
      fontFamilies: fonts.used,
      allowedFamilies: fonts.allowed,
      console: consoleErrors,
    };
    const out = resolveOutputPath(undefined, dir);
    writePngAtomic(out, await page.screenshot());
    cell.shot = basename(out);
  } catch (e) {
    cell.error = e instanceof HarnessError ? e.message : `capture failed: ${(e as Error).message.split('\n')[0]}`;
  } finally {
    await Promise.all(held.map((r) => r.abort().catch(() => {})));
    await context.close();
  }
  return cell;
}

async function stopDaemon(daemon: DaemonHandle | undefined): Promise<void> {
  if (!daemon) return;
  const { exitCode, signalCode } = daemon.process;
  if (exitCode === null && signalCode === null) await daemon.stop();
  rmSync(daemon.runtimeDir, { recursive: true, force: true });
}

async function captureState(browser: Browser, dir: string, args: Args, state: State): Promise<Cell[]> {
  const variant = MOCKUP_STATES.includes(state) ? 'decisions-mockup' : isDecisionState(state) ? 'decisions' : state === 'empty' ? 'empty' : state === 'long-text' ? 'long-text' : 'default';
  const seed = seedOpts(variant);
  const peerSeed = args.peer ? seedOpts(variant) : undefined;
  let daemon: DaemonHandle | undefined;
  let peer: DaemonHandle | undefined;
  try {
    try {
      daemon = await startDaemon(seed.opts);
      // The page is served by `daemon`, so only the peer has to accept that origin.
      if (peerSeed) {
        const extraEnv = { ...peerSeed.opts.extraEnv, OUTPOST_PEER_ORIGINS: new URL(daemon.baseUrl).origin };
        peer = await startDaemon({ ...peerSeed.opts, extraEnv });
      }
    } catch (e) {
      throw new HarnessError(`test daemon failed to boot: ${(e as Error).message}`);
    }
    const cells: Cell[] = [];
    for (const vp of VIEWPORTS) for (const scheme of SCHEMES) cells.push(await captureCell(browser, daemon.baseUrl, dir, args, state, vp, scheme, peer?.baseUrl));
    return cells;
  } finally {
    await stopDaemon(peer);
    await stopDaemon(daemon);
    seed.cleanup();
    peerSeed?.cleanup();
  }
}

function gitHead(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function markdown(m: { surface: string; detail: boolean; open: string; head: string; worktree: string; cells: Cell[]; states: readonly State[] }): string {
  const out = [`# ui:matrix — ${m.surface}${m.detail ? ' detail' : ''}${m.open ? ` open ${m.open}` : ''}`, '', `worktree ${m.worktree} · head ${m.head} · ${new Date().toISOString()}`];
  for (const state of m.states) {
    out.push('', `## ${state}`, '');
    for (const c of m.cells.filter((x) => x.state === state)) {
      out.push(c.shot ? `![${c.id} — ${c.state} ${c.width} ${c.scheme}](/api/screenshots/${c.shot})` : `\`${c.id}\`: ${c.error}`);
    }
  }
  const notes = m.cells.flatMap((c) => {
    const p = c.probes;
    if (!p) return [];
    // A captured cell can still carry an error (no row for --detail); image lines have no room for it.
    const caveat = c.error ? [`note: ${c.error}`] : [];
    const foreign = p.fontFamilies.filter((f) => !p.allowedFamilies.includes(f));
    const consoleCounts = new Map<string, number>();
    for (const msg of p.console) consoleCounts.set(msg.slice(0, 120), (consoleCounts.get(msg.slice(0, 120)) ?? 0) + 1);
    const parts = [
      ...caveat,
      ...p.overflow.map((r) => `${r.rule} ${r.locator}`),
      ...p.overlap.map((r) => `overlap ${r.locator} (${r.detail})`),
      ...(foreign.length ? [`fonts outside tokens: ${foreign.join(', ')}`] : []),
      ...[...consoleCounts].map(([msg, n]) => `console${n > 1 ? ` ×${n}` : ''}: ${msg}`),
    ];
    return parts.length ? [`- \`${c.id}\` — ${parts.join('; ')}`] : [];
  });
  out.push('', '## probes', '', ...(notes.length ? notes : ['none']));
  return out.join('\n');
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const dir = process.env.OUTPOST_SCREENSHOTS_DIR ?? join(process.env.OUTPOST_RUNTIME_DIR ?? join(homedir(), '.outpost'), 'screenshots');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let browser: Browser;
  try {
    browser = await chromium.launch();
  } catch (e) {
    throw new HarnessError(`chromium failed to launch (try npx playwright install chromium): ${(e as Error).message}`);
  }
  const cells: Cell[] = [];
  try {
    for (const state of statesFor(args)) cells.push(...await captureState(browser, dir, args, state));
  } finally {
    await browser.close();
  }
  const manifest = { surface: args.surface, detail: args.detail, open: args.open, head: gitHead(), worktree: process.cwd(), cells };
  const md = markdown({ ...manifest, states: statesFor(args) });
  // One capture serves both readers: the manifest for code.review-visual, the markdown for the gate.
  console.log(args.json ? JSON.stringify({ ...manifest, markdown: md }, null, 2) : md);
  return cells.every((c) => c.shot) ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof UsageError) console.error(`ui:matrix: ${e.message}\n${USAGE}`);
    else console.error(`ui:matrix: ${e instanceof HarnessError ? e.message : (e as Error).stack}`);
    process.exit(2);
  },
);
