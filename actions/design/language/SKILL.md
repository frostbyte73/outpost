---
name: design.language
description: Legacy — kept only for jobs planned before project.plan/project.design; new planning uses project.design. Write a ui or game project's visual language for docs/projects/<slug>/ in the direction its explore spike chose — DESIGN.md of at most ~150 lines of checkable rules (a value, a ratio, a count or a ban) and banned defaults, tokens.json in W3C DTCG format (OKLCH colours with computed contrast, type and spacing scales, light and dark sets), the component kit (mockups/_kit.html, every L2 component in every state) and high-fidelity mockups of the 2-3 key screens, so the user approves the look on real screens. For a game, DESIGN.md is an art bible and the kit holds HUD parts, menus and sample sprites. Conversational; plan it after project.structure and before the first milestone with UI. Read-only.
outpost:
  kind: action
  category: design
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 2700
  retries: 0
  plannable: false
  conversational: true
  project_model:
    levels: [L2, L3]
    gate: none
  writes: ["{folder}/DESIGN.md", "{folder}/tokens.json", "{folder}/experience.md", "{folder}/mockups/*.html"]
---

# design.language

Turn the direction the user chose into rules a build can be checked against, and show it on the
project's own screens — not on a style tile. Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md ~/.outpost/actions/SHARED-ui.md ~/.outpost/actions/SHARED-banned-defaults.md ~/.outpost/actions/SHARED-screenshots.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__query_project_map,mcp__outpost__render_mockup,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 6 })
mcp__outpost__query_project_map({ jobId, stepId, query: "map" })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | Folder name under `docs/projects/`. |
| `context` | no | A brand colour, a reference look, the target platform. |

Read `brief.md`, `experience.md` (the experience goals, principles and banned defaults structure
set), `spikes/look.md` (the chosen direction — its verdict is your brief), `gameplay.md` for a
game, and the profile docs. The map's screens and components are what the kit and the key
screens cover, under their ids and names. The mode is `art-bible` when the profiles include
`game`, else `ui`. A revision starts from the newest `DESIGN.md`, `tokens.json` and kit.

## Step 2 — Ask first

Before writing tokens, send one message with 3-5 questions the chosen direction leaves open,
most consequential first, each with what you'd pick and why in a line (`SHARED-project-folder.md`,
*Conversational steps*). Choose them from:

1. **Brand colour** — one to match, or yours to choose. Recommend an accent from the direction.
2. **Type** — the families, by name. Recommend at most two that fit the direction.
3. **Density** — compact or roomy. Recommend one from the devices and the main activities.
4. **Tone of the surfaces** — flat or layered, sharp or soft corners. Recommend one.
5. For a game: **sprite and tile scale**, and pixel or vector. Recommend from `gameplay.md`.

Then end your turn and wait. Contrast, the spacing scale and every token name are yours.

## Step 3 — Write `tokens.json`

From the answers — a recommendation the user didn't contest is their answer.

W3C DTCG format. The shape, shortened. Every `<…>` is yours to fill from `spikes/look.md`'s verdict and the answers. There is deliberately no default to copy: a value you'd pick for any brief is a value from `SHARED-banned-defaults.md`.

```json
{
  "color": {
    "$type": "color",
    "light": {
      "bg":     { "$value": { "colorSpace": "oklch", "components": ["<L>", "<C>", "<H>"] } },
      "text":   { "$value": { "colorSpace": "oklch", "components": ["<L>", "<C>", "<H>"] } },
      "accent": { "$value": { "colorSpace": "oklch", "components": ["<L>", "<C>", "<the direction's hue>"] } }
    },
    "dark": { "bg": { "$value": { "colorSpace": "oklch", "components": ["<L>", "<C>", "<H>"] } } }
  },
  "font": {
    "family":     { "$type": "fontFamily", "display": { "$value": ["<face from the verdict>", "<generic>"] },
                                           "body":    { "$value": ["<face from the verdict>", "<generic>"] } },
    "weight":     { "$type": "fontWeight", "<step>": { "$value": "<weight>" } },
    "size":       { "$type": "dimension", "<step>": { "$value": { "value": "<n>", "unit": "px" } } },
    "lineHeight": { "$type": "number", "<step>": { "$value": "<ratio>" } }
  },
  "space":    { "$type": "dimension", "<step>": { "$value": { "value": "<n>", "unit": "px" } } },
  "radius":   { "$type": "dimension", "<step>": { "$value": { "value": "<n>", "unit": "px" } } },
  "duration": { "$type": "duration", "<step>": { "$value": { "value": "<n>", "unit": "ms" } } }
}
```

