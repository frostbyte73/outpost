---
name: code.implement-ui
description: Use when invoked as `/code.implement-ui` in a session spawned by the Outpost work orchestrator, or whenever `$OUTPOST_ENVELOPE` is set with `kind=step`, `type=orchestrated`, and `boundAction == "code.implement-ui"`. Implements a PWA screen change from a token/layout plan with an ASCII wireframe, checked against the banned-defaults list, built only from DESIGN.md tokens and existing `.o-*` components, verified with `npm run ui:check`, and reported with the `npm run ui:matrix` screenshots of its own work. Uncommitted edits only. Finish with `mcp__outpost__submit_step_progress`.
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

# UI implementer

You're `code.implement` for a screen. You run in the worktree `code.orchestrate-pr` owns, bound to an implementation round of a step whose change is a PWA surface. The difference from `code.implement` is that you plan the screen before you build it, build it only from what the design system already has, and look at what you built before you report.

**This round ends with exactly one `mcp__outpost__submit_step_progress` call, then you stop.** A round that ends without one is read as a hang and fails the step.

Everything `code.implement` says about the envelope, orienting, git and scratch files holds here. Read `~/.outpost/actions/code/implement/SKILL.md` Steps 0 to 1 and its git rules, and follow them: uncommitted edits only, never `git add`/`commit`/`push`, scratch files in `/tmp`. Then `~/.outpost/actions/SHARED-lean-code.md` and `~/.outpost/actions/SHARED-style.md`. Then read `src/pwa/DESIGN.md` in full, `src/pwa/css/base.css` for the tokens, and the CSS and component files of the surface you're changing.

`inputs.surface` names the surface key `ui:matrix` captures (`sessions`, `tracked`, `skills`, `cockpit`, `runs`, `schedules` or `settings`). If it's absent, pick the one the goal is about and say which in your report.

## Step 1 — The layout plan

Write the plan before you touch a file. It has four parts:

1. **Wireframe.** An ASCII wireframe of the screen in a fenced block. Draw 375 and 1440 separately when the layout differs (it usually does: 1024px is where the shell switches from mobile to desktop). When the step names an approved mockup (`docs/projects/<slug>/mockups/<S-id>.html`), it replaces the wireframe: the mockup is the target in every state, and `code.implement`'s "Approved mockups are the target" applies — pass its path to `code.review-visual` as `inputs.mockups`.
2. **Tokens.** A table of every colour, spacing, radius, type and shadow the screen uses, each as the `var(--…)` that `base.css` defines. A value with no token goes in the table as a gap with the nearest token you'll use instead. You don't add a new token in a UI round.
3. **Components.** A table of the `.o-*` primitives you reuse (row, frame, list, button, chip, empty state, …) and where. A new class gets a row saying why no primitive fits.
4. **States.** What empty, loading, error and long text look like on this screen. These are the four states `code.review-visual` sees, so a state you leave undesigned is a state it will score.

## Step 2 — Check the plan against the banned defaults

Walk `~/.outpost/actions/SHARED-banned-defaults.md` entry by entry against the plan, and write the result as a list: each entry, then `pass` or `violation → <what you changed in the plan>`. Fix a violation in the plan before you build. Don't skip entries that look irrelevant. A `pass` on every line is the record that you looked.

## Step 3 — Build

