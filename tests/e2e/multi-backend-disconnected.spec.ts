import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';
import { startDaemon, type DaemonHandle } from './harness/daemon.js';

// A backend that drops off keeps its cached workspace but goes read-only with a last-seen time,
// while the other workspace stays live; restarting it on the same port makes it writable again.

function seedRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'outpost-e2e-ro-'));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-q', '-m', 'init']);
  return repo;
}

function gatedJob(id: string, title: string, repoCwd: string) {
  const now = Date.now();
  return {
    id, source: 'manual', title, description: '', state: 'executing',
    steps: [{
      id: `${id}-step`, type: 'orchestrated', controller: 'code.orchestrate-pr', title: 'Spec it', description: '',
      workspace: { kind: 'writable', repoCwd, branch: `outpost/${id}` }, goal: 'g', inputs: {},
      phase: 'spec', state: 'gate_pending_approval',
      gate: { draft: '## Spec\n', question: 'Approve the spec?', requestedAt: now },
      artifacts: { spec: '## Spec\n' },
      dispatches: [], inbox: [], roundsSpent: 1, consecutiveSelfRounds: 0, createdAt: now, updatedAt: now,
    }],
    createdAt: now, updatedAt: now,
  };
}

const dirs: string[] = [];
let alpha: DaemonHandle;
let bravo: DaemonHandle;

test.beforeAll(async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'outpost-e2e-ro-home-'));
  const homeB = mkdtempSync(join(tmpdir(), 'outpost-e2e-ro-home-'));
  const repoA = seedRepo();
  const repoB = seedRepo();
  dirs.push(homeA, homeB, repoA, repoB);
  alpha = await startDaemon({
    fixturePath: DEFAULT_FIXTURE,
    initialJobs: [gatedJob('ro-alpha', 'Alpha release checklist', repoA)],
    extraEnv: { HOME: homeA },
  });
  bravo = await startDaemon({
    fixturePath: DEFAULT_FIXTURE,
    initialJobs: [gatedJob('ro-bravo', 'Bravo migration', repoB)],
    extraEnv: { HOME: homeB, OUTPOST_PEER_ORIGINS: new URL(alpha.baseUrl).origin },
  });
});

test.afterAll(async () => {
  await bravo?.stop();
  await alpha?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('a dropped backend goes read-only with a last-seen time and recovers on restart', async ({ page }) => {
  const list = JSON.stringify([{ origin: new URL(alpha.baseUrl).origin }, { origin: new URL(bravo.baseUrl).origin, name: 'bravo' }]);
  await page.addInitScript((value) => localStorage.setItem('outpost:backends:v1', value), list);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(alpha.baseUrl);
  await page.locator('.o-sidebar-item[data-surface="cockpit"]').click();

  const board = page.locator('.ckb-view');
  const bar = page.locator('#staleness');
  const html = page.locator('html');
  const approve = (jobId: string) => page.locator(`.ckb-item[data-row-key="job:${jobId}"] [data-orc-action="approve-gate"]`);
  const open = async (jobId: string) => {
    const row = page.locator(`.ckb-item[data-row-key="job:${jobId}"]`);
    if (!(await approve(jobId).isVisible())) await row.locator('.ckb-title').click();
    await expect(approve(jobId)).toBeVisible();
  };
  const pointerEvents = (jobId: string) => approve(jobId).evaluate((el) => getComputedStyle(el).pointerEvents);

  await page.keyboard.press('ControlOrMeta+2');
  await expect(board).toContainText('Bravo migration');
  await open('ro-bravo');
  await expect(bar).toBeHidden();
  expect(await pointerEvents('ro-bravo')).not.toBe('none');

  await bravo.stop();
  await expect(bar).toBeVisible({ timeout: 10_000 });
  await expect(bar).toHaveText(/^bravo (offline|reconnecting) · last seen /);
  await expect(html).toHaveAttribute('data-readonly', '');
  await expect(board).toContainText('Bravo migration');
  expect(await pointerEvents('ro-bravo')).toBe('none');

  await page.keyboard.press('ControlOrMeta+1');
  await expect(board).toContainText('Alpha release checklist');
  await expect(bar).toBeHidden();
  await expect(html).not.toHaveAttribute('data-readonly', /.*/);
  await open('ro-alpha');
  expect(await pointerEvents('ro-alpha')).not.toBe('none');

  await bravo.restart();
  await page.keyboard.press('ControlOrMeta+2');
  await expect(html).not.toHaveAttribute('data-readonly', /.*/, { timeout: 15_000 });
  await expect(bar).toBeHidden();
  await open('ro-bravo');
  expect(await pointerEvents('ro-bravo')).not.toBe('none');
});
