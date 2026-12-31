import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApprovalQueue } from '../../src/permissions/approvals.js';
import { openScratchDb } from '../../src/db/store.js';

describe('ApprovalQueue', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves enqueue when decide is called with matching id', async () => {
    const q = new ApprovalQueue({ timeoutMs: 60_000, db: openScratchDb() });
    const pending = q.enqueue({ sessionId: 's', tool: 'shell', toolName: 'Bash', toolInput: {} });
    const ids = q.listPending();
    expect(ids).toHaveLength(1);
    q.decide(ids[0]!.id, { allow: true });
    const decision = await pending;
    expect(decision.allow).toBe(true);
  });

  it('times out to deny with reason when no decision arrives', async () => {
    const q = new ApprovalQueue({ timeoutMs: 1000, db: openScratchDb() });
    const pending = q.enqueue({ sessionId: 's', tool: 'shell', toolName: 'Bash', toolInput: {} });
    vi.advanceTimersByTime(1500);
    const decision = await pending;
    expect(decision.allow).toBe(false);
    expect(decision.reason).toMatch(/timed out/i);
  });

  it('decide on unknown id is a no-op (does not crash)', () => {
    const q = new ApprovalQueue({ timeoutMs: 60_000, db: openScratchDb() });
    expect(() => q.decide('does-not-exist', { allow: true })).not.toThrow();
  });

  it('two concurrent approvals do not cross-resolve', async () => {
    const q = new ApprovalQueue({ timeoutMs: 60_000, db: openScratchDb() });
    const a = q.enqueue({ sessionId: 's', tool: 'shell', toolName: 'Bash', toolInput: { cmd: 'a' } });
    const b = q.enqueue({ sessionId: 's', tool: 'shell', toolName: 'Bash', toolInput: { cmd: 'b' } });
    const ids = q.listPending();
    expect(ids).toHaveLength(2);
    q.decide(ids[0]!.id, { allow: true });
    q.decide(ids[1]!.id, { allow: false, reason: 'no' });
    const decisionA = await a;
    const decisionB = await b;
    expect(decisionA.allow).toBe(true);
    expect(decisionB.allow).toBe(false);
  });

  it('after decide, the entry leaves listPending()', () => {
    const q = new ApprovalQueue({ timeoutMs: 60_000, db: openScratchDb() });
    q.enqueue({ sessionId: 's', tool: 'shell', toolName: 'Bash', toolInput: {} });
    const id = q.listPending()[0]!.id;
    q.decide(id, { allow: true });
    expect(q.listPending()).toHaveLength(0);
  });

  it('refuses a decision that lands after the deadline before its timer fires', async () => {
    let t = 1_000;
    const q = new ApprovalQueue({ timeoutMs: 60_000, db: openScratchDb(), now: () => t });
    const pending = q.enqueue({ sessionId: 's', tool: 'shell', toolName: 'Bash', toolInput: {}, expiresAt: 5_000 });
    const [card] = q.listPending();
    expect(q.deadline(card!)).toBe(5_000);
    t = 6_000;
    q.decide(card!.id, { allow: true });
    await expect(pending).resolves.toEqual({ allow: false, reason: expect.stringMatching(/^Approval timed out/) });
    expect(q.listPending()).toHaveLength(0);
  });
});

