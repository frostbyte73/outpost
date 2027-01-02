---
name: design.mockups
description: Legacy — kept only for jobs planned before project.plan/project.design; new planning uses project.design, which draws the entry and important screens in stages, and project.elaborate, which draws the rest a milestone builds. After a milestone is elaborated, draw every screen it touches as a high-fidelity HTML mockup (docs/projects/<slug>/mockups/<S-id>.html) — built from the component kit and tokens only, real copy and realistic data, one data-state section per state the screen lists — so the user approves the actual screens, at 375/768/1440 px in light and dark, before any code is written. A component or token the slice needs and the kit lacks is added to the kit as an upstream change. Inputs slug and milestone. Conversational; its files land through a later code.orchestrate-pr step and become what code.implement-ui builds to and code.review-visual checks against.
outpost:
  kind: action
  category: design
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 1800
  retries: 0
  plannable: false
  conversational: true
  project_model:
    levels: [L3]
    gate: mockups
  writes: ["{folder}/mockups/*.html", "{folder}/tokens.json", "{folder}/DESIGN.md", "{folder}/screens/*.md"]
---

# design.mockups

Draw the screens the next milestone builds, exactly as they'll look, so the user approves real
screens rather than discovering them after they're built. Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md ~/.outpost/actions/SHARED-ui.md ~/.outpost/actions/SHARED-ux.md ~/.outpost/actions/SHARED-banned-defaults.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__query_project_map,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 5 })
mcp__outpost__query_project_map({ jobId, stepId, query: "slice", milestone: "<milestone>" })
```

Inputs: `slug` and `milestone` (required), `context` (optional: reference images the user gave).
Read `DESIGN.md`, `tokens.json`, `mockups/_kit.html`, `experience.md`, the touched screens'
`screens/<S-id>.md`, and `SHARED-profile-<profile>.md`. No kit or no tokens means
`design.language` hasn't run: fail with `submit_step_failed` naming the missing file.

## Step 2 — Decide one screen at a time

Draw one touched screen per version, the main one first, and wait for it to be accepted before
drawing the next. Every version but the last carries `stage: true` and, a self-fix delta included,
`decisions[]`, because a stage is accepted decision by decision; one without it is refused. The
last screen's version has no `stage` and may send no decisions, and then it gets an ordinary
Approve; otherwise its last Accept approves the step. A decision is a look-and-feel fork the user
could reasonably choose differently, because it turns on their taste, and that later screens build
on, so reversing it means redrawing them. Often none on a screen `DESIGN.md` and the approved
screens already settle; riskiest first, each with your pick as `choice`, 1-4 alternatives
(`{option, whyNot}`) or `noAlternative`, a `background`, and `refs`. `title` is the question being decided, not the answer; `background` (at most 600 characters) tells someone who has not seen the job what part of the system this is and what is at stake. No field may point at steps, rules, phases or your inputs ("the approach", "the inputs"): the card doesn't show them, and the daemon refuses the submit, naming the phrase. Never invent one to fill a version. A screen
with no fork of its own isn't staged alone: draw it with the next screen that has one, or in the
version without `stage`. The draft is shown beside them, so none restates or
approves the screen as a whole. A screen's decisions, when it has any, come from, with refs
repo-relative:

1. **Layout**, only when the approved design leaves two plausible arrangements — what leads, and how the rest is arranged (list or grid, one pane or two, what
   collapses at 375 px). Refs the region it governs:
   `mockup:docs/projects/<slug>/mockups/<S-id>.html#<selector>`.
2. **Content priority**, only when the approved design leaves two plausible orders — what a person must see first, and what can hide behind a tap. Refs the
   region, as Layout does.
3. **A state that could go two ways** — an empty state that teaches or one that invites, an error
   that blocks or one that degrades. Refs its section,
   `mockup:docs/projects/<slug>/mockups/<S-id>.html#[data-state="empty"]`.
4. **A component the kit lacks** — its shape and states, ref `mockup:docs/projects/<slug>/mockups/_kit.html#<selector>`.

Spacing, each token, each component state, exact copy, markup, and what follows from an accepted
decision or from `DESIGN.md` are yours to decide, not decisions.

## Step 3 — Draw each touched screen

One file per screen the slice touches, `mockups/<S-id>.html`:

