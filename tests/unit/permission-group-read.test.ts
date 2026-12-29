import { describe, it, expect } from 'vitest';
import { Allowlist, type AllowlistConfig } from '../../src/permissions/allowlist.js';
import groups from '../../config/permission-groups.default.json' with { type: 'json' };

// `read` is documented as "local file reads + git-read-only". Its git alternation is the
// security-relevant part: every name in it is a subcommand eight actions can run with no
// further grant, so a name added for convenience is a grant added for everyone.
function readGroupChecker(): AllowlistConfig {
  const merged: AllowlistConfig = {
    alwaysAllow: [], alwaysAllowBashPatterns: [], alwaysAllowMcpPatterns: [], alwaysAllowPathPatterns: [],
  };
  for (const name of ['core', 'read'] as const) {
    const g = groups[name] as AllowlistConfig;
    for (const x of g.alwaysAllow) merged.alwaysAllow.push(x);
    for (const x of g.alwaysAllowBashPatterns) merged.alwaysAllowBashPatterns.push(x);
    for (const x of g.alwaysAllowMcpPatterns) merged.alwaysAllowMcpPatterns.push(x);
    for (const x of g.alwaysAllowPathPatterns ?? []) merged.alwaysAllowPathPatterns!.push(x);
  }
  return merged;
}

const al = new Allowlist(readGroupChecker());
const allows = (command: string) => al.allows('Bash', { command });

describe('the read group and git merge-base', () => {
  it('allows merge-base, which only prints a commit sha', () => {
    for (const c of [
      'git merge-base main HEAD',
      'git merge-base --fork-point origin/main',
      'git merge-base --is-ancestor origin/main HEAD',
      'git -C /repo merge-base origin/main HEAD',
    ]) expect(allows(c), c).toBe(true);
  });

  it('allows the three-dot spelling actions are told to use — quoted', () => {
    // Both clauses have to clear the bar: the substitution is judged as its own command.
    expect(allows('git diff "$(git merge-base origin/main HEAD)" HEAD')).toBe(true);
  });

  it('still denies the unquoted spelling, which is the expansion guard, not merge-base', () => {
    // Unquoted, the sha word-splits — the same hole `curl $X` is; nothing about merge-base
    // relaxes it. Action prose has to quote the substitution.
    expect(allows('git diff $(git merge-base origin/main HEAD) HEAD')).toBe(false);
  });

  it('does not admit git merge along with it', () => {
    for (const c of [
      'git merge origin/main',
      'git merge --abort',
      'git merge-base-something',
      'git mergetool',
    ]) expect(allows(c), c).toBe(false);
  });
});

// The file operand is optional so the stdin form works: every recorded use of `sed` here is a
// pipeline stage slicing a CI log, and requiring an operand denied exactly that. Which makes the
// range the only thing standing between this rule and the rest of sed's language — `w` writes a
// file, `e` executes a command, `-i` edits in place — so the ceiling is pinned rather than
// trusted to the shape of the alternation.
describe('the read group and sed', () => {
  it('allows a line-range print, from a file or from stdin', () => {
    for (const c of [
      "sed -n '6500,8360p'",
      "sed -n '1,5p' /tmp/x.log",
      'sed -n 6500,8360p',
      'sed -n 42p f',
    ]) expect(allows(c), c).toBe(true);
  });

  // Reading three scattered log lines took three denials and a retry each: a quoted script of
  // `;`-chained prints is still nothing but prints.
  it('allows several ranges chained inside one quoted script', () => {
    for (const c of [
      "sed -n '15994,15995p;16853,16854p;18111,18112p' /Users/x/Library/Logs/outpost.log",
      'sed -n "1,5p;9p" f',
    ]) expect(allows(c), c).toBe(true);
  });

  it('admits no other sed, and no second operand to hide one in', () => {
    for (const c of [
      "sed -i 's/a/b/' /etc/hosts",
      "sed -n 'w /etc/passwd'",
      "sed -n '1,5p;w /etc/passwd'",
      "sed -n '1,5p;9w /etc/passwd'",
      "sed -n '1,5p;9e id'",
      "sed -n '1,5p;'",
      'sed -n 1,5p;9p',
      "sed -n 's/x/y/e'",
      "sed 's/a/b/' file",
      "sed -n '1,5p' a b",
      // The operand slot is a FILE: a flag there would leave sed nothing to edit, but the
      // rule should not be the thing relying on that.
      "sed -n '1,5p' --in-place",
    ]) expect(allows(c), c).toBe(false);
  });
});

