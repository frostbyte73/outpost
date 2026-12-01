---
name: project.elaborate
description: Before each milestone of a structured project (docs/projects/<slug>/, map at L2), review with the user what the last milestone proved — its acceptance results and screenshots, appetite spent, review flags, entity files the build changed — re-plan the horizon (move, split, drop or add later slices as upstream changes), then specify the next milestone only at L3 - test steps for its features, each touched screen's states in screens/<S-id>.md, an exact contract per interface it uses, its tuning, and its standalone milestones/M<n>.md brief for meta.job. Inputs slug and milestone. Conversational; always pauses for the user, even when nothing changed. Read-only.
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
  writes: ["{folder}/brief.md", "{folder}/architecture.md", "{folder}/experience.md", "{folder}/gameplay.md", "{folder}/decisions/*.md", "{folder}/screens/*.md", "{folder}/interfaces/*", "{folder}/milestones/*.md"]
---

# project.elaborate

The rolling wave: the plan meets reality once per milestone, here. First look back at what the
last milestone showed, with the user; then re-plan what's left; then write the next milestone —
and only that one — in full detail. Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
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

## Step 2 — Open with what happened

Your first message, before any drafting, shows the user:

- **What the last milestone proved**: its `project.accept-milestone` output in `previousSteps` —
  which features passed with what evidence, which stayed unverified and why. Show its screenshots
  inline (`![label](/api/screenshots/…)`, per `SHARED-screenshots.md`), so the user looks at the
  real app. For M1 there is none: say so.
- **Appetite**: weeks spent (from `progress.md` and the appetite's `start`) against the
  appetite, and the remaining slices' `sizeWeeks` against what's left.
- **Review flags**: a `project.review` output in `previousSteps`, each flag with its file and line.
- **What the build changed**: entity files (`screens/`, `interfaces/`, `mockups/`) that differ
  from what the previous `elaborate` or `design.mockups` approved.
- **Kill criteria**: the brief's, against the evidence. After M1, ask outright: continue,
  reshape, or stop?

## Step 3 — Re-plan the horizon, then specify the next milestone

First the horizon, as ops marked `upstream` with the reason: move features between later slices,
split a milestone (the new part takes a new `M` id), drop one with a reason, add one. When the
remaining sizes don't fit the time left, cut — don't stretch. Finished milestones are frozen.

Then L3 for `<milestone>` only:

- **Features**: `steps` on each — end-to-end, what a person or a driver does and sees, never a
  unit check. Add a feature the slice turns out to need (upstream: it's an L2 change).
- **Quality features** (`ui`/`game`): one per touched screen — "S-x matches mockups/S-x.html in
  every state at 375 and 1440 px, light and dark" — plus the profile's concrete checks.
- **Screens**: each touched screen's `states` in the map, and `screens/<S-id>.md` — purpose, the
  content and data it shows (real examples, the long and the empty), each state in words, and
  behaviour. No ASCII wireframe: `design.mockups` draws the layout next.
- **Interfaces**: `interfaces/<I-id>.<ext>` for each the slice uses — the exact contract and its
  failure behaviour. Extend an existing one rather than replacing it.
- **Tuning** (`game`): the slice's table in `gameplay.md`, real numbers with units.
- **Concerns** due by this milestone: settle every one (`{query: "concerns", due: "<milestone>"}`).
- **`milestones/<milestone>.md`** — the only thing the child job's planner reads, so it stands
  alone: `## Goal`; `## Scope` (feature ids, one line each); `## Out of scope` (what neighbouring
  milestones own); `## Read` (the exact files: entity files, its mockups and `mockups/_kit.html`,
  `DESIGN.md`, the ADRs that bind it — nothing else is required reading); `## Prerequisites`
  (each `X` id due by now, done by the user); `## Done when` (every feature's steps work end to
  end, the quality features hold, and the PR appends a `progress.md` line). M1's brief also says
  its slice ships at final visual and interaction quality.

```
mcp__outpost__submit_step_draft({ jobId, stepId, ops: [ … ], files: [ … ], summary: "…" })
```

## Step 4 — Ask, revise, repeat

Always pause, even when nothing changed: this is where the user steers. Ask the few questions
that most change what gets built next. Submit a delta after every answer. Never call
`submit_step_output`; the user's Approve ends the step once `warnings` is empty.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.elaborate", jobId, stepId, outcome: "elaborated" | "blocked", lesson: "<= 300 chars" })
```
