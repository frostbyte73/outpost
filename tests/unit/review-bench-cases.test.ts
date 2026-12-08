import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PrComment } from '../../src/work/work-types.js';
import { collectCases, dedupe, isRefuted, parseDevinBug, type CaseGit } from '../../src/eval/review-bench/cases.js';
import type { BenchCase } from '../../src/eval/review-bench/types.js';

const SHA = 'a'.repeat(40);

function devinBody(id: string, title: string, opts: { file?: string; sha?: string } = {}): string {
  const file = opts.file ?? 'pkg/a.go';
  const link = opts.sha ? `[x](https://github.com/livekit/egress/blob/${opts.sha}/${file}#L67 "${file}")` : '';
  return [
    `<!-- devin-review-comment {"id": "${id}", "file_path": "${file}", "start_line": 67, "end_line": 68, "side": "RIGHT", "kind": "bug"} -->`,
    '',
    `🟡 **${title}**`,
    '',
    'Short summary of the bug.',
    '',
    '<details>',
    '<summary>Learn more</summary>',
    '',
    `The SDK emits disconnect callbacks during OnRestarting. ${link}`,
    '</details>',
    '<a href="https://x"><picture><img src="https://static.devin.ai/b.svg" alt="Devin Review"></picture></a>',
  ].join('\n');
}

function comment(over: Partial<PrComment> & { body: string }): PrComment {
  return { id: over.id ?? 'c1', author: 'devin-ai-integration[bot]', createdAt: 1000, file: 'pkg/a.go', line: 67, ...over };
}

describe('parseDevinBug', () => {
  it('extracts metadata, title, linked shas and a cleaned body', () => {
    const bug = parseDevinBug(comment({ body: devinBody('BUG_x_0001', 'Room events lost after reconnect', { sha: SHA }) }));
    expect(bug).toMatchObject({
      devinId: 'BUG_x_0001', title: 'Room events lost after reconnect', file: 'pkg/a.go', startLine: 67, endLine: 68, linkedShas: [SHA],
    });
    expect(bug!.body).toContain('emits disconnect callbacks during OnRestarting');
    for (const s of ['<!--', '<img', '<picture', '<details>']) expect(bug!.body).not.toContain(s);
  });

  it('skips analysis notes, other authors and summary comments', () => {
    expect(parseDevinBug(comment({ body: devinBody('ANALYSIS_x_0001', 'Note') }))).toBeUndefined();
    expect(parseDevinBug(comment({ author: 'milos-lk', body: devinBody('BUG_x_0001', 'T') }))).toBeUndefined();
    expect(parseDevinBug(comment({ body: '**Devin Review** found 1 potential issue.' }))).toBeUndefined();
  });
});

describe('isRefuted', () => {
  const bug = { file: 'pkg/a.go', startLine: 67 };
  it('is refuted by a later rejection on the same line', () => {
    expect(isRefuted(bug, [comment({ body: '✅ **Resolved**: This bug is incorrect.', createdAt: 2000 })])).toBe('incorrect');
  });
  it('treats a stored null line as no line', () => {
    const reply = { ...comment({ body: 'This bug is incorrect.', createdAt: 2000 }), line: null } as unknown as PrComment;
    expect(isRefuted(bug, [reply])).toBe('incorrect');
  });
  it('ignores rejections elsewhere and unrelated replies', () => {
    expect(isRefuted(bug, [comment({ body: 'This bug is incorrect.', file: 'pkg/b.go', createdAt: 2000 })])).toBeUndefined();
    expect(isRefuted(bug, [comment({ body: 'Fixed in the latest push.', createdAt: 2000 })])).toBeUndefined();
  });
});

function benchCase(id: string, over: Partial<BenchCase> = {}): BenchCase {
  return {
    id, repo: 'egress', repoPath: '/r', prUrl: 'https://github.com/livekit/egress/pull/1', baseRef: 'main', baseSha: 'b', headSha: 'h',
    createdAt: 1000, bug: { title: 'Room events lost after reconnect', file: 'pkg/a.go', body: '' }, context: {}, ...over,
  };
}

describe('dedupe', () => {
  it('keeps the earliest of near-identical titles on the same file', () => {
    const later = benchCase('late', { createdAt: 2000, bug: { title: 'Room events lost after reconnect.', file: 'pkg/a.go', body: '' } });
    const r = dedupe([later, benchCase('early')]);
    expect(r.kept.map((c) => c.id)).toEqual(['early']);
    expect(r.dropped).toEqual([{ id: 'late', prUrl: later.prUrl, reason: 'duplicate of early' }]);
  });
  it('keeps the same title on another file', () => {
    const other = benchCase('other', { bug: { title: 'Room events lost after reconnect', file: 'pkg/b.go', body: '' } });
    expect(dedupe([benchCase('early'), other]).kept).toHaveLength(2);
  });
});

