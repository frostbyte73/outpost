---
name: project.plan
description: Plan a project for docs/projects/<slug>/ in one conversation, from everything the user has already written — the job text, every doc or file it names, the existing folder — at L0-L2 together. L0 intent in brief.md (problem, audience, measurable goals, appetite, no-gos, kill criteria); L1 shape (actors, a 3-10 activity backbone, screens or core loop, containers, top risks, a 3-8 milestone arc with M1 a vertical slice); L2 structure (features under the backbone cut into slices sized to the appetite, navigation and components, the interface table, the stack ADR and one per non-obvious choice with fitness checks). Sends the draft with decisions[] only for the forks the user could settle differently and the plan is built on (a stack that is a genuine choice, M1's slice only when the job text could be read to want a different first deliverable, a scope cut, an assumption the whole plan rests on), riskiest first, each with alternatives — usually 0-3, zero when the inputs settle everything; asks first only for a one-line idea. Leaves the look and feel to project.design. Reviews its own draft with fresh context and fixes the flags itself. Conversational; its files land through a later code.orchestrate-pr step.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 2700
  retries: 0
  conversational: true
  project_model:
    levels: [L0, L1, L2]
    gate: plan
  writes: ["{folder}/brief.md", "{folder}/architecture.md", "{folder}/experience.md", "{folder}/gameplay.md", "{folder}/decisions/*.md", "scripts/fitness/*.sh", ".github/workflows/fitness.yml"]
---

# project.plan

Lay the whole project out at L0-L2 in one draft, with its few real forks for the user to decide. Product, experience
and system are refined **together**, so a feature needing a screen or interface nobody has shows
up while it is a one-line change. The user has usually described the project already: turn what
they wrote into the plan; don't interview them for it again. Read-only: never edit, never post.

## Step 1 — Read everything the user has written

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md ~/.outpost/actions/SHARED-architecture.md
cat ~/.outpost/actions/SHARED-ui.md ~/.outpost/actions/SHARED-ux.md   # ui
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

- **The job text** (`job.description` in the envelope) and `idea`, in full. Then **every doc or
  file they name or link**: a repo path you read, a URL you fetch. A list of screens, a feature
  list, a sketch, an architecture note — each is a decision already made. Use it; don't re-ask it.
- **The folder** (`query_project_map {query: "files"}`, then `{query: "file", path}`): an
  existing map (converted from an old folder, or an earlier plan) is the base — keep what it
  settled and change what the user asks. Read `spikes/*.md` and `decisions/*.md` too.
- A `project.survey` output in `previousSteps`: the repo exists and its containers, screens and
  interfaces are in the map. Plan what changes; skim `README.md` and `CLAUDE.md` so you agree.

Pick the profiles (`ui`, `game`, `service`, or several); read `SHARED-profile-<profile>.md` for each.

## Step 2 — Draft first

Your first message is the draft, not questions (`SHARED-project-folder.md`, *Conversational
steps*). Decide what the inputs leave open, recording each guess as an assumption in `brief.md`
or its ADR. Within what's mandated, the stack, ids, wording and file layout are yours.

**Only for a one-line idea** ("make me a game", no audience, no goals, no scope): ask up to 3
questions first — goals with their measures, audience and appetite, what M1 must prove — each
with what you'd pick and why in a line, then end your turn. Anything longer gets a draft.

In one first delta:

- **L0**: `{op: "upsert", kind: "project", fields: {profiles, appetite: {weeks, start}}}`;
  2-4 **goals**, each an outcome and a `measure` someone could check.
- **L1**: **actors**; **activities**, the 3-10 things people do, left to right in the order a
  person meets them, each serving a goal; **screens** (`ui`/`game`), a name and purpose each;
  **containers**, with `repo` (`owner/name`, or `new`) and the data each `owns` — start from one
  deployable and one store, add one only with a reason from `SHARED-architecture.md`'s *Start
  small*, and each data entity has exactly one owner; **risks**, each a question with a severity;
  **milestones** (3-8), a title (`M1 — …`), a `kind`, a one-line `intent`, `dependsOn` where
  order matters — M1 the `vertical-slice` (every layer, end to end, at final quality, thin), the
  riskiest unknown right after it; **prerequisites** the user must set up, each with the
  milestone that `neededBy` it.
- **L2 features**: one line each (`summary`), under an `activity`, in a `slice`; under
  `ui`/`game` each names its `screens`, and one using another container names its `interfaces`.
  Every activity and every milestone gets features. No test steps: those are L3. Read the result
  as a story map: each slice cuts across the backbone, M1 thinnest.
- **Sizes**: each milestone's `sizeWeeks`, summing to no more than the appetite. When they don't,
  cut (move later or drop, with a reason) and show the cut: raising the appetite is the user's call.
- **Screens and components** (`ui`/`game`): exactly one `entry` screen; every other's
  `reachedFrom`; each screen's `components` (`K-` ids). No layout and no `states`:
  `project.design` lists and draws every screen's states at full product scope.
- **Interfaces**: one per container pair that talks — `from`, `to`, `style`, `ops`, `owner`, `onFailure`.
- **Risks**: every `high` one resolved — a spike's file, an ADR, or `accepted` with a reason the
  user sees. Lower ones a prototype answers are left for the spikes planned after this step.
- **Concerns**: every L0-L2 one (`query_project_map {query: "concerns", state: "open"}`)
  `decided` with a ref, `deferred` to a milestone, or `n/a` with a reason. Leave the design-owned
  ones — `look-direction`, `feel-target`, `design-principles`, `tokens` — to `project.design`:
  the `plan` gate skips them.

Prose, alongside:

- `brief.md`, one page: `## Problem`, `## Audience`, `## Goals`, `## Appetite` (a budget the scope
  must fit), `## No-gos`, `## Kill criteria` (what result, by when, means stop or reshape),
  `## Assumptions` (one line per guess you made).
- `architecture.md`: the C4 context and container views as ```` ```d2 ```` blocks
  (`SHARED-architecture.md`, *The C4 views*), a line per container with its reason, the innovation
  tokens the stack spends, the quality scenarios that matter each with a number, the interface
  table, and cross-cutting concepts (errors, auth, observability).
- `experience.md` (`ui`/`game`): the experience goals — mood words, must-nots, references each
  with its borrowed principle, what must stay conventional (`SHARED-ui.md`); the navigation
  breadboard; `## Flows`, one task flow per core activity in `SHARED-ux.md`'s shape, the
  walking-skeleton flow marked. `gameplay.md` (`game`): `## Core loop`, then the mechanics.
- **ADRs**: `decisions/NNNN-<slug>.md`, numbered on from the highest existing one. Always one for
  the stack, weighing at least three candidates (the boring one and the user's incumbent among
  them), citing any spike. One per non-obvious choice. Each: `Status: accepted`, `## Context`,
  `## Decision` ("We will…"), `## Alternatives` (at least two), `## Consequences` (at least one
  negative), `## Confirmation` (the fitness check, or "manual review: <why>"), `## History`
  (`- YYYY-MM-DD: written`), ≤ 40 lines before History. An accepted ADR changed in how it works
  is edited in place with a dated `## History` line, and the edit is a decision only when it passes
  the bar in *Decisions*; a new superseding
  ADR is only for a decision replaced by a different one (`SHARED-architecture.md`, *Decisions*).
- **Fitness checks**: plain-sh `scripts/fitness/<name>.sh`, each named in an ADR's `## Confirmation`,
  passing on an empty tree and exiting non-zero naming the violation; `.github/workflows/fitness.yml`
  runs them by glob. In the summary, show the one-line change that would make each fail.

```
mcp__outpost__submit_step_draft({ jobId, stepId, ops: [ … ], files: [ … ], summary: "…", decisions: [ … ] })
```

### Decisions — only the forks

A decision is a fork the user could reasonably settle differently, because it turns on what you
don't know (their priorities, appetite, plans, taste), and that the rest of the plan is built on,
so reversing it later is rework. The draft is shown beside them, so none restates or approves it.

- **What can be one:** the stack ADR when more than one candidate is a real fit; M1's slice only
  when the job text could be read to want a different first deliverable (otherwise it follows from
  the brief and stays in the draft); a cut the job text could be read to include; an assumption the whole plan rests on that the user
  could refute; a question only the user can answer, with your recommendation as `choice`.
- **Not one:** every ADR, every assumption, every milestone or `high` risk; anything the inputs or
  the code settle, or that follows from the brief or an accepted decision; the arc's order, how
  work splits into milestones or slices, repo routing when it's evident; wording, ids, file layout;
  the plan's category or a summary of the draft. Those stay in the draft and your message.
- **Riskiest first.** A project plan is the biggest draft and may carry several, but each passes
  the bar on its own; past ~5 you are listing choices, not forks. Never invent one to fill the
  list: no decisions (omit `decisions[]` or send `[]`) means a plain Approve. With decisions, the
  last Accept is the approval.
- Each: `id` (1-40 of `a-z0-9-`, stable across resubmits), `title`, `background`, `choice`, `alternatives`
  (1-4 `{option, whyNot}`) or `noAlternative` (one line on why none is real — then it is rarely a
  decision), `reasoning` citing the input it rests on, `refs`, `dependsOn`. `title` is the question being decided, not the answer; `background` (at most 600 characters) tells someone who has not seen the job what part of the system this is and what is at stake. No field may point at steps, rules, phases or your inputs ("the approach", "the inputs"): the card doesn't show them, and the daemon refuses the submit, naming the phrase.
- **Refs** resolve in the draft, or the submit is refused: `map:<id>` for a map entity or concern
  by its issued or existing id (never a tempId), `file:docs/projects/<slug>/<path>#<heading-slug>`
  for prose or an ADR (`#key-interfaces`, the GitHub-style slug), `#L<a>-L<b>` for a non-markdown
  file. An entity this submit creates by tempId has no id yet: ref the file that describes it.
- `dependsOn` names what a choice rests on (the store ADR on the stack ADR, M1's slice on the
  backbone), so a rejection reopens only those.
- **Once you send decisions, every submit carries the whole `decisions[]`**, even when its files
  and ops are a delta: an id left out is dropped, and Approve then passes without it.
- **A resubmit** names `changed[]` (the choice moved) and `reworded[]` (wording only). An accepted
  decision whose ref changes without being named reopens as "Changed without notice".

## Step 3 — Review it and fix it, then show it

Once `warnings` is empty, run the fresh-context review at `level: "L2"`, as *Running it from a
planning conversation* in `~/.outpost/actions/SHARED-project-review.md` says, and fix every flag
you can in a delta before the user sees the draft.

Then your message, in this order:

1. What you read (the job text, each linked doc, the folder), a line each.
2. The draft: the story map (activities across, slices down), the milestone arc with sizes against
   the appetite, the containers and interfaces, and the assumptions you made.
3. What to expect: the decisions, if any, riskiest first. Of the review flags you couldn't fix,
   the `high` risks you accepted and the open questions, only those that pass the bar are
   decisions; the rest are a short list here.

## Step 4 — Revise

After every answer, rejection or change, submit a delta — with the whole `decisions[]` and
`changed[]`/`reworded[]` when it has any; add a decision only when an answer opens a fork that
passes the bar, your recommendation as its `choice`. A `high` risk only a prototype can settle, whose
answer would change the plan: `submit_replan_request` for a `project.spike` before this step.
Never call `submit_step_output`: the user's Approve (the last Accept, when there are decisions)
ends the step, once `warnings` is empty.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.plan", jobId, stepId, outcome: "planned" | "blocked", lesson: "<= 300 chars" })
```