describe('ApprovalQueue across a restart', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const req = { sessionId: 's', tool: 'shell', toolName: 'Bash', toolInput: { command: 'ls', description: 'list' } };

  it('times a restored approval out from when it was raised, without a resume', () => {
    const db = openScratchDb();
    void new ApprovalQueue({ timeoutMs: 60_000, db, now: () => 1_000 }).enqueue(req);
    const after = new ApprovalQueue({ timeoutMs: 60_000, db, now: () => 62_000 });
    const resolved = vi.fn();
    const restoredDecision = vi.fn();
    after.onResolve = resolved;
    after.onRestoredDecision = restoredDecision;
    expect(after.listPending()[0]).toMatchObject({ restored: true, enqueuedAt: 1_000 });
    vi.advanceTimersByTime(0);
    expect(resolved).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ allow: false }));
    expect(restoredDecision).not.toHaveBeenCalled();
    expect(new ApprovalQueue({ timeoutMs: 60_000, db }).listPending()).toHaveLength(0);
  });

  it('leaves one grant for the exact call when a restored approval is approved', () => {
    const db = openScratchDb();
    void new ApprovalQueue({ timeoutMs: 60_000, db }).enqueue(req);
    const after = new ApprovalQueue({ timeoutMs: 60_000, db });
    const restoredDecision = vi.fn();
    after.onRestoredDecision = restoredDecision;
    after.decide(after.listPending()[0]!.id, { allow: true });
    expect(restoredDecision).toHaveBeenCalledOnce();
    const again = new ApprovalQueue({ timeoutMs: 60_000, db });
    expect(again.listPending()).toHaveLength(0);
    expect(again.consumeGrant('s', 'shell', { command: 'ls ', description: 'list' })).toBe(false);
    expect(again.consumeGrant('s', 'shell', { description: 'list the dir', command: 'ls' })).toBe(true);
    expect(again.consumeGrant('s', 'shell', { description: 'list', command: 'ls' })).toBe(false);
  });

  it('keys a non-shell grant on description too, since it can be the payload', () => {
    const db = openScratchDb();
    const issue = { sessionId: 's', tool: 'mcp:linear/create_issue', toolName: 'create_issue', toolInput: { title: 't', description: 'A' } };
    void new ApprovalQueue({ timeoutMs: 60_000, db }).enqueue(issue);
    const after = new ApprovalQueue({ timeoutMs: 60_000, db });
    after.decide(after.listPending()[0]!.id, { allow: true });
    expect(after.consumeGrant('s', issue.tool, { title: 't', description: 'B' })).toBe(false);
    expect(after.consumeGrant('s', issue.tool, { title: 't', description: 'A' })).toBe(true);
  });

  it('retires a restored approval when the same call raises a live one, so it cannot run twice', () => {
    const db = openScratchDb();
    void new ApprovalQueue({ timeoutMs: 60_000, db }).enqueue(req);
    const after = new ApprovalQueue({ timeoutMs: 60_000, db });
    const restoredId = after.listPending()[0]!.id;
    void after.enqueue({ ...req, toolInput: { command: 'ls', description: 'retry' } });
    expect(after.listPending().map((a) => a.id)).not.toContain(restoredId);
    after.decide(restoredId, { allow: true });
    expect(after.consumeGrant('s', 'shell', { command: 'ls' })).toBe(false);
  });

  it('retires every card and grant of one session, live or restored, and leaves the rest', async () => {
    const db = openScratchDb();
    const before = new ApprovalQueue({ timeoutMs: 60_000, db });
    void before.enqueue(req);
    void before.enqueue({ ...req, toolInput: { command: 'pwd' } });
    const after = new ApprovalQueue({ timeoutMs: 60_000, db });
    const restoredDecision = vi.fn();
    after.onRestoredDecision = restoredDecision;
    const [granted] = after.listPending().filter((a) => (a.toolInput as { command: string }).command === 'pwd');
    after.decide(granted!.id, { allow: true });
    restoredDecision.mockClear();
    const live = after.enqueue({ ...req, toolInput: { command: 'whoami' } });
    void after.enqueue({ ...req, sessionId: 'other' });

    after.retireSession('s', 'Step session retired');

    await expect(live).resolves.toEqual({ allow: false, reason: 'Step session retired' });
    expect(after.listPending().map((a) => a.sessionId)).toEqual(['other']);
    expect(restoredDecision).not.toHaveBeenCalled();
    expect(after.consumeGrant('s', 'shell', { command: 'pwd' })).toBe(false);
  });

  it('sends a system decision on a restored approval to no one', () => {
    const db = openScratchDb();
    void new ApprovalQueue({ timeoutMs: 60_000, db }).enqueue({ ...req, tool: 'ask_user', toolName: 'AskUserQuestion' });
    const after = new ApprovalQueue({ timeoutMs: 60_000, db });
    const restoredDecision = vi.fn();
    after.onRestoredDecision = restoredDecision;
    after.decide(after.listPending()[0]!.id, { allow: false, reason: 'Runtime switched' }, 'system');
    expect(restoredDecision).not.toHaveBeenCalled();
  });
});
