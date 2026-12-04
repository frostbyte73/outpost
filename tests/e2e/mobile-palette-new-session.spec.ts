import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';
import type { Page } from '@playwright/test';
import type { DaemonHandle } from './harness/daemon.js';

const TEST_CWD = '/tmp/outpost-e2e-mobile-palette';
// `@` search lists git-tracked files, so it needs a repo
const GIT_CWD = '/tmp/outpost-e2e-mobile-palette-git';
const STDIN_LOG = join(mkdtempSync(join(tmpdir(), 'outpost-e2e-palette-stdin-')), 'stdin.jsonl');

// The ⌘K palette is the ONLY way to start a session on mobile (the FAB opens it),
// and it routes via nav.select('sessions', id) — which mobile-shell intercepts and
// re-enters through app.js's openSession() with nothing but the id. Every other
// e2e drives __outpostOpenSession({id, cwd}) directly, so that re-entry path is
// untested; this spec covers it end to end at a mobile viewport.
test.use({
  viewport: { width: 390, height: 844 },
  daemonOpts: { fixturePath: DEFAULT_FIXTURE, extraEnv: { OUTPOST_TEST_STDIN_LOG: STDIN_LOG } },
});

test.beforeAll(() => {
  mkdirSync(TEST_CWD, { recursive: true });
  mkdirSync(GIT_CWD, { recursive: true });
  writeFileSync(join(GIT_CWD, 'autocomplete-target.md'), 'x');
  execFileSync('git', ['init', '-q'], { cwd: GIT_CWD });
  execFileSync('git', ['add', 'autocomplete-target.md'], { cwd: GIT_CWD });
});

async function openPaletteAtCwd(outpostPage: Page, daemon: DaemonHandle, cwd = TEST_CWD): Promise<void> {
  const res = await outpostPage.request.post(`${daemon.baseUrl}/api/projects`, { data: { cwd } });
  if (!res.ok()) throw new Error(`POST /api/projects failed: ${res.status()}`);
  await outpostPage.evaluate(async () => {
    // @ts-expect-error — globalThis helper from app.js test instrumentation
    await globalThis.__outpostRefreshSessions?.();
  });
  await outpostPage.locator('#m-fab').click();
  await outpostPage.locator('.search-row', { hasText: cwd }).first().click();
}

async function waitConnected(outpostPage: Page): Promise<void> {
  await expect(outpostPage.locator('.sv-composer')).toBeVisible({ timeout: 10_000 });
  await outpostPage.waitForFunction(
    () => document.documentElement.getAttribute('data-conn') === 'connected',
    undefined,
    { timeout: 10_000 },
  );
}

test('a session launched from the mobile palette carries its cwd to the daemon', async ({ daemon, outpostPage }) => {
  await openPaletteAtCwd(outpostPage, daemon);
  await outpostPage.locator('#p-prompt').fill('hello from the palette');
  await outpostPage.locator('.p-launch-btn[data-launch="session"]').click();
  await waitConnected(outpostPage);

  const transcript = outpostPage.locator('.sv-transcript-inner');
  await expect(transcript).not.toContainText('cwd required');
  // The optimistic prompt must survive: an existing-session open re-seeds the
  // transcript from disk, which for a brand-new session is empty.
  await expect(transcript).toContainText('hello from the palette');
});

test('a file attached in the palette rides the first message', async ({ daemon, outpostPage }) => {
  await openPaletteAtCwd(outpostPage, daemon);
  await outpostPage.locator('.p-attach-input').setInputFiles([
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('remember the milk') },
  ]);
  await expect(outpostPage.locator('.p-attachments')).toContainText('notes.txt');

  // Track carries only text, so it refuses rather than dropping the file.
  const trayError = outpostPage.locator('.p-attachments .sv-attachment-error');
  await outpostPage.locator('.p-launch-btn[data-launch="track"]').click();
  await expect(trayError).toContainText('remove them to track it');
  await outpostPage.locator('.p-launch-btn[data-launch="schedule"]').click();
  await expect(trayError).toContainText('remove them to schedule it');

  await outpostPage.locator('#p-prompt').fill('read this');
  await outpostPage.locator('.p-launch-btn[data-launch="session"]').click();
  await waitConnected(outpostPage);

  const sent = outpostPage.locator('.msg.user').last();
  await expect(sent).toContainText('read this');
  await expect(sent).toContainText('notes.txt');

  await expect.poll(() => { try { return readFileSync(STDIN_LOG, 'utf8'); } catch { return ''; } }).toContain('notes.txt');
  const line = readFileSync(STDIN_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .find((m) => m.type === 'user' && JSON.stringify(m).includes('notes.txt'));
  // No image, so the turn goes as a plain string rather than content blocks.
  expect(line.message.content).toMatch(/^read this\n\n\[Attached file: (\S+notes\.txt) \(text\/plain, 17 B\)\]$/);
});

