# Banned defaults

The defaults that make a screen read as generic or off-system. `code.implement-ui` walks this list against its layout plan before it builds, one entry at a time, and records `pass` or `violation → change` for each. `code.review-visual` scores `notGeneric` against it.

Every value comes from `src/pwa/DESIGN.md` and the tokens in `src/pwa/css/base.css`. If what you want isn't there, the plan says so and uses the nearest token. It doesn't invent a value.

## Enforced by ui:check

`npm run ui:check` fails on these, with the file and selector.

- `ui:check gradient` — a gradient over two or more non-neutral colours is decoration, not information.
- `ui:check shadow` — the only shadows are `var(--shadow-pop)` and the inset or ring hairlines DESIGN.md names; a soft drop shadow is a stock-template tell.
- `ui:check backdrop-filter` — frosted glass blurs what's behind it instead of separating it with a surface token.
- `ui:check emoji-icon` — colour emoji as icons or bullets; Outpost uses typographic glyphs.
- `ui:check hex-color` — a literal hex colour instead of a palette token.
- `ui:check rgb-color` — a literal `rgb()`/`rgba()` colour instead of a palette token.
- `ui:check hsl-color` — a literal `hsl()`/`hsla()` colour instead of a palette token.
- `ui:check named-color` — a CSS colour keyword (`white`, `gray`, …) instead of a palette token.
- `ui:check raw-spacing-px` — a px value that a spacing token already names; use the token.
- `ui:check off-grid-px` — a spacing value off the 4/8/12/16/24/32/48 scale.
- `ui:check raw-radius-px` — a px radius that a radius token already names; use the token.
- `ui:check off-scale-radius` — a radius off the 4/8/999 scale.

## Plan-only

The lint can't see these. Check them in the plan, and look for them in the screenshots.

- A font family or weight outside DESIGN.md's `--font-body`, `--font-mono` and `--font-display`. Mixing families on one screen is a hard don't-ship in `code.review-visual`.
- Mono type for anything that isn't machine truth (ids, paths, commands, code).
- A centred hero or marketing-style header on a working surface. Outpost surfaces open on the content.
- A three-up grid of feature tiles or stat cards with nothing to act on.
- Decorative icons, illustrations or badges that carry no state.
- A pill shape outside the uses DESIGN.md gives the `999` radius.
- A new colour, tint or accent that isn't in the palette, including a second accent "for variety".
- A modal for something DESIGN.md puts on a pushed screen or in the detail pane.
- Placeholder copy: lorem ipsum, "Welcome back!", exclamation marks, emoji in text.
- A new class that re-implements an existing `.o-*` primitive (row, frame, button, chip, empty state) under another name.
- A layout that only works at one width: every plan says what 375 and 1440 do.
