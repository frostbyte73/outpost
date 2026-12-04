---
name: project.explore
description: Legacy — kept only for jobs planned before project.plan/project.design; new planning uses project.design for the look; a game's feel mode is still planned by name. A spike the user judges, for a ui or game project (docs/projects/<slug>/). In look mode, render 2-3 visibly different directions as mockups of the project's real L1 screens, side by side, and let the user pick, mix or reject them; in feel mode, build a tiny self-contained clickable or playable prototype of the core interaction the user tries in the draft pane. Records the verdict and its evidence in spikes/<id>.md and settles look-direction or feel-target. Inputs slug and mode, plus an optional question. Conversational; a game's feel mode is planned after project.plan and before project.design.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 3600
  retries: 0
  plannable: false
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
cat ~/.outpost/actions/SHARED-project-folder.md ~/.outpost/actions/SHARED-screenshots.md ~/.outpost/actions/SHARED-banned-defaults.md ~/.outpost/actions/SHARED-ui.md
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

`SHARED-ui.md`, *Getting to a direction*, is the bar for this mode.

1. **Name the default.** In `spikes/look.md`, write one line on the direction you'd produce for
   any brief like this one: the face, the palette, the layout. None of the directions may be it,
   and none may be a default in `SHARED-banned-defaults.md`.
2. **Pick 2-3 directions**, each built from a different mood word in `experience.md`. Every pair
   must differ on at least three of type class, hue family, contrast, density, radius, motion
   and voice, one of them by a whole category (serif vs sans, light vs dark, sharp vs round).
   For each, write the anchor adjective, its signature (1-3 elements that make it itself), the
   reference it borrows from and the principle it borrows, and the faces by name (any Google
   Fonts family renders). Name each for its adjective and signature (`A — Dispatch: oversized
   numerals, one hazard-orange status colour`), not a stock pole.
3. **Draw them all before judging any.** For each, write one self-contained HTML page showing
   the 2-3 key L1 screens with real copy and realistic data, and render it with `render_tile`
   at 1200 wide and again at 375 (light and dark each). A `missingFonts` in the result means
   that face isn't available: pick another and render again. Look at every render.
4. **Then judge.** Score each direction 1-5 against each mood word and each must-not, in a small
   table in `spikes/look.md`, and mark the boldest and the safest. Only then recommend one, in
   a line, and say what you'd take from the others. A direction you can't tell from the named
   default goes back to step 2.
5. Write `spikes/look.md`: the question, the named default, the score table, and each direction
   with its adjective, signature and references, and its renders side by side
   (`![A — Dispatch](/api/screenshots/…)` on consecutive lines). Leave `## Verdict` for when the
   user decides. Submit it as a draft and ask the user to pick, mix or reject.
6. **The verdict** records the chosen direction, its anchor adjective, its signature elements,
   and at most two elements imported from the others, each credited ("the numerals from B").
   A mix of more than that is a new direction: draw it and show it before it's settled. Then
   `{op: "concern", id: "look-direction", state: "decided", ref: "spikes/look.md"}`. A rejection
   of all of them gets new directions, not a verdict.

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