```html
<!doctype html>
<html><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="_tokens.css">
  <style>/* the kit's component styles, then this screen's layout — var(--…) only */</style>
</head><body>
  <section data-state="populated"> … </section>
  <section data-state="empty"> … </section>
  <section data-state="loading"> … </section>
  <section data-state="error"> … </section>
</body></html>
```

- **One section per state** in the screen's `states`, each the whole screen in that state.
  Renders run with JavaScript off, so an open menu or a toast is its own state, not a script.
- **Tokens only.** Colour, font family and font size through `var(--color-…)`, `var(--font-…)`;
  `_tokens.css` is generated from `tokens.json` (`--color-<role>`, `--font-size-<step>`,
  `--space-<n>`, …). A literal one blocks Approve — a `var()` fallback included.
- **Components from the kit**, copied with their markup and classes. One the kit lacks goes into
  `mockups/_kit.html` first, marked `data-component="K-…"`, and into the map
  (`upsert component`, `upstream: {reason}`) — the user sees a new component once, in the kit.
  A token the slice needs goes into `tokens.json` the same way.
- **Real content**: real copy in the brief's tone, realistic data — the long name, the empty list,
  the error message a person would actually see. No `lorem`, `TODO`, `TBD` or `placeholder`.
- **Responsive**: one file for every width; the layout adapts with media queries at the profile's
  breakpoints.
- **Linked**: links to other screens as `href="<S-id>.html#<state>"`, so the set clicks through.
- **Self-contained**: images and icons as inline SVG or `data:` URIs. Nothing loads from the network.
  Type comes only through the font tokens; the daemon embeds the faces they name.
- **In the direction**: every signature element `DESIGN.md` names shows on the screen where it
  applies, and the accent appears only where `DESIGN.md` spends it.
- **States that say something**: each state meets `SHARED-ux.md`'s *Screen states*. An empty
  state shows the action that fills it, an error the recovery with the input kept.

A state the screen file didn't list but the mockup shows it needs: add it to the screen's
`states` and its `screens/<S-id>.md`, and say so.

```
mcp__outpost__submit_step_draft({ jobId, stepId, files: [ … ], ops: [ … ], summary: "…", decisions: [ … ], stage: true })
```

## Step 4 — Look at it, then revise

The pane renders every state at 375, 768 and 1440 px, light and dark, and lets the user click
through. Check your own work the same way before asking: after a draft lands, render each state
at 375 and at 1440 and Read the PNG it returns —

```
ToolSearch({ query: "select:mcp__outpost__render_mockup", max_results: 1 })
mcp__outpost__render_mockup({ jobId, stepId, screen: "S-library", state: "empty", width: "375", theme: "dark" })
```

— looking for clipped or overlapping text, a control off-screen, sideways scroll, content
touching an edge, anything from the banned defaults, a signature element missing, and any
`missingFonts` in the result. On the version without `stage`, fix those in a delta before the user
sees it. On a `stage: true` version, fix them in the next version, as below.

Then let the user look and click through. Submit a delta after every change they ask for, except
on a stage (below). It
resends every decision of the version it revises, accepted ones included, so a file change under
one of them reopens it: `changed[]` names those whose choice moved, `reworded[]` those only
reworded. It also repeats, verbatim, every op behind a `map:` ref it resends; a `map:` ref hashes this submit's ops on that id, and without them it hashes the map and
reopens the decision. Only the version without `stage` drops a decision you leave out; on a
`stage: true` delta one left out stays as it was, so resend an abandoned choice with its new choice
in `changed[]`, or ask the user. On a `stage: true` version, send a delta only in answer to a
Reject or Ask on it. The user can accept every decision while you are still rendering, and a delta
on a fully accepted version leaves it stuck. So a problem your own render finds after the submit,
or a change the user asks for in chat, goes in the next version's files, and is a decision there
only when it is itself a fork. A change under an earlier screen's accepted choice is always a new
decision in the next version, since it reverses what the user accepted. When a change the user asked for waits for the next
version, tell them it lands once they Accept the screen, or Reject the decision it touches. After a
retry, ask the user whether the newest screen was
accepted before sending the version without `stage`, which drops an open version's undecided
decisions. Never call `submit_step_output`; the last Accept (or the Approve) of the version
without `stage` ends the step once `warnings` is empty.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "design.mockups", jobId, stepId, outcome: "drawn" | "blocked", lesson: "<= 300 chars" })
```
