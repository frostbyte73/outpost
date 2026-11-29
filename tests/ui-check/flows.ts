import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { resolveOutputPath, writePngAtomic } from '../../src/permissions/screenshot/capture.mjs';
import { probePage, type Violation } from '../../src/permissions/ux-probe/probe.mjs';
import { startDaemon, type DaemonHandle } from '../e2e/harness/daemon.js';
import { HarnessError } from './rendered.js';
import { seedOpts } from './seed.js';

const VIEWPORTS = [{ width: 375, height: 812 }, { width: 1440, height: 900 }];
const MAX_FLOWS = 6;
const MAX_STEPS = 10;
const USAGE = 'usage: npm run ui:flows -- --flows <file.json> [--json]';

type FlowStep = { do: 'click' | 'fill' | 'press' | 'goto'; target?: string; value?: string; key?: string; path?: string; label: string };
type Flow = { name: string; goal?: string; steps: FlowStep[] };
type StepCapture = {
  n: number; label: string; do: FlowStep['do'] | 'land'; width: number;
  shot?: string; error?: string; violations: Violation[]; tabOrder: string[];
};

class UsageError extends Error {}

function parseArgs(argv: string[]): { flowsPath: string; json: boolean } {
  let flowsPath = '';
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--flows') flowsPath = argv[++i] ?? '';
    else if (a === '--json') json = true;
    else throw new UsageError(`unknown argument ${a}`);
  }
  if (!flowsPath) throw new UsageError('--flows is required');
  return { flowsPath, json };
}

function stepError(s: unknown): string | undefined {
  if (!s || typeof s !== 'object') return 'not an object';
  const { do: kind, target, value, key, path, label } = s as Record<string, unknown>;
  if (typeof label !== 'string' || !label) return 'needs a label';
  if (kind === 'click') return typeof target === 'string' ? undefined : 'click needs a target';
  if (kind === 'fill') return typeof target === 'string' && typeof value === 'string' ? undefined : 'fill needs a target and a value';
  if (kind === 'press') return typeof key === 'string' ? undefined : 'press needs a key';
  if (kind === 'goto') return typeof path === 'string' && path.startsWith('/') ? undefined : 'goto needs a path starting with /';
  return `unknown do ${JSON.stringify(kind)}`;
}

function loadFlows(path: string): Flow[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new UsageError(`reading ${path}: ${(e as Error).message}`);
  }
  const flows = (raw as { flows?: unknown })?.flows;
  if (!Array.isArray(flows) || flows.length < 1 || flows.length > MAX_FLOWS) throw new UsageError(`flows must be 1 to ${MAX_FLOWS} entries`);
  flows.forEach((f, i) => {
    if (typeof f?.name !== 'string' || !f.name) throw new UsageError(`flow ${i} needs a name`);
    if (!Array.isArray(f.steps) || f.steps.length < 1 || f.steps.length > MAX_STEPS) throw new UsageError(`flow "${f.name}" must have 1 to ${MAX_STEPS} steps`);
    f.steps.forEach((s: unknown, j: number) => {
      const err = stepError(s);
      if (err) throw new UsageError(`flow "${f.name}" step ${j + 1}: ${err}`);
    });
  });
  return flows as Flow[];
}

async function runStep(page: Page, baseUrl: string, s: FlowStep): Promise<void> {
  if (s.do === 'click') await page.locator(s.target!).first().click({ timeout: 5000 });
  else if (s.do === 'fill') await page.locator(s.target!).first().fill(s.value!, { timeout: 5000 });
  else if (s.do === 'press') await page.keyboard.press(s.key!);
  else await page.goto(baseUrl + s.path!);
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
}

