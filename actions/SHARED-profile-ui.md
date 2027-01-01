# Profile: ui

For a project anything renders that a person looks at: a web app, a PWA, a desktop or mobile UI.
Read with `SHARED-project-folder.md`. A project can hold several profiles (`["ui", "service"]`).

## What each level holds

| Level | In the map | In the prose |
|---|---|---|
| L1 | The main screens (`S-`) by name and purpose — 3-10 of them | `experience.md`: 3-5 adjectives it should feel like, 2-3 it must not, 2-3 reference products and why, devices and main input |
| L2 | Screens' `entry`, `reachedFrom`, `components`, and (`project.design`) every screen's full `states`; the components (`K-`) | `experience.md`: the navigation breadboard and `## Flows`, one task flow per core activity (`SHARED-ux.md`); then (`project.design`) the chosen direction and its signature, 3-5 principles that name what yields, banned defaults, `screens/<S-id>.md` and the mockups of the entry and important screens |
| L3 | Each feature's `screenStates`: the states of approved screens it builds | — |

## The navigation breadboard (L2)

Shape Up's breadboard, not a wireframe: places, what you can do there, where it takes you.

```
Library ──[open book]──▶ Reader ──[back]──▶ Library
   └──[search]──▶ Search results ──[open book]──▶ Reader
```

One line per connection. No layout, no styling: the mockups decide those.

## Look and feel, in order

`SHARED-ui.md` is the bar at every step: how to reach a direction and how to keep it.

1. `project.plan`: experience goals: mood words, must-nots, references with the principle each
   lends, and what must stay conventional. Record them; don't design yet.
2. `project.design`, once: when the user gave no direction, 2-3 directions that differ on at least
   three axes, rendered as the real screens, for the user to pick, mix or reject; then principles
   that name what yields, the signature as rules, banned defaults, tokens, the component kit, and
   the entry screen, then each important screen, at full fidelity, each decided on its own. The
   user approves the look of the whole product.
3. Every milestone builds some states of approved screens (`screenStates`) and is checked against
   them. A screen or state no mockup has is drawn in that milestone's elaborate, with the user.

## Screen states

Every screen lists, at L2 and for the whole product, every state a person can reach: at least `empty`, `loading`, `error`
and `populated` for a screen that shows data, plus `long-text` when it shows user content, and any
screen-specific ones (`partial`, `success`, `no-results`, `offline`, `permission-denied`,
`first-run`). A state no one listed is a state no one designed. What each state must say is in
`SHARED-ux.md`, *Screen states*.

## Quality features

Each milestone has `quality: true` features, one per screen it touches, naming the screen:
"S-library matches mockups/S-library.html in states populated, empty and error at 375 and 1440 px,
light and dark" — the states that milestone builds.
Their steps name concrete checks — a viewport, a theme, a state, a threshold (contrast ≥ 4.5:1,
input feedback ≤ 100 ms), a banned pattern — never "looks good".

## Banned defaults

`SHARED-banned-defaults.md` is the list, and the project's `DESIGN.md` adds its own. Unless the
user asks for one by name, none of them ships.

## The screenshot matrix (M1)

The build's visual review judges each screen from a matrix of captures (`SHARED-screenshots.md`,
*A repo's screenshot matrix*). A ui project builds its `ui:matrix` script in M1, as part of the
walking skeleton: M1 has a quality feature for it ("`npm run ui:matrix -- --surface <S-id>`
prints a manifest with every listed state at 375, 768 and 1440, light and dark"). Without it no
later milestone's screens get a visual review. The app serves its fonts itself (an
`@fontsource/*` package or files in the repo), never from a CDN: a capture refuses any request
to another host.
