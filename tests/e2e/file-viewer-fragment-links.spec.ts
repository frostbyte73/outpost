import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';

// A #link in the framed page adds history the parent can't see; closing the viewer must unwind it,
// or the mobile shell's next history.go() lands on a frame entry and its back stack wedges.
const SESSION_ID = '55555555-5555-5555-5555-555555555555';
const TEST_CWD = '/tmp/outpost-e2e-fragment-links';
const TOC = join(TEST_CWD, 'docs', 'toc.html');
const section = (n: number) => `<h2 id="s${n}">Section ${n}</h2><div style="height:1500px"></div>`;
const TOC_HTML = `<!doctype html><title>Report</title><nav><a href="#s1">One</a> <a href="#s2">Two</a> <a href="#s3">Three</a></nav>${[1, 2, 3].map(section).join('')}`;

const now = new Date().toISOString();
const usage = { input_tokens: 5, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const SEED_JSONL = [
  { type: 'summary', sessionId: SESSION_ID, cwd: TEST_CWD, timestamp: now, summary: 'fragment links' },
  {
    type: 'assistant', timestamp: now,
    message: { id: 'msg_toc', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_toc', name: 'Write', input: { file_path: TOC, content: TOC_HTML } }], model: 'claude-opus-4-7', usage },
  },
  { type: 'user', timestamp: now, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_toc', content: 'ok' }] } },
].map((l) => JSON.stringify(l)).join('\n') + '\n';

// The daemon links its actions into $HOME/.claude/skills at boot
const HOME = mkdtempSync(join(tmpdir(), 'outpost-e2e-fragment-home-'));

test.use({
  daemonOpts: {
    fixturePath: DEFAULT_FIXTURE,
    initialProjects: [{ cwd: TEST_CWD, sessions: [{ id: SESSION_ID, jsonl: SEED_JSONL }] }],
    extraEnv: { HOME },
  },
});

test.beforeAll(() => {
  mkdirSync(join(TEST_CWD, 'docs'), { recursive: true });
  writeFileSync(TOC, TOC_HTML);
});

const index = (page: Page) => page.evaluate(() => (window as unknown as { navigation: { currentEntry: { index: number } } }).navigation.currentEntry.index);
// page.goBack waits for a main-frame navigation, which a traversal inside the frame never makes
const back = (page: Page) => page.evaluate(() => history.back());
const viewer = (page: Page) => page.locator('dialog.file-viewer');
const frame = (page: Page) => page.frameLocator('.file-viewer-frame');

async function openToc(page: Page) {
  await page.locator(`button.file-link[data-file-path="${TOC}"]`).first().click();
  await expect(frame(page).locator('#s1')).toBeAttached({ timeout: 10_000 });
}

test.describe('mobile', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test.beforeEach(async ({ daemon, outpostPage: page }) => {
    await page.goto(`${daemon.baseUrl}/?session=${SESSION_ID}`);
    await expect(page.locator('.mh-session-title')).toBeVisible({ timeout: 10_000 });
  });

  test('closing after #links leaves one back press popping the session view', async ({ outpostPage: page }) => {
    const before = await index(page);
    await openToc(page);
    await frame(page).locator('a[href="#s1"]').click();
    await frame(page).locator('a[href="#s3"]').click();
    await expect(frame(page).locator('#s3')).toBeInViewport();
    await page.locator('[data-file-close]').click();
    await expect(viewer(page)).toBeHidden();
    await expect.poll(() => index(page)).toBe(before);
    await back(page);
    await expect(page.locator('.mh-session-title')).toBeHidden();
  });

  test('back walks the frame’s anchors, then closes the viewer, then pops the session view', async ({ outpostPage: page }) => {
    await openToc(page);
    await frame(page).locator('a[href="#s3"]').click();
    await expect(frame(page).locator('#s3')).toBeInViewport();
    await back(page);
    await expect(frame(page).locator('#s3')).not.toBeInViewport();
    await expect(viewer(page)).toBeVisible();
    await back(page);
    await expect(viewer(page)).toBeHidden();
    await expect(page.locator('.mh-session-title')).toBeVisible();
    await back(page);
    await expect(page.locator('.mh-session-title')).toBeHidden();
  });
});

test.describe('mobile without the Navigation API', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // Every mobile popstate passes through the hold check, so it must not touch the missing API
  test('back still pops the session view, and the viewer opens with inert links', async ({ daemon, outpostPage: page }) => {
    await page.addInitScript(() => Object.defineProperty(window, 'navigation', { value: undefined }));
    await page.goto(`${daemon.baseUrl}/?session=${SESSION_ID}`);
    await expect(page.locator('.mh-session-title')).toBeVisible({ timeout: 10_000 });
    await openToc(page);
    await frame(page).locator('a[href="#s3"]').click();
    await expect(frame(page).locator('#s3')).not.toBeInViewport();
    await page.locator('[data-file-close]').click();
    await expect(viewer(page)).toBeHidden();
    await back(page);
    await expect(page.locator('.mh-session-title')).toBeHidden();
  });
});

test('desktop: closing after a #link returns history to where it was, every time', async ({ outpostPage: page }) => {
  await page.locator('.o-sidebar-item[data-surface="sessions"]').click();
  await page.locator(`.sess-card[data-session-id="${SESSION_ID}"]`).click();
  const before = await index(page);
  // The first close leaves its held entry ahead as forward history, which must not block the next open
  for (let i = 0; i < 2; i++) {
    await openToc(page);
    await frame(page).locator('a[href="#s3"]').click();
    await expect(frame(page).locator('#s3')).toBeInViewport();
    await page.locator('[data-file-close]').click();
    await expect(viewer(page)).toBeHidden();
    await expect.poll(() => index(page)).toBe(before);
  }
});
