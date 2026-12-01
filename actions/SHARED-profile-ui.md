# Profile: ui

For a project anything renders that a person looks at: a web app, a PWA, a desktop or mobile UI.
Read with `SHARED-project-folder.md`. A project can hold several profiles (`["ui", "service"]`).

## What each level holds

| Level | In the map | In the prose |
|---|---|---|
| L1 | The main screens (`S-`) by name and purpose — 3-10 of them | `experience.md`: 3-5 adjectives it should feel like, 2-3 it must not, 2-3 reference products and why, devices and main input |
| L2 | Screens' `entry`, `reachedFrom`, `components`; the components (`K-`) | `experience.md`: the chosen direction (from the explore spike), 3-5 checkable design principles, banned defaults, the navigation breadboard |
| L3 | Each touched screen's `states` | `screens/<S-id>.md`; then the mockups |

## The navigation breadboard (L2)

Shape Up's breadboard, not a wireframe: places, what you can do there, where it takes you.

```
Library ──[open book]──▶ Reader ──[back]──▶ Library
   └──[search]──▶ Search results ──[open book]──▶ Reader
```

One line per connection. No layout, no styling: the mockups decide those.

## Look and feel, in order

1. `frame`: experience goals. Record them; don't design yet.
2. `project.explore` (look): 2-3 visibly different directions rendered as the real L1 screens.
   The user picks, mixes or rejects. Its spike file decides `look-direction`.
3. `structure`: principles and banned defaults that make the chosen direction checkable.
4. `design.language`: tokens, the component kit, and the 2-3 key screens at full fidelity.
5. Every milestone: `design.mockups` draws the slice's screens in every state before they're built.

## Screen states

Every screen lists, at L3, every state a person can reach: at least `empty`, `loading`, `error`
and `populated`, plus `long-text` when it shows user content, and any screen-specific ones
(`offline`, `permission-denied`, `first-run`). A state no one listed is a state no one designed.

## Quality features

Each milestone has `quality: true` features, one per screen it touches, naming the screen:
"S-library matches mockups/S-library.html in every state at 375 and 1440 px, light and dark".
Their steps name concrete checks — a viewport, a theme, a state, a threshold (contrast ≥ 4.5:1,
input feedback ≤ 100 ms), a banned pattern — never "looks good".

## Banned defaults

Unless the user asks for one by name: the default system font stack as the only face, a purple
or blue gradient hero, lorem ipsum, unstyled browser controls, emoji as icons, a card grid as
the answer to every list, centred everything. `SHARED-banned-defaults.md` has the full list.
