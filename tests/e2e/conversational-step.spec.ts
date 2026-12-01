import { mkdtempSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { test, expect } from './harness/browser.js';
import { startDaemon, type DaemonHandle } from './harness/daemon.js';

// A conversational step's card: the live conversation, the newest draft, and Approve.

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolvePath(__dirname, 'fixtures', 'simple-text-response.jsonl');
const SEED_JSONL = readFileSync(resolvePath(__dirname, 'fixtures', 'seeded-session.jsonl'), 'utf8')
  .replaceAll('2026-06-10T', `${new Date().toISOString().slice(0, 10)}T`);

const JOB_ID = 'cvs-job-1';
const STEP_ID = 'cvs-step-1';
const FAILED_JOB_ID = 'cvs-job-2';
const FAILED_ID = 'cvs-step-2';
const SESSION = '66666666-6666-6666-6666-666666666666';
const STALE = 'draft v2 is stale; v3 is current';

const DRAFT = {
  slug: 'space-game',
  summary: 'Desktop only, two weekends',
  files: [
    { path: 'docs/projects/space-game/brief.md', content: '# Space game\n\n## Problem\n\nNo time to play.\n\n```d2\na -> b\n```\n' },
    { path: 'docs/projects/space-game/features.json', content: JSON.stringify({ features: [{ id: 'F1', category: 'core', description: 'Fly the ship', steps: ['open', 'fly'] }] }) },
  ],
};

function seedJob(cwd: string) {
  const now = Date.now();
  return {
    id: JOB_ID, source: 'manual', title: 'Space game', description: '', state: 'executing',
    steps: [{
      id: STEP_ID, type: 'action', action: 'project.shape', title: 'Shape the brief', description: '',
      goal: 'g', inputs: {}, state: 'waiting', workspace: { kind: 'readonly', repoCwd: cwd },
      sessionId: SESSION, conversational: true,
      authorDraft: { version: 2, output: JSON.stringify(DRAFT), at: now },
      createdAt: now, updatedAt: now,
    }],
    createdAt: now, updatedAt: now,
  };
}

// Settled without anyone approving it. Tracked hides cancelled steps outright, so a failure is the
// visible case of "terminal but never approved" (replan_requested renders the same way).
function failedJob() {
  const now = Date.now();
  return {
    id: FAILED_JOB_ID, source: 'manual', title: 'Old game', description: '', state: 'executing',
    steps: [{
      id: FAILED_ID, type: 'action', action: 'project.shape', title: 'Shape it first', description: '',
      goal: 'g', inputs: {}, state: 'waiting', failure: { reason: 'session died', at: now },
      workspace: { kind: 'none' }, conversational: true,
      authorDraft: { version: 1, output: JSON.stringify(DRAFT), at: now },
      createdAt: now, updatedAt: now,
    }],
    createdAt: now, updatedAt: now,
  };
}

const seededTest = test.extend<{ daemon: DaemonHandle }>({
  daemon: async ({}, use) => {
    const repo = mkdtempSync(join(tmpdir(), 'outpost-e2e-cvs-'));
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '--allow-empty', '-q', '-m', 'init']);
    const handle = await startDaemon({
      fixturePath: FIXTURE,
      initialProjects: [{ cwd: repo, sessions: [{ id: SESSION, jsonl: SEED_JSONL }] }],
      initialJobs: [seedJob(repo), failedJob()],
    });
    await use(handle);
    await handle.stop();
  },
});

// The approve route answers 409 with a plain-text reason; this stands in for a newer draft
// landing while the user read v2.
async function stubStaleApprove(page: Page): Promise<{ bodies: unknown[] }> {
  const bodies: unknown[] = [];
  await page.route(`**/api/work/jobs/${JOB_ID}/steps/${STEP_ID}/approve-draft`, async (route) => {
    bodies.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, contentType: 'text/plain', body: STALE });
  });
  return { bodies };
}

// The card names the step, and an action-bound session takes no runtime or mode: no header, no
// toolbar row — not even an empty one.
async function expectBareConversation(convo: ReturnType<Page['locator']>) {
  await expect(convo.locator('.sv-host.sv-bare')).toHaveCount(1);
  await expect(convo.locator('.sv-header')).toBeHidden();
  await expect(convo.locator('.sv-toolbar')).toBeHidden();
}

