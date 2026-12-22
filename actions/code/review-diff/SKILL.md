---
name: code.review-diff
description: Review a worktree's diff with fresh context — no knowledge of how the code came to be written — by exploring the code around it, not just the diff. Three finder subagents trace state and lifecycle, callers and contracts, and the spec from different angles; a verifier checks every candidate against the code; only confirmed bugs block. Returns a structured list of issues (severity, file, line, comment) plus a summary, and also scans the diff for house-style and test-bar violations. Read-only — recommends only, does not edit.
outpost:
  kind: action
  category: code
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 2400
  retries: 0
---

# code.review-diff

Review of a working-tree diff by a session that did not write it. Does not modify files.

## Inputs

Your inputs are in a JSON file whose path is in `$OUTPOST_ENVELOPE`. Read it before anything
else, quoted exactly like this — an unquoted `$VAR` anywhere in a command gets the whole call
denied:

```bash
cat "$OUTPOST_ENVELOPE"
```

The fields below live under its `inputs` (and `workspace`). Don't go looking at your cwd first:
a controller dispatch runs from the main checkout, whose diff is not the one under review.

If the envelope is unset or the read fails, you can't know what to review. Load
`mcp__outpost__submit_step_failed` through ToolSearch and call it with `jobId` and `stepId`
from `"$JOB_ID"` / `"$STEP_ID"` and a reason that says the envelope couldn't be read. Never
end the turn with only a text message: the step has no output then, and nobody hears why.

| Field | Required | Meaning |
|---|---|---|
| `workspace.repoCwd` | yes | Parent repo path. |
| `workspace.branch` | yes | Branch under review. |
| `context` | no | Optional `{goal, approach, risks, spec, implPlan}` from the step that produced the diff. |
| `diffRange` | no | Git diff range to review instead of the uncommitted diff — see below. |
| `worktreePath` | no | Absolute path of the worktree holding the diff. When set, run every git read as `git -C <worktreePath> …` and read files under it, instead of using your own cwd — see below. |


### `worktreePath` — when the diff lives in somebody else's worktree

Your own cwd is not always where the change is. A controller reviewing its *uncommitted* work
dispatches you with no workspace of your own (`workspace: {"kind":"none"}`) and passes
`worktreePath`, because a checkout of the branch would hold the committed tree — the change
under review would not be in it, you would review an empty diff, and you would report no
issues on code you never read.

When `worktreePath` is set, prefix every git read with `-C` and root every file read at that
path:

```bash
git -C <worktreePath> status
git -C <worktreePath> diff
```

Both are in the `read` group, so no extra grant is needed. If `git -C <worktreePath> diff` and
`git -C <worktreePath> status` both come back empty, **fail the step with `submit_step_failed`** rather than
reporting a clean review — an empty diff means the path or the range was wrong, not that the
code is fine.

### `diffRange`

If `diffRange` is absent, run `git status` + `git diff` to see the changes — this is the default, unchanged behavior: an uncommitted working-tree diff. If `diffRange` is set, run `git diff <diffRange>` instead (e.g. `git diff abc123...def456`) and skip `git status` — there's nothing uncommitted to report, the range itself is the diff under review.

`diffRange` exists for reviewing a PR's worktree, which is a clean detached checkout with no uncommitted changes — reviewing `git diff` there finds nothing and this action would report "no issues" on a diff it never looked at. The caller is expected to pass the three-dot form, `<merge-base>...<head>`, not `<base>..<head>` (two dots). Three dots is "what this branch actually changed since it forked" — `git diff A...B` *means* `git diff $(git merge-base A B) B`. That expansion is the semantics, not a recipe: `git merge-base` is not in this action's grant and running it is denied, so write the three dots and let git find the base itself. Two dots would also pull in every commit that landed on the base branch after the fork, and you'd flag someone else's code as if the PR author wrote it.

The base the diff is measured against is what the verifier compares with (`git show <base>:<file>`): for a `diffRange` it is the left side of the range, otherwise `HEAD`.

## How the review runs

The bugs that cost the most are not visible in the diff. They live where the changed code meets
code that didn't change: state another path also writes, a callback that fires after teardown,
a caller that assumed the old behavior. Reading the diff line by line finds the cheap half. So
you don't review the diff yourself — you map it, send three finders out from it in different
directions, have every candidate checked against the code, and do the cheap hygiene pass
yourself.

### 1. Read the change

