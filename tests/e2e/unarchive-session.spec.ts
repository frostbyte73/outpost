import { mkdirSync } from 'node:fs';
import type { APIRequestContext } from '@playwright/test';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';

const SESSION_ID = '66666666-6666-6666-6666-666666666666';
const TEST_CWD = '/tmp/outpost-e2e-unarchive';
const SEED_JSONL = JSON.stringify({
  type: 'summary', sessionId: SESSION_ID, cwd: TEST_CWD,
  timestamp: new Date(0).toISOString(), summary: 'seeded unarchive session',
}) + '\n';

test.use({
  daemonOpts: {
    fixturePath: DEFAULT_FIXTURE,
    initialProjects: [{ cwd: TEST_CWD, sessions: [{ id: SESSION_ID, jsonl: SEED_JSONL }] }],
  },
});

test.beforeAll(() => {
  mkdirSync(TEST_CWD, { recursive: true });
});

async function archivedFlag(request: APIRequestContext, baseUrl: string): Promise<boolean | undefined | null> {
  const { projects } = await (await request.get(`${baseUrl}/api/sessions`)).json() as
    { projects: { sessions: { id: string; archived?: boolean }[] }[] };
  const s = projects.flatMap((p) => p.sessions).find((x) => x.id === SESSION_ID);
  return s ? !!s.archived : null;
}

async function archive(request: APIRequestContext, baseUrl: string): Promise<void> {
  await expect.poll(() => archivedFlag(request, baseUrl)).toBe(false);
  expect((await request.post(`${baseUrl}/api/sessions/${SESSION_ID}/archive`)).status()).toBe(204);
  expect(await archivedFlag(request, baseUrl)).toBe(true);
}

test('POST /api/sessions/:id/unarchive brings an archived session back, and it can be archived again', async ({ daemon, outpostPage }) => {
  const { request } = outpostPage;
  await archive(request, daemon.baseUrl);

  expect((await request.post(`${daemon.baseUrl}/api/sessions/${SESSION_ID}/unarchive`)).status()).toBe(204);
  expect(await archivedFlag(request, daemon.baseUrl)).toBe(false);

  expect((await request.post(`${daemon.baseUrl}/api/sessions/${SESSION_ID}/archive`)).status()).toBe(204);
  expect(await archivedFlag(request, daemon.baseUrl)).toBe(true);

  const missing = await request.post(`${daemon.baseUrl}/api/sessions/77777777-7777-7777-7777-777777777777/unarchive`);
  expect(missing.status()).toBe(404);
});

test('the sessions list shows archived sessions behind a toggle, and Unarchive restores one', async ({ daemon, outpostPage: page }) => {
  await archive(page.request, daemon.baseUrl);
  await page.reload();
  await page.locator('.o-sidebar-item[data-surface="sessions"]').click();
  const card = page.locator(`.sess-card[data-session-id="${SESSION_ID}"]`);
  const toggle = page.locator('.sess-archived-toggle');
  await expect(toggle).toHaveText('Show archived · 1');
  await expect(card).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveText('Hide archived');
  await expect(page.locator('.sess-group-label', { hasText: 'Archived' })).toBeVisible();
  await card.click();

  const unarchive = page.locator('.sv-header-unarchive');
  await expect(unarchive).toBeVisible();
  await expect(page.locator('.sv-header-archive')).toBeHidden();
  await unarchive.click();

  await expect(unarchive).toBeHidden();
  await expect(page.locator('.sv-header-archive')).toBeVisible();
  expect(await archivedFlag(page.request, daemon.baseUrl)).toBe(false);
  // Nothing left to reveal, so the toggle goes away.
  await expect(toggle).toBeHidden();
});

test.describe('mobile', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the session menu offers Unarchive for an archived session', async ({ daemon, outpostPage: page }) => {
    await archive(page.request, daemon.baseUrl);
    await page.goto(`${daemon.baseUrl}/?session=${SESSION_ID}`);
    await expect(page.locator('.mh-session-title')).toHaveText('Seeded unarchive session', { timeout: 10_000 });

    await page.locator('#header [data-action="menu"]').tap();
    await expect(page.locator('.mh-menu-item[data-action="archive"]')).toHaveCount(0);
    await page.locator('.mh-menu-item[data-action="unarchive"]').tap();

    await expect.poll(() => archivedFlag(page.request, daemon.baseUrl)).toBe(false);
    await page.locator('#header [data-action="menu"]').tap();
    await expect(page.locator('.mh-menu-item[data-action="archive"]')).toBeVisible();
  });
});
