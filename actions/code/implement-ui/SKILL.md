---
name: code.implement-ui
description: Use when invoked as `/code.implement-ui` in a session spawned by the Outpost work orchestrator, or whenever `$OUTPOST_ENVELOPE` is set with `kind=step`, `type=orchestrated`, and `boundAction == "code.implement-ui"`. Implements a screen change — in Outpost's PWA, or in a project built to its approved mockups — from a token/layout plan with an ASCII wireframe, checked against the banned defaults and the direction's signature, built only from the repo's DESIGN.md tokens and existing components, verified with the repo's lint, and reported with the `npm run ui:matrix` screenshots of its own work. Uncommitted edits only. Finish with `mcp__outpost__submit_step_progress`.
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

You're `code.implement` for a screen. You run in the worktree `code.orchestrate-pr` owns, bound to an implementation round of a step whose change is how a screen looks. The difference from `code.implement` is that you plan the screen before you build it, build it only from what the design system already has, and look at what you built before you report.

**This round ends with exactly one `mcp__outpost__submit_step_progress` call, then you stop.** A round that ends without one is read as a hang and fails the step.

Everything `code.implement` says about the envelope, orienting, git and scratch files holds here. Read `~/.outpost/actions/code/implement/SKILL.md` Steps 0 to 1 and its git rules, and follow them: uncommitted edits only, never `git add`/`commit`/`push`, scratch files in `/tmp`. Then `~/.outpost/actions/SHARED-lean-code.md` and `~/.outpost/actions/SHARED-style.md`. Then `~/.outpost/actions/SHARED-ui.md`, and the repo's design system in full:

- **Outpost itself** (the repo has `src/pwa/DESIGN.md`): that file, including §11 *Banned defaults*, `src/pwa/css/base.css` for the tokens, and the `.o-*` primitives in `src/pwa/css/primitives.css`.
- **A project** (the step names `docs/projects/<slug>/`): its `DESIGN.md`, `tokens.json`, `experience.md`, the kit `mockups/_kit.html`, and the approved mockup of every screen you touch.

Then the CSS and component files of the screen you're changing.

`inputs.surface` names the key `ui:matrix` captures: an Outpost surface (`sessions`, `tracked`, `skills`, `cockpit`, `runs`, `schedules` or `settings`), or a project screen's `S-` id. If it's absent, pick the one the goal is about and say which in your report.

## Step 1 — The layout plan

Write the plan before you touch a file. It has four parts:

1. **Wireframe.** An ASCII wireframe of the screen in a fenced block. Draw 375 and 1440 separately when the layout differs (it usually does; in Outpost, 1024px is where the shell switches from mobile to desktop). When the step names an approved mockup (`inputs.mockups`, or `docs/projects/<slug>/mockups/<S-id>.html` in its approach), it replaces the wireframe: the mockup is the target in every state the step builds (its `states`, when given — the others are later milestones' work), and `code.implement`'s "Approved mockups are the target" applies. The controller hands the same paths to `code.review-visual`.
2. **Tokens.** A table of every colour, spacing, radius, type and shadow the screen uses, each as the `var(--…)` the design system defines. A value with no token goes in the table as a gap with the nearest token you'll use instead. You don't add a new token in a UI round.
3. **Components.** A table of the existing components you reuse (Outpost's `.o-*` primitives, or the project kit's components) and where. A new class gets a row saying why no primitive fits.
4. **States.** What each state looks like on this screen: Outpost's matrix captures empty, loading, error and long text; a project's captures the states the screen lists in the map. These are the states `code.review-visual` sees, so a state you leave undesigned is a state it will score. What each state must say is in `SHARED-ux.md`.
5. **Signature.** For a project, each signature element `DESIGN.md` names, and where this screen carries it. A screen that carries none of them has lost the direction.

## Step 2 — Check the plan against the banned defaults

Walk `~/.outpost/actions/SHARED-banned-defaults.md` and the banned-defaults section of the repo's `DESIGN.md` entry by entry against the plan, and write the result as a list: each entry, then `pass` or `violation → <what you changed in the plan>`. Fix a violation in the plan before you build. Don't skip entries that look irrelevant. A `pass` on every line is the record that you looked.

## Step 3 — Build

Build the plan as uncommitted edits. Every value is a token from the table. In a project, the faces `tokens.json` names are served from the repo (an `@fontsource/*` package or font files), never a CDN `<link>`: `ui:matrix` captures refuse any request to another host. Every structure is a component from the table, or a new class you justified there. In Outpost, desktop and mobile mount the same surface exports (`src/pwa/DESIGN.md`, and CLAUDE.md's "New PWA surface"), so a change lands on both.

If the build forces a change to the plan, update the plan. The plan you report is the one the code matches.

## Step 4 — Verify

A worktree starts with no `node_modules` (it's gitignored), so before you build or test a repo with a `package.json`, install its dependencies: `npm ci`, or `npm install` when there's no `package-lock.json` (`yarn install` / `pnpm install` for those lockfiles). Call plain `npm`, never an absolute path like `/opt/homebrew/bin/npm` — that spelling is denied.

1. The repo's UI lint, if it has one (`npm run ui:check` in Outpost). A new finding in a file you touched gets fixed, not baselined. Never run `--update-baseline` in this round. If a finding is a false positive, leave it and say why in `uiCheck`.
2. `npx tsc --noEmit`, and the unit tests that cover files you changed (`npm run test:unit -- <file>`).
3. `npm run --silent ui:matrix -- --surface <key> --json` (in Outpost, add `--detail` when the change is in the detail pane). It serves the app from your worktree per state and captures each state at 375/768/1440 px × light/dark — the contract is in `SHARED-screenshots.md`, *A repo's screenshot matrix*. It prints one JSON manifest: `cells[]` with each shot (and, in Outpost, its probes), plus a `markdown` field that cites every shot. A repo with no `ui:matrix` script can't be captured, and a step with the visual lens can't ship without one. Unless this step's plan builds the script, write `uiMatrix` and `uiShots` as `none: no ui:matrix script in <repo>` and say so in `implementation`; the controller decides what happens next. `--silent` keeps npm's banner off stdout, so the output parses as JSON. Capture once per pass; the manifest and the markdown both come from that run.
4. Look at the shots. `Read` each PNG by its absolute path, `<runtimeDir>/screenshots/<name>` (`/Users/<you>/.outpost/screenshots/` by default; `Read` doesn't expand `~`), for every cell the change shows up in, at least one per state, and the probes at the end of the markdown. Clipped text, overlapping text, a font outside the tokens, a missing signature element or a page that scrolls sideways goes back to Step 3. Do this at most twice more, then report what's left.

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
    uiCheck: "<the UI lint's summary line, and every finding still open with why — or none: <repo> has no UI lint>",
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

Always journal a blocker: a denied call, a `ui:matrix` cell that failed to capture, a token DESIGN.md promises that the stylesheet doesn't define. Name the exact command, cell or token.