// Each step replays the flow from the start: the keyboard walk presses Tab and Escape, which would
// disturb the state the next step needs. Quadratic in steps, bounded by MAX_STEPS.
async function captureFlow(
  browser: Browser, baseUrl: string, dir: string, axeSource: string, flow: Flow, viewport: { width: number; height: number },
): Promise<StepCapture[]> {
  const out: StepCapture[] = [];
  for (let k = 0; k <= flow.steps.length; k++) {
    const step = flow.steps[k - 1];
    const cap: StepCapture = {
      n: k, label: step?.label ?? 'Landing page', do: step?.do ?? 'land', width: viewport.width, violations: [], tabOrder: [],
    };
    const context = await browser.newContext({ viewport, colorScheme: 'light' });
    // tsx's keepNames helper (see rendered.ts), and the PWA's own mode key, which wins over colorScheme.
    await context.addInitScript('window.__name = (f) => f');
    await context.addInitScript(`localStorage.setItem('cr:mode', 'light')`);
    const page = await context.newPage();
    try {
      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      for (const [j, s] of flow.steps.slice(0, k).entries()) {
        try {
          await runStep(page, baseUrl, s);
        } catch (e) {
          Object.assign(cap, { n: j + 1, label: s.label, do: s.do });
          throw new HarnessError(`step ${j + 1} (${s.label}): ${(e as Error).message.split('\n')[0]}`);
        }
      }
      if (new URL(page.url()).origin !== new URL(baseUrl).origin) throw new HarnessError(`left the app for ${page.url()}`);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const shotPath = resolveOutputPath(undefined, dir);
      writePngAtomic(shotPath, await page.screenshot());
      cap.shot = basename(shotPath);
      Object.assign(cap, await probePage(page, { axeSource }));
    } catch (e) {
      cap.error = e instanceof HarnessError ? e.message : `capture failed: ${(e as Error).message.split('\n')[0]}`;
    } finally {
      await context.close();
    }
    out.push(cap);
    if (cap.error) break;
  }
  return out;
}

function gitHead(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function markdown(m: { head: string; worktree: string; flows: { name: string; steps: StepCapture[] }[] }): string {
  const out = ['# ui:flows', '', `worktree ${m.worktree} · head ${m.head} · ${new Date().toISOString()}`];
  for (const f of m.flows) {
    out.push('', `## ${f.name}`, '');
    for (const s of f.steps) {
      out.push(s.shot ? `![${s.n} ${s.label} — ${s.width}](/api/screenshots/${s.shot})` : `\`${s.n} ${s.label}\` (${s.width}): ${s.error}`);
      for (const v of s.violations) out.push(`- ${v.criterion ?? v.id} ${v.selector}`);
    }
  }
  return out.join('\n');
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const flows = loadFlows(args.flowsPath);
  const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  const dir = process.env.OUTPOST_SCREENSHOTS_DIR ?? join(process.env.OUTPOST_RUNTIME_DIR ?? join(homedir(), '.outpost'), 'screenshots');
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const seed = seedOpts('default');
  let daemon: DaemonHandle | undefined;
  let browser: Browser | undefined;
  const captured: { name: string; goal?: string; steps: StepCapture[] }[] = [];
  try {
    try {
      daemon = await startDaemon(seed.opts);
    } catch (e) {
      throw new HarnessError(`test daemon failed to boot: ${(e as Error).message}`);
    }
    try {
      browser = await chromium.launch();
    } catch (e) {
      throw new HarnessError(`chromium failed to launch (try npx playwright install chromium): ${(e as Error).message}`);
    }
    for (const flow of flows) {
      const steps: StepCapture[] = [];
      for (const vp of VIEWPORTS) steps.push(...await captureFlow(browser, daemon.baseUrl, dir, axeSource, flow, vp));
      captured.push({ name: flow.name, goal: flow.goal, steps });
    }
  } finally {
    await browser?.close();
    if (daemon) {
      const { exitCode, signalCode } = daemon.process;
      if (exitCode === null && signalCode === null) await daemon.stop();
      rmSync(daemon.runtimeDir, { recursive: true, force: true });
    }
    seed.cleanup();
  }

  const manifest = { head: gitHead(), worktree: process.cwd(), flows: captured };
  console.log(args.json ? JSON.stringify({ ...manifest, markdown: markdown(manifest) }, null, 2) : markdown(manifest));
  return captured.every((f) => f.steps.every((s) => s.shot && !s.error)) ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof UsageError) {
      console.error(`ui:flows: ${e.message}\n${USAGE}`);
      process.exit(3);
    }
    console.error(`ui:flows: ${e instanceof HarnessError ? e.message : (e as Error).stack}`);
    process.exit(2);
  },
);
