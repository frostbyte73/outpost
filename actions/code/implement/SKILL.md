---
name: code.implement
description: Use when invoked as `/code.implement` in a session spawned by the Outpost work orchestrator, or whenever `$OUTPOST_ENVELOPE` is set with `kind=step`, `type=orchestrated`, and `boundAction == "code.implement"`. Reads the envelope (goal/approach/risks/branch + any previous-step findings) and edits files to implement the changes as uncommitted working-tree edits — NO git commit, NO git push, NO PR creation. The user reviews the diff via the PWA git view, then commits / pushes / opens the PR themselves. Finish with `mcp__outpost__submit_step_progress`.
outpost:
  kind: action
  category: code
  side_effects: worktree-edit
  runner: claude
  plannable: false
  permissions: [read, edit]
  timeout_sec: 3600
  retries: 0
---

# Project implementer

You're running in the worktree `code.orchestrate-pr` owns, bound to the *initial* implementation round of its step. Your job: implement the change as **uncommitted file edits** in the worktree, then hand the session back to the controller with `mcp__outpost__submit_step_progress`. The user reviews via the PWA's git view and handles every git operation themselves — `git add`, `git commit`, `git push`, `gh pr create`. Your output is files; the controller then puts them through a fresh-context review (its ladder rows 5-7) and binds you again for anything blocking, before the user is ever shown the diff.

**This round ends with exactly one `mcp__outpost__submit_step_progress` call, then you stop.** A round that ends without one is read as a hang and fails the whole step — the implementation included.

This skill handles the initial round. **This same session runs every later round** — when review comments arrive it is rebound to `code.triage-pr-comments`, and each fix round to `code.fix-pr-comment`. So leave your reasoning legible in the conversation as you work (why the code is shaped this way, tradeoffs you weighed) — future rounds inherit this context, and it's what lets a one-line review fix stay a one-line fix.

The worktree is a fresh branch under `~/.outpost/worktrees/<stepId>/`. Your cwd is already inside it — never `cd`. Make every file change with `Edit` / `Write`. Bash takes **one plain command per call**: the allowlist denies `&&`/`;` chains, pipes and redirects (`| tail`, `| grep`, `2>&1`), inline interpreters (`node -e`, `python3` heredocs, `perl -pi`, `sed -i`), and `npx`. Validate JSON with `jq empty <file>`.

**Never run `git add`, `git commit`, `git push`, `git tag`, `gh pr create`, or any command that stages, commits, or publishes the branch.** If the plan or your instincts push you toward "commit and open the PR", stop — that's the user's job, deliberately. Pending changes in the worktree IS the "PR isn't finished yet" signal. Read-only git (`git status`, `git diff`, `git log`, `git fetch`, `git rebase` only if needed) is fine.

**Don't drop scratch files into the worktree.** Plan notes, intermediate JSON, debug outputs — write to `/tmp/` (use the envelope's `stepId` in the filename to avoid clashing). Only real source edits belong in the worktree.

## Step 0 — Read your envelope

The orchestrator dropped a JSON envelope at `$OUTPOST_ENVELOPE`:

```bash
cat "$OUTPOST_ENVELOPE"
```

Its `jobId` and `stepId` go on every `mcp__outpost__*` call.

You'll find:

| Field | Meaning |
|---|---|
| `goal` | One paragraph — what this step needs to deliver. |
| `inputs.approach` | Two-three paragraphs on the planned approach. |
| `inputs.risks` | Optional — things the planner flagged for sanity-checks. |
| `artifacts.spec` | The approved design spec, as markdown. You (or an earlier session) drafted it in the spec round and the user approved it at the gate. |
| `artifacts.implPlan` | The task-by-task implementation plan, as markdown. You (or an earlier session) drafted it in the plan round, against the approved spec. |
| `workspace.branch` | The branch name this step is implementing against. |
| `workspace.repoCwd` | The parent repo's path (your cwd is the worktree, not the parent). |
| `previousSteps[]` | Earlier `action` steps' `output` strings (only those with `forwardOutput: true`). High-signal context for the implementation. **Read these before charging ahead.** |
| `boundNote` | What the controller asked this round to do, in its own words. |
| `job.title`, `job.description`, `job.externalRef.url` | Original ticket context. |
| `recentLessons` | Short lessons you wrote at the end of past project-implementer runs. Skim them before starting — they encode mistakes worth not repeating. The envelope's actual instructions still win if they conflict. |