async function expectCard(page: Page, step: ReturnType<Page['locator']>) {
  await expect(step.locator('.ad-convo .sv-composer')).toBeVisible();
  await expectBareConversation(step.locator('.ad-convo'));
  const pane = step.locator('.ad-pane');
  await expect(pane).toHaveClass(/\bis-approvable\b/);
  await expect(pane.locator('.ad-head')).toContainText('Draft v2');
  await expect(pane.locator('.ad-head')).toContainText('Desktop only, two weekends');
  await expect(pane.locator('[role="tab"]', { hasText: 'brief.md' })).toHaveAttribute('aria-selected', 'true');
  await expect(pane.locator('.ad-panel:not([hidden]) h1')).toHaveText('Space game');
  await expect(pane.locator('.ad-panel:not([hidden]) h2')).toHaveText('Problem');
  await expect(pane.locator('.ad-panel:not([hidden]) img[data-diagram-url]'))
    .toHaveAttribute('data-diagram-url', `/api/work/jobs/${JOB_ID}/steps/${STEP_ID}/draft-diagram/0.svg`);
  await pane.locator('[role="tab"]', { hasText: 'features.json' }).click();
  await expect(pane.locator('.ad-panel:not([hidden]) table')).toContainText('Fly the ship');
  await pane.locator('[role="tab"]', { hasText: 'brief.md' }).click();
  // The take-the-wheel toggle is the server's 409 on a conversational step, so it never shows.
  await expect(step.locator('[data-step-action="take-wheel"]')).toHaveCount(0);
  await expect(step.locator('[data-step-action="resume"], [data-step-action="resolve"]')).toHaveCount(0);
  const approve = pane.getByRole('button', { name: 'Approve draft v2' });
  await expect(approve).toBeEnabled();
  return approve;
}

async function expectStaleRefusal(page: Page, step: ReturnType<Page['locator']>) {
  const stub = await stubStaleApprove(page);
  const approve = await expectCard(page, step);
  const refetch = page.waitForRequest((r) => r.method() === 'GET' && new URL(r.url()).pathname === `/api/work/jobs/${JOB_ID}`);
  await approve.click();
  await refetch;
  expect(stub.bodies).toEqual([{ version: 2 }]);
  await expect(step.locator('.ad-pane .work-error')).toHaveText(STALE);
  await expect(approve).toBeEnabled();
}

