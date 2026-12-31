import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, DEFAULT_FIXTURE } from './harness/browser.js';
import { startDaemon, type DaemonHandle } from './harness/daemon.js';

// An open cockpit session lands back at its newest message after a round trip through another workspace.

const SESSION = '66666666-6666-6666-6666-666666666666';

function seedRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'outpost-e2e-wsscroll-'));
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-q', '-m', 'init']);
  return repo;
}

function longTranscript(cwd: string): string {
  const day = new Date().toISOString().slice(0, 10);
  const lines = [JSON.stringify({ type: 'summary', summary: 'Long chat' })];
  for (let i = 0; i < 40; i++) {
    const ts = `${day}T10:${String(i).padStart(2, '0')}:00Z`;
    lines.push(JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content: `question ${i}` }, cwd }));
    lines.push(JSON.stringify({
      type: 'assistant', timestamp: ts,
      message: {
        id: `msg_${i}`, role: 'assistant', model: 'claude-opus-4-7',
        content: [{ type: 'text', text: `answer ${i}\n\n${'Some longer paragraph text. '.repeat(12)}` }],
        usage: { input_tokens: 5, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }));
  }
  return lines.join('\n') + '\n';
}

const dirs: string[] = [];
let alpha: DaemonHandle;
let bravo: DaemonHandle;

test.beforeAll(async () => {
  const homeA = mkdtempSync(join(tmpdir(), 'outpost-e2e-wsscroll-home-'));
  const homeB = mkdtempSync(join(tmpdir(), 'outpost-e2e-wsscroll-home-'));
  const repoA = seedRepo();
  dirs.push(homeA, homeB, repoA);
  alpha = await startDaemon({
    fixturePath: DEFAULT_FIXTURE,
    initialProjects: [{ cwd: repoA, sessions: [{ id: SESSION, jsonl: longTranscript(repoA) }] }],
    extraEnv: { HOME: homeA },
  });
  bravo = await startDaemon({
    fixturePath: DEFAULT_FIXTURE,
    extraEnv: { HOME: homeB, OUTPOST_PEER_ORIGINS: new URL(alpha.baseUrl).origin },
  });
});

test.afterAll(async () => {
  await bravo?.stop();
  await alpha?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('an open cockpit session stays at its newest message across a workspace switch', async ({ page }) => {
  const list = JSON.stringify([{ origin: new URL(alpha.baseUrl).origin }, { origin: new URL(bravo.baseUrl).origin, name: 'bravo' }]);
  await page.addInitScript((value) => localStorage.setItem('outpost:backends:v1', value), list);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(alpha.baseUrl);
  await page.locator('.o-sidebar-item[data-surface="cockpit"]').click();

  const session = page.locator(`.ckb-item[data-row-key="session:${SESSION}"]`);
  await session.locator('.ckb-caret').click();
  const transcript = session.locator('.sv-transcript');
  await expect(transcript).toContainText('answer 39');
  const gap = () => transcript.evaluate((t) => t.scrollHeight - t.scrollTop - t.clientHeight);
  await expect.poll(gap).toBeLessThan(40);
  expect(await transcript.evaluate((t) => t.scrollHeight > t.clientHeight * 2)).toBe(true);

  await page.keyboard.press('ControlOrMeta+2');
  await expect(page.locator('.o-ws-btn').nth(1)).toHaveAttribute('aria-current', 'true');
  await expect(session).toHaveCount(0);

  await page.keyboard.press('ControlOrMeta+1');
  await expect(transcript).toContainText('answer 39');
  await page.waitForTimeout(1000);
  expect(await gap()).toBeLessThan(40);
});
