import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HookInput } from '../../src/runtime/claude/hooks.js';
import type { PermissionGroupMap } from '../../src/actions/types.js';
import { buildCandidate, buildCaseRepo, makeGate } from '../../src/eval/review-bench/sandbox.js';
import type { BenchCase } from '../../src/eval/review-bench/types.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function commit(repo: string, name: string): string {
  writeFileSync(join(repo, `${name}.txt`), name);
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', name);
  return git(repo, 'rev-parse', 'HEAD');
}

describe('buildCaseRepo', () => {
  it('holds only the reviewed commit and its history, with no refs', async () => {
    const src = mkdtempSync(join(tmpdir(), 'bench-src-'));
    git(src, 'init', '-q');
    const a = commit(src, 'a');
    const b = commit(src, 'b');
    const fix = commit(src, 'c');
    const dir = join(mkdtempSync(join(tmpdir(), 'bench-case-')), 'repo');
    await buildCaseRepo({ repoPath: src, baseSha: a, headSha: b } as BenchCase, dir);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(b);
    expect(() => git(dir, 'cat-file', '-e', fix)).toThrow();
    expect(git(dir, 'for-each-ref')).toBe('');
    expect(existsSync(join(dir, '.git', 'FETCH_HEAD'))).toBe(false);
    expect(git(dir, 'diff', '--name-only', `${a}...${b}`)).toBe('b.txt');
  });
});

describe('makeGate', () => {
  const repoRoot = resolve(import.meta.dirname, '../..');
  const groups = JSON.parse(readFileSync(join(repoRoot, 'config', 'permission-groups.default.json'), 'utf8')) as PermissionGroupMap;
  const scratch = mkdtempSync(join(tmpdir(), 'bench-cand-'));
  const cand = buildCandidate(join(repoRoot, 'actions', 'code', 'review-diff', 'SKILL.md'), scratch, join(repoRoot, 'actions'));
  const caseDir = mkdtempSync(join(tmpdir(), 'bench-case-'));
  const worktree = join(caseDir, 'repo');
  const cwd = join(caseDir, 'cwd');
  const outpost = join(homedir(), '.outpost');
  const clone = join(homedir(), 'livekit', 'egress');
  const gate = makeGate({
    actionsRoot: cand.actionsRoot, permissionGroups: groups, worktree, cwd, sessionId: 's1',
    forbiddenRoots: [outpost, join(homedir(), '.claude', 'projects'), clone],
    allowedUnder: [join(outpost, 'actions')],
  });
  const decide = (tool_name: string, tool_input: unknown) =>
    gate({ tool_name, tool_input, session_id: 's1' } as HookInput).hookSpecificOutput.permissionDecision;

  it('denies every way to reach the PR or the job files', () => {
    expect(decide('Bash', { command: 'gh pr view 1545 --comments' })).toBe('deny');
    expect(decide('Bash', { command: 'curl https://x' })).toBe('deny');
    expect(decide('Bash', { command: `git -C ${worktree} fetch origin` })).toBe('deny');
    expect(decide('WebFetch', { url: 'https://github.com/livekit/egress/pull/1' })).toBe('deny');
    expect(decide('mcp__github__pull_request_read', { owner: 'livekit', repo: 'egress', pullNumber: 1 })).toBe('deny');
    expect(decide('Read', { file_path: join(outpost, 'jobs', 'x.json') })).toBe('deny');
    expect(decide('Grep', { pattern: 'x', path: join(homedir(), '.claude', 'projects', 'p') })).toBe('deny');
    expect(decide('Bash', { command: 'cat $HOME/.outpost/jobs/x.json' })).toBe('deny');
    expect(decide('Bash', { command: 'cat ~/.outpost/jobs/x.json' })).toBe('deny');
  });

  it('denies ancestors, globs and relative paths that reach a forbidden root', () => {
    expect(decide('Grep', { pattern: 'devin', path: homedir() })).toBe('deny');
    expect(decide('Bash', { command: 'grep -r devin-review-comment ~' })).toBe('deny');
    expect(decide('Bash', { command: `cat ${homedir()}/.outpos?/jobs/x.json` })).toBe('deny');
    expect(decide('Bash', { command: `cat ${'../'.repeat(12)}${outpost.slice(1)}/jobs/x.json` })).toBe('deny');
  });

  it('denies the original clone, which holds the fix', () => {
    expect(decide('Read', { file_path: join(clone, 'pkg', 'a.go') })).toBe('deny');
    expect(decide('Bash', { command: `git -C ${clone} log --oneline` })).toBe('deny');
  });

  it('allows the capture tools, the case repo and the shared action files', () => {
    expect(decide('mcp__outpost__submit_step_output', { output: '{}' })).toBe('allow');
    expect(decide('Bash', { command: `git -C ${worktree} diff a...b` })).toBe('allow');
    expect(decide('Read', { file_path: join(worktree, 'pkg', 'a.go') })).toBe('allow');
    expect(decide('Bash', { command: 'cat ~/.outpost/actions/SHARED-style.md' })).toBe('allow');
  });
});
