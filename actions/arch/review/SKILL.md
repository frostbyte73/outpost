---
name: arch.review
description: Legacy — kept only for jobs planned before the project map; new planning uses project.structure, project.review and project.elaborate. Review a project folder (docs/projects/<slug>/) with fresh context — a pre-mortem (how the project fails), scenario walkthroughs traced through architecture.md's containers, and scope-creep flags for anything in the architecture, ADRs, features or roadmap that falls under one of brief.md's no-gos — every item citing file and line. Reads only the folder's files, never earlier steps' reasoning. Needs brief.md and architecture.md, so plan it after arch.design. Read-only, writes no files; project.check-readiness reads its flags.
outpost:
  kind: action
  category: arch
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 1800
  retries: 0
  plannable: false
---

# arch.review

Be the skeptic the project hasn't met yet. Everything in the folder was written by steps that
agreed with each other; your job is to find where that agreement is wrong before a milestone is
built on it. Read-only: never edit, never post.

## Step 1 — Read the folder, and only the folder

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder-legacy.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 3 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder, `docs/projects/<slug>/`. |
| `focus` | no | A risk the planner wants walked as one of the scenarios. |

Take each file's newest copy (a `previousSteps` `files[]` entry, else the checkout): `brief.md`,
`architecture.md`, `features.json`, `DESIGN.md`, `ux-flows.md`, `gameplay.md`,
`decisions/*.md` and `roadmap.md`.

**Fresh context is the point.** Use `previousSteps` only as a source of file contents. Don't
read any step's `summary`, findings or reasoning, and don't read the job description beyond the
slug. A review that starts from the builders' explanation of their choices inherits their blind
spots and hands their reasoning back as agreement.

- `brief.md` or `architecture.md` missing: there is nothing to review against. Fail the step
  with `submit_step_failed` naming the path (`docs/projects/<slug>/architecture.md`).
- Line numbers: Read numbers the checkout's lines. A `previousSteps` copy has none, so count the
  lines of its `content` yourself. Every `line` you cite must be the line in the newest copy.

## Step 2 — Pre-mortem

It is six months on and this project failed. Write 3–7 reasons why, each grounded in the
folder: `failure` (what went wrong, as the user would describe it), `cause` (what in the plan
made it likely), and the `file` + `line` that shows it. Reach past the generic ("scope grew");
a pre-mortem item that would fit any project is not one.

## Step 3 — Scenarios

Pick 3–6 concrete scenarios from `features.json` and `ux-flows.md` (and `gameplay.md` for a
game): a first-time user, a returning user with saved state, an error or offline path, the
heaviest realistic load. When `focus` is set, one of them walks it.

Trace each through `architecture.md`'s containers and key interfaces, naming the container at
each hop. Where a hop has no owner, an interface the scenario needs doesn't exist, or two
documents disagree, record it as `gap`. `file` + `line` point at where the scenario starts, or
at the gap when there is one.

## Step 4 — Scope creep

List `brief.md`'s no-gos with their lines, and its appetite. Then walk every container,
interface, ADR decision, feature and milestone: anything that falls under a no-go, or that
plainly exceeds the appetite, is an entry `{item, no_go, file, line}`. `no_go` quotes the brief
line it breaks; `file` + `line` locate the creeping item, not the brief.

`scope_creep` holds only items that clearly fall under a no-go: each one stops the job until the
user resolves it. An item you're unsure of goes in `findings[]` as `warn`, so the user still
reads it without the build being held for it.

## Step 5 — Findings and verdict

`findings[]` holds anything else worth the user's attention: a contradiction between two files,
an ADR the architecture ignores, a feature no container can serve. Each has `severity` —
`error` (building on this would fail or have to be redone), `warn` (a real risk), `info` — plus
`file`, `line` and `comment`.

The verdict follows from the lists, not from your overall impression:

- `unsound` — any `scope_creep` item, or any `error` finding.
- `concerns` — otherwise, any `warn` finding.
- `sound` — otherwise.

`project.check-readiness` reads this output: it reports FAIL, which stops the job, while a
`scope_creep` item or an `error` finding is unresolved.

## Step 6 — Submit

`output` is a JSON string per `output.schema.json`:

```json
{
  "slug": "space-game",
  "premortem": [
    { "failure": "Saves were lost between sessions", "cause": "localStorage is the only store and nothing exports it", "file": "docs/projects/space-game/architecture.md", "line": 31 }
  ],
  "scenarios": [
    { "name": "Returning player resumes a run", "walkthrough": "browser → client (src/ui/) → game core loads the snapshot from localStorage → client renders", "gap": "No interface owns save-format versioning", "file": "docs/projects/space-game/architecture.md", "line": 44 }
  ],
  "scope_creep": [
    { "item": "Leaderboard API container", "no_go": "No online features or accounts.", "file": "docs/projects/space-game/architecture.md", "line": 27 }
  ],
  "findings": [
    { "severity": "warn", "file": "docs/projects/space-game/roadmap.md", "line": 12, "comment": "M2 depends on audio, which no ADR decides" }
  ],
  "verdict": "unsound",
  "summary": "One no-go breached (a leaderboard API); save versioning has no owner."
}
```

```
mcp__outpost__submit_step_output({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "arch.review", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "reviewed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
