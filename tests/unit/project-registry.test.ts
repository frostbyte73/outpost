import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { normalizeProjectPath, ProjectRegistry } from '../../src/storage/project-registry.js';

describe('ProjectRegistry', () => {
  it('empty list on a fresh db', () => {
    const r = new ProjectRegistry();
    expect(r.list()).toEqual([]);
  });

  it('add returns true the first time, false on duplicate', () => {
    const r = new ProjectRegistry();
    expect(r.add('/tmp/a')).toBe(true);
    expect(r.add('/tmp/a')).toBe(false);
    expect(r.list().map((p) => p.cwd)).toEqual(['/tmp/a']);
  });

  it('stores addedAt as a timestamp', () => {
    const r = new ProjectRegistry();
    const before = Date.now();
    r.add('/tmp/b');
    const after = Date.now();
    const entry = r.list()[0]!;
    expect(entry.addedAt).toBeGreaterThanOrEqual(before);
    expect(entry.addedAt).toBeLessThanOrEqual(after);
  });

  it('remove returns true if present, false if absent', () => {
    const r = new ProjectRegistry();
    r.add('/tmp/c');
    expect(r.remove('/tmp/c')).toBe(true);
    expect(r.remove('/tmp/c')).toBe(false);
    expect(r.list()).toEqual([]);
  });

  it('persists across instances (round-trip)', () => {
    const db = openScratchDb();
    const r1 = new ProjectRegistry(db);
    r1.add('/tmp/d');
    r1.add('/tmp/e');
    r1.remove('/tmp/d');
    r1.add('/tmp/f');
    const r2 = new ProjectRegistry(db);
    expect(r2.list().map((p) => p.cwd)).toEqual(['/tmp/e', '/tmp/f']);
  });

  it('add strips a trailing slash', () => {
    const r = new ProjectRegistry();
    expect(r.add('/tmp/s/')).toBe(true);
    expect(r.list().map((p) => p.cwd)).toEqual(['/tmp/s']);
  });

  it('add with a trailing slash is a no-op when the path is already registered', () => {
    const r = new ProjectRegistry();
    r.add('/tmp/s');
    expect(r.add('/tmp/s/')).toBe(false);
    expect(r.list()).toHaveLength(1);
  });

  it('remove matches with or without a trailing slash', () => {
    const r = new ProjectRegistry();
    r.add('/tmp/s');
    expect(r.remove('/tmp/s/')).toBe(true);
    r.add('/tmp/s/');
    expect(r.remove('/tmp/s')).toBe(true);
    expect(r.list()).toEqual([]);
  });

  it('normalizes a long run of trailing slashes quickly', () => {
    const r = new ProjectRegistry();
    const start = performance.now();
    r.add('/tmp/long' + '/'.repeat(100_000));
    expect(performance.now() - start).toBeLessThan(500);
    expect(r.list().map((p) => p.cwd)).toEqual(['/tmp/long']);
  });

  it('normalizeProjectPath keeps the root', () => {
    expect(normalizeProjectPath('/')).toBe('/');
    expect(normalizeProjectPath('///')).toBe('/');
  });

  it('list returns a copy (caller mutation does not affect internal state)', () => {
    const r = new ProjectRegistry();
    r.add('/tmp/z');
    const copy = r.list();
    copy.pop();
    expect(r.list()).toHaveLength(1);
  });
});
