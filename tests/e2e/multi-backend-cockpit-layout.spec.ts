import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';
import { startDaemon, type DaemonHandle } from './harness/daemon.js';

// A workspace switch leaves each cockpit as it was: its columns and the rows the user had open.

const dirs: string[] = [];
let alpha: DaemonHandle;
let bravo: DaemonHandle;
const JOB_ID = 'ckl-job-1';

function seedJob(repoCwd: string) {
  const now = Date.now();
  return {
    id: JOB_ID, source: 'manual', title: 'Keep the cockpit open', description: '', state: 'executing',
    steps: [{
      id: 'ckl-step-1', type: 'orchestrated', controller: 'code.orchestrate-pr', title: 'Fix the switch', description: '',
      workspace: { kind: 'writable', repoCwd, branch: 'outpost/ckl-step-1' }, goal: 'g', inputs: {},
      phase: 'spec', state: 'running', artifacts: {}, dispatches: [], inbox: [], roundsSpent: 1, consecutiveSelfRounds: 0,
      createdAt: now, updatedAt: now,
    }],
    createdAt: now, updatedAt: now,
  };
}

async function setLayout(daemon: DaemonHandle, cockpitLayout: unknown) {
  const res = await fetch(`${daemon.baseUrl}/api/preferences`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cockpitLayout }),
  });
  expect(res.ok).toBe(true);
}

test.beforeAll(async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'outpost-e2e-ckl-home-'));
  const homeB = mkdtempSync(join(tmpdir(), 'outpost-e2e-ckl-home-'));
  const repo = mkdtempSync(join(tmpdir(), 'outpost-e2e-ckl-repo-'));
  dirs.push(homeA, homeB, repo);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '--allow-empty', '-q', '-m', 'init']);
  // A fresh HOME, so neither daemon relinks the real ~/.claude/skills.
  alpha = await startDaemon({ fixturePath: DEFAULT_FIXTURE, extraEnv: { HOME: homeA }, initialJobs: [seedJob(repo)] });
  bravo = await startDaemon({
    fixturePath: DEFAULT_FIXTURE,
    extraEnv: { HOME: homeB, OUTPOST_PEER_ORIGINS: new URL(alpha.baseUrl).origin },
  });
  await setLayout(alpha, { columns: [{ width: 0.34, sections: ['jobs'] }, { width: 0.33, sections: ['other'] }, { width: 0.33, sections: ['sessions'] }], pinned: {} });
  await setLayout(bravo, { columns: [{ width: 1, sections: ['sessions', 'jobs', 'other'] }], pinned: {} });
});

test.afterAll(async () => {
  await bravo?.stop();
  await alpha?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('switching workspaces and back keeps the layout and the open rows', async ({ page }) => {
  const list = JSON.stringify([{ origin: new URL(alpha.baseUrl).origin }, { origin: new URL(bravo.baseUrl).origin, name: 'bravo' }]);
  await page.addInitScript((value) => localStorage.setItem('outpost:backends:v1', value), list);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(alpha.baseUrl);
  await page.locator('.o-sidebar-item[data-surface="cockpit"]').click();

  const columns = page.locator('.ckb-column:visible');
  const job = page.locator(`.ckb-item[data-row-key="job:${JOB_ID}"]`);
  await expect(columns).toHaveCount(3);
  await job.locator('.ckb-caret').click();
  await expect(job.locator('.ckb-body')).toBeVisible();

  await page.keyboard.press('ControlOrMeta+2');
  await expect(page.locator('.o-ws-btn').nth(1)).toHaveAttribute('aria-current', 'true');
  await expect(columns).toHaveCount(1);
  await expect(job).toHaveCount(0);

  await page.keyboard.press('ControlOrMeta+1');
  await expect(columns).toHaveCount(3);
  await expect(job.locator('.ckb-body')).toBeVisible();
  await expect(job.locator('.ckb-caret')).toHaveAttribute('aria-expanded', 'true');
});
