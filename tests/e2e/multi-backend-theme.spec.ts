import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';
import { startDaemon, type DaemonHandle } from './harness/daemon.js';

// Each daemon keeps its own theme; light/dark mode is the device's and survives a switch.

const dirs: string[] = [];
let alpha: DaemonHandle;
let bravo: DaemonHandle;

async function setTheme(daemon: DaemonHandle, theme: string) {
  const res = await fetch(`${daemon.baseUrl}/api/preferences`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ theme }),
  });
  expect(res.ok).toBe(true);
}

test.beforeAll(async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'outpost-e2e-theme-home-'));
  const homeB = mkdtempSync(join(tmpdir(), 'outpost-e2e-theme-home-'));
  dirs.push(homeA, homeB);
  // A fresh HOME, so neither daemon relinks the real ~/.claude/skills.
  alpha = await startDaemon({ fixturePath: DEFAULT_FIXTURE, extraEnv: { HOME: homeA } });
  // The page is served by alpha, so only bravo has to accept alpha's origin.
  bravo = await startDaemon({
    fixturePath: DEFAULT_FIXTURE,
    extraEnv: { HOME: homeB, OUTPOST_PEER_ORIGINS: new URL(alpha.baseUrl).origin },
  });
  await setTheme(alpha, 'almanac');
  await setTheme(bravo, 'plasma');
});

test.afterAll(async () => {
  await bravo?.stop();
  await alpha?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('switching workspaces switches the theme and leaves the mode', async ({ page }) => {
  const list = JSON.stringify([{ origin: new URL(alpha.baseUrl).origin }, { origin: new URL(bravo.baseUrl).origin, name: 'bravo' }]);
  await page.addInitScript((value) => localStorage.setItem('outpost:backends:v1', value), list);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(alpha.baseUrl);
  await page.locator('.o-sidebar-item[data-surface="cockpit"]').click();

  const html = page.locator('html');
  const buttons = page.locator('.o-ws-btn');
  await expect(html).toHaveAttribute('data-theme', 'almanac');
  const mode = await html.getAttribute('data-mode');
  expect(mode).toBeTruthy();

  await page.keyboard.press('ControlOrMeta+2');
  await expect(buttons.nth(1)).toHaveAttribute('aria-current', 'true');
  await expect(html).toHaveAttribute('data-theme', 'plasma');
  await expect(html).toHaveAttribute('data-mode', mode!);

  await page.keyboard.press('ControlOrMeta+1');
  await expect(buttons.nth(0)).toHaveAttribute('aria-current', 'true');
  await expect(html).toHaveAttribute('data-theme', 'almanac');
  await expect(html).toHaveAttribute('data-mode', mode!);
});