describe('collectCases', () => {
  function fakeGit(over: Partial<CaseGit> = {}): CaseGit & { fetched: number[] } {
    const fetched: number[] = [];
    return {
      fetched,
      hasCommit: async (_r, sha) => sha === SHA || sha === 'f'.repeat(40),
      fetchPrHead: async (_r, n) => { fetched.push(n); },
      lastCommitBefore: async () => 'f'.repeat(40),
      mergeBase: async () => 'base0',
      remoteRepo: async () => undefined,
      ...over,
    };
  }

  function jobsDir(comments: PrComment[], pr = 'https://github.com/livekit/egress/pull/7'): string {
    const dir = mkdtempSync(join(tmpdir(), 'bench-jobs-'));
    const job = {
      id: 'J1', steps: [{
        id: 'S1', goal: 'the goal', baseBranch: 'main', artifacts: { spec: 'the spec', implPlan: 'the plan' },
        pr: { prUrl: pr, comments },
      }],
    };
    writeFileSync(join(dir, 'J1.json'), JSON.stringify(job));
    mkdirSync(join(dir, 'J1'));
    return dir;
  }

  const opts = (dir: string, git: CaseGit) => ({ jobsDir: dir, git, livekitHome: '/lk', exists: () => true });

  it('pins to a linked sha and carries context', async () => {
    const dir = jobsDir([comment({ id: 'c1', body: devinBody('BUG_1', 'A', { sha: SHA }) })]);
    const r = await collectCases(opts(dir, fakeGit()));
    expect(r.cases).toHaveLength(1);
    expect(r.cases[0]).toMatchObject({
      id: 'BUG_1', repo: 'egress', repoPath: '/lk/egress', headSha: SHA, baseSha: 'base0', baseRef: 'main',
      context: { goal: 'the goal', spec: 'the spec', implPlan: 'the plan' },
    });
  });

  it('falls back to the last PR commit before the comment', async () => {
    const git = fakeGit();
    const r = await collectCases(opts(jobsDir([comment({ body: devinBody('BUG_1', 'A') })]), git));
    expect(git.fetched).toEqual([7]);
    expect(r.cases[0]!.headSha).toBe('f'.repeat(40));
  });

  it('drops what it cannot pin, with a reason', async () => {
    const missing = 'c'.repeat(40);
    const cases = [
      comment({ id: 'c1', body: devinBody('BUG_missing', 'A', { sha: missing }) }),
      comment({ id: 'c2', file: 'pkg/z.go', body: devinBody('BUG_refuted', 'B', { file: 'pkg/z.go', sha: SHA }) }),
      comment({ id: 'c3', file: 'pkg/z.go', createdAt: 5000, author: 'frostbyte73', body: 'This is not a bug.' }),
    ];
    const r = await collectCases(opts(jobsDir(cases), fakeGit()));
    expect(r.dropped).toEqual(expect.arrayContaining([
      { id: 'BUG_missing', prUrl: 'https://github.com/livekit/egress/pull/7', reason: `commit ${missing} not in local clone` },
      { id: 'BUG_refuted', prUrl: 'https://github.com/livekit/egress/pull/7', reason: 'refuted: not a bug' },
    ]));
  });

  it('drops when there is no commit before the comment or no merge-base', async () => {
    const r1 = await collectCases(opts(jobsDir([comment({ body: devinBody('BUG_1', 'A') })]), fakeGit({ lastCommitBefore: async () => undefined })));
    expect(r1.dropped[0]!.reason).toBe('no PR commit before comment');
    const r2 = await collectCases(opts(jobsDir([comment({ body: devinBody('BUG_1', 'A', { sha: SHA }) })]), fakeGit({ mergeBase: async () => undefined })));
    expect(r2.dropped[0]!.reason).toBe('no merge-base with origin/main');
  });

  it('drops a case whose head is already in the base branch', async () => {
    const r = await collectCases(opts(jobsDir([comment({ body: devinBody('BUG_1', 'A', { sha: SHA }) })]), fakeGit({ mergeBase: async () => SHA })));
    expect(r.dropped[0]!.reason).toBe('empty diff (head is already in origin/main)');
  });

  it('falls back to master when the step names no base branch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bench-jobs-'));
    writeFileSync(join(dir, 'J1.json'), JSON.stringify({ id: 'J1', steps: [{ id: 'S1', pr: {
      prUrl: 'https://github.com/livekit/livekit/pull/7', comments: [comment({ body: devinBody('BUG_1', 'A', { sha: SHA }) })],
    } }] }));
    const git = fakeGit({ mergeBase: async (_r, a) => (a === 'origin/master' ? 'mb' : undefined) });
    const r = await collectCases(opts(dir, git));
    expect(r.cases[0]).toMatchObject({ baseRef: 'master', baseSha: 'mb' });
  });

  it('keeps an existing case unchanged', async () => {
    const existing = { cases: [benchCase('BUG_1', { headSha: 'kept' })], dropped: [] };
    const r = await collectCases({ ...opts(jobsDir([comment({ body: devinBody('BUG_1', 'A', { sha: SHA }) })]), fakeGit()), existing });
    expect(r.cases[0]!.headSha).toBe('kept');
  });

  it('sees a refutation recorded under another job for the same PR', async () => {
    const dir = jobsDir([comment({ id: 'c1', body: devinBody('BUG_1', 'A', { sha: SHA }) })]);
    const pr = 'https://github.com/livekit/egress/pull/7';
    writeFileSync(join(dir, 'J2.json'), JSON.stringify({ id: 'J2', steps: [{ id: 'S2', pr: { prUrl: pr, comments: [
      comment({ id: 'c1', body: devinBody('BUG_1', 'A', { sha: SHA }) }),
      comment({ id: 'c9', line: undefined, createdAt: 9000, body: '✅ **Resolved**: This bug is incorrect.' }),
    ] } }] }));
    const r = await collectCases(opts(dir, fakeGit()));
    expect(r.cases).toHaveLength(0);
    expect(r.dropped[0]!.reason).toBe('refuted: incorrect');
  });
});
