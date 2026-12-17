import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { homeOrKnownCwd, isKnownCwd } from '../../src/git/known-cwd.js';
import { ProjectRegistry } from '../../src/storage/project-registry.js';
import type { WorktreeManager, WorktreeRecord } from '../../src/git/worktree-manager.js';

function registryWith(...cwds: string[]): ProjectRegistry {
  const r = new ProjectRegistry(join(mkdtempSync(join(tmpdir(), 'kc-test-')), 'projects.json'));
  for (const cwd of cwds) r.add(cwd);
  return r;
}

function worktrees(...records: Pick<WorktreeRecord, 'projectCwd' | 'worktreePath'>[]): WorktreeManager {
  return { list: () => records } as unknown as WorktreeManager;
}

describe('isKnownCwd', () => {
  it('matches a registered project when the caller adds a trailing slash', () => {
    expect(isKnownCwd('/tmp/kc/proj/', registryWith('/tmp/kc/proj'), worktrees())).toBe(true);
  });

  it('matches a worktree record whose project path has a trailing slash', () => {
    const wt = worktrees({ projectCwd: '/tmp/kc/wtproj/', worktreePath: '/tmp/kc/wt/1' });
    expect(isKnownCwd('/tmp/kc/wtproj', registryWith(), wt)).toBe(true);
  });

  it('still rejects a different folder', () => {
    expect(isKnownCwd('/tmp/kc/other/', registryWith('/tmp/kc/proj'), worktrees())).toBe(false);
  });
});

describe('homeOrKnownCwd', () => {
  it('admits the home directory with a trailing slash', () => {
    expect(homeOrKnownCwd(homedir() + '/', registryWith(), worktrees())).toBe(true);
  });
});
