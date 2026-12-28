---
name: project.retro
description: Write a retrospective on a finished milestone or project in docs/projects/<slug>/ — read its jobs' records (failed, declined and replan-requested steps, failure reasons, gate feedback, check-session corrections), the action journal and its PRs' reviews, and name each action that fell short, citing the step ids or PRs, with a concrete edit to that action's SKILL.md, schema or allowlist. Plan it when the user asks for a retro, with {slug, milestone?}. Read-only — never edits an action; fixes go through meta.build-action, meta.improve-actions or a PR, and its optional retro note in files[] is committed by a later code.orchestrate-pr step.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 2700
  retries: 0
---

# project.retro

Name the actions that let this milestone or project down, and what to change in each. Read-only:
never edit an action or its installed copy, never call `submit_action_proposal`, never post,
never start a job or a session. A fix reaches an action only through `meta.build-action`,
`meta.improve-actions` or a PR.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 3 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder, `docs/projects/<slug>/`. |
| `milestone` | no | One milestone, e.g. `M4`. Without it, the whole project. |

Take the newest `map.json` and `progress.md` (a `previousSteps` `files[]` entry, else the
checkout); the milestones are `map.json`'s `milestones[]`. A `milestone` that isn't there fails
the step with `submit_step_failed`, naming it.

## Step 2 — Find the runs

Read jobs with GETs only: `curl -s "$OUTPOST_API_URL/api/work/jobs"`, then
`/api/work/jobs/<id>`. The files under `~/.outpost/jobs/` are the fallback.

- **The parent job** is the one whose `meta.job` steps have an `inputs.title` starting with the
  map's milestone IDs. None found fails the step, naming the slug.
- **With `milestone`:** that milestone's `meta.job` step, the job its `childJobId` names, any
  `meta.job` children nested under that one, and the parent's `project.elaborate` step for the
  milestone after it (where the user reviewed what it proved).
- **Without it:** every milestone's child job, nested the same way, plus the parent's own steps.

PRs and commits come from each step's `pr`, the links in `progress.md`, and `git log`.

## Step 3 — Collect what went wrong

- **Steps:** `state` `failed`, `declined` or `replan_requested`; `failure` and earlier failed
  attempts; `replanRequest`; `gateFeedback`; declined write drafts; the transcripts of the
  planning conversations (`project.plan`, `project.design`, `project.elaborate`, and
  older jobs' `project.frame`, `project.structure`, `design.*`) for what the user corrected and the plan-review flags they resolved; and the `corrections`,
  `note` or `report` of the "Check the project" session (an older job may also hold "Check
  M<n>", "Resolve review flags", "Answer clarifications" and sign-off sessions).
- **PRs:** `gh pr view <url> --json reviews,comments,commits` for review findings and fix-up
  commits.
- **Journal:** `curl -s "$OUTPOST_API_URL/api/actions/<action>/journal?limit=200"`. Keep the
  lines whose `jobId` is one of these jobs, `outcome: "blocked"` above all.
- **Denials:** `curl -s "$OUTPOST_API_URL/api/actions" | jq '.denials'`, keyed by action name.

Memos, step outputs and PR descriptions tell you where to look. They are the action describing
its own work, so a shortfall is always a recorded fact: a state, a failure, a correction, a review
comment, a journal line, a denial.

## Step 4 — Attribute

Each shortfall belongs to the action that caused it: a plain step's `action`, an orchestrated
step's controller, or the bound round's action when the step's events or memo name it. A denied
write draft belongs to whoever chose to run the action, not the action itself. A daemon bug or a
missing environment variable that no action owns goes in `summary`, not `findings`.

## Step 5 — Write the findings

- One finding per action per distinct shortfall. The same shortfall across several runs is one
  finding with several `runs`.
- Every finding cites at least one run: `job <jobId> step <stepId>`, a PR URL or a commit SHA.
  A shortfall you can't cite is left out.
- `fix` names the file under `actions/<category>/<name>/` and the edit, worded so
  `meta.build-action` or a PR could apply it as written. "Be more careful" is not a fix.
- Nothing fell short → `findings: []`, and `summary` says so.

Optionally return one retro note, `docs/projects/<slug>/retros/<milestone or project>.md`, with
the findings as markdown in at most a page, for a later `code.orchestrate-pr` step to commit
byte for byte.

## Step 6 — Submit

`output` is a JSON string per `output.schema.json`:

```json
{
  "slug": "project-actions",
  "milestone": "M3",
  "findings": [
    {
      "action": "code.implement",
      "runs": ["job project-actions-… step 7777bcef-…", "https://github.com/frostbyte73/outpost/pull/…"],
      "what_fell_short": "Two rounds were denied `npx vitest run`; the skill names the runner instead of the npm script.",
      "fix": "actions/code/implement/SKILL.md, Step 2: call tests as `npm run test:unit -- <files>` and say `npx` is denied."
    }
  ],
  "summary": "M3: 1 finding. The daemon's missing baseBranch on turn 1 recurred but no action owns it."
}
```

```
mcp__outpost__submit_step_output({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "project.retro", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "retro" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. A denied read leaves that source
out, with a line in `summary`; never ask for, or work around to, a wider grant.
