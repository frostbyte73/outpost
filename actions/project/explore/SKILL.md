---
name: project.explore
description: A spike the user judges, for a ui or game project (docs/projects/<slug>/). In look mode, render 2-3 visibly different directions as mockups of the project's real L1 screens, side by side, and let the user pick, mix or reject them; in feel mode, build a tiny self-contained clickable or playable prototype of the core interaction the user tries in the draft pane. Records the verdict and its evidence in spikes/<id>.md and settles look-direction or feel-target. Inputs slug and mode, plus an optional question. Conversational; plan it after project.frame and before project.structure.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 3600
  retries: 0
  conversational: true
  project_model:
    levels: [L1]
    gate: none
  writes: ["{folder}/spikes/*.md", "{folder}/spikes/*.html"]
---

# project.explore

Some questions only the user can answer, and only by looking or trying: does this look like the
product they meant, does the core interaction feel right. Answer them with something concrete to
react to — diverge to a few real options, then converge on the user's choice — before structure
locks anything in. Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md ~/.outpost/actions/SHARED-screenshots.md ~/.outpost/actions/SHARED-banned-defaults.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__query_project_map,mcp__outpost__render_tile,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 5 })
mcp__outpost__query_project_map({ jobId, stepId, query: "summary" })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder. |
| `mode` | yes | `look` or `feel`. |
| `question` | no | What to settle, when it's narrower than the mode's default. |
| `context` | no | Reference images or products the user named. |

Read `brief.md`, `experience.md`, `gameplay.md` for a game, any `spikes/*.md`, and the profile
docs, each with `query_project_map {query: "file", path}`. The screens are
in the map (`query_project_map {query: "map"}` filtered to `screens`, or `entity` per id).

## Look mode

1. Pick 2-3 directions that differ in ways the user can see at a glance — type, colour, density,
   shape — each grounded in the experience goals and a reference product. Name each (`A — Quiet
   paper`, `B — Night console`). Never three variations of one idea.
2. For each, write one self-contained HTML page showing the 2-3 key L1 screens with real copy
   and realistic data, and render it with `render_tile` (light and dark).
3. Write `spikes/look.md`: the question, each direction with its renders side by side
   (`![A — Quiet paper](/api/screenshots/…)` on consecutive lines), and a `## Verdict` you fill
   in once the user decides — which direction, what to take from the others, what to avoid.
   Submit it as a draft and ask the user to pick, mix or reject — saying which you'd pick and
   why, in a line.
4. When they settle it: `{op: "concern", id: "look-direction", state: "decided", ref: "spikes/look.md"}`.
   A rejection of all three gets new directions, not a verdict.

## Feel mode

1. Name the one interaction to try (the core loop's verb, the main flow's first minute) and what
   "right" means — response time, weight, how many steps.
2. Build it as one self-contained HTML file, `spikes/feel-<name>.html`: inline CSS and JS, a
   canvas or plain DOM, no network, no build step, ≤ 1 MiB. Only the interaction, with
   placeholder art allowed here (and only here): it tests feel, not look.
3. Write `spikes/feel.md`: the question, what to try, the tuning knobs exposed, and a
   `## Verdict` once the user has played. The draft pane's Mockups tab shows the prototype with a
   **Try it** button; it runs sandboxed with no network.
4. Revise the prototype from what the user says — faster, heavier, fewer steps — until they say
   it feels right, then `{op: "concern", id: "feel-target", state: "decided", ref: "spikes/feel.md"}`
   with the numbers that made it right in the verdict.

## Submitting

```
mcp__outpost__submit_step_draft({ jobId, stepId, files: [ … ], ops: [ … ], summary: "…" })
```

Submit after every change and end your turn to wait for the user. Never call
`submit_step_output`; the user's Approve ends the step. A ui or game project needs the verdict:
don't let it be approved with the concern still deferred unless the user says to skip it.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.explore", jobId, stepId, outcome: "settled" | "blocked", lesson: "<= 300 chars" })
```