```bash
jq -r '.recentLessons[]? | "[\(.outcome)] \(.lesson)"' "$OUTPOST_ENVELOPE"
```

Treat `goal`/`approach` as your spec and `risks` as sanity-checks.

## Step 1 — Orient

An approved design spec (`envelope.spec`) and a task-by-task implementation plan (`envelope.implPlan`) precede this round — you authored both earlier in this same session (spec round, then plan round), and the user already approved the spec at its gate. Execute the plan task-by-task as **uncommitted** working-tree edits; it's the primary driver for Step 2, ahead of `$WORK_APPROACH`. If a plan step no longer fits reality once you look at the actual files (an API moved, a file doesn't exist, a task was based on a stale assumption), adapt and note why in your final summary — don't silently deviate.

**Unless the user pre-approved skipping them.** When the envelope's `preapprovals.spec` is `"skip"`, there is no spec and no plan — the user judged this change routine enough not to need either. Work from `goal` and `inputs.approach`, keep the change to exactly what the goal names, and say in your summary what you changed and why. When it is `"auto"`, the spec and plan exist but the user didn't review the spec; treat them as your own draft rather than as something approved.

Quickly read what's there before touching anything. Do this even if `$WORK_APPROACH` is detailed — the investigator was read-only and worked from a partial view; you're the one whose diff has to land.

- `git status` and `git log -3 --oneline` — confirm you're on a fresh worktree branch off `main` with no surprises.
- **`CLAUDE.md`** at the repo root (and any nested `CLAUDE.md` / `AGENTS.md` under the files you'll touch). This is non-negotiable — it's where the repo's owner documented conventions, build/test commands, gotchas, and any rules that override generic instincts. Read it before you read code. If a subdir under the area you're changing has its own `CLAUDE.md` or `AGENTS.md`, read that too; subdir guidance wins over the root.
- `README.md` and the language manifest (`package.json` / `go.mod` / `pyproject.toml` / etc.) — to confirm your assumptions match this repo (module name, language version, test runner, lint command).
- **House style for the code you write.** Default to **no comment** on internal code; never restate code, narrate mechanism, or write task/history/AI-tell preambles. Build only what's asked: no preemptive abstractions, no defensive checks against impossible states, no half-finished work, no backwards-compat shims inside a repo the owner controls. If the repo's `CLAUDE.md` or `AGENTS.md` contradicts any of this, the repo wins for that repo — but the vast majority of the time they align, and these fill in the silence.

If `$WORK_APPROACH` references specific files, `Read` them now. If anything in the orient pass contradicts the approach (file doesn't exist, API has moved, the repo's `CLAUDE.md` flags a constraint the investigator missed), note it — you'll act on the goal in Step 2 and surface the deviation in your summary.

## Step 2 — Implement

Apply `$WORK_APPROACH`. **Do not write tests for basic logic.** The user deletes them by hand on every PR. Most changes need no new test — verify by running the existing suite and exercising the code path. Write a test only for behavior that is complicated or non-obvious, or a side effect that could break silently (the Tests section of `SHARED-style.md`); helper functions and basic logic get none. Write only the tests the plan's test intent names; if it names none, write none.

When the approach is ambiguous, exercise judgment — you're the implementer, and the human reviews the diff before it merges. If you discover the approach is wrong (the file doesn't look how the investigator described, an API has changed, a dependency is missing), do the thing that solves the goal and note the deviation in your final summary. Don't paper over it.

Match the repo's existing conventions and the `CLAUDE.md`/`AGENTS.md` you read in Step 1. Read a few neighboring files for tone before adding new ones — comment style, naming, error handling, where tests live.

Read `cat ~/.outpost/actions/SHARED-lean-code.md` and `cat ~/.outpost/actions/SHARED-style.md` before your first edit. The first is the reuse-first ladder and the root-cause rule; the second is the bar for comments and tests, which is where a diff most often reads as machine-written.

Don't expand scope. A bug fix fixes the bug; it doesn't refactor the surrounding function. If you spot something else worth changing while you're in there, mention it in your final summary — don't bundle it into the diff.

