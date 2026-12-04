---
name: project.design
description: Design the whole look of a ui or game project (docs/projects/<slug>/, plan approved at L2) once, in one conversation — a direction (2-3 rendered on the real screens only when the user hasn't given one), tokens.json in W3C DTCG format with computed contrast, a DESIGN.md of checkable rules and banned defaults (an art bible for a game), the component kit, and every live screen in the map drawn as a high-fidelity mockup at full product scope in every state, with screens/<S-id>.md describing each. Milestones later build subsets of these screens and are checked against them; nothing redraws them per milestone. Settles look-direction, design-principles and tokens. Plan it once, after project.plan (and a game's feel explore). Conversational; its files land through a later code.orchestrate-pr step.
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

Design the product's look once, whole. A screen is a property of the product, not of a milestone:
draw each at full scope in every state, so every milestone builds part of an approved screen and is
checked against it. Read-only: never edit, never post.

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

**Otherwise** start from what exists, say so in a line, and draft everything below before asking
anything. Either way `look-direction` is `decided`, ref `spikes/look.md` or `DESIGN.md`.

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

## Step 4 — Every screen, every state, full scope

For **every live screen in the map** — not the key ones, not one milestone's — set its `states` in
the map: every state a person can reach anywhere in the product (`SHARED-profile-ui.md`, *Screen
states*). Then:

- `screens/<S-id>.md`: purpose, the content and data it shows (real examples, the long and the
  empty), each state in words, behaviour. Each state meets `SHARED-ux.md`'s *Screen states*. Never
  scoped to a milestone: no "(M2)" in its title.
- `mockups/<S-id>.html`: `<link rel="stylesheet" href="_tokens.css">` (generated from
  `tokens.json`; never write it), then one `<section data-state="<state>">` per state, each the
  whole screen in that state. Renders run with JavaScript off, so an open menu or a toast is its own
  state. Colour, font family and size only through `var(--color-…)`, `var(--font-…)`,
  `var(--space-…)` — a literal, or a `var()` fallback, blocks Approve. Components copied from the
  kit; one the kit lacks goes into the kit and the map first. Real copy in the brief's tone and
  realistic data — no `lorem`, `TODO`, `TBD` or `placeholder`. One file for every width, media
  queries at the profile's breakpoints. Links to other screens as `href="<S-id>.html#<state>"`.
  Images as inline SVG or `data:` URIs; nothing from the network. Every signature element shows
  where it applies; the accent only where `DESIGN.md` spends it. A game's play screen shows the HUD
  over a representative still of play.

## Step 5 — Submit, look at your own work, then show it

```
mcp__outpost__submit_step_draft({ jobId, stepId, files: [ … ], ops: [ … ], summary: "…" })
```

Once a draft lands, render the kit and every state of every screen at 375 and 1440, both themes,
and Read each PNG (`render_mockup({ jobId, stepId, screen: "S-library", state: "empty", width:
"375", theme: "dark" })`). Fix in a delta, before the user looks: clipped or overlapping text, a
control off-screen, sideways scroll, content touching an edge, banned defaults, a missing signature
element, any `missingFonts` (pick another face). Beside the direction's own render at the same
width, a stranger must see the same direction. Then check:
`DESIGN.md` within budget; every stated ratio printed for the current values; `color.light` and
`color.dark` share keys; every component in the kit; `warnings` empty.

Your message shows the screens (the pane renders each state at 375/768/1440, light and dark), names
what you decided that the inputs didn't settle, and asks only what they leave open and would change
the look, each with your recommendation — often nothing. The user iterates as long as they like:
revise, re-render and submit a delta after every change. Never call `submit_step_output`; the
user's Approve ends the step once `warnings` is empty.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.design", jobId, stepId, outcome: "designed" | "blocked", lesson: "<= 300 chars" })
```
