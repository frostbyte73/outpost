---
name: project.review
description: Legacy — kept only for jobs planned before planning conversations reviewed their own drafts; project.frame, project.structure and project.elaborate now run this review in-step. Review a project folder (docs/projects/<slug>/) with fresh context — a pre-mortem, scenario walkthroughs, goal traceability, appetite fit, missing breadth, concerns that decide nothing, and scope creep against brief.md's no-gos — every item citing file and line. Inputs slug and level (L1, L2 or L3 with a milestone). Read-only, writes no files.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 1800
  retries: 0
  plannable: false
  project_model:
    levels: []
    gate: none
  writes: []
---

# project.review

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-review.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 3 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder. |
| `level` | yes | What was just approved: `L1`, `L2`, or `L3` (with `milestone`). |
| `milestone` | for L3 | The milestone just specified. |

Follow *The review* in `SHARED-project-review.md` with this step's own `jobId` and `stepId`. Take
nothing from the envelope beyond those ids and the inputs above. Submit the JSON:

```
mcp__outpost__submit_step_output({ jobId, stepId, output: "<the JSON string>" })
```

A missing `brief.md` or an empty map leaves nothing to review: fail with `submit_step_failed`
naming the path.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.review", jobId, stepId, outcome: "reviewed" | "blocked", lesson: "<= 300 chars" })
```
