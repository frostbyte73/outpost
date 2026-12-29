import { mkdtempSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { test, expect } from './harness/browser.js';
import { startDaemon, type DaemonHandle } from './harness/daemon.js';

// A daemon killed mid-approval comes back with the card and the write draft as they were, both still approvable.

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolvePath(__dirname, 'fixtures', 'tool-use-mcp-write-allow.jsonl');
const SEED_JSONL = readFileSync(resolvePath(__dirname, 'fixtures', 'seeded-session.jsonl'), 'utf8')
  .replaceAll('2026-06-10T', `${new Date().toISOString().slice(0, 10)}T`);
const SESSION = '77777777-7777-7777-7777-777777777777';
const PUSH = { id: 'c1', label: 'push', bash: 'git push -u origin rp/branch' };

function jobOf(repo: string) {
  const now = Date.now();
  return {
    id: 'rp-job', source: 'manual', title: 'Restart', description: '', state: 'executing',
    steps: [{
      id: 'rp-step', type: 'orchestrated', controller: 'code.orchestrate-pr',
      title: 'Push', description: '', goal: 'Push rp/branch',
      workspace: { kind: 'writable', repoCwd: repo, branch: 'rp/branch' }, baseBranch: 'main',
      dispatches: [], inbox: [], roundsSpent: 1, consecutiveSelfRounds: 0,
      state: 'gate_pending_approval', sessionId: 'rp-step-session', phase: 'implement',
      drafts: [{
        id: 'd1', action: 'code.orchestrate-pr', raisedBy: { kind: 'controller' }, summary: 'Push rp/branch',
        calls: [PUSH], requestedAt: now,
      }],
      createdAt: now, updatedAt: now,
    }],
    createdAt: now, updatedAt: now,
  };
}

async function pending(page: Page, d: DaemonHandle) {
  return (await (await page.request.get(`${d.baseUrl}/api/sessions`)).json()).pending as Record<string, unknown>[];
}

async function draft(page: Page, d: DaemonHandle) {
  return (await (await page.request.get(`${d.baseUrl}/api/work/jobs/rp-job`)).json()).job.steps[0].drafts[0];
}

async function openSession(page: Page, d: DaemonHandle) {
  await page.goto(d.baseUrl);
  await page.evaluate((id) => {
    // @ts-expect-error — test hook from app.js
    globalThis.__outpostOpenSession?.({ id });
  }, SESSION);
  await expect(page.locator('.sv-composer')).toBeVisible({ timeout: 10_000 });
}

test('a pending approval and an unapproved write draft survive a crash and stay actionable', async ({ page }) => {
  const repo = mkdtempSync(join(tmpdir(), 'outpost-e2e-restart-'));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '--allow-empty', '-q', '-m', 'init']);
  let daemon = await startDaemon({
    fixturePath: FIXTURE,
    initialProjects: [{ cwd: repo, sessions: [{ id: SESSION, jsonl: SEED_JSONL.replaceAll('/tmp/seeded-project', repo) }] }],
    initialJobs: [jobOf(repo)],
  });
  try {
    await openSession(page, daemon);
    await page.locator('.sv-composer').click();
    await page.keyboard.type('do the thing');
    await page.keyboard.press('Enter');
    await expect(page.getByText(/incident_update/i).first()).toBeVisible({ timeout: 10_000 });
    const [before] = await pending(page, daemon);
    expect(before).toBeDefined();

    const runtimeDir = daemon.runtimeDir;
    await daemon.kill();
    daemon = await startDaemon({ fixturePath: FIXTURE, runtimeDir });

    const after = await pending(page, daemon);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      approvalId: before!.approvalId, toolInput: before!.toolInput, enqueuedAt: before!.enqueuedAt, restored: true,
    });
    const restoredDraft = await draft(page, daemon);
    expect(restoredDraft).toMatchObject({ id: 'd1', calls: [PUSH] });
    expect(restoredDraft.approvedAt).toBeUndefined();

    await openSession(page, daemon);
    await expect(page.locator('.approval-restored-note').first()).toBeVisible({ timeout: 10_000 });
    await page.locator('button.approve').first().click();
    await expect(page.getByText(/^done$/).first()).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await pending(page, daemon)).length, { timeout: 5_000 }).toBe(0);

    const accepted = await page.request.post(`${daemon.baseUrl}/api/work/jobs/rp-job/steps/rp-step/drafts/d1/accept`, { data: { calls: [PUSH] } });
    expect(accepted.ok()).toBe(true);
    await expect.poll(async () => (await draft(page, daemon)).approvedAt, { timeout: 5_000 }).toBeDefined();
  } finally {
    await daemon.stop();
  }
});
