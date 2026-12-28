import { join } from 'node:path';
import type { LegacyImport, OutpostDb } from '../db/store.js';

interface SeenBlob {
  initializedAt: number;
  seen: Record<string, number>;
}

// A session never marked seen counts as seen when this store was created, so upgrading lights nothing up as unread.
export class SessionSeenStore {
  private readonly initializedAt: number;
  private seen: Record<string, number>;

  constructor(private readonly db: OutpostDb, private now: () => number = Date.now) {
    const meta = db.get<{ initialized_at: number }>('SELECT initialized_at FROM session_seen_meta WHERE id = 1');
    if (meta) {
      this.initializedAt = Number(meta.initialized_at);
    } else {
      const at = now();
      db.write((tx) => tx.run('INSERT INTO session_seen_meta (id, initialized_at) VALUES (1, ?)', [at]));
      this.initializedAt = at;
    }
    this.seen = Object.fromEntries(db.all<{ session_id: string; seen_at: number }>('SELECT session_id, seen_at FROM session_seen')
      .map((r) => [r.session_id, Number(r.seen_at)]));
  }

  seenAt(sessionId: string): number {
    return this.seen[sessionId] ?? this.initializedAt;
  }

  markSeen(sessionId: string): number {
    const at = this.now();
    this.db.write((tx) => tx.run(
      'INSERT INTO session_seen (session_id, seen_at) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET seen_at = excluded.seen_at',
      [sessionId, at]));
    this.seen[sessionId] = at;
    return at;
  }

  forget(sessionId: string): void {
    if (!(sessionId in this.seen)) return;
    this.db.write((tx) => tx.run('DELETE FROM session_seen WHERE session_id = ?', [sessionId]));
    delete this.seen[sessionId];
  }

  retain(sessionIds: Set<string>): void {
    const dropped = Object.keys(this.seen).filter((id) => !sessionIds.has(id));
    if (!dropped.length) return;
    this.db.write((tx) => {
      for (const id of dropped) tx.run('DELETE FROM session_seen WHERE session_id = ?', [id]);
    });
    for (const id of dropped) delete this.seen[id];
  }
}

export function sessionSeenImport(runtimeDir: string): LegacyImport<SeenBlob> {
  const path = join(runtimeDir, 'session-seen.json');
  return {
    store: 'session-seen',
    files: [path],
    parse: (raw) => {
      const parsed = JSON.parse(raw.get(path)!) as Partial<SeenBlob>;
      if (typeof parsed.initializedAt !== 'number') throw new Error('session-seen.json has no numeric initializedAt');
      const seen = parsed.seen && typeof parsed.seen === 'object' && !Array.isArray(parsed.seen) ? parsed.seen : {};
      return { initializedAt: parsed.initializedAt, seen };
    },
    insert: (tx, blob) => {
      // A boot whose import failed already stored now() as a placeholder; the file's older value wins.
      tx.run('INSERT INTO session_seen_meta (id, initialized_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET initialized_at = min(initialized_at, excluded.initialized_at)', [blob.initializedAt]);
      for (const [id, at] of Object.entries(blob.seen)) {
        tx.run('INSERT OR IGNORE INTO session_seen (session_id, seen_at) VALUES (?, ?)', [id, at]);
      }
    },
  };
}