The diff (above), `context.spec` and `context.implPlan` when present, CLAUDE.md and any
`AGENTS.md` in the repo, and `cat ~/.outpost/actions/SHARED-style.md` — the bar for comments and
tests where the repo's own files are silent.

### 2. Write the change map

For each changed function, method or type: what state it reads and writes, and the entry points
that reach it (grep its callers). A page, not an essay — it saves the finders rediscovering the
diff's shape, and it is not a substitute for their own exploration. Write it to
`/tmp/review-<STEP_ID>-map.md`.

### 3. Send out the finders

Three `Agent` calls **in one turn**, each with `model: "opus"`. Each prompt is self-contained —
a finder sees nothing of yours — and carries:

- the worktree path and the exact diff command;
- the change map's path;
- the spec and plan (or "none");
- its angle, below;
- this instruction: *Trace beyond the diff — into the callers, callees and the source of any
  dependency the change relies on (module cache, vendored code, `node_modules`). For each
  problem give a concrete trigger sequence: what happens, in what order, and what goes wrong.
  Flag anything plausible; a verifier checks every candidate, so filtering is not your job.
  Don't report style, naming or tests.*
- the return shape: a JSON array, and nothing else, of
  `{ "file", "line", "title", "scenario", "evidence": ["path:line", …], "introducedByDiff": bool }`.

| Finder | Angle |
|---|---|
| State, lifecycle & concurrency | Every piece of state the change creates or mutates: who else writes it, and what happens to it across start, early end, restart or reconnect, reset, shutdown, and repeated or out-of-order events. The threads, goroutines and callbacks that touch it; lock ordering; races; leaks; error paths that leave it half-updated. |
| Callers & contracts | Every caller of changed code and every callee it now relies on, read in their own source: assumptions the change breaks, values it now passes or returns that a caller mishandles, errors swallowed or wrapped wrong at those boundaries. |
| Spec & whole change | First, every commitment in the spec and every plan task: is there code behind it, and does it behave the way the spec means? A commitment with nothing behind it, or a plan task with no diff and no explanation, is a candidate. Then the whole change read with no angle, files in a different order from the diff. |

A finder that errors, times out, or returns something that isn't the array: retry it once. If
the `Agent` tool is denied, or fewer than 2 of the 3 finders return, call `submit_step_failed`
naming the angles that failed — a review missing most of its angles must never read as clean.
With 2 back, carry on and name the missing angle in the summary.

### 4. Dedupe

The same defect reported by more than one finder becomes one candidate. How many finders raised
it is not a signal — with three different angles, agreement is rare and means little.

### 5. Verify

One `Agent` call (`model: "opus"`) per batch of up to 12 candidates; a second in parallel only
when there are more. The verifier's prompt says that the finders were told to over-flag, gives
it the worktree path, the base, and the numbered candidates, and asks for each:

```jsonc
{ "index": 0, "verdict": "confirmed" | "refuted" | "uncertain", "introducedByDiff": true,
  "impact": "breaks" | "minor", "reason": "…", "evidence": ["path:line", …] }
```

- `confirmed` only when it has read the cited code, and whatever else it takes, and can point to
  the lines that make the trigger sequence reachable. The finder's reasoning is not evidence.
- `introducedByDiff` from the base version of the code (`git -C <worktreePath> show <base>:<file>`),
  not from the finder's claim.
- `impact: "breaks"` for any crash or panic, any leak (memory, goroutines or threads, file
  handles, connections, locks, guards held forever), any hang, and any unintentional change in
  behavior — a wrong result, lost, duplicated or reordered data or events, a state the spec didn't
  ask for. Whether anyone would notice soon is not the test. `minor` is only for what changes no
  behavior: wording of a log or message, negligible cost, cosmetic output.

A batch that fails twice: its candidates are all `uncertain`, and the summary says so.

### 6. Hygiene pass — yours

Over the diff itself:

