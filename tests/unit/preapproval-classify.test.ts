import { describe, it, expect } from 'vitest';
import { classifyDraft, prNumberOf, type ClassifyContext } from '../../src/work/preapproval-classify.js';
import { effectivePreapprovals } from '../../src/work/preapprovals.js';
import { writeFindings } from '../../src/permissions/dangerous-writes.js';
import type { PinnedCall } from '../../src/work/write-draft.js';

const ALL = effectivePreapprovals({ push: true, openPr: true, replies: true, merge: true });

function ctx(over: Partial<ClassifyContext> = {}): ClassifyContext {
  return {
    pre: ALL, branch: 'deps/bump-ws', baseBranch: 'main', prNumber: 42,
    commentIds: new Set([1001]), ...over,
  };
}

const call = (bash: string, i = 0): PinnedCall => ({ id: `c${i}`, label: `call ${i}`, bash });

const SHA = 'a'.repeat(40);
const covered = {
  commitM: 'git commit -m "bump ws"',
  commitMBody: 'git commit -m "Bump ws" -m "Picks up the frame-size fix."',
  commitF: 'git commit -F /tmp/outpost-commit.txt',
  push: 'git push -u origin deps/bump-ws',
  pushHead: 'git push origin HEAD:deps/bump-ws',
  prCreate: 'gh pr create --title "Bump ws" --body-file /tmp/b.md --base main --head deps/bump-ws',
  replyApi: 'gh api --method POST "repos/{owner}/{repo}/pulls/42/comments/1001/replies" --input /tmp/outpost-reply-1.json',
  prComment: 'gh pr comment 42 --body-file /tmp/outpost-reply-2.md',
  merge: `gh pr merge 42 --squash --match-head-commit ${SHA}`,
  mergeCleanedMessage: `gh pr merge 42 --squash --subject "Bump ws (#42)" --body-file /tmp/merge-body.txt --match-head-commit ${SHA}`,
  deleteBranch: 'git push origin --delete deps/bump-ws',
  deleteBranchSeparated: 'git push origin --delete -- "deps/bump-ws"',
};

describe('the canonical shapes', () => {
  it.each(Object.entries(covered))('covers %s', (_name, bash) => {
    expect(classifyDraft([call(bash)], ctx())).toMatchObject({ covered: true });
  });

  it('reports the merge sha so the readiness check can compare it', () => {
    expect(classifyDraft([call(covered.merge)], ctx())).toEqual({ covered: true, settings: ['merge'], mergeSha: SHA });
  });

  // Pins the expected-findings table against the real finding codes, so a rename in
  // dangerous-writes.ts fails here rather than silently turning every merge into a miss.
  it('expects exactly the findings the real classifier raises', () => {
    expect(writeFindings(covered.replyApi).map((f) => f.code)).toEqual(['api-write']);
    expect(writeFindings(covered.merge).map((f) => f.code)).toEqual(['pr-merge']);
    expect(writeFindings(covered.deleteBranch).map((f) => f.code)).toEqual(['delete-ref']);
    expect(writeFindings('git push origin main').map((f) => f.code)).toEqual(['default-branch']);
  });
});

describe('a setting that is off', () => {
  it('leaves its shapes uncovered and says which setting', () => {
    const res = classifyDraft([call(covered.prCreate)], ctx({ pre: effectivePreapprovals({ push: true }) }));
    expect(res).toEqual({ covered: false, reason: expect.stringContaining('openPr') });
  });
});

describe('a CI rerun', () => {
  const rerun = effectivePreapprovals({ rerunCi: true });

  it('covers a bare run id, with or without --failed, and hands back the run to check', () => {
    expect(classifyDraft([call('gh run rerun 37994209652 --failed')], ctx({ pre: rerun })))
      .toEqual({ covered: true, settings: ['rerunCi'], rerunIds: ['37994209652'] });
    expect(classifyDraft([call('gh run rerun 37994209652')], ctx({ pre: rerun }))).toMatchObject({ covered: true });
  });

  it('needs the setting', () => {
    expect(classifyDraft([call('gh run rerun 37994209652')], ctx())).toEqual({ covered: false, reason: expect.stringContaining('rerunCi') });
  });

  it('does not stretch to another repo, a job id, debug logging, or a non-numeric run', () => {
    for (const bash of [
      'gh run rerun 37994209652 --repo other/repo', 'gh run rerun --job 123', 'gh run rerun 1 --debug',
      'gh run rerun main', 'gh run rerun 1 2', 'gh run rerun',
    ]) {
      expect(classifyDraft([call(bash)], ctx({ pre: rerun }))).toMatchObject({ covered: false });
    }
  });
});

