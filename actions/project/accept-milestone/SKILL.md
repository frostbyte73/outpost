---
name: project.accept-milestone
description: Decide, with fresh context, which of a milestone's features in the project map of docs/projects/<slug>/ actually work — walk each feature's steps end to end against the running app (screenshots, accessibility probes, the daemon's API and log, or a recorded run in the daemon's or GitHub's own records), a quality feature's screens side by side with their approved mockups — and write acceptance/M<n>.json with passes:true only for features whose every step has cited evidence. A feature backed only by unit tests, CI or a step's own report stays false and is listed as unverified with the reason. It is the only action that records a pass. Plan it after a milestone's meta.job with {slug, milestone}, and follow it with a code.orchestrate-pr step that commits its files[] byte for byte and cites each passed feature's results[].evidence in its PR body (in its commit message under a direct landing). Read-only.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 2700
  retries: 0
  project_model:
    levels: []
    gate: none
    completes: true
  writes: ["{folder}/acceptance/*.json"]
---

# project.accept-milestone

Decide whether a milestone's features work, by watching them work. Everything else in a project
reports its own completion, and `passes` exists not to trust that. Read-only: never edit, never
post, never start a server, a job or a session.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
cat ~/.outpost/actions/SHARED-screenshots.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__query_project_map,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 4 })
mcp__outpost__query_project_map({ jobId, stepId, query: "slice", milestone: "<milestone>" })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder, `docs/projects/<slug>/`. |
| `milestone` | yes | The milestone, e.g. `M4`. |
| `feature_ids` | no | Narrow the judgement to these; by default every live feature in the slice. |
| `app_url` | no | A loopback URL the user already serves, for a project that isn't Outpost. |

The slice query gives the features and their `steps`. An input id that isn't in the slice fails
the step with `submit_step_failed`, naming it. Earlier verdicts are in `acceptance/M*.json`
(`query_project_map {query: "file", path}`; `{query: "files"}` lists them) — a feature's latest
verdict is in the newest file that names it.

**Fresh context.** `previousSteps`, step memos and outputs, journal lessons, PR descriptions and
commit messages tell you where to look — a job id, a PR URL, a SHA. They are never evidence:
each one is the builder describing its own work.

## Step 2 — Where you can look

Only through grants you already hold:

- **The daemon's API.** `printenv OUTPOST_API_URL` gives the port. Read with GETs only:
  `curl -s "$OUTPOST_API_URL/api/work/jobs"`, `/api/work/jobs/<id>`, `/api/work/jobs/<id>/events`.
  A step's own recorded run is in its job's `/events`. Per action, `/api/actions/<action>/journal?limit=200`
  holds its last 200 lessons, and `/api/actions/<action>/scorecard?window=all` its rounds under
  `.scorecard` (`.recent` is only the newest 20, `.failures` the newest 5). Every action's denials
  are `curl -s "$OUTPOST_API_URL/api/actions" | jq '.denials'`.
- **The PWA.** `outpost-screenshot http://127.0.0.1:<port>/<path>` with no output path, cited as
  `/api/screenshots/<name>` per `SHARED-screenshots.md`, and `outpost-ux-probe` on the same URL.
  Both take a literal loopback URL, not `$OUTPOST_API_URL`. Use `app_url` the same way when given.
- **The daemon's log and state.** Read `~/Library/Logs/outpost.log`, `~/Library/Logs/outpost.err.log`
  and the files under `~/.outpost/` (`jobs/`, `actions/`).
- **History.** `git log`, `git show`, `git diff`; read-only `gh pr view` and `gh api` GETs.

Never run `npm` or `npx` scripts: they need `edit`'s exec, and your worktree has no
`node_modules`. A step that needs a write — merging, restarting the daemon, running a job — is
one you can't do. It counts only through a **recorded run**: a job, PR or log line in the
daemon's or GitHub's own records where that step demonstrably happened, followed by a live read
of the resulting state where the steps allow it.

## Step 3 — Exercise each feature

Walk the feature's `steps` in order. Do each one live when it's read-shaped, or find the recorded
run that did it, and record an evidence item `{kind, ref, observed}`: `ref` is what someone can
re-open, and `observed` is what it showed, tied to that step.

