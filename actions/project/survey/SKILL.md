---
name: project.survey
description: For a project in an existing repo, map what already exists before project.frame — the containers and the data each owns, how they talk, the main screens, the stack — as project-map entries and a short spikes/survey.md with file:line evidence, so frame's conversation is about what changes rather than redrawing what's there. Input slug. Headless and read-only; never plan it for a repo write.create-repo just made.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 1800
  retries: 0
  project_model:
    levels: [L1, L2]
    gate: none
  writes: ["{folder}/spikes/survey.md"]
---

# project.survey

Describe the system as it is, not as it should be: the frame that follows is a conversation
about change, and it needs an accurate picture of what's being changed. Read-only: never edit,
never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__query_project_map,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 4 })
mcp__outpost__query_project_map({ jobId, stepId, query: "summary" })
```

Inputs: `slug` (required), `context` (optional: the part of the repo the project is about). The
workspace is a read-only checkout of the repo. Read `README.md`, `CLAUDE.md` and any docs index,
the package manifests, the entrypoints, the route or command definitions, the schema or
migrations, and the CI config. A map that already has containers was surveyed or framed before:
add only what's missing.

## Step 2 — Map it

Ops for what exists, each grounded in a file you read:

- **Containers** (`C-`): each deployable or runnable thing — `name`, `tech`, `repo` (this repo's
  `owner/name`), the data it `owns`.
- **Interfaces** (`I-`) between them: `from`, `to`, `style`, the main `ops`, `onFailure` as it
  is today (often "none").
- **Screens** (`S-`) for a UI: the main places a person reaches, `name` and `purpose`.
- **Components** (`K-`) only when the UI already has a shared library of them.
- **Concerns**: `existing-system` decided with `ref: "spikes/survey.md"`; `stack`,
  `data-ownership`, `hosting-deploy` decided with the same ref when the repo settles them.

Don't create goals, activities, features or milestones: those are the frame's, with the user.

Then `spikes/survey.md`, ≤ 1 page: a table per section — containers, interfaces, screens, stack —
each row with the `file:line` that shows it, then `## Surprises`: anything that contradicts the
README, dead code paths, a second way of doing the same thing.

## Step 3 — Submit

```
mcp__outpost__submit_step_output({ jobId, stepId, output: "{\"ops\": [ … ], \"files\": [{\"path\": \"docs/projects/<slug>/spikes/survey.md\", \"content\": \"…\"}], \"summary\": \"…\"}" })
```

An op the daemon refuses comes back as the tool's error: fix it and submit again.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.survey", jobId, stepId, outcome: "surveyed" | "blocked", lesson: "<= 300 chars" })
```
