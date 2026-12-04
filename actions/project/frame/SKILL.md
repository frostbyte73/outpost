---
name: project.frame
description: Legacy — kept only for jobs planned before project.plan/project.design; new planning uses project.plan. Frame a project idea as its whole shape at low resolution — L0 intent (problem, audience, measurable goals, appetite, no-gos, kill criteria) and L1 shape (actors, a 3-10 activity backbone, the main screens or core loop, containers, top risks, a 3-8 milestone arc with M1 a vertical slice) — in brief.md and the project map for docs/projects/<slug>/. The first thing the user approves, about one screen. Conversational — asks only what the user alone can settle (goals, audience, appetite, kill criteria, experience goals, the arc) and decides, defers or marks n/a every other L0-L1 concern. Reviews its own draft with fresh context and resolves the flags before Approve. Read-only; its files land through a later code.orchestrate-pr step.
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
  project_model:
    levels: [L0, L1]
    gate: L1
  writes: ["{folder}/brief.md", "{folder}/architecture.md", "{folder}/experience.md", "{folder}/gameplay.md"]
---

# project.frame

Give the project its whole shape before any part of it gets detail. Breadth, not depth: every
activity, every main screen, every container and every milestone, each in a line — and nothing
deeper. A feature list, wireframes, numbers and contracts all come later, at their own level.
Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md ~/.outpost/actions/SHARED-architecture.md
# ui: also SHARED-ui.md (getting to a direction) and SHARED-ux.md
cat ~/.outpost/actions/SHARED-ui.md ~/.outpost/actions/SHARED-ux.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__query_project_map,mcp__outpost__submit_replan_request,mcp__outpost__submit_journal", max_results: 4 })
mcp__outpost__query_project_map({ jobId, stepId, query: "summary" })
```

| Input | Required | Meaning |
|---|---|---|
| `idea` | yes | The user's description of the project, in their words. |
| `slug` | yes | The folder under `docs/projects/`. |
| `context` | no | What the planner knows: the target repo, constraints, a deadline. |

- A `project.survey` output in `previousSteps` means the repo already exists: its containers,
  screens and interfaces are in the map already. Frame what changes; don't redraw what's there.
- An existing `brief.md` or map with an `approvedLevel` makes this a revision: keep what it
  settled and change what the user asks.
- In an existing repo, skim `README.md` and `CLAUDE.md` so the frame doesn't contradict them.

Pick the profiles — `ui`, `game`, `service`, or a combination — and read
`~/.outpost/actions/SHARED-profile-<profile>.md` for each.

## Step 2 — Ask first

Before drafting, send one message with 3-5 questions, most consequential first, each with what
you'd pick and why in a line (`SHARED-project-folder.md`, *Conversational steps*). Choose them
from these, skipping any the idea already settles:

1. **Goals** — what outcome, and how they'd check it was met. Recommend 2-4 with measures.
2. **Audience and appetite** — who it's for, and how many weeks it's worth. Recommend a budget
   the idea plausibly fits.
3. **The backbone** — the 3-10 things people do with it, in order. Recommend your list.
4. **The arc** — what M1 must prove end to end, and the riskiest unknown to tackle next.
5. **Kill criteria**, and for `ui`/`game` the experience goals: mood words, must-nots, and 2-3
   reference products with the principle each lends. Recommend references from outside the
   product's own category where they fit — a principle borrowed from signage, print or an
   instrument shapes a look; a competitor's screenshot only copies one.
6. **What's mandated** — a platform, language, host, budget or existing system the user must
   use. Ask only when the idea and context don't settle it.

Then end your turn and wait. Within what's mandated, the stack candidate and naming are yours to
decide — don't ask.

## Step 3 — Draft the whole shape

In one first delta, from the answers — a recommendation the user didn't contest is their
answer, and anything still unknown you decide and record:

- `{op: "upsert", kind: "project", fields: {profiles, appetite: {weeks, start}}}`.
- **Goals** (2-4): an outcome and a `measure` someone could check.
- **Actors** and **activities**: the 3-10 things people do with it, left to right in the order a
  person meets them, each serving a goal. This is the story map's backbone; features come later.
- **Screens** (`ui`/`game`): the main places, a name and purpose each. No layout.
- **Containers**: what gets built or run, with `repo` (`owner/name`, or `new`) and the data each
  `owns`. Start from one deployable and one store, and add a container only with a reason from
  `SHARED-architecture.md`'s *Start small*, stated in its line in `architecture.md`. Each data
  entity has exactly one owner.
- **Risks**: the top unknowns, each a question with a severity. A high one will need a spike,
  an ADR or the user's acceptance before structure is approved.
- **Milestones** (3-8): a title (`M1 — …`), a `kind` and a one-line `intent`, `dependsOn` where
  order matters. M1 is the `vertical-slice`: every layer, end to end, at final quality, thin. The
  riskiest unknown comes right after it. No sizes, no features yet.
- **Prerequisites**: accounts, keys, domains or paid services the user must set up, each with
  the milestone that `neededBy` it.
- **Concerns**: every L0 and L1 concern (`query_project_map {query: "concerns", state: "open"}`)
  `decided` with a ref to where, `deferred` to a milestone, or `n/a` with a reason. Defer
  `look-direction` and `feel-target` to M1: only an explore spike can decide them.

Prose, alongside:

- `brief.md`, one page: `## Problem`, `## Audience`, `## Goals`, `## Appetite` (a budget the
  scope must fit, not an estimate), `## No-gos`, `## Kill criteria` (what result, by when, means
  stop or reshape), `## Assumptions` (one line per guess).
- `architecture.md`: the C4 context and container views as ```` ```d2 ```` blocks, drawn to
  `SHARED-architecture.md`'s *The C4 views* (no technology in context; technology on every
  container and arrow), a line per container with its reason, the innovation tokens the
  candidate stack spends, and the quality scenarios that matter, each with a number. Nothing
  about components or interfaces yet.
- `experience.md` (`ui`/`game`): the experience goals — mood words, must-nots, references each
  with its borrowed principle, and what must stay conventional (`SHARED-ui.md`). `gameplay.md` (`game`): `## Core loop`.

```
mcp__outpost__submit_step_draft({ jobId, stepId, ops: [ … ], files: [ … ], summary: "…" })
```

## Step 4 — Revise

After every answer or change the user asks for, submit a delta. Ask more only when an answer
opens a question the draft can't settle, still with a recommendation. Keep it at L0-L1: when the
user starts listing features, note them in the conversation and say they land in structure,
where they'll be placed under the backbone.

Never call `submit_step_output` and never say the frame is finished: the user's Approve ends the
step, and it waits for `warnings` to be empty.

## Step 5 — Review before Approve

Run the fresh-context review of your draft at `level: "L1"` and resolve its flags with the user,
as *Running it from a planning conversation* in `~/.outpost/actions/SHARED-project-review.md`
says.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.frame", jobId, stepId, outcome: "framed" | "blocked", lesson: "<= 300 chars" })
```

Journal any denied call, missing field or workaround, naming the exact command or field. Skip it
when the run was unremarkable.
