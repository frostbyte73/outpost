import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteSnapshotRefs, snapshotRef, snapshotWorktree, worktreeTree } from '../../src/git/worktree-snapshot.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
}

function dirtyRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'worktree-snapshot-'));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'tracked.txt'), 'base\n');
  git(repo, 'add', 'tracked.txt');
  git(repo, 'commit', '-qm', 'base');
  writeFileSync(join(repo, 'tracked.txt'), 'edited\n');
  writeFileSync(join(repo, 'new.txt'), 'untracked\n');
  return repo;
}

describe('snapshotWorktree', () => {
  it('captures untracked files without staging anything in the real index', async () => {
    const repo = dirtyRepo();
    const before = git(repo, 'status', '--porcelain');
    const { commit, tree } = await snapshotWorktree(repo, snapshotRef('step-1', 's1'));
    expect(git(repo, 'status', '--porcelain')).toBe(before);
    expect(git(repo, 'ls-tree', '-r', '--name-only', tree).split('\n')).toContain('new.txt');
    expect(git(repo, 'show', `${commit}:tracked.txt`)).toBe('edited\n');
    expect(git(repo, 'rev-parse', 'refs/outpost/ui/step-1/s1').trim()).toBe(commit);
    expect(await worktreeTree(repo)).toBe(tree);
  });

  it('deleteSnapshotRefs drops only that step\'s refs', async () => {
    const repo = dirtyRepo();
    await snapshotWorktree(repo, snapshotRef('step-1', 's1'));
    await snapshotWorktree(repo, snapshotRef('step-2', 's1'));
    await deleteSnapshotRefs(repo, 'step-1');
    expect(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/outpost/ui/').trim()).toBe('refs/outpost/ui/step-2/s1');
  });
});
