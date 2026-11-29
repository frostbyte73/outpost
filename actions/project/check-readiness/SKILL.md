---
name: project.check-readiness
description: Decide whether a project folder (docs/projects/<slug>/) is ready to build — PASS, CONCERNS or FAIL, with one reason per check — files (brief.md, features.json, architecture.md, roadmap.md and at least one ADR exist), feature-coverage (every non-dropped feature is in exactly one milestone), dependencies (milestone Depends-on is acyclic) and review-flags (arch.review's scope-creep and error findings are resolved — an unresolved one is a FAIL). On FAIL the daemon stops the job, so no build milestone starts; CONCERNS goes to step-review. Plan it after project.decompose and arch.review, before the first build milestone. Read-only.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 900
  retries: 0
---

# project.check-readiness

Gate the build. A project that starts building without its architecture, or with a feature no
milestone owns, finds out several milestones later and pays for it then. Read-only: never edit,
never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__submit_journal", max_results: 2 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder, `docs/projects/<slug>/`. |

Take each file's newest copy (a `previousSteps` `files[]` entry, else the checkout): `brief.md`,
`features.json`, `architecture.md`, `decisions/*.md`, `roadmap.md`. When `roadmap.md` hasn't
landed, the newest `project.decompose` output's `milestones[]` is the roadmap. Also read the
newest `arch.review` output in `previousSteps`, and every `meta.session` output after it.

## Step 2 — Run the four checks

Each check emits exactly one reason `{check, level, detail, file?}`. `level` is `ok`, `concern`
or `fail`; a check with several problems lists them all in its one `detail`. All four always
appear: the daemon stops the job on an output missing one.

| `check` | `fail` when | `concern` when |
|---|---|---|
| `files` | any of `brief.md`, `features.json`, `architecture.md`, `roadmap.md` is missing, or `decisions/` holds no ADR | — |
| `feature-coverage` | a feature without `dropped: true` is in no milestone's Acceptance, or a milestone names an ID `features.json` doesn't have | a feature is in two milestones |
| `dependencies` | the milestones' `Depends on` graph has a cycle, or names a milestone that doesn't exist | — |
| `review-flags` | one of the newest `arch.review`'s `scope_creep` items or `error` findings is unresolved | no `arch.review` has run |

- **A missing file is a `fail` reason, never a step failure.** Naming the gap is this action's
  whole job, so `detail` names the full path: `docs/projects/<slug>/architecture.md is missing`.
  A check that can't run because its input is missing (coverage without `roadmap.md`) is `fail`
  with that reason too.
- **A cycle** is named hop by hop in `detail`: `M2 → M3 → M2`.
- **A flag is resolved** when the newest copy of the cited file no longer contains the flagged
  item, or a `meta.session` output after the review accepts or overrides it (its `answers`,
  `corrections` or `note`), or an ADR newer than the review records the decision, or the
  newest `previousAttempts[].note` in your envelope accepts or overrides it — Retry is the
  user's only way back from a FAIL, so its note has to count. Say which, per flag, in `detail`.

## Step 3 — Verdict

`FAIL` if any reason is `fail`, else `CONCERNS` if any is `concern`, else `PASS`.

**The daemon stops the job on FAIL, not you.** Don't call `submit_step_failed` or
`submit_replan_request` for a verdict — FAIL is the plan's failure, not this action's. Always
end in `submit_step_output`. The daemon recomputes the verdict from `reasons`: an output it
can't parse, or whose `verdict` disagrees with its reasons, stops the job too, and that one
counts against this action.

## Step 4 — Submit

`output` is a JSON string per `output.schema.json`:

```json
{
  "slug": "space-game",
  "verdict": "FAIL",
  "reasons": [
    { "check": "files", "level": "fail", "detail": "docs/projects/space-game/architecture.md is missing", "file": "docs/projects/space-game/architecture.md" },
    { "check": "feature-coverage", "level": "ok", "detail": "F-001–F-012 each in one milestone; F-007 dropped" },
    { "check": "dependencies", "level": "ok", "detail": "M1 → M2 → M3, M2 → M4; no cycle" },
    { "check": "review-flags", "level": "concern", "detail": "no arch.review has run" }
  ],
  "summary": "Not buildable: no architecture.md."
}
```

```
mcp__outpost__submit_step_output({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "project.check-readiness", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "checked" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
