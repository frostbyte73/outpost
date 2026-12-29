import type { LegacyImport, OutpostDb } from './db/store.js';

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  // Diagnostic only — not used for delivery.
  userAgent?: string;
  createdAt: number;
  lastSeenAt: number;
}

// list() is in rowid order: a re-subscribe updates its row in place and keeps its position.
export class SubscriptionStore {
  private subs = new Map<string, PushSubscriptionRecord>();

  constructor(private readonly db: OutpostDb) {
    for (const r of db.all<{ doc: string }>('SELECT doc FROM push_subscriptions ORDER BY rowid')) {
      const rec = JSON.parse(r.doc) as PushSubscriptionRecord;
      this.subs.set(rec.endpoint, rec);
    }
  }

  add(rec: PushSubscriptionRecord): void {
    this.db.write((tx) => tx.run(
      'INSERT INTO push_subscriptions (endpoint, doc) VALUES (?, ?) ON CONFLICT(endpoint) DO UPDATE SET doc = excluded.doc',
      [rec.endpoint, JSON.stringify(rec)]));
    this.subs.set(rec.endpoint, rec);
  }

  remove(endpoint: string): void {
    if (!this.subs.has(endpoint)) return;
    this.db.write((tx) => tx.run('DELETE FROM push_subscriptions WHERE endpoint = ?', [endpoint]));
    this.subs.delete(endpoint);
  }

  list(): PushSubscriptionRecord[] {
    return [...this.subs.values()];
  }

  markSeen(endpoint: string, at: number): void {
    const rec = this.subs.get(endpoint);
    if (!rec) return;
    const next = { ...rec, lastSeenAt: at };
    this.db.write((tx) => tx.run('UPDATE push_subscriptions SET doc = ? WHERE endpoint = ?', [JSON.stringify(next), endpoint]));
    this.subs.set(endpoint, next);
  }
}

function isRecord(r: unknown): r is PushSubscriptionRecord {
  const rec = r as Partial<PushSubscriptionRecord> | null;
  return typeof rec?.endpoint === 'string' && !!rec.keys?.p256dh && !!rec.keys?.auth;
}

// Bad JSON throws, so the file is retried next boot rather than every device dropped silently.
export function pushSubscriptionsImport(path: string): LegacyImport<PushSubscriptionRecord[]> {
  return {
    store: 'push-subscriptions',
    files: [path],
    parse: (raw) => {
      const parsed = JSON.parse(raw.get(path)!) as { records?: unknown } | null;
      return Array.isArray(parsed?.records) ? parsed.records.filter(isRecord) : [];
    },
    insert: (tx, records) => {
      for (const r of records) {
        tx.run('INSERT OR IGNORE INTO push_subscriptions (endpoint, doc) VALUES (?, ?)', [r.endpoint, JSON.stringify(r)]);
      }
    },
  };
}