describe('a merge from the base', () => {
  const sync = effectivePreapprovals({ syncBase: true });
  const draft = [call('git commit --no-edit', 0), call('git push origin deps/bump-ws', 1)];

  it('covers the commit + push under syncBase while the merge is in progress', () => {
    expect(classifyDraft(draft, ctx({ pre: sync, mergeFromBase: true }))).toEqual({ covered: true, settings: ['syncBase'] });
  });

  it('is also covered by push', () => {
    expect(classifyDraft(draft, ctx({ pre: effectivePreapprovals({ push: true }), mergeFromBase: true }))).toMatchObject({ covered: true });
  });

  it('covers nothing when no merge from the base is in progress', () => {
    expect(classifyDraft(draft, ctx({ pre: sync, mergeFromBase: false }))).toMatchObject({ covered: false });
    expect(classifyDraft([call(covered.commitM)], ctx({ pre: sync }))).toMatchObject({ covered: false });
  });

  it('does not stretch to another branch, a bare push, or a commit with other flags', () => {
    for (const bash of ['git push origin main', 'git push', 'git commit --no-edit --allow-empty']) {
      expect(classifyDraft([call(bash)], ctx({ pre: sync, mergeFromBase: true }))).toMatchObject({ covered: false });
    }
  });
});

describe('near misses', () => {
  const misses: Record<string, string> = {
    'another branch': 'git push origin some/other-branch',
    'the base branch without direct landing': 'git push origin HEAD:main',
    'a force push': 'git push --force origin deps/bump-ws',
    'a clustered force flag': 'git push -fu origin deps/bump-ws',
    'an amend': 'git commit --amend -m x',
    'a commit message file outside /tmp': 'git commit -F /etc/passwd',
    'a foreign repo PR': 'gh pr create --repo other/org --base main --head deps/bump-ws --title t --body b',
    'a PR from another head': 'gh pr create --base main --head main --title t --body b',
    'a PR against another base': 'gh pr create --base release --head deps/bump-ws --title t --body b',
    'a reply on another PR': 'gh api --method POST "repos/{owner}/{repo}/pulls/7/comments/1001/replies" --input /tmp/r.json',
    'a reply to a comment not on this PR': 'gh api --method POST "repos/{owner}/{repo}/pulls/42/comments/999/replies" --input /tmp/r.json',
    'a reply on a literal repo': 'gh api --method POST "repos/livekit/x/pulls/42/comments/1001/replies" --input /tmp/r.json',
    'a merge without match-head-commit': 'gh pr merge 42 --squash',
    'a merge of another PR': `gh pr merge 7 --squash --match-head-commit ${SHA}`,
    'an admin merge': `gh pr merge 42 --squash --admin --match-head-commit ${SHA}`,
    'a merge body file outside /tmp': `gh pr merge 42 --squash --body-file /etc/passwd --match-head-commit ${SHA}`,
    'deleting another branch': 'git push origin --delete main',
    'a shell variable': 'git push origin --delete "$BRANCH"',
    'a compound command': 'git push origin deps/bump-ws && gh pr create --base main --head deps/bump-ws --title t --body b',
    'an unrelated write': 'gh issue comment 5 --body hi',
  };
  it.each(Object.entries(misses))('does not cover %s', (_name, bash) => {
    expect(classifyDraft([call(bash)], ctx())).toMatchObject({ covered: false });
  });

  it('does not cover an MCP call', () => {
    const mcp: PinnedCall = { id: 'm', tool: { name: 'mcp__claude_ai_Linear__save_comment', args: {} } };
    expect(classifyDraft([mcp], ctx())).toMatchObject({ covered: false });
  });

  it('does not cover replies or merge on a step with no PR yet', () => {
    expect(classifyDraft([call(covered.prComment)], ctx({ prNumber: undefined }))).toMatchObject({ covered: false });
  });
});

describe('a step whose own branch is the base', () => {
  const onBase = ctx({ branch: 'staging', baseBranch: 'staging' });
  it('never covers pushing or deleting it', () => {
    expect(classifyDraft([call('git push -u origin staging')], onBase)).toMatchObject({ covered: false });
    expect(classifyDraft([call('git push origin --delete staging')], onBase)).toMatchObject({ covered: false });
  });
});

describe('PR numbers', () => {
  it.each(['42.0', '0x2a', '4.2e1', '+42'])('does not read %s as PR 42', (n) => {
    expect(classifyDraft([call(`gh pr merge ${n} --squash --match-head-commit ${SHA}`)], ctx())).toMatchObject({ covered: false });
    expect(classifyDraft([call(`gh pr comment ${n} --body-file /tmp/r.md`)], ctx())).toMatchObject({ covered: false });
  });
});

