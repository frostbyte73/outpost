---
name: design.gameplay
description: Write a one-page game design for a game project in docs/projects/<slug>/ — a gameplay.md of at most 80 lines with the core loop in one or two sentences, mechanics with numbers, progression/tuning tables with concrete numbers, win and lose conditions, and the vertical slice defined as what a player can do in it. Fails on a project that isn't a game. Conversational — the user talks to it in the step and approves the design, so it asks what only the user can settle in the conversation. Read-only — the file comes back in the output for a later code.orchestrate-pr step to commit.
outpost:
  kind: action
  category: design
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 1800
  retries: 0
  conversational: true
---

# design.gameplay

Write the one page every later step of a game is built and tuned against. Read-only: never
edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
```

Load the submit tools now — the failure paths below need `submit_step_failed`:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 4 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | Folder name under `docs/projects/`. |
| `context` | no | A reference game, a session length, the input device — anything the planner knows. |

Then read, newest copy first per the shared doc:

- `brief.md`. Without one in `previousSteps` or the checkout, call `submit_step_failed`
  naming `docs/projects/<slug>/brief.md`. When it describes no game — no play, player,
  levels, score or win condition — call `submit_step_failed` with `not a game project —
  design.gameplay is for games; use design.ux-flows`.
- `features.json`, when there is one: the mechanics the vertical slice must cover.
- `DESIGN.md`, when there is one: the art bible's tile and sprite scale, which distances and
  speeds are stated in.
- An earlier `design.gameplay` output in `previousSteps`, or your own
  `previousAttempts[].lastDraft`. Either makes this run a **revision**: start from the newest
  `gameplay.md` and keep what it settled (*Conversational authoring* in the shared doc).

## Step 2 — Write `gameplay.md`

One page: at most 80 lines, a one-line title, then exactly these six sections, in this order,
with these headings.

- **`## Core loop`** — one or two sentences and nothing else: what the player does over and
  over, and the reward that brings them back to it.
- **`## Mechanics`** — 3-8 bullets, each "<Verb>: <rule with numbers>", e.g. `Dash: 3 tiles
  in 0.2 s, 1.5 s cooldown`.
- **`## Progression and tuning`** — at least one markdown table: levels, waves or upgrades by
  their stats. Every value is a concrete number, with its unit in the cell or its column
  header — no `TBD`, `?`, `~`, `n` or "some"; a range has a number at each end.

  | Wave | Enemies | Enemy speed (tiles/s) | Spawn gap (s) |
  |---|---|---|---|
  | 1 | 6 | 2.0 | 1.5 |
  | 2 | 10 | 2.5 | 1.2 |
  | 3 | 14 | 3.0 | 1.0 |

- **`## Win and lose`** — each end condition with its number (lives, a timer, a score).
- **`## Vertical slice`** — bullets each starting "A player can …", covering the core loop
  once end to end, and a last bullet naming what is not in the slice.
- **`## Assumptions`** — one line per decision the user hasn't settled, at most 5.

## Step 3 — Check, submit a draft, then wait

Before submitting, check each of these and fix what fails:

- The file is within 80 lines and has all six headings, in order.
- Core loop is one or two sentences.
- Every table cell is a number, with its unit in the cell or its column header, or a row
  label.
- Every Vertical slice bullet starts "A player can".
- Distances and sizes agree with `DESIGN.md`'s tile and sprite scale, when there is one.
- `files` has exactly one entry, `gameplay.md`.

`output` is a JSON string per `output.schema.json`:

```json
{
  "slug": "space-game",
  "files": [{ "path": "docs/projects/space-game/gameplay.md", "content": "# Space game — gameplay\n\n## Core loop\n…" }],
  "summary": "Wave shooter, 3-minute runs; 5 waves tuned, slice is waves 1-3."
}
```

```
mcp__outpost__submit_step_draft({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

Then ask, in the conversation, only what the user alone can settle: the target session
length, single-player or multiplayer when the brief allows both, a genre convention the brief
contradicts. Tuning numbers are always decided, never asked — the user can still change one.

After every answer or change the user asks for, revise, re-run the checks above and submit a
new draft. When the problem is in `brief.md` or `features.json`, call `submit_replan_request`
naming the file, what is wrong and the change you suggest, per the shared doc. Never call
`submit_step_output` and never say the design is finished: the user's Approve ends the step.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "design.gameplay", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "designed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
