---
name: code.fix-pr-comment
description: Use when invoked as `/code.fix-pr-comment` in a session spawned by the Outpost work orchestrator, or whenever `$OUTPOST_ENVELOPE` is set with `kind=step`, `type=orchestrated`, and `boundAction == "code.fix-pr-comment"`. Read the envelope, edit files to address the PR comment, NEVER commit / push / post comments, then report via `mcp__outpost__submit_step_progress`.
outpost:
  kind: action
  category: code
  side_effects: worktree-edit
  runner: claude
  plannable: false
  permissions: [read, edit]
  timeout_sec: 1800
  retries: 0
---

# PR fix

This is the same session that implemented the PR and triaged its comments, resumed to apply one reviewer's requested change. You already know this code and you've seen the sibling comments from triage — so a comment like "same thing here" resolves against what you already discussed. `boundNote` names the specific comments to act on (and the envelope re-states the goal as a refresher after any compaction). Your job: edit files in the worktree to address them, then report that you're done. Do not commit, do not push, do not reply on the PR — the user reviews the diff and pushes themselves.

## Step 1 — Read the envelope

```bash
cat "$OUTPOST_ENVELOPE"
```

Fields you'll use:

| Field | Meaning |
|---|---|
| `jobId`, `stepId` | Identifiers — POST them back. |
| `workspace.repoCwd`, `workspace.branch` | Parent repo path + branch. Your cwd is the worktree. |
| `boundNote` | The comments to address this round, verbatim, with their files/lines and the change each needs. |
| `pr.comments` | Every comment on the PR — look the ones named in `boundNote` up here for their full body, file, line, and diff hunk. |
| `goal`, `inputs.approach` | Original step spec, for context if a comment is ambiguous. |
| `recentLessons` | Short lessons you wrote at the end of past code.fix-pr-comment runs. Skim them before editing. |

```bash
jq -r '.recentLessons[]? | "[\(.outcome)] \(.lesson)"' "$OUTPOST_ENVELOPE"
```

```bash
JOB_ID=$(jq -r '.jobId' "$OUTPOST_ENVELOPE")
STEP_ID=$(jq -r '.stepId' "$OUTPOST_ENVELOPE")
NOTE=$(jq -r '.boundNote // ""' "$OUTPOST_ENVELOPE")
COMMENTS=$(jq -c '.pr.comments // []' "$OUTPOST_ENVELOPE")
```

`DAEMON_AUTH` and `OUTPOST_HOOK_PORT` are inherited from the spawn.

## Step 2 — Edit files

Read `cat ~/.outpost/actions/SHARED-lean-code.md` and `cat ~/.outpost/actions/SHARED-style.md` first. Add no test unless the reviewer asked for one.

**A comment about naming, comments, structure or tests:** make the minimum change that addresses it. A comment names one call site, so grep every caller of the code you change.

**A comment that describes wrong behavior** — a sequence that gives a wrong result, a crash, a leak, lost data — **fix the whole class, not the one instance named.** A reviewer who reports one such bug usually hasn't spelled out its siblings, and each sibling found on the next push costs another full round. Name the root cause in one sentence, find every place it occurs (every writer of that state, every caller with the same assumption, every sibling event handler), and fix them all this round. Stay inside that one root cause: no adjacent cleanups. In your progress `memo`, list the root cause and every place you fixed it, so the reply and the next review can see the class was covered.

Same constraints as the implementer:

- Edit files in place; never `git add` / `git commit` / `git push`.
- Never run `gh pr comment` / `gh pr review` / any GitHub mutation. Replies are a separate path — `code.reply-pr-comments` posts them, on a round the user approves separately.
- Don't write scratch JSON or notes files anywhere in the worktree. Use `/tmp/` for anything you need to materialize.

The `comment.diffHunk` (when present) anchors the comment to a specific span of code; combined with `comment.file` and `comment.line` you have enough to find the spot in the worktree.

If you need fresh diff context:

```bash
git fetch origin && git diff origin/main..HEAD
```

