import { join } from 'node:path';
import { openScratchDb, type LegacyImport, type OutpostDb } from '../db/store.js';

// Which daemon-spawned sessions the user has taken the wheel on. Persisted because a
// kickstart landing mid-conversation must not bring the daemon back up resuming autopilot
// underneath a conversation the user thinks is still theirs.
export class InteractiveStore {
  private readonly on = new Set<string>();

  constructor(private readonly db: OutpostDb = openScratchDb()) {
    for (const row of db.all<{ session_id: string }>('SELECT session_id FROM interactive_sessions')) this.on.add(row.session_id);
  }

  isInteractive(sessionId?: string): boolean {
    return !!sessionId && this.on.has(sessionId);
  }

  set(sessionId: string, on: boolean): void {
    if (this.on.has(sessionId) === on) return;
    this.db.write((tx) => on
      ? tx.run('INSERT INTO interactive_sessions (session_id, set_at) VALUES (?, ?)', [sessionId, Date.now()])
      : tx.run('DELETE FROM interactive_sessions WHERE session_id = ?', [sessionId]));
    if (on) this.on.add(sessionId);
    else this.on.delete(sessionId);
  }
}

export function interactiveImport(runtimeDir: string): LegacyImport<string[]> {
  const path = join(runtimeDir, 'interactive-sessions.json');
  return {
    store: 'interactive-sessions',
    files: [path],
    parse: (raw) => {
      const sessions = (JSON.parse(raw.get(path)!) as { sessions?: unknown }).sessions;
      if (!Array.isArray(sessions)) throw new Error('interactive-sessions.json has no sessions array');
      return sessions.filter((id): id is string => typeof id === 'string');
    },
    insert: (tx, ids) => {
      const at = Date.now();
      for (const id of ids) tx.run('INSERT OR IGNORE INTO interactive_sessions (session_id, set_at) VALUES (?, ?)', [id, at]);
    },
  };
}
