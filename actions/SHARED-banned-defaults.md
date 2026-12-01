# Banned defaults

These are the choices a model or a template makes when nobody decided: the look of every unguided AI-built screen. A ban alone just moves the model to the next default. So every entry here is paired with the same instruction: **replace it with the project's own choice from its `DESIGN.md` and `experience.md`**, as `SHARED-ui.md` describes. Where the user asks for one of these by name, it's their choice, not a default, and it stands.

Read this list with the repo's own `DESIGN.md`, which adds the project's bans and any lint that enforces them. `design.language` seeds a project's `DESIGN.md` banned-defaults section from this list.

## First-generation defaults

- Inter, Roboto, or the system font stack as the face that carries the brand.
- An indigo, violet or blue accent picked because it was there (`indigo-500`, a component library's default primary).
- A purple-to-blue gradient, especially as a hero background or on a button.
- A centred hero with a headline, a sub-line and two buttons, on a screen that is a working tool rather than a landing page.
- A three-up grid of feature cards or stat tiles with nothing to act on.
- A soft drop shadow on every surface; frosted-glass blur to separate layers.
- Colour emoji as icons or bullets.
- Placeholder copy: lorem ipsum, "Welcome back!", "Get started today", exclamation marks.
- Decorative icons, illustrations or badges that carry no state or meaning.
- A second accent colour "for variety".
- A layout that only works at one width.

## Second-generation defaults

These are what a model drifts to once the first list is banned.

- A warm cream or off-white ground (near `#F4F1EA`) with a high-contrast serif display and a terracotta or rust accent.
- Near-black with a single acid-green, lime or vermilion accent and a monospace everything.
- Broadsheet layout: hairline rules everywhere, zero radius, newspaper columns on a product UI.
- The SaaS card kit: one radius, one soft shadow, and one entrance animation applied to everything regardless of content.
- Template chrome: tracked-out ALL-CAPS eyebrow labels over every heading, "A · B · C" meta strings, monospace labels on data that isn't code, and "→" on every link and button.
- Cards nested inside cards.
- Monospace type for anything that isn't machine truth (ids, paths, commands, code).

## The pattern behind them

Every entry above is **one treatment applied regardless of content**: the same radius, shadow, label style or animation everywhere because it was the default, not because the content called for it. When a draft has something uniform, ask which decision in `DESIGN.md` put it there. If none did, it's a default.
