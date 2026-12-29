import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';
import { startDaemon, type DaemonHandle } from './harness/daemon.js';

// Two daemons, each its own workspace: the cockpit shows only the active one's jobs, and the rail
// badges only the other one's.

function seedRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'outpost-e2e-ws-'));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-q', '-m', 'init']);
  return repo;
}

// A spec gate waiting on the user: one decide item in that backend's cockpit inbox.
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
  const homeA = mkdtempSync(join(tmpdir(), 'outpost-e2e-ws-home-'));
  const homeB = mkdtempSync(join(tmpdir(), 'outpost-e2e-ws-home-'));
  const repoA = seedRepo();
  const repoB = seedRepo();
  dirs.push(homeA, homeB, repoA, repoB);
  // A fresh HOME, so neither daemon relinks the real ~/.claude/skills.
  alpha = await startDaemon({
    fixturePath: DEFAULT_FIXTURE,
    initialJobs: [gatedJob('ws-alpha', 'Alpha release checklist', repoA)],
    extraEnv: { HOME: homeA },
  });
  // The page is served by alpha, so only bravo has to accept alpha's origin.
  bravo = await startDaemon({
    fixturePath: DEFAULT_FIXTURE,
    initialJobs: [gatedJob('ws-bravo', 'Bravo migration', repoB)],
    extraEnv: { HOME: homeB, OUTPOST_PEER_ORIGINS: new URL(alpha.baseUrl).origin },
  });
});

test.afterAll(async () => {
  await bravo?.stop();
  await alpha?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('switching workspaces swaps the cockpit and moves the badge', async ({ page }) => {
  const list = JSON.stringify([{ origin: new URL(alpha.baseUrl).origin }, { origin: new URL(bravo.baseUrl).origin, name: 'bravo' }]);
  await page.addInitScript((value) => localStorage.setItem('outpost:backends:v1', value), list);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(alpha.baseUrl);
  await page.locator('.o-sidebar-item[data-surface="cockpit"]').click();

  const buttons = page.locator('.o-ws-btn');
  const board = page.locator('.ckb-view');
  await expect(buttons).toHaveCount(2);
  await expect(buttons.nth(0)).toHaveAttribute('aria-current', 'true');
  await expect(buttons.nth(1).locator('.o-ws-badge')).toHaveText('1');
  await expect(buttons.nth(0).locator('.o-ws-badge')).toHaveCount(0);
  await expect(board).toContainText('Alpha release checklist');
  await expect(board).not.toContainText('Bravo migration');

  await page.keyboard.press('ControlOrMeta+2');
  await expect(buttons.nth(1)).toHaveAttribute('aria-current', 'true');
  await expect(board).toContainText('Bravo migration');
  await expect(board).not.toContainText('Alpha release checklist');
  await expect(buttons.nth(0).locator('.o-ws-badge')).toHaveText('1');
  await expect(buttons.nth(1).locator('.o-ws-badge')).toHaveCount(0);

  await page.keyboard.press('ControlOrMeta+1');
  await expect(buttons.nth(0)).toHaveAttribute('aria-current', 'true');
  await expect(board).toContainText('Alpha release checklist');
});
