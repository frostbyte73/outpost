---
name: project.review
description: Review a project folder (docs/projects/<slug>/) with fresh context after a planning level is approved — a pre-mortem (how the project fails), scenario walkthroughs traced through the containers and interface table, goal traceability (does every slice move a goal), appetite fit, missing breadth (an actor with no activity, a container nobody calls, a goal no slice moves), concerns marked decided that decide nothing, and scope creep against brief.md's no-gos — every item citing file and line. Reads only the folder, never earlier steps' reasoning. Inputs slug and level (L1, L2 or L3 with a milestone). Read-only, writes no files; the next planning conversation opens with its flags.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 1800
  retries: 0
  project_model:
    levels: []
    gate: none
  writes: []
---

# project.review

Be the skeptic the project hasn't met yet. Everything in the folder was written by steps that
agreed with each other and with the user; find where that agreement is wrong while it is still
cheap to change. Read-only: never edit, never post.

## Step 1 — Read the folder, and only the folder

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__query_project_map,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 4 })
mcp__outpost__query_project_map({ jobId, stepId, query: "map" })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder. |
| `level` | yes | What was just approved: `L1`, `L2`, or `L3` (with `milestone`). |
| `milestone` | for L3 | The milestone just specified. |
| `focus` | no | A risk the planner wants walked as one of the scenarios. |

Read the prose — `brief.md`, `architecture.md`, `experience.md`, `gameplay.md`, `decisions/*.md`,
`spikes/*.md`, and for L3 the milestone's `screens/`, `interfaces/` and `milestones/M<n>.md` —
newest copy first (a `previousSteps` `files[]` entry, else the checkout).

**Fresh context is the point.** Use `previousSteps` only as a source of file contents: never a
step's summary, findings or reasoning, and never the job description beyond the slug. A review
that starts from the builders' explanation inherits their blind spots.

Line numbers: cite the line in the newest copy; count a `previousSteps` copy's lines yourself.
For a map item, cite `map.json` and the line its `"id"` is on in the newest rendered map.

## Step 2 — Pre-mortem

It is six months on and the project failed. 3-7 reasons, each `failure` (as the user would say
it), `cause` (what in the plan made it likely), `file`, `line`. A reason that fits any project is
not one.

## Step 3 — Scenarios

3-6 concrete ones — a first-time user, a returning user with saved state, an error or offline
path, the heaviest realistic load; `focus` when set. Trace each through the containers and the
interface table (L2+) or the container view (L1), naming the container at each hop. A hop with no
owner, an interface the scenario needs that doesn't exist, or two documents that disagree is a
`gap`.

## Step 4 — Breadth and traceability

- Every goal is moved by some slice; every activity has features (L2+); every actor does
  something; every container is called; M1 crosses every layer.
- Milestone sizes against the appetite (L2+), and for L3 the weeks already spent.
- Every concern marked `decided`: does its `ref` actually decide it? "performance-budget →
  architecture.md#performance" with no number there is a finding.
- L3: every feature's steps are end to end and checkable; each touched screen's states are all
  described; each interface the slice uses has a contract that names errors.

Each problem is a finding: `severity` `error` (building on this would fail or be redone), `warn`
(a real risk) or `info`, with `file`, `line`, `comment`.

## Step 5 — Scope creep

Against `brief.md`'s no-gos and appetite: anything in the map or prose that falls under a no-go is
`{item, no_go, file, line}` — `no_go` quotes the brief line, `file` + `line` locate the creeping
item. Only clear breaches go here; a doubtful one is a `warn` finding.

## Step 6 — Verdict and submit

`unsound` — any scope creep or `error` finding; `concerns` — otherwise any `warn`; `sound` —
otherwise. The next planning conversation opens with every scope-creep item and `error` and
`warn` finding, and the user resolves each before Approve.

```json
{
  "slug": "reader",
  "level": "L2",
  "premortem": [{ "failure": "…", "cause": "…", "file": "docs/projects/reader/architecture.md", "line": 31 }],
  "scenarios": [{ "name": "…", "walkthrough": "…", "gap": "…", "file": "…", "line": 12 }],
  "scope_creep": [],
  "findings": [{ "severity": "warn", "file": "docs/projects/reader/map.json", "line": 88, "comment": "Goal G2 is moved by no slice" }],
  "verdict": "concerns",
  "summary": "Sound shape; G2 has no slice and the cost concern points at nothing."
}
```

```
mcp__outpost__submit_step_output({ jobId, stepId, output: "<the JSON string>" })
```

A missing `brief.md` or an empty map leaves nothing to review: fail with `submit_step_failed`
naming the path.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.review", jobId, stepId, outcome: "reviewed" | "blocked", lesson: "<= 300 chars" })
```
