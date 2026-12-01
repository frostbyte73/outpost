---
name: project.structure
description: Structure a framed project (docs/projects/<slug>/, map at L1) at L2 across product, experience and system in one conversation — features as one-liners under the activity backbone and cut into milestone slices sized against the appetite, the navigation breadboard and components per screen, the interface table between containers, the stack ADR and one per non-obvious choice with fitness checks, design principles in the direction an explore spike chose — and settle or defer every remaining concern. May change L0-L1 only as marked upstream changes the user sees first. Conversational; its files land through a later code.orchestrate-pr step.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 1800
  retries: 0
  conversational: true
  project_model:
    levels: [L2]
    gate: L2
  writes: ["{folder}/brief.md", "{folder}/architecture.md", "{folder}/experience.md", "{folder}/gameplay.md", "{folder}/decisions/*.md", "scripts/fitness/*.sh", ".github/workflows/fitness.yml"]
---

# project.structure

Decide what goes where, across the whole project, at one level of detail. Product, experience
and system are refined **together** in this one conversation: a feature that needs a screen
nobody has, or an interface nobody owns, shows up here, while it is still a one-line change.
Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__query_project_map,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 5 })
mcp__outpost__query_project_map({ jobId, stepId, query: "summary" })
```

Inputs: `slug` (required), `context` (optional). Then read `brief.md`, `architecture.md`,
`experience.md` / `gameplay.md`, every `spikes/*.md`, `decisions/*.md`, and
`SHARED-profile-<profile>.md` for each profile in the summary. A map below `approvedLevel: L1`
means frame hasn't been approved: fail with `submit_step_failed`.

## Step 2 — Ask first

Before drafting, send one message that opens with the frame review's flags (a `project.review`
output in `previousSteps`), each with its file and line and what you'd do about it, then asks
3-5 questions, most consequential first, each with what you'd pick and why in a line
(`SHARED-project-folder.md`, *Conversational steps*). Choose them from these:

1. **What M1 holds** — the thinnest slice that crosses every layer. Recommend its features.
2. **The cut** — what moves later or goes when the slices don't fit the appetite. Recommend one.
3. **Choices with real trade-offs** — the stack, an interface style, a store. Recommend one,
   naming the alternative and why it loses.
4. For `ui`/`game`: **how people move around** — the entry screen and the main paths. Recommend
   the breadboard in a few lines.

Then end your turn and wait. Feature wording, ids, ADR numbering and file layout are yours.

## Step 3 — Draft the structure

One first delta covering all of it, from the answers — a recommendation the user didn't contest
is their answer, and anything still unknown you decide and record. Each review flag you resolve —
by a change, or by the user accepting it with a reason you record (a risk
`resolvedBy: {kind: "accepted", ref: "<reason>"}`, or a concern) — say so.

- **Features**: one line each (`summary`), under an `activity`, in a `slice`. No test steps —
  those are L3, written when the slice is next. Under `ui`/`game`, each names its `screens`; a
  feature using another container names its `interfaces`. Every activity gets at least one
  feature; every milestone gets features. Read the result as a story map: each slice should cut
  across the backbone, M1 thinnest.
- **Sizes**: each milestone's `sizeWeeks`. They must sum to no more than the appetite. When they
  don't, cut — move features to a later slice or drop them, with a reason — and show the user
  the cut. Raising the appetite is the user's call, as an upstream change.
- **Screens and components** (`ui`/`game`): exactly one `entry` screen; every other screen's
  `reachedFrom`; each screen's `components` (`K-` ids). The navigation breadboard in
  `experience.md` (see the profile).
- **Interfaces**: one per container pair that talks — `from`, `to`, `style`, the main `ops` in a
  line each, `owner`, `onFailure`. The table goes in `architecture.md` too, with cross-cutting
  concepts (errors, auth, observability).
- **ADRs**: `decisions/NNNN-<slug>.md`, numbered on from the highest existing one. Always one for
  the stack, naming at least two alternatives and why each lost, citing any spike that bears on
  it. One per non-obvious choice. Each: `## Context`, `## Decision`, `## Alternatives`,
  `## Consequences`, ≤ 40 lines.
- **Fitness checks**: plain-sh `scripts/fitness/<name>.sh` that fail CI when an ADR is broken
  (an import that crosses a boundary, a dependency that shouldn't exist), and
  `.github/workflows/fitness.yml` running them.
- **Design principles** (`ui`/`game`): 3-5 checkable ones and the banned defaults, in the
  direction the explore spike chose (its `spikes/*.md`). Game mechanics in `gameplay.md`.
- **Risks**: every `high` one resolved — a spike's file, an ADR, or the user's acceptance.
- **Concerns**: every one still open, settled now or deferred to the milestone that will settle
  it (`query_project_map {query: "concerns", state: "open"}`). Defer `tokens` to the first
  milestone with UI.

```
mcp__outpost__submit_step_draft({ jobId, stepId, ops: [ … ], files: [ … ], summary: "…" })
```

## Step 4 — Revise

After every answer or change, submit a delta; ask more only when an answer opens a question the
draft can't settle, still with a recommendation. An answer that changes the frame — a new
activity, a goal, the appetite, a milestone's intent — is an op marked `upstream: {reason}`, and
you say in the conversation that it changes an earlier level. When the plan needs evidence you
can't get by talking — a question only a prototype answers — call `submit_replan_request` asking
for a `project.spike` or `project.explore` before this step.

Never call `submit_step_output`; the user's Approve ends the step once `warnings` is empty.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.structure", jobId, stepId, outcome: "structured" | "blocked", lesson: "<= 300 chars" })
```