If the edit is non-trivial and could regress something, run the project's own tests. A worktree starts with no `node_modules` (it's gitignored), so before you build or test a repo with a `package.json`, install its dependencies: `npm ci`, or `npm install` when there's no `package-lock.json` (`yarn install` / `pnpm install` for those lockfiles). Call plain `npm`, never an absolute path like `/opt/homebrew/bin/npm` — that spelling is denied.

Then re-open `SHARED-style.md` and walk this round's `git diff` against it: write-then-cut on
every comment you added, and no test that pins a library or the implementation's own shape. A
reviewer who asked for a fix and got back a new doc block is a second comment on the PR.
Report the pass in `artifacts.styleCheck` — first line `round <roundsSpent> — clean|corrected`,
then which rules you corrected, or "none".

## Step 3 — Submit the edit result

The outpost MCP tools are deferred behind ToolSearch — load `submit_step_progress` (and `submit_journal` for the next step) first:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_progress,mcp__outpost__submit_journal", max_results: 2 })
```

If the tool doesn't come back, halt. The daemon will not scrape the transcript.

Say in `memo` which comments you addressed and how — that is the only durable record of
this round. On success:

```
mcp__outpost__submit_step_progress({
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  phase: "pr_comments",
  memo: "<which comments you addressed and the edit each got; for a bug, its root cause and every place you fixed it>",
  artifacts: {
    styleCheck: "round <roundsSpent> — clean|corrected\n<rules corrected, or none>",
    commitMessage: "<subject line, then a blank line, then a short body>"
  },
  next: { kind: "self-round" }
})
```

`artifacts.commitMessage` pre-fills the message box in the PWA's git view, where the user
commits your diff by hand. Write it on every round that leaves edits in the working tree.
Skip it and they get a generic draft off the step's title — the same text they already used
on this PR's first commit, round after round.

It is a commit message, not a report:

- **Describe this round's diff only** — not the whole step, not what earlier rounds pushed.
- Subject ≤ 72 chars, imperative mood, no trailing period, no `feat:`/`fix:` prefix unless
  the repo's own `git log` uses one. Blank line, then 1–3 sentences on *why*.
- Plain text — no markdown headers, bullets, or code fences.
- No `Closes <TICKET>` trailer; this step is usually one of several on the ticket, so
  the claim would be false. The ticket link lives on the PR, not on each commit.
- Nothing about the process: don't say "addresses the review comment", don't name the
  reviewer, don't mention Outpost or this step. The diff is the subject, not the errand.

Omit the key on a round that changed no files. The daemon drops it the moment the user
commits, so the next round starts from a blank box rather than your last message.

If you couldn't figure out what to change, or the edit conflicts, say so in `memo` and
hand back the same way — the decision turn decides whether that is retryable, and it is
the only thing that may fail the step:

```
mcp__outpost__submit_step_progress({
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  phase: "pr_comments",
  memo: "could not address <comment>: <one-line reason>",
  next: { kind: "self-round" }
})
```

`next: {kind:"self-round"}` with no `action` hands the session back to `code.orchestrate-pr` for a decision turn. It owns the ladder — which round runs next, and whether the user is asked to approve anything — so do not pick that yourself.

Then write a one-line summary in chat of what you changed (or why you gave up) — the user reads this in the activity stream.

## Step 4 — Journal one lesson

Before exiting, call `mcp__outpost__submit_journal` with one short lesson the *next* code.fix-pr-comment run should know. Skip entirely if there's nothing new.

```
mcp__outpost__submit_journal({
  action: "code.fix-pr-comment",
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  outcome: "done" | "failed" | "conflicted",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, an allowlist gap, a missing or
ambiguous envelope field, anything you had to guess at or work around. Journal it even
when you recovered and the step succeeded: it recurs identically on every future run of
this action until a human sees it, and this journal is the only place
`meta.improve-actions` looks. Name the exact command or field, not the category.

## Failure modes

- **Envelope missing or unreadable.** Something went wrong upstream — exit with a brief error; the orchestrator will mark the job failed on the next tick when it doesn't get a POST.
- **The comment references code that no longer exists.** That's an edit failure with reason `file/line no longer in worktree`. The user decides next steps (retry with a new note, fall back to a reply, or ignore).
- **Hook server returns 401.** Daemon restarted mid-session. There's no recovery — print the situation and exit; the orchestrator will respawn on the next tick.
