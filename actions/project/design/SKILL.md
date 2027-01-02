---
name: project.design
description: Design the look of a ui or game project (docs/projects/<slug>/, plan approved at L2) once, in one conversation, in stages the user decides fork by fork — first a direction (2-3 rendered on the real screens only when the user hasn't given one), tokens.json in W3C DTCG format with computed contrast, a DESIGN.md of checkable rules and banned defaults (an art bible for a game), the component kit and the entry screen drawn as a high-fidelity mockup; then each important screen (one serving a core activity's main flow) drawn and decided as its own stage, with screens/<S-id>.md describing each. Secondary screens and edge states are drawn by project.elaborate for the milestone that builds them. Settles look-direction, design-principles and tokens. Plan it once, after project.plan (and a game's feel explore). Conversational; its files land through a later code.orchestrate-pr step.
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
    levels: [L2, L3]
    gate: design
    owns: design
  writes: ["{folder}/DESIGN.md", "{folder}/tokens.json", "{folder}/experience.md", "{folder}/mockups/*.html", "{folder}/screens/*.md", "{folder}/spikes/*.md", "{folder}/spikes/*.html"]
---

# project.design

Settle the product's look once, and show it one screen at a time, so the user decides each screen on
its own instead of approving dozens at once. A screen is a property of the product, not of a
milestone: whatever you draw, draw at full scope, so every milestone builds part of an approved screen
and is checked against it. Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md ~/.outpost/actions/SHARED-ui.md ~/.outpost/actions/SHARED-ux.md ~/.outpost/actions/SHARED-banned-defaults.md ~/.outpost/actions/SHARED-screenshots.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__query_project_map,mcp__outpost__render_mockup,mcp__outpost__render_tile,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 7 })
mcp__outpost__query_project_map({ jobId, stepId, query: "map" })
```

Inputs: `slug` (required), `context` (optional: a brand colour, a reference look, mockups to merge
or retire — do what it says, `removeFiles` for a mockup it retires). A map below `approvedLevel: L2`:
fail with `submit_step_failed`. Read the job text (`job.description`) and every reference it names,
then `brief.md`, `experience.md`, `gameplay.md` for a game, `spikes/*.md`, any `DESIGN.md`,
`tokens.json` and `mockups/`, and `SHARED-profile-<profile>.md`. The mode is `art-bible` when the
profiles include `game`, else `ui`. A game whose `feel-target` is still open hasn't had its feel
explore: `submit_replan_request` for `project.explore {mode: "feel"}` before this step.

## Step 2 — The direction

**Only when the user hasn't given one** — no reference look in the job or `context`, no
`DESIGN.md`, no mockups, no `spikes/look.md` verdict — get to one as *Getting to a direction* in
`SHARED-ui.md` says: name the default you'd produce for any brief like this (none of the
directions may be it, or a banned default); draw 2-3 directions, each from a different mood word in
`experience.md`, each pair differing on at least three of type class, hue family, contrast,
density, radius, motion and voice (one by a whole category); render each as one self-contained
HTML page of the 2-3 key screens with real copy, via `render_tile` at 1200 and 375 wide, light and
dark; score each 1-5 against each mood word and must-not; recommend one. Write it all to
`spikes/look.md` (renders side by side) and submit it, then end your turn for the user to pick,
mix (at most two imported elements, each credited) or reject. Record the `## Verdict`.

**Otherwise** start from what exists, say so in a line, and draft stage 1 (Step 5) before asking
anything. After a retry, ask first which stage was accepted last (Step 5.3) and continue from the
next one. Either way `look-direction` is `decided`, ref `spikes/look.md` or `DESIGN.md`.

## Step 3 — Tokens, DESIGN.md and the kit

**`tokens.json`**, W3C DTCG: groups `color` (semantic roles — `bg`, `surface`, `text`,
`text-muted`, `border`, `accent`, `danger`, … — under `color.light` and `color.dark` with
**identical keys**), `font.family` (`display`, `body`; named by family only — any Google Fonts
family renders), `font.weight`, `font.size` (≥ 4 steps), `font.lineHeight`, `space` (a fixed list
on a 4 px base), `radius`, `duration`. `$type` on each group. Every colour is
`{colorSpace: "oklch", components: [L 0-1, C ≥ 0, H 0-360]}`, never hex or `rgb()`; `dimension` and
`duration` values are `{value, unit}`; aliases are `"{space.2}"`. Fill each from the direction, not
from habit: a value you'd pick for any brief is in `SHARED-banned-defaults.md`. Art-bible mode keeps
the shape: `color` is the game palette by role, `space` the tile grid and HUD margins.

**Contrast ratios come from this command, never from judgement.** Pass two colours' `components`:

```bash
jq -n --argjson a '[<L>,<C>,<H>]' --argjson b '[<L>,<C>,<H>]' 'def y: (.[2]*(3.141592653589793/180)) as $h | (.[1]*($h|cos)) as $A | (.[1]*($h|sin)) as $B | .[0] as $L | [($L+0.3963377774*$A+0.2158037573*$B),($L-0.1055613458*$A-0.0638541728*$B),($L-0.0894841775*$A-1.291485548*$B)] | map(.*.*.) as [$l,$m,$s] | [4.0767416621*$l-3.3077115913*$m+0.2309699292*$s, -1.2684380046*$l+2.6097574011*$m-0.3413193965*$s, -0.0041960863*$l-0.7034186147*$m+1.707614701*$s] | if any(.[]; . < -0.0001 or . > 1.0001) then error("out of sRGB gamut") else map(if . < 0 then 0 elif . > 1 then 1 else . end) end | 0.2126*.[0]+0.7152*.[1]+0.0722*.[2]; [($a|y),($b|y)] | (max+0.05)/(min+0.05)*100 | floor/100'
```

Run it for every pair you state, in both sets; write the printed number. Under its floor → a new
token value, not a softer rule. `out of sRGB gamut` → lower that colour's C until it passes.

**`DESIGN.md`**, at most 150 lines, at most 8 sections of at most 20 lines, every rule naming a
value, a ratio, a count or a ban ("clean" alone is not a rule), every colour by its token.
`ui` mode: **Direction** (anchor adjective; each signature element as a rule; 3-5 principles, each
naming what yields; a reason line for every family and hue), **Colour** (role → token; body text ≥
4.5:1, large text and UI boundaries ≥ 3:1, each pair's printed ratio; one accent), **Type** (≤ 2
families with reasons; scale; minimum body size; where mono is allowed), **Spacing and layout**
(`space.*` only; breakpoints; max width; what 375 and 1440 px each do), **Shape and elevation**,
**Motion** (durations, easing, what `prefers-reduced-motion` turns off), **Components** (the states
every interactive one has, the focus ring), **Banned defaults**. Art-bible mode: **Palette** (with a
lightness gap floor between player/hazards and background), **Shape language**, **Sprite and tile
scale**, **Animation**, **HUD** (placement, safe area, minimum text size, contrast against the
busiest playfield colour), **Banned defaults** (plus mixed pixel densities, non-integer scaling,
unreadable silhouettes). Seed the bans from `SHARED-banned-defaults.md`, restated against these
tokens, plus `experience.md`'s must-nots and any component library's visible defaults.
`design-principles` is `decided`, ref `DESIGN.md#direction`.

**`mockups/_kit.html`**: every component in the map, in every state it has (default, hover,
focus-visible, disabled, and empty/loading/error where it shows data), each in an element with
`data-component="<K-id>"`, labelled with its name. Art-bible mode adds 4-6 sample sprites at scale,
the HUD parts and the menus. `tokens` is `decided`, ref `tokens.json`.

## Step 4 — Drawing a screen

For every live screen in the map, set its `states`: every state a person can reach anywhere in the
product (`SHARED-profile-ui.md`, *Screen states*), the **defining state** first — the one the
screen exists to show. Later stages and each milestone's elaborate draw from these, so list them all
now, in words; you draw only some (Step 5). Each screen you draw:

- `screens/<S-id>.md`: purpose, the content and data it shows (real examples, the long and the
  empty), each state in words, behaviour. Each state meets `SHARED-ux.md`'s *Screen states*. Never
  scoped to a milestone: no "(M2)" in its title.
- `mockups/<S-id>.html`: `<link rel="stylesheet" href="_tokens.css">` (generated from
  `tokens.json`; never write it), then one `<section data-state="<state>">` per state drawn, each
  the whole screen in that state. Renders run with JavaScript off, so an open menu or a toast is its own
  state. Colour, font family and size only through `var(--color-…)`, `var(--font-…)`,
  `var(--space-…)` — a literal, or a `var()` fallback, blocks Approve. Components copied from the
  kit; one the kit lacks goes into the kit and the map first. Real copy in the brief's tone and
  realistic data — no `lorem`, `TODO`, `TBD` or `placeholder`. One file for every width, media
  queries at the profile's breakpoints. Links to other screens as `href="<S-id>.html#<state>"`.
  Images as inline SVG or `data:` URIs; nothing from the network. Every signature element shows
  where it applies; the accent only where `DESIGN.md` spends it. A game's play screen shows the HUD
  over a representative still of play.

## Step 5 — Stages, each decided fork by fork

Every `stage: true` version, a self-fix delta included, carries `decisions[]`, because a stage is
accepted decision by decision; one without it is refused. The version without `stage` may send
none, and then it gets an ordinary Approve. A decision is a look-and-feel fork the user could
reasonably choose differently, because it turns on their taste, and that later screens build on,
so reversing it means redrawing them: the layout model, the accent's role, density. Usually a few,
riskiest first, each with a `background` and 1-4 alternatives (`{option, whyNot}`) or `noAlternative`. `title` is the question being decided, not the answer; `background` (at most 600 characters) tells someone who has not seen the job what part of the system this is and what is at stake. No field may point at steps, rules, phases or your inputs ("the approach", "the inputs"): the card doesn't show them, and the daemon refuses the submit, naming the phrase. Never invent
one to fill a version. A screen with no fork of its own isn't staged alone: draw it with the next
screen that has one, or in the version without `stage`. The draft is shown beside them, so none restates or approves the
draft as a whole. Not decisions: each token, each component state, wording, ids, markup, or what
follows from an accepted decision or from `DESIGN.md`. Refs are repo-relative: a layout choice refs
the region it governs, `mockup:docs/projects/<slug>/mockups/<S-id>.html#<selector>`, so the user
sees it cropped; a token or rule refs `file:docs/projects/<slug>/tokens.json` or a `DESIGN.md`
section by its heading's slug, `file:docs/projects/<slug>/DESIGN.md#banned-defaults`; a map choice
refs `map:<id>`.

1. **Stage 1 — the look and the entry screen** (`stage: true`). `tokens.json`, `DESIGN.md`, the
   kit, and the `entry: true` screen drawn in its defining state, with its `screens/<S-id>.md`.
2. **Stage 2 — the important screens, one at a time.** Once "Stage accepted. Carry on with the next
   stage." arrives, submit one `stage: true` version whose decision is which screens are
   important: each serves a core activity's main flow, at most 8 of them. Its ops set
   `important: true` on them, its refs are `map:<S-id>`, and the screens you left out are its
   alternatives, grouped into at most 4. When a Reject changes the set, the delta also sets
   `important: false` on each screen dropped from it, because each draft builds on the last one's
   map. Then draw one important screen per version, in the order the main flow reaches
   them, each in its defining state with the forks it adds, and wait for each to be
   accepted before drawing the next.
3. **The last screen ends it.** Submit the last important screen's version without `stage` (with
   no important screens, the important-screens version itself); its last Accept approves the
   step, or its Approve when it sends no decisions.
   Every earlier version carries `stage: true`. After a retry, first ask the user whether the
   newest stage was accepted: a version without `stage` drops an open stage's undecided decisions.

Secondary screens (settings, dialogs, sheets) and the other states are not drawn here:
`project.elaborate` draws them in the draft for the milestone whose features build them.

## Step 6 — Submit, look at your own work, then show it

```
mcp__outpost__submit_step_draft({ jobId, stepId, files: [ … ], ops: [ … ], summary: "…", decisions: [ … ], stage: true })
```

Once a draft lands, render the kit and every state this stage drew at 375 and 1440, both themes,
and Read each PNG (`render_mockup({ jobId, stepId, screen: "S-library", state: "empty", width:
"375", theme: "dark" })`). Look for clipped or overlapping text, a control off-screen, sideways
scroll, content touching an edge, banned defaults, a missing signature element, any `missingFonts`
(pick another face). Beside the direction's own render at the same width, a stranger must see the
same direction. Then check:
`DESIGN.md` within budget; every stated ratio printed for the current values; `color.light` and
`color.dark` share keys; every component in the kit; `warnings` empty, except that on a stage it
may also name important screens not drawn yet. Fix what these checks and the renders find, every
other warning included. On the version without `stage`, fix it in a delta before the user looks.
On a `stage: true` version, fix it in the next version, as below.

Your message shows the screens (the pane renders each state at 375/768/1440, light and dark), names
what you decided that the inputs didn't settle, and asks only what they leave open and would change
the look, each with your recommendation — often nothing. The user iterates as long as they like:
revise, re-render and submit a delta after every change, except on a stage (below). A delta resends every decision of the
version it revises, accepted ones included, so a file change under one of them reopens it:
`changed[]` names those whose choice moved, `reworded[]` those only reworded. It also repeats,
verbatim, every op behind a `map:` ref it resends; a `map:` ref hashes this submit's ops on that
id, and without them it hashes the map and reopens the decision. Only the version without `stage`
drops a decision you leave out; on a `stage: true` delta one left out stays as it was, so resend an
abandoned choice with its new choice in `changed[]`, or ask the user. On a `stage: true` version,
send a delta only in answer to a Reject or Ask on it. The user can accept every decision while you
are still rendering, and a delta on a fully accepted stage leaves it stuck. So a problem your own
render finds after the submit, or a change the user asks for in chat, goes in the next version's
files, and is a decision there only when it is itself a fork. A change under an earlier stage's
accepted choice (`tokens.json` after stage 1) is always a new decision in the next version, since it
reverses what the user accepted. When a change the user asked for waits for the next version, tell them it lands once they Accept
the stage, or Reject the decision it touches. Never call `submit_step_output`; the last Accept (or the Approve) of the version without `stage`
ends the step once `warnings` is empty.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.design", jobId, stepId, outcome: "designed" | "blocked", lesson: "<= 300 chars" })
```
