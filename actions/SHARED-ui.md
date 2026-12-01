# UI: getting to a look, and keeping it

A model asked for a screen draws the most typical screen: Inter, an indigo accent, a centred hero, three rounded cards. Telling it not to doesn't produce variety. It moves to the next default, which by now is cream with a serif and a terracotta accent, or near-black with one acid-green accent. Working designers reach a distinctive look differently. They explore a few cheap, really different directions, pick one, name what makes it that direction, and check at every later step that it's still there. This file is that bar for every action that explores, specifies, draws, builds or reviews a project's UI. `SHARED-banned-defaults.md` lists the defaults; this file says what to put in their place.

Precedence: the repo's `CLAUDE.md` / `AGENTS.md` and the project's own `DESIGN.md` win, then this file.

## Words

- **Direction**: one coherent answer to "what does this look like": type, colour, density, shape, motion and voice together, with a name.
- **Anchor adjective**: the one mood word from `experience.md` a direction is built to express.
- **Signature**: the 1-3 elements that make a direction recognisably itself: a type pairing, a colour role, a shape, a motif. Tie at least one to a function (focus, status, the primary action), because a functional signature is the one nobody "cleans up" later.

## Getting to a direction (`project.frame`, `project.explore`)

- **Mood words first.** `experience.md` has 3-5 adjectives the product should feel like, 2-3 it must not, and 2-3 reference products. Each reference has one line naming the *principle* borrowed from it ("road signs: legible at a glance under bad conditions"). A reference is never something to copy.
- **Name the default first.** Before drawing anything, write one line describing the direction you'd produce for *any* brief like this one. None of the directions may be it.
- **One anchor adjective per direction.** Each direction is built from a different mood word, pushed far enough that a person could name the adjective from the render alone.
- **Different on three axes.** The axes are type class, hue family, contrast, density, radius, motion and voice. Every pair of directions differs on at least three, and on at least one by a whole category (serif vs sans, light vs dark, sharp vs round). Two directions sharing a type family, a radius and a hue family are one idea twice.
- **Generate all, then judge.** Draw every direction before critiquing any of them. Then score each against the mood words and the must-nots, and only after that recommend one. Label the boldest and the safest, so the recommendation doesn't quietly become the safe one.
- **Name each direction for what it is.** Use the anchor adjective and the signature ("Dispatch — oversized numerals, one hazard-orange status colour"). Don't use a stock pole like "Quiet paper" or "Night console".
- **Render at 375 and 1200.** A look that only works wide hasn't been decided.
- **The verdict names the signature.** It records:
  - the chosen direction and its anchor adjective;
  - its 1-3 signature elements;
  - at most two elements imported from the other directions, each credited ("the numerals from B").

  A mix of more than that is a new direction, and it gets drawn before it's approved.

## Keeping it (`project.structure`, `design.language`, `design.mockups`)

- **Few inputs, strict roles.** The look reduces to a handful of named inputs: a base, an accent, a contrast level, one or two families. Each has a stated role ("the accent marks the one primary action per screen, nothing else"). Character comes from few decisions applied strictly, not from many decorations.
- **Principles name a loser.** 3-5 principles, each settling a trade-off by saying what wins and what yields ("Content leads: navigation uses the secondary text role and no accent except on the active item"). A principle that never conflicts with another is a slogan; cut it. Lower at least one into a rule with a value, a count or a ban.
- **Every signature element becomes a rule.** Each one appears in `DESIGN.md` as a checkable rule, in `tokens.json` as the tokens that carry it, in the kit, and on every key screen. If a step can't find a signature element in its output, the direction has been lost; fix it before the user sees it.
- **Every font and hue has a reason.** Each family and each hue in `tokens.json` gets one line in `DESIGN.md` tying it to the direction. "Inter: neutral and readable" is the default talking; it fails.
- **Constraints create character.** One accent and at most two families is the default. A third family is allowed only with a named role (display, data). A small, strict set reads as designed, and a wide, loose one reads as a template.
- **Two-sided brief.** Next to what must differ from the default, `experience.md` lists what must stay conventional: text labels on actions, familiar list and form patterns, standard placement of navigation. Expressive choices go on the parts people look at, not on the controls they need to find.
- **A component library is a starting point.** When the build uses one (shadcn/ui, MUI, a CSS framework), `DESIGN.md` lists every visible default it ships, including colour, radius, shadow, font and focus ring. Each is marked overridden or deliberately kept. A default nobody decided on is a default that shipped by accident.

## Craft numbers

These are floors, not a style.

- Body text 15-25 px, line height 1.2-1.45, line length 45-90 characters.
- Contrast is computed, never judged by eye: at least 4.5:1 for text, and at least 3:1 for UI components, focus indicators and meaningful graphics.
- Colours are defined in a perceptual space (OKLCH), so equal steps look equal across hues. Greys are tinted toward the palette and never pure; pure black only when the direction is built on it.
- Spacing and radius each come from one scale. Every value sits on it.

## Judging it (reviewers, `project.review`)

A review checks character as well as fidelity. A screen can match every token and still read as nobody's product. Check:

- **Signature present.** Every signature element in `DESIGN.md` is visible on the screen.
- **Accent budget.** The accent appears only where `DESIGN.md` spends it.
- **Roles held.** The display face appears only where specified, and the recede rules hold: what the principles say yields does yield.
- **Unlike the default.** Next to the component library's default theme, or the defaults in `SHARED-banned-defaults.md`, the screen looks different from it, and the difference is the project's own direction.
- **Fidelity.** It matches the approved mockup in layout, hierarchy, type and colour. A deliberate deviation is a finding unless the step says why.
