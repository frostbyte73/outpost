import { describe, it, expect, afterEach } from 'vitest';
import { request as httpRequest } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '../../src/server.js';
import { registerJobsRoutes } from '../../src/routes/jobs.js';
import { WorkEngine } from '../../src/work/engine.js';
import { InteractiveStore } from '../../src/session/interactive-store.js';
import { JobQueue } from '../../src/work/work-queue.js';
import type { ActionStep, JobRecord } from '../../src/work/work-types.js';
import { freePort } from '../e2e/harness/port.js';

function call(port: number, method: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.on('error', reject);
    req.end();
  });
}

let server: Server | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

const gated = { alwaysAllow: [], alwaysAllowBashPatterns: [], alwaysAllowMcpPatterns: [], alwaysAllowPathPatterns: [] };
const actionRegistry = {
  getAction(name: string) {
    const outpost = name === 'project.elaborate' ? { runner: 'claude', projectModel: { levels: ['L3'], gate: 'L3', writes: [] } } : { runner: 'claude' };
    return { frontmatter: { outpost }, gated };
  },
  gatedFor() { return gated; },
  listActions() { return []; },
} as never;

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'steer-routes-'));
  const queue = new JobQueue(dir);
  const engine = new WorkEngine({
    queue,
    journalStore: { append: () => {}, recent: () => [] } as never,
    sessionManager: { spawnDetached() {}, sendTurn() {}, isWorking() { return false; }, sendOrResume() {}, close: async () => {} } as never,
    worktreeManager: { get: () => undefined, provision: async () => ({ path: '/tmp' }) } as never,
    linearWriter: { setState: async () => undefined } as never,
    actionsStore: {} as never,
    actionRegistry,
    jobsDir: join(dir, 'jobs'),
    newId: (() => { let n = 0; return () => `id-${++n}`; })(),
    now: () => 1000,
  });
  const mk = (id: string, action: string): JobRecord => ({
    id, source: 'manual', title: 't', description: 'd', state: 'executing', createdAt: 1000, updatedAt: 1000,
    steps: [{ id: 's1', type: 'action', title: 's', description: 'd', goal: 'g', action, inputs: {}, state: 'waiting', workspace: { kind: 'none' }, createdAt: 1000, updatedAt: 1000 } as ActionStep],
  });
  queue.upsert(mk('proj', 'project.elaborate'));
  queue.upsert(mk('plain', 'write.linear-issue'));
  const port = await freePort();
  server = new Server({ httpPort: port, heartbeatMs: 0 });
  registerJobsRoutes(server, {
    jobQueue: queue, engine,
    prWatcher: {} as never, prFilePatches: {} as never, scheduler: {} as never, sessionStore: {} as never,
    worktreeManager: {} as never, projectRegistry: {} as never, jobsDir: join(dir, 'jobs'),
    interactive: new InteractiveStore(),
  });
  await server.listen();
  return { port, queue };
}

describe('steer route', () => {
  it('POST arms steerNext and DELETE clears it', async () => {
    const { port, queue } = await setup();
    expect(await call(port, 'POST', '/api/work/jobs/proj/steer')).toBe(200);
    expect(queue.get('proj')!.steerNext).toBe(true);
    expect(queue.get('proj')!.events?.some((e) => e.body === 'steer armed')).toBe(true);
    expect(await call(port, 'DELETE', '/api/work/jobs/proj/steer')).toBe(200);
    expect(queue.get('proj')!.steerNext).toBeFalsy();
    expect(queue.get('proj')!.events?.some((e) => e.body === 'steer cleared')).toBe(true);
  });

  it('404 for an unknown job, 409 for a job with no project step', async () => {
    const { port, queue } = await setup();
    expect(await call(port, 'POST', '/api/work/jobs/nope/steer')).toBe(404);
    expect(await call(port, 'POST', '/api/work/jobs/plain/steer')).toBe(409);
    expect(queue.get('plain')!.steerNext).toBeUndefined();
  });
});