- Every colour is `{colorSpace: "oklch", components: [L 0-1, C ≥ 0, H 0-360]}`, `alpha`
  optional. No hex, no `rgb()`.
- Colours are semantic roles (`bg`, `surface`, `text`, `text-muted`, `border`, `accent`,
  `danger`, …), not hue names, under `color.light` and `color.dark` with **identical keys**.
- `$type` on each group. `dimension` and `duration` values are `{value, unit}` objects.
  Aliases are `"{space.2}"`.
- The type scale has at least 4 named steps; the spacing scale is a fixed list on a 4 px base;
  `radius` and `duration` are always present.
- Font families are named by family only: the daemon embeds any Google Fonts family into
  renders. `render_mockup` lists any it couldn't as `missingFonts`, and a face that's missing is
  replaced, never left to fall back.
- **Art-bible mode keeps this shape.** `color` is the game palette by role (`dark` is the
  HUD/menu dark theme or a night palette), `space` holds the tile grid and HUD margins, and
  `font` the HUD type.

## Step 4 — Write `DESIGN.md`

At most 150 lines: a one-line title, then each section's rules within 20 lines, at most 8
sections — count each section's lines as you write it. Each section is a list of rules, and
every rule names a value, a ratio, a count or a ban. "Clean", "modern", "consistent" on their
own are not rules — rewrite them as the number they stand for. Name every colour by its token.

**Contrast ratios come from this command, never from judgement.** Pass the two colours'
`components`:

```bash
jq -n --argjson a '[<L>,<C>,<H>]' --argjson b '[<L>,<C>,<H>]' 'def y: (.[2]*(3.141592653589793/180)) as $h | (.[1]*($h|cos)) as $A | (.[1]*($h|sin)) as $B | .[0] as $L | [($L+0.3963377774*$A+0.2158037573*$B),($L-0.1055613458*$A-0.0638541728*$B),($L-0.0894841775*$A-1.291485548*$B)] | map(.*.*.) as [$l,$m,$s] | [4.0767416621*$l-3.3077115913*$m+0.2309699292*$s, -1.2684380046*$l+2.6097574011*$m-0.3413193965*$s, -0.0041960863*$l-0.7034186147*$m+1.707614701*$s] | if any(.[]; . < -0.0001 or . > 1.0001) then error("out of sRGB gamut") else map(if . < 0 then 0 elif . > 1 then 1 else . end) end | 0.2126*.[0]+0.7152*.[1]+0.0722*.[2]; [($a|y),($b|y)] | (max+0.05)/(min+0.05)*100 | floor/100'
```

It prints the WCAG ratio. Run it for every pair you state, in each set, and
write the printed number. A pair under its floor gets a new token value, not a softer rule.

An `out of sRGB gamut` error means one of the two colours can't be displayed as written: lower
its C (chroma) until the command stops erroring, and put that value in `tokens.json`.

**ui mode:**

