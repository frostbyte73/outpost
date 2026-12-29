import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { SubscriptionStore, type PushSubscriptionRecord } from '../../src/push-subscriptions.js';

function rec(endpoint: string, overrides: Partial<PushSubscriptionRecord> = {}): PushSubscriptionRecord {
  return {
    endpoint,
    keys: { p256dh: 'p256dh-' + endpoint, auth: 'auth-' + endpoint },
    userAgent: 'iPhone Safari',
    createdAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('SubscriptionStore', () => {
  it('add() persists and round-trips across instances', () => {
    const db = openScratchDb();
    const s1 = new SubscriptionStore(db);
    s1.add(rec('https://fcm.googleapis.com/abc'));
    const s2 = new SubscriptionStore(db);
    expect(s2.list()).toHaveLength(1);
    expect(s2.list()[0]!.endpoint).toBe('https://fcm.googleapis.com/abc');
  });

  it('add() with an endpoint already present updates the record (idempotent re-subscribe)', () => {
    const s = new SubscriptionStore(openScratchDb());
    s.add(rec('https://x.example/a', { userAgent: 'old' }));
    s.add(rec('https://x.example/a', { userAgent: 'new', createdAt: 1_700_000_000_001 }));
    const list = s.list();
    expect(list).toHaveLength(1);
    expect(list[0]!.userAgent).toBe('new');
  });

  it('remove() drops the record and persists', () => {
    const db = openScratchDb();
    const s = new SubscriptionStore(db);
    s.add(rec('https://x.example/a'));
    s.add(rec('https://x.example/b'));
    s.remove('https://x.example/a');
    expect(s.list().map((r) => r.endpoint)).toEqual(['https://x.example/b']);
    const reload = new SubscriptionStore(db);
    expect(reload.list()).toHaveLength(1);
  });

  it('markSeen() updates lastSeenAt and persists', () => {
    const db = openScratchDb();
    const s = new SubscriptionStore(db);
    s.add(rec('https://x.example/a', { lastSeenAt: 1 }));
    s.markSeen('https://x.example/a', 999);
    expect(s.list()[0]!.lastSeenAt).toBe(999);
    const reload = new SubscriptionStore(db);
    expect(reload.list()[0]!.lastSeenAt).toBe(999);
  });
});
