---
name: project.elaborate
description: Before each milestone of a structured project (docs/projects/<slug>/, map at L2), review with the user what the last milestone proved — its acceptance results and screenshots, appetite spent, entity files the build changed — re-plan the horizon (move, split, drop or add later slices as upstream changes), then specify the next milestone only at L3 - test steps for its features, each touched screen's states in screens/<S-id>.md, an exact contract per interface it uses, its tuning, and its standalone milestones/M<n>.md brief for meta.job. Reviews its own draft with fresh context and resolves the flags before Approve. Inputs slug and milestone. Conversational; always pauses for the user, even when nothing changed. Read-only.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 1800
  retries: 0
  conversational: true
  project_model:
    levels: [L3]
    gate: L3
  writes: ["{folder}/brief.md", "{folder}/architecture.md", "{folder}/experience.md", "{folder}/gameplay.md", "{folder}/decisions/*.md", "{folder}/screens/*.md", "{folder}/interfaces/*", "{folder}/milestones/*.md", "scripts/fitness/*.sh"]
---

# project.elaborate

The rolling wave: the plan meets reality once per milestone, here. First look back at what the
last milestone showed, with the user; then re-plan what's left; then write the next milestone —
and only that one — in full detail. Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
# ui: SHARED-ux.md (screen states, flows). More than one container: SHARED-architecture.md (contracts, fitness).
cat ~/.outpost/actions/SHARED-ux.md ~/.outpost/actions/SHARED-architecture.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__query_project_map,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 5 })
mcp__outpost__query_project_map({ jobId, stepId, query: "summary" })
mcp__outpost__query_project_map({ jobId, stepId, query: "slice", milestone: "<milestone>" })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder. |
| `milestone` | yes | The milestone to specify, e.g. `M3`. |
| `context` | no | Anything the planner wants weighed. |

A map below `approvedLevel: L2`, or a milestone that is missing, dropped or done: fail with
`submit_step_failed`. Read `SHARED-profile-<profile>.md` for each profile, `brief.md`,
`progress.md`, and the prose and entity files the slice touches.

## Step 2 — Open with what happened, and ask

Your first message, before any drafting, shows the user:

- **What the last milestone proved**: its `project.accept-milestone` output in `previousSteps` —
  which features passed with what evidence, which stayed unverified and why. Show its screenshots
  inline (`![label](/api/screenshots/…)`, per `SHARED-screenshots.md`), so the user looks at the
  real app. For M1 there is none: say so.
- **Appetite**: weeks spent (from `progress.md` and the appetite's `start`) against the
  appetite, and the remaining slices' `sizeWeeks` against what's left.
- **What the build changed**: entity files (`screens/`, `interfaces/`, `mockups/`) that differ
  from what the previous `elaborate` or `design.mockups` approved.
- **Kill criteria**: the brief's, against the evidence.

Then 3-5 questions, most consequential first, each with what you'd pick and why in a line
(`SHARED-project-folder.md`, *Conversational steps*):

1. After M1, always: **continue, reshape, or stop?** Recommend one from the evidence.
2. **The horizon** — what to move, split, drop or add in the remaining slices, given what this
   milestone showed and the time left. Recommend the change, or none.
3. **The next slice's scope** — anything to pull in or push out of `<milestone>`.
4. Anything the specification hinges on that only the user knows: a behaviour two readings of a
   feature disagree on, a number for tuning, a contract choice.

Then end your turn and wait. Always pause here, even when nothing changed: this is where the
user steers.

## Step 3 — Re-plan the horizon, then specify the next milestone

From the answers — a recommendation the user didn't contest is their answer. First the horizon, as ops marked `upstream` with the reason: move features between later slices,
split a milestone (the new part takes a new `M` id), drop one with a reason, add one. When the
remaining sizes don't fit the time left, cut — don't stretch. Finished milestones are frozen.

Then L3 for `<milestone>` only:

- **Features**: `steps` on each — end-to-end, what a person or a driver does and sees, never a
  unit check. Add a feature the slice turns out to need (upstream: it's an L2 change).
- **Quality features** (`ui`/`game`): one per touched screen — "S-x matches mockups/S-x.html in
  every state at 375 and 1440 px, light and dark" — plus the profile's concrete checks.
- **Screens**: each touched screen's `states` in the map, and `screens/<S-id>.md` — purpose, the
  content and data it shows (real examples, the long and the empty), each state in words, and
  behaviour. Each state meets `SHARED-ux.md`'s *Screen states*: an empty names what fills it, an
  error names the recovery and keeps the input, each operation has its time budget. No ASCII
  wireframe: `design.mockups` draws the layout next.
- **Interfaces**: `interfaces/<I-id>.<ext>` for each the slice uses — the exact contract and its
  failure behaviour, naming everything `SHARED-architecture.md`'s *Interfaces and contracts* lists.
  Extend an existing one rather than replacing it. Give each new contract its CI check as
  `scripts/fitness/<name>.sh` (a schema lint or contract test); in the summary, show the
  one-line change that would make it fail. `.github/workflows/fitness.yml` runs
  `scripts/fitness/*.sh` by glob, so a new check runs without touching it.
- **Tuning** (`game`): the slice's table in `gameplay.md`, real numbers with units.
- **Concerns** due by this milestone: settle every one (`{query: "concerns", due: "<milestone>"}`).
- **`milestones/<milestone>.md`** — the only thing the child job's planner reads, so it stands
  alone: `## Goal`; `## Scope` (feature ids, one line each); `## Out of scope` (what neighbouring
  milestones own); `## Read` (the exact files: entity files, its mockups and `mockups/_kit.html`,
  `DESIGN.md`, `experience.md` for its flows and signature, the ADRs that bind it, its
  `interfaces/` contracts — nothing else is required reading); `## Flows` (the ids of the
  `experience.md` flows this slice builds, so the planner can set the `ux` lens); `## Prerequisites`
  (each `X` id due by now, done by the user); `## Done when` (every feature's steps work end to
  end, the quality features hold, and the PR appends a `progress.md` line). M1's brief also says
  its slice ships at final visual and interaction quality, and for a ui project that it builds the
  repo's `ui:matrix` script (`SHARED-profile-ui.md`, *The screenshot matrix*).

```
mcp__outpost__submit_step_draft({ jobId, stepId, ops: [ … ], files: [ … ], summary: "…" })
```

## Step 4 — Revise

After every answer or change, submit a delta; ask more only when an answer opens a question the
draft can't settle, still with a recommendation. Never call `submit_step_output`; the user's
Approve ends the step once `warnings` is empty.

## Step 5 — Review before Approve

Run the fresh-context review of your draft at `level: "L3"`, `milestone: "<milestone>"`, and
resolve its flags with the user, as *Running it from a planning conversation* in
`~/.outpost/actions/SHARED-project-review.md` says.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.elaborate", jobId, stepId, outcome: "elaborated" | "blocked", lesson: "<= 300 chars" })
```