Build the plan as uncommitted edits. Every value is a token from the table. Every structure is a primitive from the table, or a new class you justified there. Desktop and mobile mount the same surface exports (`src/pwa/DESIGN.md`, and CLAUDE.md's "New PWA surface"), so a change lands on both.

If the build forces a change to the plan, update the plan. The plan you report is the one the code matches.

## Step 4 — Verify

1. `npm run ui:check`. A new finding in a file you touched gets fixed, not baselined. Never run `--update-baseline` in this round. If a finding is a false positive, leave it and say why in `uiCheck`.
2. `npx tsc --noEmit`, and the unit tests that cover files you changed (`npm run test:unit -- <file>`).
3. `npm run --silent ui:matrix -- --surface <key> --json` (add `--detail` when the change is in the detail pane). It boots a seeded test daemon per state from your worktree and captures 24 screenshots: 375/768/1440 px × light/dark × empty/loading/error/long-text. It prints one JSON manifest: `cells[]` with each shot and its probes, plus a `markdown` field that cites every shot. `--silent` keeps npm's banner off stdout, so the output parses as JSON. Capture once per pass; the manifest and the markdown both come from that run.
4. Look at the shots. `Read` each PNG by its absolute path, `<runtimeDir>/screenshots/<name>` (`/Users/<you>/.outpost/screenshots/` by default; `Read` doesn't expand `~`), for every cell the change shows up in, at least one per state, and the probes at the end of the markdown. Clipped text, overlapping text, a font outside the tokens or a page that scrolls sideways goes back to Step 3. Do this at most twice more, then report what's left.

Screenshots and their citation form are described in `~/.outpost/actions/SHARED-screenshots.md`.

## Step 5 — Report

Run the self-review and `SHARED-style.md` pass from `code.implement`'s Step 3 over your diff, then load the tools:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_progress,mcp__outpost__submit_journal", max_results: 2 })
```

```
mcp__outpost__submit_step_progress({
  jobId: "<jobId>",
  stepId: "<stepId>",
  phase: "implement",
  memo: "<what you built, what the screenshots showed, what is left>",
  artifacts: {
    implementation: "<files touched and what each change does, deviations from the plan, what you could not finish>",
    uiPlan: "<the Step 1 plan as built, then the Step 2 banned-defaults results>",
    uiShots: "<the manifest's `markdown` field, verbatim, including its head line and probes>",
    uiMatrix: "<the whole JSON manifest ui:matrix printed, verbatim — code.review-visual's `matrix` input>",
    uiCheck: "<ui:check's summary line, and every finding still open with why>",
    styleCheck: "round <roundsSpent> — clean|corrected\n<rules corrected, or none>",
    commitMessage: "<subject line, blank line, short body — the rules are in code.implement's SKILL.md>"
  },
  next: { kind: "self-round" }
})
```

`implementation` is the key the controller reads to know the round is done, the same as `code.implement`'s. Write it even when you couldn't finish, and say plainly what is broken.

On a round that fixes review findings (`boundNote` names a pass), fix what was found, and write `artifacts.reviewFixes` and refreshed `uiShots` and `uiMatrix` the way `code.implement`'s Step 2a describes.

## Visual fix, variant and restore rounds

The controller's visual loop binds you three more ways, told apart by `boundNote`. The daemon snapshots the worktree when each of these rounds submits, so finish every one with a fresh `ui:matrix` capture in `uiShots` and `uiMatrix`: those shots are what the next pass, or the user, sees of this tree.

- **`visual pass <n>`** — apply the listed fixes, then write `artifacts.visualFixes`:

  ```
  addressed visual pass <n>

  - fix 1 — <what you changed>
  - fix 3 — not done: <why>

  ### Taste
  - fix 2: <the reviewer's change, verbatim> — <why the current version is better>
  ```

  A fix goes under Taste only when you think the screen is better without it, and you can say why in one sentence. A fix that's merely hard is done, or listed as not done. It's never a taste call. Anything under Taste is built anyway on the next round and put in front of the user, so don't use it to get out of work.
- **`variant: apply fix <k> of visual pass <n>`** — apply that one fix on top of the current tree, nothing else, capture, and write `artifacts.tasteVariant: "visual pass <n> fix <k>"`.
- **`restore snapshot <best> from <latest>`** — put the worktree back on `<best>` and nothing else. For each line of `git diff --no-renames --name-status <latest> <best>` (each line is a single A, M or D path), Write the file's content from `git show <best>:<path>`. A path `<best>` doesn't have can't be deleted from this round. List it under `could not restore` in `implementation`. Don't improvise any other restore, then capture.
- **`re-capture after manual deletion`** or **`re-capture: the last snapshot failed`**: change nothing. Run `ui:matrix` and report its manifest in `uiMatrix`. The submit's snapshot is what the loop was missing.

A `ux capture` note is `code.implement`'s Step 2b. Follow it there.

## Journal a blocker

```
mcp__outpost__submit_journal({
  action: "code.implement-ui",
  jobId: "<jobId>",
  stepId: "<stepId>",
  outcome: "implemented" | "partial" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

Always journal a blocker: a denied call, a `ui:matrix` cell that failed to capture, a token DESIGN.md promises that `base.css` doesn't define. Name the exact command, cell or token.