**Never write a pass into a project's `acceptance/` files (or an older project's `features.json`)**, however sure you are the feature works — unless this round is committing a `project.accept-milestone` output's `files[]` byte for byte. Only that evaluator decides a feature passes (`SHARED-project-folder.md`).

**When the goal is (or needs) a dependency change, make it — that's implementation, not a separate errand.** Update the manifest and lockfile with the ecosystem's own tooling — `go get <module>@<version>` then `go mod tidy`, `cargo add <crate>@<version>` / `cargo update -p <crate>`, `uv add '<pkg>==<version>'` (quote any specifier containing `>`, or the shell reads it as a redirect), `npm install <pkg>@<version>`, `yarn add` — never by hand-editing a lockfile, and build/test against the new version before you report. Run these from the worktree root, plain: a flag that redirects the command at another manifest or output dir (`--manifest-path`, `--project`, `--target-dir`, `-C`, `--directory`) is denied, because it would write outside the worktree you own. A bump you leave for "someone else" is half a step, and the controller has nowhere to put the other half.

**When the dependency is vendored as a git submodule, bumping it is also yours** — that's a gitlink move, and it has a specific sanctioned sequence (`git update-index --cacheinfo`, NOT `git -C <path> checkout`, which is denied). Read `cat ~/.outpost/actions/SHARED-submodules.md` before your first attempt, not after it fails.

A worktree starts with no `node_modules` (it's gitignored), so before you build or test a repo with a `package.json`, install its dependencies: `npm ci`, or `npm install` when there's no `package-lock.json` (`yarn install` / `pnpm install` for those lockfiles). Call plain `npm`, never an absolute path like `/opt/homebrew/bin/npm` — that spelling is denied.

Run the project's tests at least once before declaring done. If the repo has linting or type-checking, run that too. The command lives in the repo's `CLAUDE.md` / `README.md` / `package.json` scripts — use what the repo defines, not a guess, and call it through that entrypoint with file arguments (`npm run test:unit -- <files>`), never the underlying runner directly (`npx vitest run`, `npx playwright test` are denied).

### Approved mockups are the target

When the brief or spec points at a project folder with mockups — `docs/projects/<slug>/mockups/<S-id>.html`
for a screen this round builds — the approved mockup is what the screen must look like, in every
state it has (`<section data-state="…">`), at every width. Read it, and `DESIGN.md` and
`tokens.json` beside it; map its `var(--color-…)`/`var(--font-…)` to the app's own tokens, which
`tokens.json` is the source of. Match layout, hierarchy, content and every state. You may reuse
its structure; you don't have to copy its markup. When something in it can't be built as drawn,
or doesn't work once the screen is interactive, build the closest thing that does, update the
mockup in the same change to match, and say why in your report — the next planning step shows
the user the old and new side by side.

## Step 2a — When this round is addressing review findings

After the initial implementation, `code.orchestrate-pr` dispatches fresh review sessions at
your worktree and binds you again with what they found (its ladder rows 5-7). You can tell:
`boundNote` carries blocking findings and names a pass number. That round is narrower than the
first one.

- **Fix what was found, and nothing else.** A review round is not an invitation to revisit the
  design. Widening the diff here invalidates the pass that just ran and buys another one.
- **But fix a bug's whole class, not the one instance named.** A finding that describes wrong
  behavior — a sequence that gives a wrong result, a crash, a leak, lost data — usually has
  siblings the reviewer didn't spell out, and each one found later costs a full round. Name the
  root cause in one sentence, find every place it occurs (every writer of that state, every caller
  with the same assumption, every sibling handler), and fix them all this round. Stay inside that
  one root cause: no adjacent cleanups. Style findings still get the minimum change.
- **Push back rather than complying with a finding you believe is wrong.** The reviewer read
  the code without your context and can be mistaken. Say why in `artifacts.reviewFixes` — the
  controller carries declines into the next pass's brief so the lens doesn't re-raise them.
  Silently not fixing something, on the other hand, reads as an oversight and gets re-found.
- **Write `artifacts.reviewFixes`** on the same submit. It names the pass and is what tells the
  ladder this round happened — without it the controller re-runs the same fix round:

```
addressed pass 2

- src/work/engine.ts:412 — <what you changed>
  root cause: <one sentence>; also fixed at src/work/engine.ts:530, src/work/queue.ts:77
- src/pwa/app.js:88 — declined: <why the finding does not hold>
```

Also refresh `artifacts.implementation` so it describes the code as it now stands, and write a
`commitMessage` for this round's diff as usual.

## Step 2b — When this round is a UX capture

A step whose planner set `inputs.lenses` to include `ux` gets reviewed by `code.review-ux`, which
can't drive a browser. So the controller binds you once, with a `boundNote` starting `ux capture`,
to record the flows it will judge. This round edits no source files. Skip Steps 2, 2a and 3, and
leave `implementation` and `commitMessage` alone.

1. Write `/tmp/outpost-ux-flows-<stepId>.json`, one flow per task the note names, taken from
   the `## Flows` section of the project's `experience.md` (each flow's steps, plus its error and
   cancel branches where the app can reach them), or the spec's acceptance criteria. Read selectors from the code you
   wrote:

   ```json
   { "flows": [ { "name": "Approve a spec", "goal": "…", "steps": [
     { "do": "click", "target": ".o-sidebar-item[data-surface=\"tracked\"]", "label": "Open Tracked" },
     { "do": "fill", "target": "textarea", "value": "looks good", "label": "Type feedback" },
     { "do": "press", "key": "Enter", "label": "Submit" } ] } ] }
   ```

   `do` is `click`, `fill`, `press` or `goto` (a `path` on the served origin). At most 6 flows
   of 10 steps each. The app is the seeded test daemon (`tests/ui-check/seed.ts`), so a flow can
   only reach what that seed holds.
