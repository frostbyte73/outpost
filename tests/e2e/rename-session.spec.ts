import { mkdirSync } from 'node:fs';
import type { APIRequestContext } from '@playwright/test';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';

const SESSION_ID = '44444444-4444-4444-4444-444444444444';
const TEST_CWD = '/tmp/outpost-e2e-rename';
const SEED_JSONL = JSON.stringify({
  type: 'summary', sessionId: SESSION_ID, cwd: TEST_CWD,
  timestamp: new Date(0).toISOString(), summary: 'seeded rename session',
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

async function listedTitle(request: APIRequestContext, baseUrl: string): Promise<string | undefined> {
  const { projects } = await (await request.get(`${baseUrl}/api/sessions`)).json() as
    { projects: { sessions: { id: string; title: string }[] }[] };
  return projects.flatMap((p) => p.sessions).find((s) => s.id === SESSION_ID)?.title;
}

test('PUT /api/sessions/:id/title renames the session, and an empty title resets it', async ({ daemon, outpostPage }) => {
  const { request } = outpostPage;
  await expect.poll(() => listedTitle(request, daemon.baseUrl)).toBe('Seeded rename session');

  const put = await request.put(`${daemon.baseUrl}/api/sessions/${SESSION_ID}/title`, {
    data: { title: '  Release\nprep  ' },
  });
  expect(put.status()).toBe(200);
  expect((await put.json()).title).toBe('Release prep');
  expect(await listedTitle(request, daemon.baseUrl)).toBe('Release prep');

  const reset = await request.put(`${daemon.baseUrl}/api/sessions/${SESSION_ID}/title`, { data: { title: '' } });
  expect(reset.status()).toBe(200);
  expect(await listedTitle(request, daemon.baseUrl)).toBe('Seeded rename session');
});

test('PUT /api/sessions/:id/title refuses bad input and unknown sessions', async ({ daemon, outpostPage }) => {
  const { request } = outpostPage;
  const url = `${daemon.baseUrl}/api/sessions/${SESSION_ID}/title`;
  await expect.poll(() => listedTitle(request, daemon.baseUrl)).toBeDefined();
  expect((await request.put(url, { data: { title: 42 } })).status()).toBe(400);
  expect((await request.put(url, { data: { title: 'x'.repeat(121) } })).status()).toBe(400);
  const missing = await request.put(`${daemon.baseUrl}/api/sessions/55555555-5555-5555-5555-555555555555/title`, {
    data: { title: 'nope' },
  });
  expect(missing.status()).toBe(404);
  expect(await listedTitle(request, daemon.baseUrl)).toBe('Seeded rename session');
});

test('clicking the header title renames the session in place', async ({ daemon, outpostPage: page }) => {
  await expect.poll(() => listedTitle(page.request, daemon.baseUrl)).toBeDefined();
  await page.locator('.o-sidebar-item[data-surface="sessions"]').click();
  await page.locator(`.sess-card[data-session-id="${SESSION_ID}"]`).click();
  const name = page.locator('.sv-header-name');
  await expect(name).toHaveText('Seeded rename session');

  await name.click();
  const input = page.locator('.sv-header-name-input');
  await expect(input).toBeFocused();
  await input.fill('Header rename');
  await input.press('Enter');

  await expect(input).toHaveCount(0);
  await expect(name).toHaveText('Header rename');
  expect(await listedTitle(page.request, daemon.baseUrl)).toBe('Header rename');

  // Escape leaves the title as it was.
  await name.click();
  await input.fill('Not this');
  await input.press('Escape');
  await expect(name).toHaveText('Header rename');
  expect(await listedTitle(page.request, daemon.baseUrl)).toBe('Header rename');
});

test.describe('mobile', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('Rename in the header menu opens the rename sheet; the title itself is not a tap target', async ({ daemon, outpostPage: page }) => {
    await expect.poll(() => listedTitle(page.request, daemon.baseUrl)).toBeDefined();
    await page.goto(`${daemon.baseUrl}/?session=${SESSION_ID}`);
    const title = page.locator('.mh-session-title');
    await expect(title).toHaveText('Seeded rename session', { timeout: 10_000 });

    await title.tap();
    await expect(page.locator('#confirm-sheet')).toHaveCount(0);

    await page.locator('#header [data-action="menu"]').tap();
    await page.locator('.mh-menu-item[data-action="rename"]').tap();
    const input = page.locator('#confirm-sheet .confirm-input');
    await expect(input).toHaveValue('Seeded rename session');
    await input.fill('From my phone');
    await page.locator('#confirm-sheet .confirm-primary').tap();

    await expect(title).toHaveText('From my phone');
    expect(await listedTitle(page.request, daemon.baseUrl)).toBe('From my phone');
  });
});
