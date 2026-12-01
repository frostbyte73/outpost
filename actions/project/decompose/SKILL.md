---
name: project.decompose
description: Legacy — kept only for jobs planned before the project map; new planning uses project.structure, project.review and project.elaborate. Break a project (brief.md + features.json in docs/projects/<slug>/) into roadmap.md — milestones as a dependency graph, the thinnest end-to-end slice first and the riskiest unknown next, each with a standalone meta.job brief and the feature IDs it must pass. Its milestones[] output maps straight onto meta.job steps. On a correct-course (`reason` set) it keeps the finished milestones in `fixed` byte for byte, reshapes the rest and appends the reason to progress.md. Conversational — the user talks to it in the step and approves the roadmap, so it asks its ordering or scope questions in the conversation. Read-only — the file comes back in the output for a later code.orchestrate-pr step to commit (see SHARED-project-folder-legacy.md).
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 1800
  retries: 0
  plannable: false
  conversational: true
---

# project.decompose

Cut the project into milestones a child job can each build alone. Read-only: never edit,
never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder-legacy.md
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder, `docs/projects/<slug>/`. |
| `context` | no | Anything else the planner wants weighed: a deadline, a fixed first milestone. |
| `fixed` | no | Finished milestone IDs; their sections come back byte for byte. |
| `reason` | no | Set on a correct-course: why the roadmap must change (see *Correct-course*). |

Take each file's newest copy (a `previousSteps` `files[]` entry, else the checkout):

- `brief.md` and `features.json` — required. Without either, fail the step with
  `submit_step_failed` naming the path.
- `DESIGN.md`, `ux-flows.md`, `gameplay.md`, `architecture.md`, `decisions/` — read when
  present; a milestone brief's Read first names the ones it builds against rather than
  restating them.
- `roadmap.md` and `progress.md` — when present, this is a re-decompose. A milestone
  `progress.md` records as landed, or that `fixed` names, is finished. Its `roadmap.md` section,
  from its heading line up to the next milestone heading, comes back **byte for byte**: the same
  heading, `Depends on`, `Acceptance` and brief, in the same order relative to the other finished
  milestones. Only unfinished milestones change, and a feature in a finished milestone's
  `Acceptance` stays there. Leave a finished milestone out of `milestones[]` (Step 4). A `fixed`
  ID that isn't in `roadmap.md` fails the step with `submit_step_failed`, naming it. Never renumber or reuse a milestone ID. Every existing milestone
  keeps its own, and a new one takes the next `M`-number above the highest in `roadmap.md`.
  A milestone this run removes stays in `roadmap.md` marked dropped, never deleted, so its ID
  is never issued again. A dropped milestone is not in `milestones[]` either. A re-run within
  the same job starts from its own earlier output, or its `previousAttempts[].lastDraft` when
  there is one, under the same rules (*Conversational authoring* in the shared doc).

## Step 2 — Order the milestones

1. **The thinnest end-to-end slice first** — every layer the finished project has, each doing
   the least it can, so the next milestones extend something that runs. In a game with a
   `gameplay.md`, cut it from the Vertical slice section; what that section says is not in
   the slice comes after the riskiest unknown.
2. **Then the riskiest unknown** — the brief's worst rabbit hole, so it fails early and cheap.
3. Then the rest, in dependency order.

Every feature in `features.json` not marked `dropped` appears in exactly one milestone's
`acceptance`, and a finished milestone's acceptance counts. A milestone is sized for one child
job; if a brief needs more than a screen, split it.

When the order or a milestone's scope hinges on a question the brief and features don't
settle — which of two rabbit holes is riskier, whether a feature belongs in the first slice —
pick one, say so in the affected milestone's brief, and ask the user in the conversation
(Step 4). Still draft a complete order and `milestones[]`. Anything less consequential you
decide, and say so in the milestone's brief. A revision orders by the answers, and never
renumbers.

When the brief's scope doesn't fit its appetite, or a feature in `features.json` is wrong, that
is a replan request (Step 4), not a change to those files here.

## Step 3 — Write each milestone's brief

A child job's planner sees **only** this text, so it stands alone. Five parts:

- **Goal** — one or two sentences.
- **Scope** — what this milestone builds; a milestone that builds screens names the
  `ux-flows.md` screens it builds.
- **Out of scope** — what a neighbouring milestone owns, named so it isn't built twice.
- **Read first** — folder files by repo path (`docs/projects/<slug>/brief.md`, …).
- **Done when** — each acceptance feature's `steps` work end to end, plus anything else
  checkable, and the PR appends a `progress.md` entry for this milestone's ID. Not "`passes`
  is true": only `project.accept-milestone` sets that, after the fact.

Each milestone's `title` starts with its ID (`M1 — Playable empty level`), so the child job,
which sees only its title and brief, knows which milestone it is.

`roadmap.md` renders the same milestones for people: one section each, holding the title,
`Depends on`, `Acceptance` and the brief. At most a screen per milestone.

## Correct-course — when `reason` is set

A finished milestone showed the roadmap is wrong. Every earlier step of the job has landed, and
an older `files[]` copy in `previousSteps` can predate milestones that landed since. So read
`roadmap.md` and `progress.md` from `origin/<base>` (`git fetch origin`, then
`git show origin/<base>:docs/projects/<slug>/<file>`), not from `previousSteps`. `<base>` is the
`base:` line in `context`, else `git rev-parse --abbrev-ref origin/HEAD`. The one exception is a
`previousAttempts[].lastDraft`: a reset correct-course starts both files from that draft.

Change only what `reason` affects: rescope or rewrite an unfinished milestone's brief, reorder,
split one (the new part takes the next `M`-number), add one, or mark one dropped. An unfinished
milestone `reason` doesn't touch keeps its section as it was.

Also return `progress.md` in `files[]`: the `origin/<base>` copy with every byte kept and one line
appended, `- <YYYY-MM-DD> · correct-course · <reason in one or two sentences> · roadmap: <what
changed, e.g. "M5 split into M5 and M8; M6 now depends on M8">`. That line is the record of why.
Every revision keeps exactly one such line for this run, rewritten in place, never a second.
A reason that reverses an accepted ADR is not this action's to settle; the step that hit the ADR
asks for a replan.

`summary` names every milestone changed, added or dropped.

## Step 4 — Submit a draft, then wait

`output` is a JSON string per `output.schema.json`. Each `milestones[]` entry becomes a
`meta.job` step: `title` → `inputs.title`, `brief` → `inputs.brief`, and `dependsOn` orders
them. So `milestones[]` holds only the milestones still to build. A `dependsOn` entry may
name a finished milestone, which is already satisfied. Under `reason`, `files[]` holds
`roadmap.md` and `progress.md`.

```json
{
  "slug": "space-game",
  "files": [{ "path": "docs/projects/space-game/roadmap.md", "content": "# Roadmap\n\n## M1 — …" }],
  "summary": "4 milestones; M2 de-risks the physics engine.",
  "milestones": [
    { "id": "M1", "title": "M1 — Playable empty level", "dependsOn": [], "acceptance": ["F-001", "F-002"], "brief": "## Goal\n…" }
  ]
}
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 4 })
mcp__outpost__submit_step_draft({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

Then ask, in the conversation, the few ordering or scope questions that most change the
roadmap. After every answer or change the user asks for, revise and submit a new draft. When
the problem is in `brief.md` or `features.json`, call `submit_replan_request` naming the
file, what is wrong and the change you suggest, per the shared doc. Never call
`submit_step_output` and never say the roadmap is finished: the user's Approve ends the step.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "project.decompose", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "decomposed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
