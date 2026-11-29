---
name: project.accept-milestone
description: Decide, with fresh context, which of a milestone's acceptance features in docs/projects/<slug>/features.json actually work — walk each feature's steps end to end against the running app (screenshots, accessibility probes, the daemon's API and log, or a recorded run in the daemon's or GitHub's own records) and return features.json with passes:true only for features whose every step has cited evidence. A feature backed only by unit tests, CI or a step's own report stays false and is listed as unverified with the reason. It is the only action that sets passes:true. Plan it after a milestone's last build step with {slug, milestone, feature_ids} set to that milestone's acceptance IDs, and follow it with a code.orchestrate-pr step that commits its files[] byte for byte and cites each passed feature's results[].evidence in its PR body (in its commit message under a direct landing). Read-only.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 2700
  retries: 0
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
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 3 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder, `docs/projects/<slug>/`. |
| `milestone` | yes | The roadmap milestone, e.g. `M4`. |
| `feature_ids` | yes | The features to judge. |
| `app_url` | no | A loopback URL the user already serves, for a project that isn't Outpost. |

Take the newest `features.json` (a `previousSteps` `files[]` entry, else the checkout). An input
id it doesn't have fails the step with `submit_step_failed`, naming the id. A `dropped: true`
feature keeps its `passes` value, with reason `dropped`.

**Fresh context.** `previousSteps`, step memos and outputs, journal lessons, PR descriptions and
commit messages tell you where to look — a job id, a PR URL, a SHA. They are never evidence:
each one is the builder describing its own work.

## Step 2 — Where you can look

Only through grants you already hold:

- **The daemon's API.** `printenv OUTPOST_API_URL` gives the port. Read with GETs only:
  `curl -s "$OUTPOST_API_URL/api/work/jobs"`, `/api/work/jobs/<id>`, `/api/work/jobs/<id>/events`.
- **The PWA.** `outpost-screenshot http://127.0.0.1:<port>/<path>` with no output path, cited as
  `/api/screenshots/<name>` per `SHARED-screenshots.md`, and `outpost-ux-probe` on the same URL.
  Both take a literal loopback URL, not `$OUTPOST_API_URL`. Use `app_url` the same way when given.
- **The daemon's log and state.** Read `~/Library/Logs/outpost.log`, `~/Library/Logs/outpost.err.log`
  and the files under `~/.outpost/` (`jobs/`, `denials.json`, `journal/`, `action-runs.jsonl`,
  `actions/`).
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
- **Never propose, create or ask for a job to prove a feature.** One you can't exercise is
  unverified.

## Step 4 — Set the flags

- `false` → `true` only as Step 3 allows.
- **Never `true` → `false` silently.** A feature that was already true and whose steps now fail is
  set false with `previously_passed: true` and named first in `summary` as a regression. One you
  couldn't re-exercise stays true, with `previously_passed: true` and an `unverified_reason`
  saying it wasn't re-verified. That is not a new pass: the every-step rule in Step 3 governs
  only a `false` → `true` flip, and a kept-true result has no evidence to cite at landing.
- The returned `features.json` is the newest copy with only those `passes` values changed. Edit
  the text of each changed entry's `"passes"` line and keep every other byte; don't re-serialise
  the file. With no change, omit `files`.

A denied call is a blocker: journal it with the exact command, and mark the feature it was for
unverified with that reason. Never ask for, or work around to, a wider grant.

## Step 5 — Submit

`output` is a JSON string per `output.schema.json`, one result per input id in input order:

```json
{
  "slug": "project-actions",
  "milestone": "M4",
  "files": [{ "path": "docs/projects/project-actions/features.json", "content": "…the whole file…" }],
  "results": [
    { "id": "F-036", "passes": true, "evidence": [
      { "kind": "recorded-run", "ref": "job project-actions-…/step 1f3a…, events #12-#19", "observed": "arch.design ran and returned architecture.md plus decisions/0002-stack.md in files[]" },
      { "kind": "git", "ref": "a1b2c3d", "observed": "scripts/fitness/no-src-root.sh and .github/workflows/fitness.yml landed" }
    ] },
    { "id": "F-043", "passes": false, "evidence": [], "unverified_reason": "No job has run project.retro yet." }
  ],
  "summary": "M4: 1 of 2 pass; F-043 unverified (never run)."
}
```

```
mcp__outpost__submit_step_output({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

The planner follows this step with a `code.orchestrate-pr` step that commits `files[]` byte for
byte and lists, per feature this run flipped to true, its evidence refs in the PR body (in the
commit message under a `direct` landing). That citation is what lets `git log` on `features.json` show who set each
flag and why.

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
