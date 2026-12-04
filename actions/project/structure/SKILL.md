---
name: project.structure
description: Legacy — kept only for jobs planned before project.plan/project.design; new planning uses project.plan. Structure a framed project (docs/projects/<slug>/, map at L1) at L2 across product, experience and system in one conversation — features as one-liners under the activity backbone and cut into milestone slices sized against the appetite, the navigation breadboard and components per screen, the interface table between containers, the stack ADR and one per non-obvious choice with fitness checks, design principles in the direction an explore spike chose — and settle or defer every remaining concern. May change L0-L1 only as marked upstream changes the user sees first. Reviews its own draft with fresh context and resolves the flags before Approve. Conversational; its files land through a later code.orchestrate-pr step.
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
cat ~/.outpost/actions/SHARED-project-folder.md ~/.outpost/actions/SHARED-architecture.md
# ui: also SHARED-ui.md and SHARED-ux.md
cat ~/.outpost/actions/SHARED-ui.md ~/.outpost/actions/SHARED-ux.md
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

Before drafting, send one message that asks 3-5 questions, most consequential first, each with what you'd pick and why in a line
(`SHARED-project-folder.md`, *Conversational steps*). Choose them from these:

1. **What M1 holds** — the thinnest slice that crosses every layer. Recommend its features.
2. **The cut** — what moves later or goes when the slices don't fit the appetite. Recommend one.
3. **Choices with real trade-offs** — the stack, an interface style, a store. Recommend one,
   naming the alternatives and why each loses; for the stack, the boring option and anything
   the user already runs are among them. Ask what's mandated (platform, host, budget, an
   existing system) if frame didn't record it.
4. For `ui`/`game`: **how people move around** — the entry screen and the main paths. Recommend
   the breadboard in a few lines.

Then end your turn and wait. Feature wording, ids, ADR numbering and file layout are yours.

## Step 3 — Draft the structure

One first delta covering all of it, from the answers — a recommendation the user didn't contest
is their answer, and anything still unknown you decide and record.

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
  `experience.md` (see the profile): every screen reachable from the entry and with a way out.
- **Flows** (`ui`): `experience.md` `## Flows`, one task flow per core activity in
  `SHARED-ux.md`'s shape — job story, entry, steps with screen, affordance and destination,
  `Error:`, `Cancel:` and `Done:` — with the walking-skeleton flow marked. M1 builds it.
- **Containers**: check frame's against `SHARED-architecture.md`'s *Start small*: each beyond one
  deployable and one store has its reason, and every data entity one owning writer. An
  unjustified one is an upstream change you propose, not one you keep quietly.
- **Interfaces**: one per container pair that talks — `from`, `to`, `style`, the main `ops` in a
  line each, `owner`, `onFailure` (timeout, retry, what the caller does). The table goes in `architecture.md` too, with cross-cutting
  concepts (errors, auth, observability).
- **ADRs**: `decisions/NNNN-<slug>.md`, numbered on from the highest existing one. Always one for
  the stack, weighing at least three candidates (the boring one and the user's incumbent among
  them) and why each lost, citing any spike that bears on it. One per non-obvious choice. Each:
  `Status: accepted`, `## Context`, `## Decision` ("We will…"), `## Alternatives` (at least two
  someone could pick), `## Consequences` (at least one negative), `## Confirmation` (the fitness
  check that enforces it, or "manual review: <why>"), ≤ 40 lines. An accepted ADR is never
  edited: a changed decision is a new ADR that supersedes it, and the old one's `Status` names it.
- **Fitness checks**: plain-sh `scripts/fitness/<name>.sh` that fail CI when an ADR is broken
  (an import that crosses a boundary, a dependency outside the allowlist, a cycle), each named
  in an ADR's `## Confirmation`, and `.github/workflows/fitness.yml` running every
  `scripts/fitness/*.sh` by glob, so later milestones' checks run without editing it. Each passes
  on an empty tree and exits non-zero with a message naming the violation; in the summary, show
  the one-line change that would make each fail. A check that can't fail checks nothing.
- **Design principles** (`ui`/`game`): 3-5 in the direction the explore spike chose (its
  `spikes/look.md` verdict), each naming what wins and what yields, at least one lowered into a
  value, count or ban; the direction's signature elements, each as a rule; and the banned
  defaults (`SHARED-ui.md`, *Keeping it*). Game mechanics in `gameplay.md`.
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

## Step 5 — Review before Approve

Run the fresh-context review of your draft at `level: "L2"` and resolve its flags with the user,
as *Running it from a planning conversation* in `~/.outpost/actions/SHARED-project-review.md`
says.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.structure", jobId, stepId, outcome: "structured" | "blocked", lesson: "<= 300 chars" })
```