- **Only system-observed facts count**: daemon job state and events, gates, denials, log lines,
  screenshots, probe output, git history, GitHub state.
- **A passing unit test or a green CI run is never evidence.**
- **`passes: true` needs every step covered.** Otherwise the feature stays false, and
  `unverified_reason` names the step that isn't.
- **A step that fails in the running app** leaves the feature false, with what you observed.
- **A quality feature naming a mockup** passes only on a side-by-side: screenshot the built screen
  in each state the feature names, and the approved mockup at the same width and theme —
  `outpost-screenshot "http://127.0.0.1:<port>/api/work/jobs/<job>/steps/<mockup step>/mockup/<S-id>.png?state=<s>&width=375&theme=dark"`
  (the step is the newest in this job's records whose output holds `mockups/<S-id>.html`: the
  `project.design` step, a later `project.elaborate` that drew a state, or a legacy job's
  `design.mockups`) — and cite both. Compare only the states the feature names. A difference a
  person would notice in layout, hierarchy, a missing element, colour or type leaves it false, naming it.
- **Every result carries a `status`.** `pass` has every step covered by evidence (and `passes: true`);
  `fail` is evidence it doesn't work; `unverified` is no evidence either way (and `passes: false`). A
  step that fails in the running app is `fail`; one you couldn't exercise is `unverified`. The
  written `acceptance/M<n>.json` carries `status` per result. Input `feature_ids` may list carry-over
  features from earlier milestones: judge those too.
- **Never propose, create or ask for a job to prove a feature.** One you can't exercise is
  unverified.

## Step 4 — Set the flags

- `false` → `true` only as Step 3 allows.
- **Never `true` → `false` silently.** A feature that was already true and whose steps now fail is
  set false with `previously_passed: true` and named first in `summary` as a regression. One you
  couldn't re-exercise stays true, with `previously_passed: true` and an `unverified_reason`
  saying it wasn't re-verified. That is not a new pass: the every-step rule in Step 3 governs
  only a `false` → `true` flip, and a kept-true result has no evidence to cite at landing.
- Write `docs/projects/<slug>/acceptance/<milestone>.json`: `{"milestone", "at": "<YYYY-MM-DD>",
  "results": [ … ]}`, two-space JSON, one result per judged feature — the whole file, replacing
  any earlier run's for this milestone. With no verdict different from the newest earlier one,
  omit `files`.

A denied call is a blocker: journal it with the exact command, and mark the feature it was for
unverified with that reason. Never ask for, or work around to, a wider grant.

## Step 5 — Submit

`output` is a JSON string per `output.schema.json`, one result per input id in input order:

```json
{
  "slug": "project-actions",
  "milestone": "M4",
  "files": [{ "path": "docs/projects/project-actions/acceptance/M4.json", "content": "{\n  \"milestone\": \"M4\", …" }],
  "results": [
    { "id": "F-036", "status": "pass", "passes": true, "evidence": [
      { "kind": "recorded-run", "ref": "job project-actions-…/step 1f3a…, events #12-#19", "observed": "arch.design ran and returned architecture.md plus decisions/0002-stack.md in files[]" },
      { "kind": "git", "ref": "a1b2c3d", "observed": "scripts/fitness/no-src-root.sh and .github/workflows/fitness.yml landed" }
    ] },
    { "id": "F-043", "status": "unverified", "passes": false, "evidence": [], "unverified_reason": "No job has run project.retro yet." }
  ],
  "summary": "M4: 1 of 2 pass; F-043 unverified (never run)."
}
```

```
mcp__outpost__submit_step_output({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

The daemon marks the milestone `done` in the map when this step resolves, whatever the verdicts:
a done milestone is frozen, and an unverified feature is carried by the next `project.elaborate`,
which shows the user what stayed unverified. The planner follows this step with a `code.orchestrate-pr` step that commits `files[]` byte for
byte and lists, per feature this run flipped to true, its evidence refs in the PR body (in the
commit message under a `direct` landing). That citation is what lets `git log` on
`acceptance/` show who recorded each pass and why.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "project.accept-milestone", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "accepted" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