- Stray debug prints / commented-out code / "// removed: previously did X" epitaphs.
- Comments that fail `SHARED-style.md`'s bar: restating code, name-restating functions, narrating mechanism or task history (`// fix for ENG-123`), or running past one line on internal code. Name each one; "too many comments" is not actionable.
- Half-finished slices, dead branches added "just in case", backwards-compat wrappers inside a repo the owner controls.
- Files touched off-target (auto-format sweeps, accidental dependency bumps).
- A change to a project's `acceptance/*.json` (or an older project's `features.json` `passes` value) — a new or changed pass is `severity: "error"`, a removed one `warn` — unless `context` says the diff lands a `project.accept-milestone` output and lists every pass with its evidence refs. Only that evaluator records a pass; an implementer's confidence is what it exists not to trust. A change to `map.json` outside a project landing step is `warn`: planning steps own it.
- Tests that fail `SHARED-style.md`'s Tests bar: tests of simple helpers or basic logic, tests that assert on mocks, pin a library, or restate the implementation's own shape. **Each one is `severity: "error"`** — the user otherwise deletes them by hand on every PR, so an unwarranted test blocks the PR exactly like a bug. Name the test and say "delete"; if every test in a new file fails the bar, say "delete the file". A missing test is a finding only when the change adds non-obvious behavior or a side effect that could break silently.

Everything here other than unwarranted tests and acceptance passes is `info` or `warn`.

### 7. Map to issues

| Verifier said | Severity |
|---|---|
| confirmed, introduced by the diff, `breaks` | `error` |
| confirmed, introduced by the diff, `minor` | `warn` |
| uncertain | `warn`, comment starts `Unverified:` |
| refuted | dropped |
| confirmed, not introduced by the diff | `info`, comment starts `Pre-existing:` |

Each `error` and `warn` comment gives the trigger sequence in one or two sentences and the key
`path:line`. The summary opens with the counts — `candidates N: confirmed C, refuted R,
uncertain U` — and names any missing angle or failed verifier batch.

## Re-review passes

When the brief names `pass N` with N ≥ 2, the controller has already told you what the previous
pass found, what it declined and why, and what the fix round changed. Scope the pass to that, so
the loop converges instead of re-hunting the whole diff each time:

- Send out only the **State, lifecycle & concurrency** and **Callers & contracts** finders, aimed at
  the fix round's changes: did each fix land, did it break anything, and are there siblings of the
  fixed bug — the same root cause elsewhere — that it missed.
- Give every finder and the verifier the previous findings and the Declined list. Nothing Declined is
  re-raised.
- Add the **Spec & whole change** finder only if the fix round touched files outside the previous
  pass's diff.
- If neither finder returns, `submit_step_failed`.

The hygiene pass runs over the whole diff as usual.

**What may block on a re-review.** Every `error` costs the step another fix round and another
pass, so from pass 2 on §7's table is narrowed. A finding is `error` only when it is one of:

- a regression the fix round introduced, in code it changed;
- a previous pass's `error` the fix round didn't actually fix;
- a crash, hang, leak or lost/corrupted data, wherever in the diff it sits.

Anything else confirmed is `warn`, however the verifier rated it. That includes a behavior the
earlier passes missed in code the fix round didn't touch, and every divergence from the spec,
mockup or copy: a label, layout or state drawn differently, a fixture or preview that doesn't
match, a line of text that reads differently. Those are real, and the controller fixes them when
they're cheap, but they are not a reason to run the loop again. Say in the summary how many
findings this rule moved down.

## Output

```jsonc
{
  "summary": "candidates 9: confirmed 3, refuted 5, uncertain 1. One off-by-one in pagination drops the last row; two stale comments to delete.",
  "issues": [
    { "severity": "error", "file": "src/page.ts", "line": 47, "comment": "Fetching the final page ends the loop at length-1, so the last row is never returned (src/page.ts:47)." },
    { "severity": "info",  "file": "src/page.ts", "line": 12, "comment": "Comment restates the function name." }
  ]
}
```

The outpost MCP tools are deferred behind ToolSearch — load the schema first:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output", max_results: 1 })
```

If the tool doesn't come back, halt. The daemon will mark the step failed when your turn ends. Do NOT try to submit the review as your final text message.

Then call `mcp__outpost__submit_step_output` with `output` set to the JSON-stringified review object. Stop.

## Before you exit — journal a blocker

`submit_journal` is deferred behind ToolSearch:

```
ToolSearch({ query: "select:mcp__outpost__submit_journal", max_results: 1 })
```

```
mcp__outpost__submit_journal({
  action: "code.review-diff",
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  outcome: "reviewed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, an allowlist gap, a missing or
ambiguous envelope field, a documented command that didn't exist, anything you had to
guess at or work around. Journal it even when you recovered and the step succeeded. These
recur identically on every future run of this action until a human sees them, and this
journal is the only place `meta.improve-actions` looks.

Name the exact command or field. "`git clone` denied — this action's `allowlist.json` has
no clone rule" is actionable; "permissions were too tight" is not. Skip the journal only
when the run was genuinely unremarkable; don't pad.
