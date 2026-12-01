import { mkdirSync } from 'node:fs';
import { test, expect, openSessionAtCwd } from './harness/browser.js';

const TEST_CWD = '/tmp/outpost-e2e-meter-session-id';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test.beforeAll(() => {
  mkdirSync(TEST_CWD, { recursive: true });
});

test('tapping the session id in the meter breakdown copies it and keeps the panel open', async ({ daemon, outpostPage, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: daemon.baseUrl });
  await openSessionAtCwd(outpostPage, daemon, TEST_CWD);
  await expect(outpostPage.locator('.sv-composer')).toBeVisible({ timeout: 10_000 });

  await outpostPage.locator('.sv-meter-region .meter').tap();
  const breakdown = outpostPage.locator('.meter-breakdown');
  await expect(breakdown).toHaveAttribute('aria-hidden', 'false');
  const value = outpostPage.locator('.meter-sid-value');
  await expect(value).toHaveText(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const sid = (await value.textContent())!;

  await outpostPage.locator('.meter-sid').tap();
  await expect(outpostPage.locator('.meter-sid-hint')).toHaveText('copied');
  await expect(breakdown).toHaveAttribute('aria-hidden', 'false');
  expect(await outpostPage.evaluate(() => navigator.clipboard.readText())).toBe(sid);

  // Anywhere else in the breakdown still closes it.
  await outpostPage.locator('.meter-breakdown-head').first().tap();
  await expect(breakdown).toHaveAttribute('aria-hidden', 'true');
});