seededTest.describe('desktop', () => {
  seededTest('the card shows the conversation, the draft and a working Approve', async ({ outpostPage }) => {
    await outpostPage.locator('.o-sidebar-item[data-surface="tracked"]').click();
    await outpostPage.locator(`.lr-row[data-job-id="${JOB_ID}"]`).click();
    const step = outpostPage.locator(`.tl-step[data-step-id="${STEP_ID}"]`);
    await expectStaleRefusal(outpostPage, step);
    await expect(outpostPage.locator('.o-focus-card .o-focus-title')).toHaveText('Draft v2 ready');
  });

  seededTest('the cockpit board offers the draft, not a Done', async ({ outpostPage }) => {
    await outpostPage.locator('.o-sidebar-item[data-surface="cockpit"]').click();
    const row = outpostPage.locator(`.ckb-item[data-row-key="job:${JOB_ID}"]`);
    await expect(row).toContainText('Draft v2 ready');
    await row.locator('.ckb-title').click();
    await outpostPage.keyboard.press('a');
    const body = row.locator('.ckb-body');
    await expect(body.getByRole('button', { name: 'Approve draft v2' })).toBeEnabled();
    await expect(body.locator('[data-composer="session-done"]')).toHaveCount(0);
  });

  // Each message the user sends flips the step to `running` until Claude's turn ends; the body
  // must keep the same live session view through that, with Approve held off.
  seededTest('the cockpit body keeps its conversation while Claude replies', async ({ outpostPage }) => {
    await outpostPage.locator('.o-sidebar-item[data-surface="cockpit"]').click();
    const row = outpostPage.locator(`.ckb-item[data-row-key="job:${JOB_ID}"]`);
    await row.locator('.ckb-title').click();
    await outpostPage.keyboard.press('a');
    const body = row.locator('.ckb-body');
    const session = body.locator('.ad-convo .ckb-session');
    await expect(session.locator('.sv-composer')).toBeVisible();
    await expectBareConversation(body.locator('.ad-convo'));
    // The split answers to its own width, not the window's: this board column is narrow, so it
    // stacks like a phone does, and only a wide one sets the two side by side.
    const below = async () => {
      const c = (await body.locator('.ad-convo').boundingBox())!;
      const p = (await body.locator('.ad-pane').boundingBox())!;
      return p.y >= c.y + c.height - 1;
    };
    expect(await below()).toBe(true);
    await body.locator('.ad-split').evaluate((el) => { (el as HTMLElement).style.width = '960px'; });
    await expect.poll(below).toBe(false);
    await body.locator('.ad-split').evaluate((el) => { (el as HTMLElement).style.width = ''; });
    await session.evaluate((el) => { (el as HTMLElement).dataset.marker = 'first-mount'; });

    // The 409 makes the pane refetch the job; the refetch is where the turn shows up as running.
    await stubStaleApprove(outpostPage);
    await outpostPage.route(`**/api/work/jobs/${JOB_ID}`, async (route) => {
      const res = await route.fetch();
      const data = await res.json();
      for (const s of data.job.steps) if (s.id === STEP_ID) { s.state = 'running'; s.updatedAt = Date.now() + 60_000; }
      data.job.updatedAt = Date.now() + 60_000;
      await route.fulfill({ response: res, json: data });
    });
    await body.getByRole('button', { name: 'Approve draft v2' }).click();

    await expect(body.getByRole('button', { name: 'Approve draft v2' })).toBeDisabled();
    await expect(session).toHaveAttribute('data-marker', 'first-mount');
    await expect(session.locator('.sv-composer')).toBeVisible();
  });

  // The conversation is mounted inline among other cards: its archive/promote hotkeys must only
  // fire while focus is inside it, or ⌘⇧E anywhere on the page archives the conversation.
  seededTest('the inline conversation keeps its hotkeys to itself', async ({ outpostPage }) => {
    const hits: string[] = [];
    await outpostPage.route(`**/api/sessions/${SESSION}/archive`, async (route) => {
      hits.push('archive');
      await route.continue();
    });
    await outpostPage.route(`**/api/work/jobs/from-session/${SESSION}`, async (route) => {
      hits.push('promote');
      await route.continue();
    });
    await outpostPage.locator('.o-sidebar-item[data-surface="tracked"]').click();
    await outpostPage.locator(`.lr-row[data-job-id="${JOB_ID}"]`).click();
    const step = outpostPage.locator(`.tl-step[data-step-id="${STEP_ID}"]`);
    await expect(step.locator('.ad-convo .sv-composer')).toBeVisible();
    await outpostPage.locator('.tk-title').click();
    await outpostPage.keyboard.press('ControlOrMeta+Shift+E');
    await outpostPage.keyboard.press('ControlOrMeta+Shift+P');
    await outpostPage.waitForTimeout(300);
    expect(hits).toEqual([]);
    await expect(step.locator('.ad-convo .sv-composer')).toBeVisible();
  });

  seededTest('a live conversation offers the plan editor Cancel, and cancelling it ends the step', async ({ outpostPage }) => {
    await outpostPage.locator('.o-sidebar-item[data-surface="tracked"]').click();
    await outpostPage.locator(`.lr-row[data-job-id="${JOB_ID}"]`).click();
    await outpostPage.locator('[data-job-action="toggle-edit-plan"]').click();
    const tools = outpostPage.locator(`.step-edit-tools[data-step-id="${STEP_ID}"]`);
    await expect(tools.locator('[data-step-action="edit-step"]')).toBeDisabled();
    const cancel = tools.locator('[data-step-action="cancel-step"]');
    await expect(cancel).toBeEnabled();
    await cancel.click();
    await expect(outpostPage.locator(`.tl-step[data-step-id="${STEP_ID}"]`)).toHaveCount(0);
  });

  seededTest('a failed step shows its last draft, not an approved one', async ({ outpostPage }) => {
    await outpostPage.locator('.o-sidebar-item[data-surface="tracked"]').click();
    await outpostPage.locator(`.lr-row[data-job-id="${FAILED_JOB_ID}"]`).click();
    const step = outpostPage.locator(`.tl-step[data-step-id="${FAILED_ID}"]`);
    await expect(step.locator('.ad-head')).toContainText('Last draft v1');
    await expect(step.locator('.ad-head')).not.toContainText('Approved');
    await expect(step.locator('[data-author-draft="approve"]')).toHaveCount(0);
  });
});

seededTest.describe('mobile', () => {
  seededTest.use({ viewport: { width: 390, height: 844 } });

  seededTest('the same card stacks the draft under the conversation', async ({ outpostPage }) => {
    await outpostPage.locator('.m-tab[data-tab="tracked"]').click();
    await outpostPage.locator(`.lr-row[data-job-id="${JOB_ID}"]`).click();
    const step = outpostPage.locator(`.m-tk-mount .tl-step[data-step-id="${STEP_ID}"]`);
    await expectStaleRefusal(outpostPage, step);
    const convo = await step.locator('.ad-convo').boundingBox();
    const pane = await step.locator('.ad-pane').boundingBox();
    expect(pane!.y).toBeGreaterThanOrEqual(convo!.y + convo!.height - 1);
  });
});
