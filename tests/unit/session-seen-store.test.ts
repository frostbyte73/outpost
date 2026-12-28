import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootStore, type BootedStore } from '../../src/db/lease.js';
import { SessionSeenStore } from '../../src/storage/session-seen-store.js';

let booted: BootedStore;
beforeEach(async () => { booted = await bootStore(mkdtempSync(join(tmpdir(), 'seen-store-')), {}); });
afterEach(async () => { await booted.backend.close(); });

describe('SessionSeenStore', () => {
  it('treats every session as seen at first initialization', () => {
    const s = new SessionSeenStore(booted.db, () => 1000);
    expect(s.seenAt('old')).toBe(1000);
  });

  it('keeps initializedAt across reloads, so sessions created later start unseen', () => {
    new SessionSeenStore(booted.db, () => 1000);
    expect(new SessionSeenStore(booted.db, () => 5000).seenAt('new')).toBe(1000);
  });

  it('persists markSeen', () => {
    let now = 1000;
    const s = new SessionSeenStore(booted.db, () => now);
    now = 3000;
    expect(s.markSeen('a')).toBe(3000);
    expect(new SessionSeenStore(booted.db, () => 9000).seenAt('a')).toBe(3000);
  });

  it('forget drops one session', () => {
    let now = 1000;
    const s = new SessionSeenStore(booted.db, () => now);
    now = 3000;
    s.markSeen('a');
    s.forget('a');
    expect(new SessionSeenStore(booted.db).seenAt('a')).toBe(1000);
  });

  it('retain keeps only the sessions still on disk', () => {
    let now = 1000;
    const s = new SessionSeenStore(booted.db, () => now);
    now = 3000;
    s.markSeen('keep');
    s.markSeen('gone');
    s.retain(new Set(['keep']));
    const reloaded = new SessionSeenStore(booted.db);
    expect(reloaded.seenAt('keep')).toBe(3000);
    expect(reloaded.seenAt('gone')).toBe(1000);
  });
});
