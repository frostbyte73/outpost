import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootStore, type BootedStore } from '../../src/db/lease.js';
import { PreferencesStore } from '../../src/storage/preferences-store.js';

let booted: BootedStore;
beforeEach(async () => { booted = await bootStore(mkdtempSync(join(tmpdir(), 'prefs-test-')), {}); });
afterEach(async () => { await booted.backend.close(); });
const newStore = () => new PreferencesStore(booted.db);

describe('PreferencesStore', () => {
  it('empty object on a fresh db', () => {
    expect(newStore().get()).toEqual({});
  });

  it('merge shallow-merges and persists across instances', () => {
    const a = newStore();
    a.merge({ theme: 'ink', mode: 'dark' });
    a.merge({ theme: 'almanac' }); // overrides theme, keeps mode
    expect(a.get()).toEqual({ theme: 'almanac', mode: 'dark' });
    expect(newStore().get()).toEqual({ theme: 'almanac', mode: 'dark' });
  });

  it('merge returns the merged blob', () => {
    const s = newStore();
    expect(s.merge({ a: 1 })).toEqual({ a: 1 });
    expect(s.merge({ b: 2 })).toEqual({ a: 1, b: 2 });
  });

  it('get returns a copy — callers cannot mutate internal state', () => {
    const s = newStore();
    s.merge({ theme: 'ink' });
    s.get().theme = 'tampered';
    expect(s.get().theme).toBe('ink');
  });

  describe('getLaunchConcurrency', () => {
    it('defaults to 5 when absent', () => {
      expect(newStore().getLaunchConcurrency()).toBe(5);
    });

    it.each([0, -1, 2.5, 'x', null, {}])('defaults to 5 for invalid value %p', (bad) => {
      const s = newStore();
      s.merge({ launchConcurrency: bad });
      expect(s.getLaunchConcurrency()).toBe(5);
    });

    it('passes through a valid integer', () => {
      const s = newStore();
      s.merge({ launchConcurrency: 4 });
      expect(s.getLaunchConcurrency()).toBe(4);
    });

    it('reflects a prior merge across instances', () => {
      newStore().merge({ launchConcurrency: 3 });
      expect(newStore().getLaunchConcurrency()).toBe(3);
    });
  });

  describe('getPrReviewIntake', () => {
    it('defaults to both modes off', () => {
      expect(newStore().getPrReviewIntake()).toEqual({ repos: [], reviewRequested: 'off', reviewRequestedScopes: [] });
    });

    it('drops malformed values', () => {
      const s = newStore();
      s.merge({ prReviewIntake: 'yes' });
      expect(s.getPrReviewIntake()).toEqual({ repos: [], reviewRequested: 'off', reviewRequestedScopes: [] });
      s.merge({ prReviewIntake: { repos: 'a/b', reviewRequested: 'true', reviewRequestedScopes: 'livekit' } });
      expect(s.getPrReviewIntake()).toEqual({ repos: [], reviewRequested: 'off', reviewRequestedScopes: [] });
    });

    it('reads a stored true as review requests everywhere', () => {
      const s = newStore();
      s.merge({ prReviewIntake: { repos: [], reviewRequested: true } });
      expect(s.getPrReviewIntake().reviewRequested).toBe('all');
    });

    it('keeps valid repos and scopes, lowercased and deduped', () => {
      const s = newStore();
      s.merge({ prReviewIntake: {
        repos: ['Frostbyte73/Outpost', 'frostbyte73/outpost', 'nope', 3, ' a.b/c_d '],
        reviewRequested: 'scoped',
        reviewRequestedScopes: ['LiveKit', 'livekit', 'a/b/c', 'Frostbyte73/Outpost'],
      } });
      expect(s.getPrReviewIntake()).toEqual({
        repos: ['frostbyte73/outpost', 'a.b/c_d'],
        reviewRequested: 'scoped',
        reviewRequestedScopes: ['livekit', 'frostbyte73/outpost'],
      });
    });
  });
});

describe('PreferencesStore update-pause accessors', () => {
  it('reads the update pause and a well-formed planned host restart only', () => {
    const p = newStore();
    expect(p.getUpdatePaused()).toBe(false);
    expect(p.getHostRestartPlanned()).toBeUndefined();
    p.merge({ updatePaused: true, hostRestartPlanned: { version: '5', at: 10 } });
    expect(p.getUpdatePaused()).toBe(true);
    expect(p.getHostRestartPlanned()).toEqual({ version: '5', at: 10 });
    p.merge({ hostRestartPlanned: { version: 5 } });
    expect(p.getHostRestartPlanned()).toBeUndefined();
  });
});
