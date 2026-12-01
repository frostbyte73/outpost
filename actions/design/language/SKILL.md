---
name: design.language
description: Write a project's visual language for docs/projects/<slug>/ — a DESIGN.md of at most ~150 lines of checkable rules (a value, a ratio, a count or a ban, never "be clean") and banned defaults, plus tokens.json in W3C DTCG format (OKLCH colours, type and spacing scales, light and dark sets) — and render one style tile in light and dark. In art-bible mode, for a game, DESIGN.md is an art bible (palette, shape language, sprite/tile scale, animation and HUD rules) and the tile shows sample sprites and a HUD. Conversational — the user talks to it in the step, sees the tile beside the draft and approves it, so it asks what only the user can settle in the conversation. Read-only — the files come back in the output for a later code.orchestrate-pr step to commit.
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

# design.language

Write the language every later screen or sprite of the project is checked against, and show it
as a rendered tile. Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
cat ~/.outpost/actions/SHARED-banned-defaults.md
cat ~/.outpost/actions/SHARED-screenshots.md
```

Load the submit tools now — the failure paths in Steps 1 and 5 need `submit_step_failed`:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 4 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | Folder name under `docs/projects/`. |
| `mode` | no | `ui` or `art-bible`. Inferred in Step 2 when absent. |
| `context` | no | A brand colour, a reference look, the target platform — anything the planner knows. |

Then read, newest copy first per the shared doc:

- `brief.md`. Without one in `previousSteps` or the checkout, call `submit_step_failed`
  naming `docs/projects/<slug>/brief.md`.
- `features.json`, when there is one: what the product does, so the rules cover what it needs.
- `ux-flows.md`, when there is one: its Screens and Component states decide which components
  the rules and the tile cover, under the names it gives them.
- `gameplay.md`, when there is one: its mechanics decide which sprites the tile shows, and its
  distances, stated in tiles, are what the sprite and tile scale has to fit.
- An earlier `design.language` output in `previousSteps`, or your own
  `previousAttempts[].lastDraft`. Either makes this run a **revision**: start from the newest
  `DESIGN.md` and `tokens.json`, keep what they settled (*Conversational authoring* in the
  shared doc).

In an existing repo with a UI, skim its styles so the language doesn't contradict them.

## Step 2 — Pick the mode

`inputs.mode` when given. Otherwise `art-bible` when the brief describes a game (play, levels,
a player character, sprites), else `ui`. Say in `summary` which applied and why.

## Step 3 — Write `tokens.json`

W3C DTCG format. The shape, shortened — real values come from the brief:

```json
{
  "color": {
    "$type": "color",
    "light": {
      "bg":     { "$value": { "colorSpace": "oklch", "components": [0.985, 0.005, 250] } },
      "text":   { "$value": { "colorSpace": "oklch", "components": [0.22, 0.02, 250] } },
      "accent": { "$value": { "colorSpace": "oklch", "components": [0.55, 0.17, 265] } }
    },
    "dark": { "bg": { "$value": { "colorSpace": "oklch", "components": [0.18, 0.01, 250] } } }
  },
  "font": {
    "family":     { "$type": "fontFamily", "body": { "$value": ["Inter", "system-ui", "sans-serif"] } },
    "weight":     { "$type": "fontWeight", "regular": { "$value": 400 } },
    "size":       { "$type": "dimension", "body": { "$value": { "value": 16, "unit": "px" } } },
    "lineHeight": { "$type": "number", "body": { "$value": 1.5 } }
  },
  "space":    { "$type": "dimension", "1": { "$value": { "value": 4, "unit": "px" } } },
  "radius":   { "$type": "dimension", "sm": { "$value": { "value": 4, "unit": "px" } } },
  "duration": { "$type": "duration", "fast": { "$value": { "value": 120, "unit": "ms" } } }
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
- **Art-bible mode keeps this shape.** `color` is the game palette by role (`dark` is the
  HUD/menu dark theme or a night palette), `space` holds the tile grid and HUD margins, and
  `font` the HUD type.

## Step 4 — Write `DESIGN.md`

At most 150 lines: a one-line title, then each section's rules within 20 lines, at most 7
sections — count each section's lines as you write it. Each section is a list of rules, and
every rule names a value, a ratio, a count or a ban. "Clean", "modern", "consistent" on their
own are not rules — rewrite them as the number they stand for. Name every colour by its token.

**Contrast ratios come from this command, never from judgement.** Pass the two colours'
`components`:

```bash
jq -n --argjson a '[0.22,0.02,250]' --argjson b '[0.985,0.005,250]' 'def y: (.[2]*(3.141592653589793/180)) as $h | (.[1]*($h|cos)) as $A | (.[1]*($h|sin)) as $B | .[0] as $L | [($L+0.3963377774*$A+0.2158037573*$B),($L-0.1055613458*$A-0.0638541728*$B),($L-0.0894841775*$A-1.291485548*$B)] | map(.*.*.) as [$l,$m,$s] | [4.0767416621*$l-3.3077115913*$m+0.2309699292*$s, -1.2684380046*$l+2.6097574011*$m-0.3413193965*$s, -0.0041960863*$l-0.7034186147*$m+1.707614701*$s] | if any(.[]; . < -0.0001 or . > 1.0001) then error("out of sRGB gamut") else map(if . < 0 then 0 elif . > 1 then 1 else . end) end | 0.2126*.[0]+0.7152*.[1]+0.0722*.[2]; [($a|y),($b|y)] | (max+0.05)/(min+0.05)*100 | floor/100'
```

It prints the WCAG ratio (that pair: `16.57`). Run it for every pair you state, in each set, and
write the printed number. A pair under its floor gets a new token value, not a softer rule.

An `out of sRGB gamut` error means one of the two colours can't be displayed as written: lower
its C (chroma) until the command stops erroring, and put that value in `tokens.json`.

**ui mode:**

- **Colour** — role → token. Contrast floors from WCAG 2.2 AA: body text ≥ 4.5:1, large text
  and UI boundaries ≥ 3:1, in both sets; state each text/background pair's ratio from the
  command above. One accent.
- **Type** — at most 2 families, by name; scale step → token; the minimum body size;
  line-height per step; where mono is allowed.
- **Spacing and layout** — only `space.*` values; breakpoints; content max-width; what 375 px
  and 1440 px each do.
- **Shape and elevation** — the radius scale and where each step applies; the allowed shadows,
  by name, or none.
- **Motion** — durations from `duration.*`, the easing, and what `prefers-reduced-motion`
  turns off.
- **Components** — the states every interactive component has (default, hover, focus-visible,
  disabled, plus empty/loading/error where it shows data) and the focus-ring spec. With a
  `ux-flows.md`, name its components as it does.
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

**Banned defaults.** Seed it from the generic entries of `SHARED-banned-defaults.md`, restated
against this project's tokens: multi-hue gradients, soft drop shadows, backdrop blur, emoji as
icons, literal colours instead of tokens, off-scale spacing or radius, a centred marketing hero
on a working surface, a three-up card grid with nothing to act on, decorative icons that carry
no state, a second accent, placeholder copy, a layout that works at one width. That file is
written for Outpost's own PWA: translate its Outpost-only entries (`ui:check`, `.o-*`,
`--font-*`) to this project's equivalents or drop them. Add the project's own bans. In
art-bible mode add the game tells: mixed pixel densities, non-integer scaling, a glow-gradient
UI, silhouettes that don't read, placeholder art labels, HUD text under the minimum.

