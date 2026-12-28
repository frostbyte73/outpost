import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootStore, type BootedStore } from '../../src/db/lease.js';
import { runImports } from '../../src/db/store.js';
import { JobQueue, jobsImport } from '../../src/work/work-queue.js';
import type { JobEvent, JobRecord } from '../../src/work/work-types.js';

let dir: string;
let booted: BootedStore;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'outpost-jobqueue-'));
  booted = await bootStore(dir, {});
});
afterEach(async () => { await booted.backend.close(); });

const ev = (n: number): JobEvent => ({ id: `ev${n}`, at: n, kind: 'orchestrator_started', who: 'orchestrator' });
const job = (id: string, extra: Record<string, unknown> = {}) => ({
  id, source: 'manual', title: id, description: 'd', state: 'executing', steps: [], createdAt: 1, updatedAt: 2, ...extra,
});

function writeLegacy(): Map<string, string> {
  const jobs = join(dir, 'jobs');
  mkdirSync(join(jobs, 'job-a', 'planner'), { recursive: true });
  mkdirSync(join(jobs, 'job-b'), { recursive: true });
  mkdirSync(join(jobs, 'job-c'), { recursive: true });
  const files = new Map<string, string>([
    [join(jobs, 'job-a.json'), JSON.stringify(job('job-a', {
      plannerSessionId: 'sess-legacy', events: [{ id: 'ev1', at: 1, kind: 'planner_started', who: 'planner' }],
    }))],
    [join(jobs, 'job-b.json'), JSON.stringify(job('job-b', { events: [ev(0), ev(4), ev(5)] }))],
    [join(jobs, 'job-b', 'events.jsonl'), [1, 2, 3, 4, 5].map((n) => JSON.stringify(ev(n))).join('\n') + '\nnull\n{"torn\n'],
    [join(jobs, 'job-e.json'), JSON.stringify({ ...job('job-e'), state: undefined })],
    [join(jobs, 'job-c.json'), '{"id": "job-c", '],
    [join(jobs, 'job-c', 'events.jsonl'), JSON.stringify(ev(9)) + '\n'],
    [join(jobs, 'meta.json'), JSON.stringify({ lastLinearSyncAt: 777 })],
    [join(jobs, 'job-a', 'planner', 'envelope.json'), '{}'],
  ]);
  for (const [path, body] of files) writeFileSync(path, body);
  return files;
}

describe('jobs legacy import', () => {
  it('imports jobs, full event logs and meta once, skipping unreadable files and leaving them all in place', () => {
    const files = writeLegacy();
    runImports(booted.db, [jobsImport(dir)]);
    const q = new JobQueue(dir, booted.db);

    const a = q.get('job-a') as JobRecord & { plannerSessionId?: string };
    expect(a.orchestratorSessionId).toBe('sess-legacy');
    expect(a.plannerSessionId).toBeUndefined();
    expect(q.readEvents('job-a', 10).map((e) => e.who)).toEqual(['orchestrator']);
    expect(existsSync(join(dir, 'jobs', 'job-a', 'orchestrator', 'envelope.json'))).toBe(true);

    // ev0 stands for the 'created' event, which only the record ever held.
    expect(q.readEvents('job-b', 100).map((e) => e.id)).toEqual(['ev0', 'ev1', 'ev2', 'ev3', 'ev4', 'ev5']);
    expect(q.get('job-c')).toBeUndefined();
    expect(q.get('job-e')).toBeUndefined();
    expect(q.readEvents('job-c', 10)).toEqual([]);
    expect(q.list().map((j) => j.id).sort()).toEqual(['job-a', 'job-b']);
    expect(q.lastLinearSyncAt).toBe(777);

    writeFileSync(join(dir, 'jobs', 'job-d.json'), JSON.stringify(job('job-d')));
    runImports(booted.db, [jobsImport(dir)]);
    expect(new JobQueue(dir, booted.db).get('job-d')).toBeUndefined();
    for (const [path, body] of files) if (existsSync(path)) expect(readFileSync(path, 'utf8')).toBe(body);
  });
});

describe('JobQueue event log', () => {
  it('keeps every event in job_events while the record holds only the newest, and delete clears them', () => {
    const q = new JobQueue(dir, booted.db);
    q.upsert(job('job-1') as JobRecord);
    for (let n = 1; n <= 60; n++) {
      q.mutate('job-1', (j) => ({ ...j, events: [...(j.events ?? []), ev(n)].slice(-50) }));
    }
    q.mutate('job-1', (j) => ({ ...j, title: 'renamed' }));

    expect(q.get('job-1')!.events).toHaveLength(50);
    const all = new JobQueue(dir, booted.db).readEvents('job-1', 100);
    expect(all.map((e) => e.id)).toEqual(Array.from({ length: 60 }, (_, i) => `ev${i + 1}`));
    expect(q.readEvents('job-1', 3).map((e) => e.id)).toEqual(['ev58', 'ev59', 'ev60']);

    q.delete('job-1');
    expect(q.readEvents('job-1', 100)).toEqual([]);
    expect(new JobQueue(dir, booted.db).get('job-1')).toBeUndefined();
  });
});
