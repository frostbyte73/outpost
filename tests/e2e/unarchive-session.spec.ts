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
