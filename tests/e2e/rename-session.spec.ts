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