## Step 5 — Render the tile

Build one self-contained HTML document from the tokens: CSS custom properties, the light set
by default and the dark set under `@media (prefers-color-scheme: dark)`. No JavaScript, no
external requests, system font stacks only — a web font named in the tokens falls back, and
`summary` says so.

- **ui** — palette swatches labelled with token name and OKLCH value; a type specimen per
  scale step; a bar per `space.*` step; a radius sample; and a small component set built from
  the tokens: primary and secondary buttons in default, hover-styled and focus states, a text
  input with an error state, a list row or card, an empty state.
- **art-bible** — palette swatches by role; 4-6 sample sprites in inline SVG at the stated
  scale on a tile-grid background (the player, an enemy, a terrain tile, a pickup, a hazard);
  a HUD mock over a strip of sample playfield; a frame strip for one animation.

With a `ux-flows.md`, the ui component set is its components, most-used first, under its
names, and the HUD mock is its play screen's HUD. With a `gameplay.md`, the sample sprites are
the ones its Mechanics and Vertical slice name.

```
ToolSearch({ query: "select:mcp__outpost__render_tile", max_results: 1 })
mcp__outpost__render_tile({ html: "<!doctype html>…", width: 1200, height: 900 })
```

Raise `height` (up to 2400) if the content doesn't fit — the capture is exactly the viewport.
An error naming a request or the 256 KiB cap: inline or trim the HTML and call again. Any other
error (Chromium or Playwright missing): call `submit_step_failed` with its message — the
user approves the language by looking at the tile, so there is nothing to approve without one.

Re-render the tile whenever a revision changes a token, so the draft never shows a stale one.

## Step 6 — Check, submit a draft, then wait

Before submitting, check each of these and fix what fails:

- Every section of `DESIGN.md` is within its 20 lines, so the file is within 150.
- No rule is only an adjective; every colour it mentions is a `tokens.json` token.
- `color.light` and `color.dark` have the same keys.
- Every ratio `DESIGN.md` states is one the Step 4 command printed for the current token
  values, in both sets, and meets its floor. Re-run it for any token you changed since.
- With a `ux-flows.md`, every component name `DESIGN.md` or the tile uses is one it uses.
- With a `gameplay.md`, the sprite sizes fit its distances (a 3-tile dash is visibly 3 tiles).
- `files` has exactly two entries, `DESIGN.md` and `tokens.json`.

`output` is a JSON string per `output.schema.json`:

```json
{
  "slug": "space-game",
  "mode": "art-bible",
  "files": [
    { "path": "docs/projects/space-game/DESIGN.md", "content": "# Space game — art bible\n\n## Palette\n…" },
    { "path": "docs/projects/space-game/tokens.json", "content": "{\n  \"color\": {…}\n}\n" }
  ],
  "summary": "Art bible (the brief is a browser shooter); 16 px tiles, 6-colour palette. Tile:\n\n![Style tile — light](/api/screenshots/1795812345678-3fa9c01b.png)\n![Style tile — dark](/api/screenshots/1795812345679-9b0e44d1.png)",
  "tile": { "light": "/api/screenshots/1795812345678-3fa9c01b.png", "dark": "/api/screenshots/1795812345679-9b0e44d1.png" }
}
```

```
mcp__outpost__submit_step_draft({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

Then ask, in the conversation, only what the user alone can settle: a brand colour or
reference look to match, a platform or input constraint that changes the layout or HUD, or a
choice between two tones the brief supports equally. Decide everything else as a rule.

After every answer or change the user asks for, revise, re-run the checks above (and the tile
when a token changed) and submit a new draft. When the problem is in `brief.md`, call
`submit_replan_request` naming the file, what is wrong and the change you suggest, per the
shared doc. Never call `submit_step_output` and never say the language is finished: the
user's Approve ends the step.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "design.language", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "designed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a render error, a missing or ambiguous
envelope field, anything you had to work around. Name the exact command or field. Skip it when
the run was unremarkable.
