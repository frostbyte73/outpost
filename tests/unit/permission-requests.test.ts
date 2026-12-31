import { afterEach, describe, expect, it, vi } from 'vitest';
import { openScratchDb, type OutpostDb } from '../../src/db/store.js';
import { actionMissReason } from '../../src/permissions/gate.js';
import { EXPIRED_REASON, PermissionRequests, type PermissionResolver } from '../../src/permissions/permission-requests.js';
import { PermissionRequestsStore } from '../../src/storage/permission-requests-store.js';
import type { GateRequest } from '../../src/runtime/types.js';

const REQ: GateRequest = { sessionId: 's1', toolUseId: 't1', tool: 'shell', rawName: 'Bash', input: { command: 'make' } };
const CTX = { action: 'code.implement' };
const MISS = actionMissReason('code.implement');

function setup(db: OutpostDb, resolver: PermissionResolver, store = new PermissionRequestsStore(db)) {
  const calls = { resolver: 0, recordDenial: 0 };
  const coordinator = new PermissionRequests({
    store,
    timeoutMs: 60_000,
    resolver: (r) => { calls.resolver++; return resolver(r); },
    recordDenial: () => { calls.recordDenial++; },
    log: () => {},
  });
  return { coordinator, calls, store };
}

const denying: PermissionResolver = async () => ({ allow: false, source: 'policy', reason: MISS });
const rows = (db: OutpostDb) => db.all<{ id: string; outcome: string }>('SELECT id, outcome FROM permission_requests');

afterEach(() => { vi.useRealTimers(); });

describe('PermissionRequests', () => {
  it('a replayed gate adopts its request, in flight or already decided, and never decides twice', async () => {
    const db = openScratchDb();
    const first = setup(db, denying);
    const decisions = await Promise.all([first.coordinator.open(REQ, CTX), first.coordinator.open(REQ, CTX)]);
    const afterRestart = setup(db, denying);
    decisions.push(await afterRestart.coordinator.open(REQ, CTX));

    expect(decisions).toEqual([{ allow: false, reason: MISS }, { allow: false, reason: MISS }, { allow: false, reason: MISS }]);
    expect(first.calls.resolver + afterRestart.calls.resolver).toBe(1);
    expect(rows(db)).toEqual([expect.objectContaining({ outcome: 'denied' })]);
  });

  it('adopts a request a crashed daemon left open instead of opening a second', async () => {
    const db = openScratchDb();
    const store = new PermissionRequestsStore(db);
    store.insert({ id: 'r0', sessionId: 's1', toolUseId: 't1', action: 'code.implement', tool: 'Bash', input: {}, outcome: 'open', createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    const seen: string[] = [];
    const { coordinator } = setup(db, async (r) => { seen.push(r.id); return denying(r); });

    await coordinator.open(REQ, CTX);

    expect(seen).toEqual(['r0']);
    expect(rows(db)).toEqual([{ id: 'r0', outcome: 'denied' }]);
  });

  it('expires an undecided request as a deny at its deadline', async () => {
    vi.useFakeTimers();
    const db = openScratchDb();
    const { coordinator } = setup(db, () => new Promise(() => {}));

    const decision = coordinator.open({ ...REQ, expiresAt: Date.now() + 5_000 }, CTX);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await decision).toEqual({ allow: false, reason: EXPIRED_REASON });
    expect(rows(db)).toEqual([expect.objectContaining({ outcome: 'expired' })]);
  });

  it('expires at boot a request whose deadline passed while the daemon was down', () => {
    const db = openScratchDb();
    new PermissionRequestsStore(db).insert({ id: 'r0', sessionId: 's1', action: 'code.implement', tool: 'Bash', input: {}, outcome: 'open', createdAt: 0, expiresAt: 1 });

    setup(db, denying);

    expect(rows(db)).toEqual([{ id: 'r0', outcome: 'expired' }]);
  });

  it("denies with today's reason and records the denial when the store cannot open the request", async () => {
    const db = openScratchDb();
    const store = new PermissionRequestsStore(db);
    store.insert = () => { throw new Error('disk full'); };
    const { coordinator, calls } = setup(db, denying, store);

    expect(await coordinator.open(REQ, CTX)).toEqual({ allow: false, reason: MISS });
    expect(calls).toEqual({ resolver: 0, recordDenial: 1 });
  });

  it('a resolver that throws after recording denies without recording again', async () => {
    const db = openScratchDb();
    const { coordinator, calls } = setup(db, async () => { throw new Error('setVerdict failed'); });

    expect(await coordinator.open(REQ, CTX)).toEqual({ allow: false, reason: MISS });
    expect(calls.recordDenial).toBe(0);
    expect(rows(db)).toEqual([expect.objectContaining({ outcome: 'denied' })]);
  });

  it('does not decide a call twice in one boot when its verdict could not be saved', async () => {
    const db = openScratchDb();
    const store = new PermissionRequestsStore(db);
    store.decide = () => { throw new Error('disk full'); };
    const { coordinator, calls } = setup(db, denying, store);

    await coordinator.open(REQ, CTX);
    await Promise.resolve();
    expect(await coordinator.open(REQ, CTX)).toEqual({ allow: false, reason: MISS });

    expect(calls.resolver).toBe(1);
  });
});