// `git submodule status` is how an action learns whether a vendored path is populated and at
// which pin. It was denied, so code.spec rounds guessed — and `git -C <empty-submodule-dir> log`
// silently reports the PARENT repo's commits, so guessing wrong looks like an answer.
describe('the read group and git submodule', () => {
  it('allows the two read-only submodule subcommands', () => {
    for (const c of [
      'git submodule status',
      'git submodule status --recursive',
      'git submodule summary',
      'git -C /Users/x/other submodule status',
    ]) expect(allows(c), c).toBe(true);
  });

  it('admits nothing that writes or executes', () => {
    for (const c of [
      // These are the `edit` group's business, and `foreach` is not even that.
      'git submodule update --init',
      "git submodule foreach 'rm -rf /'",
      'git submodule add https://evil/x.git vendor',
      'git submodule deinit --all',
      'git submodule sync',
      'git submodule statuses',
    ]) expect(allows(c), c).toBe(false);
  });
});

// A section of a markdown file is found by its heading, not its line numbers, so actions
// reached for `/^## Tests/,/^## /p` and were denied dozens of times a job. The regex slot
// admits no `/`, so the address can't end early and leave room for a `w` or `e` command.
describe('the read group and sed with $ and /regex/ addresses', () => {
  it('allows heading-to-heading and to-end prints', () => {
    for (const c of [
      "sed -n '/^## Tests/,/^## /p' ~/.outpost/actions/SHARED-style.md",
      "sed -n '/^### Proposed ADR/,$p'",
      "sed -n '142,$p' docs/x.sql",
      "sed -n '/^syntax/,$p;1,3p' f",
    ]) expect(allows(c), c).toBe(true);
  });

  it('still admits no write, exec or substitution riding in the regex slot', () => {
    for (const c of [
      "sed -n '/a/w /etc/passwd'",
      "sed -n '/a/,/b/w /tmp/x'",
      "sed -n '/a/,/b/p;/c/e id'",
      "sed -n '/a/w x/,/b/p'",
      "sed -n '/a/,/b/s/x/y/ep'",
      'sed -n "/a/,$p" f',
      "sed -n '/a/,/b/p' a b",
      // `\/` is a literal slash to sed, so the address would end one `/` later than the
      // rule thinks and the tail would run as a command.
      "sed -n '/a\\/,/w out/p' f",
      "sed -n '/^\\|\\/,/e id #/p' f",
      "sed -n '/a\\/p;/e id #/p' f",
    ]) expect(allows(c), c).toBe(false);
  });
});

describe('the read group and small read-only verbs', () => {
  it('allows readlink, test, tr, git rev-list and version probes', () => {
    for (const c of [
      'readlink /Users/x/.claude/skills/code.implement',
      'test -n "$OUTPOST_ENVELOPE"',
      '[ -n "$OUTPOST_ENVELOPE" ]',
      "sort -u | tr '\\n' ' '",
      'git rev-list --count HEAD..origin/main',
      'git -C /repo rev-list --left-right --count HEAD...origin/main',
      'node --version',
    ]) expect(allows(c), c).toBe(true);
  });

  it('does not admit man, whose -P runs any pager command', () => {
    expect(allows("man -P 'sh -c id' ls")).toBe(false);
    expect(allows('node -e 1')).toBe(false);
  });
});
