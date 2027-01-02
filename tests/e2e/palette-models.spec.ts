import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';
import type { Page } from '@playwright/test';
import type { DaemonHandle } from './harness/daemon.js';

const TEST_CWD = '/tmp/outpost-e2e-palette-models';
const ARGV_LOG = join(mkdtempSync(join(tmpdir(), 'outpost-e2e-palette-argv-')), 'argv.jsonl');

// The mock claude's initialize reply lists `opus` (an alias) and `claude-mythos-5-2` (pinned),
// standing in for what the SDK's supportedModels() returns for a real account.
test.use({
  viewport: { width: 390, height: 844 },
  daemonOpts: { fixturePath: DEFAULT_FIXTURE, extraEnv: { OUTPOST_TEST_ARGV_LOG: ARGV_LOG } },
});

test.beforeAll(() => {
  mkdirSync(TEST_CWD, { recursive: true });
});

async function openPaletteAtCwd(outpostPage: Page, daemon: DaemonHandle): Promise<void> {
  const res = await outpostPage.request.post(`${daemon.baseUrl}/api/projects`, { data: { cwd: TEST_CWD } });
  if (!res.ok()) throw new Error(`POST /api/projects failed: ${res.status()}`);
  await outpostPage.evaluate(async () => {
    // @ts-expect-error — globalThis helper from app.js test instrumentation
    await globalThis.__outpostRefreshSessions?.();
  });
  await outpostPage.locator('#m-fab').click();
  await outpostPage.locator('.search-row', { hasText: TEST_CWD }).first().click();
}

test('a model the account offers beyond the built-in list reaches the spawned CLI', async ({ daemon, outpostPage }) => {
  await openPaletteAtCwd(outpostPage, daemon);
  const select = outpostPage.locator('#p-model');
  await expect(select.locator('optgroup[label="Pinned versions"] option')).toHaveText(['Mythos 5.2']);
  await expect(select.locator('optgroup[label="Latest"] option')).toHaveText(['Opus 5.5 (latest)']);

  await select.selectOption('claude-mythos-5-2');
  await outpostPage.locator('#p-prompt').fill('hello mythos');
  await outpostPage.locator('.p-launch-btn[data-launch="session"]').click();

  await expect.poll(() => {
    try { return readFileSync(ARGV_LOG, 'utf8'); } catch { return ''; }
  }, { timeout: 10_000 }).toMatch(/"--model(=|",")claude-mythos-5-2"/);
});

test('the built-in aliases stay when the daemon cannot list models', async ({ daemon, outpostPage }) => {
  await outpostPage.route('**/api/runtimes/claude/models*', (route) => route.fulfill({ status: 502, body: 'no claude' }));
  await openPaletteAtCwd(outpostPage, daemon);
  const select = outpostPage.locator('#p-model');
  await expect(select.locator('option')).toHaveText(['Default', 'Fable', 'Opus', 'Sonnet', 'Haiku']);
});
