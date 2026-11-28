import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

const STEP_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const SNAPSHOT_ID_RE = /^s[0-9]{1,6}$/;
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Outpost', GIT_AUTHOR_EMAIL: 'outpost@localhost',
  GIT_COMMITTER_NAME: 'Outpost', GIT_COMMITTER_EMAIL: 'outpost@localhost',
};

const refPrefix = (stepId: string) => {
  if (!STEP_ID_RE.test(stepId)) throw new Error(`invalid step id for a snapshot ref: ${stepId}`);
  return `refs/outpost/ui/${stepId}/`;
};

export function snapshotRef(stepId: string, id: string): string {
  if (!SNAPSHOT_ID_RE.test(id)) throw new Error(`invalid snapshot id: ${id}`);
  return refPrefix(stepId) + id;
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileP('git', args, { cwd, env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

// A private index keeps the user's staging area untouched while `add -A` captures untracked files.
async function withTempIndex<T>(fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'outpost-snap-'));
  try {
    return await fn({ GIT_INDEX_FILE: join(dir, 'index') });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// The tree the working directory would commit as, untracked files included.
export function worktreeTree(cwd: string): Promise<string> {
  return withTempIndex(async (env) => {
    await git(cwd, ['read-tree', 'HEAD'], env);
    await git(cwd, ['add', '-A'], env);
    return git(cwd, ['write-tree'], env);
  });
}

// Records the working directory as a commit pinned at `ref`, without touching the index or the tree.
export async function snapshotWorktree(cwd: string, ref: string): Promise<{ commit: string; tree: string }> {
  const tree = await worktreeTree(cwd);
  const commit = await git(cwd, ['commit-tree', '--no-gpg-sign', tree, '-p', 'HEAD', '-m', 'outpost ui snapshot'], SNAPSHOT_IDENTITY);
  await git(cwd, ['update-ref', ref, commit]);
  return { commit, tree };
}

export async function deleteSnapshotRefs(cwd: string, stepId: string): Promise<void> {
  const refs = await git(cwd, ['for-each-ref', '--format=%(refname)', refPrefix(stepId)]);
  for (const ref of refs.split('\n').filter(Boolean)) await git(cwd, ['update-ref', '-d', ref]);
}