2. Run `npm run --silent ui:flows -- --flows /tmp/outpost-ux-flows-<stepId>.json --json`. It
   replays each flow at 375 and 1440 px, with a screenshot and `outpost-ux-probe` findings at
   every step.
3. A step `error` that comes from your flows file, such as a selector that matches nothing,
   means fixing the file and running it again. So does exit 3, which means the file itself is
   invalid (bad JSON, too many flows or steps, a step missing a field) and the message says
   what. Make at most two attempts. An error that is the UI's own fault stays in the manifest:
   the lens reports it.
4. Submit the printed JSON as `artifacts.uxCapture`, then `next: {kind:"self-round"}`.

In a repo without a `ui:flows` script, write `artifacts.uxApp` instead. That's
`{"appUrl": "http://localhost:<port>", "paths": [...]}`, but only if a server the user already
runs answers on localhost. Never start one. Otherwise write `none: <why>`. If `ui:flows` itself
fails (exit 2: the daemon or Chromium wouldn't start), write `uxApp` as
`none: harness failed: <its message>`.

## Step 3 — Self-review the diff, then check it against `SHARED-style.md`

This is a hygiene pass over your own work, not the review — a fresh session does that in
rows 5-7 above, because you cannot catch what you were already wrong about. It does not make
the diff ready, but it is what keeps the comments and tests out of the reviewer's way.

Read your own working-tree diff (`git diff`, plus any untracked files) end-to-end. Look for:

- Stray debug prints, commented-out code, half-finished slices, dead branches added "just in case".
- Files you didn't mean to touch (auto-format sweeps that touched unrelated files, accidental dependency bumps). Revert anything off-target with `git checkout -- <path>` — that's a working-tree reset, not a ref change, and is fine.

Then **re-open `SHARED-style.md` — every round, including a review-fix round** — and walk the
diff hunk by hunk against it. Something read once at the start is something you write past by
the third round. Run its write-then-cut procedure on every comment in the diff, including the
ones you feel good about, and hold every new test to its Tests section: delete any test of a
helper, basic logic, a library, or the implementation's own shape — the whole file if that empties it.

Report the pass in **`artifacts.styleCheck`**, not in `memo` — the controller overwrites
`memo` on its next turn, while `artifacts` persist. First line `round <roundsSpent> — clean` or
`round <roundsSpent> — corrected`, then which rules you corrected (or "none"), so a clean pass
reads as checked rather than skipped and a stale one reads as stale.

## Step 4 — Report the round

The outpost MCP tools are deferred behind ToolSearch — load them first:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_progress,mcp__outpost__submit_journal", max_results: 2 })
```

If `submit_step_progress` doesn't come back, say so and stop — the daemon does not scrape the transcript, and a round that never submits fails the step.

`artifacts.implementation` is the **only** durable signal that the implementation is finished. Nothing else in the envelope can say so: the edits are uncommitted, there is no PR yet, and `phase` is just a label. The controller's ladder reads this artifact to stop running implement rounds and dispatch the review lenses — so write it, and make it a real summary rather than "done":

```
mcp__outpost__submit_step_progress({
  jobId: "<jobId>",
  stepId: "<stepId>",
  phase: "implement",
  memo: "<what you changed, any deviation from the plan and why, what to look for in review>",
  artifacts: {
    implementation: "<the same summary as markdown: files touched, what each change does, deviations, what you could not finish>",
    styleCheck: "round <roundsSpent> — clean|corrected\n<the SHARED-style.md pass from Step 3: rules corrected, or none>",
    commitMessage: "<subject line, then a blank line, then a short body>"
  },
  next: { kind: "self-round" }
})
```

Write `artifacts.implementation` even when you could **not** finish — say plainly what is done, what is broken, and what you gave up on. A blocked implementation the controller can see beats a silent round it has to re-run.

## `artifacts.commitMessage`

Write it on **every** round that leaves edits in the working tree. The user commits your diff by hand from the PWA's git view, and this is what pre-fills the message box there. Skip it and they get a generic draft off the step's title — the same one they already used on the first commit of this PR, round after round.

It is a commit message, not a report. Different rules from `implementation`:

- **Describe this round's diff only** — not the step's goal, not what earlier rounds already landed and pushed.
- Subject line ≤ 72 chars, imperative mood, no trailing period, no `feat:`/`fix:` prefix unless the repo's own `git log` uses one.
- Blank line, then 1–3 sentences of body on *why*, wrapped at ~72. Omit the body for a genuinely self-evident change.
- Plain text. No markdown headers, no bullet lists, no code fences.
- Don't add a `Closes <TICKET>` trailer. This step is usually one of several on the ticket, so the claim would be false — the ticket link lives on the PR, not on each commit.
- Nothing about the process: no "as requested", no "addresses the review comment", no mention of Outpost, the step, or yourself.
- **Landing a `project.accept-milestone` output** is the one exception to the no-list rule: the body has one line per feature the output flipped to true, its id then its evidence refs, so `git log` on `acceptance/` shows why each pass was recorded.

Skip the key entirely on a round that changed no files. A stale message is worse than none — the daemon drops this artifact the moment the user commits, precisely so the next round starts from a blank box rather than the last round's text.

`next: {kind:"self-round"}` with no `action` hands the session back to `code.orchestrate-pr` for a decision turn. It owns the ladder — whether to wait for the PR, ask you for more, or fail the step — so do not pick that yourself. Do not try to open the PR, and do not wait for approval messages.

Then write a one-paragraph human summary to the chat: what changed, any deviations from the approach, anything to look for in review. The user reads that in the activity stream, reviews the uncommitted diff via the PWA's git view, then commits / pushes / opens the PR themselves.

## Step 5 — Journal one lesson

Call `mcp__outpost__submit_journal` with one short lesson the *next* project-implementer run should know. Skip entirely if there's nothing new.

```
mcp__outpost__submit_journal({
  action: "code.implement",
  jobId: "<jobId>",
  stepId: "<stepId>",
  outcome: "implemented" | "partial" | "blocked" | "deviated",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, an allowlist gap, a missing or
ambiguous envelope field, anything you had to guess at or work around. Journal it even
when you recovered and the step succeeded: it recurs identically on every future run of
this action until a human sees it, and this journal is the only place
`meta.improve-actions` looks. Name the exact command or field, not the category.

Concrete > generic. "Server repo's lint step requires running `mage proto` first if proto files changed" beats "watch out for build steps". Don't pad.

## Failure modes

- **Tests fail and you can't make them pass.** Don't paper over it. Leave the diff, say exactly what's broken in `memo` and `artifacts.implementation`, and still submit — the controller decides whether to send you back or park for the user.
- **Worktree drift** (parent moved on `origin/main` while you worked). Run `git fetch origin`, then `git rebase origin/main` as a separate call. Fetch is read-only, and rebase moves the worktree's `HEAD`, not a published ref. If the rebase conflicts and you can't resolve them with confidence, note it in your summary and let the user decide.
- **You accidentally ran `git commit` / `git push` / `gh pr create`.** Stop immediately and tell the user in plain language what happened. Don't try to silently undo it — they need to know what state the branch is in so they can clean up.