- **Direction** — the anchor adjective and the direction's name from `spikes/look.md`; each
  signature element as a rule ("status is shown only by the hazard-orange `accent`, on a 4 px
  left bar"); the 3-5 principles from `experience.md`, each naming what yields. Every family and
  every hue in `tokens.json` has one line here saying what it does for the direction.
- **Colour** — role → token. Contrast floors from WCAG 2.2 AA: body text ≥ 4.5:1, large text
  and UI boundaries ≥ 3:1, in both sets; state each text/background pair's ratio from the
  command above. One accent.
- **Type** — at most 2 families by name (a third only with a named role, such as data or
  display), each with its reason; scale step → token; the minimum body size;
  line-height per step; where mono is allowed.
- **Spacing and layout** — only `space.*` values; breakpoints; content max-width; what 375 px
  and 1440 px each do.
- **Shape and elevation** — the radius scale and where each step applies; the allowed shadows,
  by name, or none.
- **Motion** — durations from `duration.*`, the easing, and what `prefers-reduced-motion`
  turns off.
- **Components** — the states every interactive component has (default, hover, focus-visible,
  disabled, plus empty/loading/error where it shows data) and the focus-ring spec, each
  component named by its map id and name (`K-book-row`, Book row).
- **Banned defaults** — below.

**art-bible mode:**

- **Palette** — role → token (player, enemy, hazard, pickup, terrain, background, HUD); a
  maximum colour count; a lightness gap floor between the player or hazards and the background
  (an OKLCH L difference, e.g. ≥ 0.25).
- **Shape language** — which shapes mean what (e.g. round = friendly, angular = hostile);
  silhouettes readable as a solid fill at 1×; the outline rule (px, or none).
- **Sprite and tile scale** — tile size in px; sprite sizes in tiles; integer-only scaling;
  pixel grid or vector; camera zoom.
- **Animation** — fps; frame counts per action (idle, move, hit, death); anticipation and hold
  frames; the longest a hit-flash lasts.
- **HUD** — placement per corner; the safe-area margin from `space.*`; minimum HUD text size;
  HUD text contrast against the busiest playfield colour, from the command above; the most HUD
  elements on screen at once. Menus follow these and the Palette rules.
- **Banned defaults** — below.

**Banned defaults.** Seed it from `SHARED-banned-defaults.md`, restated against this project's
tokens: each entry the direction could drift toward, plus literal colours instead of tokens and
off-scale spacing or radius. Add the project's own bans: the must-nots in `experience.md`, and
when the build uses a component library, each of its visible defaults (colour, radius, shadow,
font, focus ring) marked overridden or deliberately kept. In
art-bible mode add the game tells: mixed pixel densities, non-integer scaling, a glow-gradient
UI, silhouettes that don't read, placeholder art labels, HUD text under the minimum.

## Step 5 — Build the kit and the key screens

**`mockups/_kit.html`** — one page, every component in the map in every state it has (default,
hover, focus-visible, disabled, and empty/loading/error where it shows data), each wrapped in an
element with `data-component="<K-id>"` and labelled with its name. In art-bible mode it also
holds 4-6 sample sprites at their stated scale on the tile grid, the HUD parts and the menus.

**The key screens** — the 2-3 screens the main activities centre on, as
`mockups/<S-id>.html`, each a `<section data-state="populated">` (and `empty` where the first
run lands there), with real copy and realistic data. A game's play screen shows the HUD over a
representative still of play.

Both follow the mockup format in `design.mockups`: `<link rel="stylesheet" href="_tokens.css">`
(the daemon generates it from `tokens.json` — never write it), colours and type only through
`var(--color-<role>)`, `var(--font-…)`, images as inline SVG or `data:` URIs, no network. Look at
your own work before asking:

```
mcp__outpost__render_mockup({ jobId, stepId, screen: "_kit", width: "1440", theme: "dark" })
mcp__outpost__render_mockup({ jobId, stepId, screen: "S-library", state: "populated", width: "375", theme: "light" })
```

Read the PNG each returns and fix clipped text, overlap, sideways scroll, banned defaults, a
signature element that didn't make it, and any `missingFonts`. Then put the chosen direction's
explore render beside your key screen at the same width: if a stranger couldn't tell they're the
same direction, the direction was lost on the way — find where and fix it.

## Step 6 — Check, submit, then revise

- Every section of `DESIGN.md` is within its 20 lines, so the file is within 150.
- No rule is only an adjective; every colour it mentions is a `tokens.json` token.
- `color.light` and `color.dark` have the same keys.
- Every ratio `DESIGN.md` states is one the Step 4 command printed for the current values, in
  both sets, and meets its floor.
- Every component in the map is in the kit; no kit or screen sets a literal colour or font.
- Every signature element is a `DESIGN.md` rule, has the tokens that carry it, and shows in the
  kit and on each key screen. Every family and hue has its reason line.
- No render reported `missingFonts`.

```
mcp__outpost__submit_step_draft({ jobId, stepId,
  files: [ DESIGN.md, tokens.json, mockups/_kit.html, mockups/<S-id>.html … ],
  ops: [ { op: "concern", id: "tokens", state: "decided", ref: "tokens.json" } ],
  summary: "…" })
```

Then let the user look. After every change they ask for, revise, re-check and submit a delta;
ask more only when a change opens a question, still with a recommendation. Never call `submit_step_output`; the user's Approve ends
the step.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "design.language", jobId, stepId, outcome: "designed" | "blocked", lesson: "<= 300 chars" })
```