// A 1×1 PNG: enough for the browser to decode, so it goes as an image
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==', 'base64');

test('the palette tray survives a trip back to the project list, even mid-preparation', async ({ daemon, outpostPage }) => {
  // Hold image decoding until the test says so, so "still preparing" is a state, not a race
  await outpostPage.evaluate(() => {
    const decode = window.createImageBitmap.bind(window);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    (window as unknown as { __releaseDecode: () => void }).__releaseDecode = release;
    window.createImageBitmap = (async (...args: Parameters<typeof createImageBitmap>) => { await gate; return decode(...args); }) as typeof createImageBitmap;
  });
  await openPaletteAtCwd(outpostPage, daemon);
  await outpostPage.locator('.p-attach-input').setInputFiles([
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('remember the milk') },
    { name: 'pixel.png', mimeType: 'image/png', buffer: PIXEL },
  ]);
  const tray = outpostPage.locator('.p-attachments');
  await expect(tray).toContainText('notes.txt');
  await expect(tray.locator('.sv-attachment-busy')).toHaveCount(1);

  // Send waits for the photo rather than going without it.
  await outpostPage.locator('.p-launch-btn[data-launch="session"]').click();
  await expect(tray.locator('.sv-attachment-error')).toContainText('Still preparing');
  await expect(outpostPage.locator('#p-prompt')).toBeVisible();

  await outpostPage.locator('.p-mobile-btn[data-mact="back"]').click();
  await outpostPage.locator('.search-row', { hasText: TEST_CWD }).first().click();
  await outpostPage.evaluate(() => (window as unknown as { __releaseDecode: () => void }).__releaseDecode());

  // The photo finished after the tray was rebuilt, and shows up in the new one.
  await expect(tray.locator('img')).toHaveCount(1);
  await expect(tray.locator('.sv-attachment-busy')).toHaveCount(0);
  await expect(tray).toContainText('notes.txt');

  await outpostPage.locator('.p-launch-btn[data-launch="session"]').click();
  await waitConnected(outpostPage);
  const sent = outpostPage.locator('.msg.user').last();
  await expect(sent.locator('img.msg-attachment-thumb')).toHaveCount(1);
  await expect(sent).toContainText('notes.txt');
});

test('closing the palette drops what was attached', async ({ daemon, outpostPage }) => {
  await openPaletteAtCwd(outpostPage, daemon);
  await outpostPage.locator('.p-attach-input').setInputFiles([
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('x') },
  ]);
  await expect(outpostPage.locator('.p-attachments')).toContainText('notes.txt');
  await outpostPage.locator('.p-mobile-btn[data-mact="close"]').click();
  await outpostPage.locator('#m-fab').click();
  await outpostPage.locator('.search-row', { hasText: TEST_CWD }).first().click();
  await expect(outpostPage.locator('.p-attachments')).toBeHidden();
});

test('the prompt autocompletes / commands and @ files', async ({ daemon, outpostPage }) => {
  await openPaletteAtCwd(outpostPage, daemon, GIT_CWD);
  const prompt = outpostPage.locator('#p-prompt');
  const panel = outpostPage.locator('#p-autocomplete');

  await prompt.pressSequentially('/');
  await expect(panel.locator('.ac-item').first()).toBeVisible();

  await prompt.fill('');
  await prompt.pressSequentially('read @autocomplete-tar');
  const hit = panel.locator('.ac-item', { hasText: 'autocomplete-target.md' });
  await expect(hit).toBeVisible();
  await hit.dispatchEvent('mousedown');
  await expect(prompt).toHaveValue(/^read @\S*autocomplete-target\.md/);
  await expect(panel).toBeHidden();
});
