import { describe, it, expect, afterEach } from 'vitest';
import { request as httpRequest } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '../../src/server.js';
import { registerAuthorDraftRoutes } from '../../src/routes/author-drafts.js';
import { WorkEngine } from '../../src/work/engine.js';
import { JobQueue } from '../../src/work/work-queue.js';
import type { ActionStep, JobRecord } from '../../src/work/work-types.js';
import { freePort } from '../e2e/harness/port.js';

const hasD2 = (() => { try { execFileSync('d2', ['--version']); return true; } catch { return false; } })();

function send(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: string; type?: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json' } },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, type: res.headers['content-type'] }));
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

let server: Server | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

const output = JSON.stringify({
  slug: 'space-game',
  files: [{ path: 'docs/projects/space-game/architecture.md', content: '# Arch\n\n```d2\na -> b\n```\n' }],
});

async function start(extra: Partial<ActionStep> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'author-drafts-routes-'));
  const queue = new JobQueue(dir);
  const engine = new WorkEngine({
    queue,
    sessionManager: { spawnDetached() {}, sendTurn() {}, isWorking() { return false; }, sendOrResume() {}, close: async () => {} } as never,
    worktreeManager: { provision: async () => ({ path: dir }), get: () => undefined } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry: {
      getAction: (name: string) => ({ frontmatter: { outpost: { runner: 'claude', ...(name === 'arch.design' ? { conversational: true } : {}) } } }),
      gatedFor: () => undefined, listActions: () => [],
    } as never,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1000,
    writeSystemPrompt: () => {},
  });
  const step: ActionStep = {
    id: 's1', type: 'action', title: 'Design', description: '', goal: 'g', action: 'arch.design', inputs: {},
    state: 'waiting', sessionId: 'sess-1', conversational: true, workspace: { kind: 'none' }, createdAt: 1000, updatedAt: 1000,
    authorDraft: { version: 2, output, at: 1000 }, ...extra,
  };
  const job: JobRecord = { id: 'job-1', source: 'manual', title: 't', description: 'd', state: 'executing', steps: [step], createdAt: 1000, updatedAt: 1000 };
  queue.upsert(job);
  const port = await freePort();
  server = new Server({ httpPort: port, heartbeatMs: 0 });
  registerAuthorDraftRoutes(server, { jobQueue: queue, engine });
  await server.listen();
  return { port, queue };
}

const stepOf = (queue: JobQueue) => queue.get('job-1')!.steps[0] as ActionStep;
const approve = '/api/work/jobs/job-1/steps/s1/approve-draft';

describe('approve-draft', () => {
  it('resolves the step with the approved version', async () => {
    const { port, queue } = await start();
    const res = await send(port, 'POST', approve, { version: 2 });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).job.id).toBe('job-1');
    expect(stepOf(queue)).toMatchObject({ state: 'resolved', output });
  });

  it('refuses a stale version and leaves the step alone', async () => {
    const { port, queue } = await start();
    const res = await send(port, 'POST', approve, { version: 1 });
    expect(res.status).toBe(409);
    expect(res.body).toMatch(/v2 is newer/);
    expect(stepOf(queue).state).toBe('waiting');
  });

  it('refuses a version ahead of the stored draft', async () => {
    const { port, queue } = await start();
    expect((await send(port, 'POST', approve, { version: 3 })).status).toBe(409);
    expect(stepOf(queue).state).toBe('waiting');
  });

  it('refuses a settled step', async () => {
    const { port } = await start({ state: 'resolved' });
    expect((await send(port, 'POST', approve, { version: 2 })).status).toBe(409);
  });

  it('requires an integer version', async () => {
    const { port } = await start();
    const res = await send(port, 'POST', approve, { version: '2' });
    expect(res.status).toBe(400);
    expect(res.body).toBe('version (integer) required');
  });

  it('404s an unknown step', async () => {
    const { port } = await start();
    expect((await send(port, 'POST', '/api/work/jobs/job-1/steps/nope/approve-draft', { version: 2 })).status).toBe(404);
  });
});

describe('draft-diagram', () => {
  it.skipIf(!hasD2)('renders the n-th diagram of the current draft', async () => {
    const { port } = await start();
    const res = await send(port, 'GET', '/api/work/jobs/job-1/steps/s1/draft-diagram/0.svg?theme=plasma');
    expect(res.status).toBe(200);
    expect(res.type).toBe('image/svg+xml');
    expect(res.body).toContain('<svg');
  });

  it('404s a diagram the draft does not have', async () => {
    const { port } = await start();
    expect((await send(port, 'GET', '/api/work/jobs/job-1/steps/s1/draft-diagram/5.svg')).status).toBe(404);
  });

  it('404s a step with no draft', async () => {
    const { port } = await start({ authorDraft: undefined });
    expect((await send(port, 'GET', '/api/work/jobs/job-1/steps/s1/draft-diagram/0.svg')).status).toBe(404);
  });
});
