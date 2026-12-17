import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeProjectPath, ProjectRegistry } from '../../src/storage/project-registry.js';

function newPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'pr-test-')), 'projects.json');
}

describe('ProjectRegistry', () => {
  it('empty list when no file exists', () => {
    const r = new ProjectRegistry(newPath());
    expect(r.list()).toEqual([]);
  });

  it('add returns true the first time, false on duplicate', () => {
    const r = new ProjectRegistry(newPath());
    expect(r.add('/tmp/a')).toBe(true);
    expect(r.add('/tmp/a')).toBe(false);
    expect(r.list().map((p) => p.cwd)).toEqual(['/tmp/a']);
  });

  it('stores addedAt as a timestamp', () => {
    const r = new ProjectRegistry(newPath());
    const before = Date.now();
    r.add('/tmp/b');
    const after = Date.now();
    const entry = r.list()[0]!;
    expect(entry.addedAt).toBeGreaterThanOrEqual(before);
    expect(entry.addedAt).toBeLessThanOrEqual(after);
  });

  it('remove returns true if present, false if absent', () => {
    const r = new ProjectRegistry(newPath());
    r.add('/tmp/c');
    expect(r.remove('/tmp/c')).toBe(true);
    expect(r.remove('/tmp/c')).toBe(false);
    expect(r.list()).toEqual([]);
  });

  it('persists across instances (round-trip)', () => {
    const path = newPath();
    const r1 = new ProjectRegistry(path);
    r1.add('/tmp/d');
    r1.add('/tmp/e');
    const r2 = new ProjectRegistry(path);
    expect(r2.list().map((p) => p.cwd).sort()).toEqual(['/tmp/d', '/tmp/e']);
  });

  it('survives a malformed file (treats it as empty)', () => {
    const path = newPath();
    writeFileSync(path, 'not json at all');
    const r = new ProjectRegistry(path);
    expect(r.list()).toEqual([]);
    expect(r.add('/tmp/x')).toBe(true);
  });

  it('persists with 0o600 file mode', () => {
    const path = newPath();
    const r = new ProjectRegistry(path);
    r.add('/tmp/y');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('add strips a trailing slash', () => {
    const r = new ProjectRegistry(newPath());
    expect(r.add('/tmp/s/')).toBe(true);
    expect(r.list().map((p) => p.cwd)).toEqual(['/tmp/s']);
  });

  it('add with a trailing slash is a no-op when the path is already registered', () => {
    const r = new ProjectRegistry(newPath());
    r.add('/tmp/s');
    expect(r.add('/tmp/s/')).toBe(false);
    expect(r.list()).toHaveLength(1);
  });

  it('remove matches with or without a trailing slash', () => {
    const r = new ProjectRegistry(newPath());
    r.add('/tmp/s');
    expect(r.remove('/tmp/s/')).toBe(true);
    r.add('/tmp/s/');
    expect(r.remove('/tmp/s')).toBe(true);
    expect(r.list()).toEqual([]);
  });

  it('load merges entries that differ only by a trailing slash and rewrites the file', () => {
    const path = newPath();
    writeFileSync(path, JSON.stringify({
      projects: [
        { cwd: '/tmp/m', addedAt: 2000 },
        { cwd: '/tmp/m/', addedAt: 1000, projectKey: 'github.com/o/m' },
        { cwd: '/tmp/n/', addedAt: 3000 },
      ],
    }));
    const r = new ProjectRegistry(path);
    expect(r.list()).toEqual([
      { cwd: '/tmp/m', addedAt: 1000, projectKey: 'github.com/o/m' },
      { cwd: '/tmp/n', addedAt: 3000 },
    ]);
    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { projects: { cwd: string }[] };
    expect(onDisk.projects.map((p) => p.cwd)).toEqual(['/tmp/m', '/tmp/n']);
  });

  it('normalizes a long run of trailing slashes quickly', () => {
    const r = new ProjectRegistry(newPath());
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
    const r = new ProjectRegistry(newPath());
    r.add('/tmp/z');
    const copy = r.list();
    copy.pop();
    expect(r.list()).toHaveLength(1);
  });
});