describe('direct landing', () => {
  const direct = effectivePreapprovals({ push: true, landing: 'direct' });
  it('covers a push of HEAD to the base branch', () => {
    expect(classifyDraft([call('git push origin HEAD:main')], ctx({ pre: direct }))).toMatchObject({ covered: true });
  });
  it('does not cover it without push', () => {
    expect(classifyDraft([call('git push origin HEAD:main')], ctx({ pre: effectivePreapprovals({ landing: 'direct' }) })))
      .toMatchObject({ covered: false });
  });
});

describe('a mixed draft', () => {
  it('is uncovered as a whole when any one call is uncovered, naming that call', () => {
    const res = classifyDraft([call(covered.push, 0), call('gh issue comment 5 --body hi', 1)], ctx());
    expect(res).toEqual({ covered: false, reason: expect.stringContaining('call 1') });
  });

  it('collects every setting a covered draft used', () => {
    const res = classifyDraft([call(covered.commitF, 0), call(covered.push, 1), call(covered.prCreate, 2)], ctx());
    expect(res).toEqual({ covered: true, settings: ['push', 'openPr'] });
  });
});

describe('prNumberOf', () => {
  it('reads the number off a PR url', () => {
    expect(prNumberOf('https://github.com/livekit/egress/pull/1411')).toBe(1411);
    expect(prNumberOf(undefined)).toBeUndefined();
    expect(prNumberOf('https://github.com/livekit/egress/issues/3')).toBeUndefined();
  });
});

describe('gh pr create --reviewer', () => {
  const create = (flags: string) => `gh pr create --title t --body b --base main --head deps/bump-ws ${flags}`;
  const withTeam = ctx({ reviewers: ['livekit/core', 'alice'] });

  it('covers exactly the configured reviewers, in any order or case', () => {
    expect(classifyDraft([call(create('--reviewer alice,LiveKit/core'))], withTeam)).toMatchObject({ covered: true });
    expect(classifyDraft([call(create('-r livekit/core,alice'))], withTeam)).toMatchObject({ covered: true });
  });

  it('does not cover a reviewer the user did not configure', () => {
    expect(classifyDraft([call(create('--reviewer livekit/core,alice,bob'))], withTeam)).toMatchObject({ covered: false });
    expect(classifyDraft([call(create('--reviewer alice'))], ctx())).toMatchObject({ covered: false });
  });

  it('does not cover a second reviewer flag hiding behind the first', () => {
    expect(classifyDraft([call(create('--reviewer livekit/core,alice --reviewer bob'))], withTeam)).toMatchObject({ covered: false });
    expect(classifyDraft([call(create('--reviewer livekit/core,alice -r bob'))], withTeam)).toMatchObject({ covered: false });
  });
});

describe('a review step approving the PR under review', () => {
  const review = (over: Partial<ClassifyContext> = {}) =>
    ctx({ pre: effectivePreapprovals({ approvePr: true }), branch: '', baseBranch: undefined, reviewOnly: true, commentIds: new Set(), ...over });

  it('covers a bare approve of that PR', () => {
    expect(classifyDraft([call('gh pr review 42 --approve')], review())).toEqual({ covered: true, settings: ['approvePr'] });
  });

  it.each([
    ['another PR', 'gh pr review 43 --approve'],
    ['a PR named by URL', 'gh pr review https://github.com/o/r/pull/42 --approve'],
    ['a body', 'gh pr review 42 --approve --body "LGTM"'],
    ['request-changes', 'gh pr review 42 --request-changes --body-file /tmp/v.md'],
    ['a comment review', 'gh pr review 42 --comment --body x'],
    ['any other write', 'gh pr comment 42 --body x'],
    ['a merge', `gh pr merge 42 --squash --match-head-commit ${SHA}`],
  ])('leaves %s to the user', (_n, bash) => {
    expect(classifyDraft([call(bash)], review())).toMatchObject({ covered: false });
  });

  it('needs the approvePr pre-approval', () => {
    expect(classifyDraft([call('gh pr review 42 --approve')], review({ pre: effectivePreapprovals({ push: true }) })))
      .toMatchObject({ covered: false, reason: expect.stringContaining('approvePr') });
  });

  it('is never covered on a writable PR step', () => {
    expect(classifyDraft([call('gh pr review 42 --approve')], ctx({ pre: effectivePreapprovals({ approvePr: true }) })))
      .toMatchObject({ covered: false });
  });
});
