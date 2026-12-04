# Profile: game

For a project the user plays. Read with `SHARED-project-folder.md`.

## What each level holds

| Level | In the map | In the prose |
|---|---|---|
| L1 | Screens: title, play (with the HUD), pause, end, and any others; activities are what the player does (start a run, play, upgrade, quit) | `gameplay.md` `## Core loop`: one or two sentences — what the player does over and over, and the reward that brings them back. `experience.md`: experience goals and reference games |
| L2 | Features per mechanic and per screen; components (HUD parts, menus) | `gameplay.md` `## Mechanics`: 3-8 bullets, each "<Verb>: <rule>", e.g. `Dash: short burst, long cooldown`. Win and lose conditions in words |
| L3 | The `screenStates` the slice builds (every screen's full `states` are L2, from `project.design`) | `gameplay.md` `## Tuning — M<n>`: tables with real numbers for this slice only |

Numbers are L3. At L2, a mechanic says what it does; at L3, the milestone that builds it says
how far, how fast and how often, in a table with units and no `TBD`, `~` or `?`:

| Wave | Enemies | Speed (tiles/s) | Spawn gap (s) |
|---|---|---|---|
| 1 | 6 | 2.0 | 1.5 |

## Finding the fun first

The core loop is the riskiest thing in a game, so it is spiked right after the plan, before the
design: `project.explore` in `feel` mode builds a tiny playable prototype of the core interaction,
the user plays it, and its spike file decides `feel-target`. `project.design` then renders the
title, play and HUD screens in 2-3 directions, unless the user already gave one, and decides
`look-direction`.

M1 is the vertical slice: the core loop once, end to end, at final quality — real art direction,
real feedback, real sound if the game has sound — on a thin slice. Not a grey box.

## Art bible

For a game, `project.design` runs in art-bible mode: `DESIGN.md` is the art bible (palette by
role, shape language, sprite and tile scale, animation and HUD rules), and the kit holds the HUD
parts, menus and sample sprites at their real scale. Screens are mocked over a representative
still of play. How the game feels in motion is judged on the prototype and the slice, not on a
mockup.

## Quality features

Each milestone has `quality: true` features with concrete checks: frame rate under the slice's
heaviest load, input-to-response time, HUD legibility at the smallest supported size, each
touched screen against its mockup.
