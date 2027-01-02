import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, openSessionAtCwd } from './harness/browser.js';
import type { Page } from '@playwright/test';

const __dirname = dirname(fileURLToPath(import.meta.url));

const TEST_CWD = '/tmp/outpost-e2e-rail-model';
const logs = mkdtempSync(join(tmpdir(), 'outpost-e2e-rail-model-'));
const ARGV_LOG = join(logs, 'argv.jsonl');
const CONTROL_LOG = join(logs, 'control.jsonl');
// Waits for input after each reply, so the process is still live when the model switches
const FIXTURE = resolvePath(__dirname, 'fixtures', 'two-turn.jsonl');

test.use({
  daemonOpts: { fixturePath: FIXTURE, extraEnv: { OUTPOST_TEST_ARGV_LOG: ARGV_LOG, OUTPOST_TEST_CONTROL_LOG: CONTROL_LOG } },
});

test.beforeAll(() => {
  mkdirSync(TEST_CWD, { recursive: true });
});

const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };

async function send(page: Page, text: string): Promise<void> {
  const composer = page.locator('.sv-composer');
  await expect(composer).toBeVisible({ timeout: 10_000 });
  await composer.fill(text);
  await composer.press('Enter');
}

test('switching the model in the rail reaches the live CLI and survives a respawn', async ({ daemon, outpostPage: page }) => {
  await openSessionAtCwd(page, daemon, TEST_CWD);
  await send(page, 'first');
  await expect(page.locator('.msg.assistant').last()).toContainText('hello back');

  await page.locator('.o-sidebar-item[data-surface="sessions"]').click();
  const picker = page.locator('.rail-model select');
  await expect(picker).toBeVisible();
  await expect(picker.locator('optgroup[label="Pinned versions"] option')).toHaveText(['Mythos 5.2']);
  await picker.selectOption('claude-mythos-5-2');

  await expect.poll(() => read(CONTROL_LOG), { timeout: 10_000 }).toContain('"subtype":"set_model","model":"claude-mythos-5-2"');

  // An interrupt ends the process; the next turn resumes on a new one, which must start on the switched model
  const spawnsBefore = read(ARGV_LOG).trim().split('\n').length;
  // Waits out the interrupt's grace period, or "second" would reach the old process first
  await page.evaluate(async () => {
    // @ts-expect-error — test hooks from src/pwa/test-hooks.js
    const exited = globalThis.__outpostWaitWsMsg((m: { type: string }) => m.type === 'daemon_proc_exit');
    // @ts-expect-error — test hooks from src/pwa/test-hooks.js
    globalThis.__outpostSendWs({ type: 'interrupt' });
    await exited;
  });
  await send(page, 'second');
  await expect.poll(() => read(ARGV_LOG).trim().split('\n').slice(spawnsBefore).join('\n'), { timeout: 15_000 })
    .toMatch(/"--model(=|",")claude-mythos-5-2"/);
});

test('a switch back to Default hands the live CLI no model', async ({ daemon, outpostPage: page }) => {
  await openSessionAtCwd(page, daemon, TEST_CWD);
  await send(page, 'first');
  await expect(page.locator('.msg.assistant').last()).toContainText('hello back');
  await page.locator('.o-sidebar-item[data-surface="sessions"]').click();
  const picker = page.locator('.rail-model select');
  await picker.selectOption('claude-mythos-5-2');
  await expect.poll(() => read(CONTROL_LOG)).toContain('"model":"claude-mythos-5-2"');
  await picker.selectOption('');
  // The SDK omits `model` to mean the default
  await expect.poll(() => read(CONTROL_LOG).trim().split('\n').at(-1)).toBe('{"subtype":"set_model"}');
});
