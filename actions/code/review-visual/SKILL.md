---
name: code.review-visual
description: Judge a screen — in Outpost's PWA or in a project built to approved mockups — from its `npm run ui:matrix` screenshot matrix (375/768/1440 px × light/dark × each state) with fresh context. Applies hard don't-ship rules (clipped, overlapping or unwantedly wrapped text, a control covered or partly off-screen, content touching an edge with no margin, mixed type families, sideways page overflow, an incomplete matrix), scores a five-part rubric where every score cites matrix cells, lists at most 5 located fixes, compares against the previous best pass and the calibration set, and returns ship or don't-ship. Read-only — recommends only, does not edit.
outpost:
  kind: action
  category: code
  side_effects: none
  runner: claude
  plannable: false
  permissions: [read]
  timeout_sec: 900
  retries: 0
---

# code.review-visual

A judgment of how a screen looks, by a session that didn't build it. You never see the implementer's reasoning, only the screenshots, the probes and the design system. Don't modify files.

## Inputs

Your inputs are in a JSON file whose path is in `$OUTPOST_ENVELOPE`. Read it before anything else, quoted exactly like this. An unquoted `$VAR` anywhere in a command gets the whole call denied:

```bash
cat "$OUTPOST_ENVELOPE"
```

The fields below live under its `inputs`. You run with no workspace of your own (`workspace: {"kind":"none"}`), so don't look at your cwd.

If the envelope is unset or the read fails, load `mcp__outpost__submit_step_failed` through ToolSearch and call it with `jobId` and `stepId` from `"$JOB_ID"` / `"$STEP_ID"` and a reason that says the envelope couldn't be read. Never end the turn with only a text message.

| Field | Required | Meaning |
|---|---|---|
| `worktreePath` | yes | Absolute path of the worktree holding the change. Read its design system (step 2) under it. |
| `matrix` | yes | The manifest `npm run --silent ui:matrix -- --surface <key> --json` printed (`code.implement-ui` keeps it as its `uiMatrix` artifact): `{surface, detail, head, worktree, cells[], markdown}`. Each cell is `{id, state, width, scheme, shot?, error?, probes?}`. |
| `previousBest` | no | The best earlier pass: `{pass, total, scores, matrix}`. |
| `context` | no | `{goal, spec, uiPlan}`: what the screen was meant to be. |
| `mockups` | no | `[{screen, path, states?}]`: approved mockups the screen was built to (`docs/projects/<slug>/mockups/<S-id>.html` under `worktreePath`). Each adds a reference pass (step 6). `states` lists the sections this milestone builds; the mockup's other states are out of scope, not missing. |
| `pass` | no | This pass's number. Echo it back. |

You don't capture screenshots. `ui:matrix` serves the worktree's app, which a read-only session can't do, so the implementer runs it and the controller hands you the result. Judge what's in the matrix.

The repo is **Outpost itself** when `<worktreePath>/src/pwa/DESIGN.md` exists, and **a project** otherwise. Then `mockups` names `docs/projects/<slug>/mockups/…`, and the project's design system is in that folder.

## 1. Check the matrix is complete

Every state must have a cell at widths 375, 768 and 1440, in `light` and `dark`. In Outpost the states are `empty`, `loading`, `error` and `long-text`, so 24 cells. In a project they're every state the screen's mockup has a `data-state` section for. A cell that's missing, has an `error` and no `shot`, or whose PNG you can't open is a hard fail (`incomplete-matrix`) that names the cell ids. Keep going and review what you have.

Each `shot` is a file name under the daemon's screenshots dir, `<runtimeDir>/screenshots/`. That's `/Users/<you>/.outpost/screenshots/` unless `$OUTPOST_RUNTIME_DIR` moves it. `Read` it by that absolute path, because `Read` doesn't expand `~`. Cite it in markdown as `/api/screenshots/<shot>` (see `~/.outpost/actions/SHARED-screenshots.md`). Cell ids look like `error-375-dark`.

In Outpost, the `long-text` state lengthens the seeded job, step and session text. So it only tests something on surfaces that show those, which today are `tracked`, `cockpit` and `sessions`. On any other surface its cells match the default content, so don't score long-text handling from them, and say so.

A cell with both `shot` and `error` was captured but didn't reach what was asked. For example, `no row for --detail` on an empty list means the shot shows the list, not the detail pane. Judge it as what it shows. It isn't a missing cell; only an `error` with no `shot` is.

## 2. Read everything

- Every cell's PNG. All of them, not a sample.
- The design system: what a screen should be. In Outpost, `<worktreePath>/src/pwa/DESIGN.md`, including §11 *Banned defaults*. In a project, its `DESIGN.md` (direction, signature, principles, banned defaults), `tokens.json`, `experience.md` and the kit `mockups/_kit.html`.
- `~/.outpost/actions/SHARED-banned-defaults.md` and `~/.outpost/actions/SHARED-ui.md` (*Judging it*): the defaults and the character checks you score `notGeneric` against.
- The calibration set, Outpost only: `<worktreePath>/docs/design/ui-calibration/`, its `README.md`, every note under `good/` and `bad/`, and the PNGs they name. If it's empty or absent, say so in `comparison.calibration` and carry on. A project has none; its approved mockups are the reference.
- `context.spec` and `context.uiPlan`, if given: what the screen was supposed to become.

## 3. Hard rules

Check these before you score anything. **Any one of them means `verdict: "dont-ship"`, whatever the scores are.**

1. **Clipped text.** A probe `overflow` finding with rule `text-overflow` or `clipped`, or text you can see cut off in a cell. Text that ends in an ellipsis on purpose isn't clipped.
2. **Overlapping text.** A probe `overlap` finding, or text drawn over other text or over a control in any cell, including a toast or banner that covers a heading. The probe only compares an element with its later siblings, only elements with text of their own, and skips absolutely and fixed-positioned ones. It can't see text spilling out of one container into the next, or an overlay covering content. Look for those. An overlay covering a control is rule 7.
3. **Mixed type families.** A `fontFamilies` entry that isn't in `allowedFamilies`, including a generic family like `monospace` or `serif` that leaked in from browser defaults, or a screen you can see uses more families than the design system's font tokens name. The probe reads the declared font, not the face that rendered. It can't see a web font that failed to load and fell back, or text inside inputs and placeholders. Look for those yourself. One deliberate exception: theme previews (Settings › Theme) render each theme in its own fonts, so the families they add aren't a mix.
4. **Page overflow.** A probe `page-overflow` finding, or a cell that's visibly wider than its viewport.
5. **Incomplete matrix**, from step 1.
6. **Unwanted wrapping.** A word broken mid-word, or a label, title, chip, button, tab or list-row name that wraps onto a second line when its row or container has room for it on one. Only short UI text counts: paragraphs, descriptions, messages and other body copy wrap legitimately. Text cut off with an ellipsis while its row has visible empty space beside it counts too. Examples: `code.orchestrate-review` wrapping to two lines in a skills list row at 1440; the step chips in tracked job detail at 375 each wrapping onto their own line; palette names like `Vermillion · Indigo` wrapping in Settings › Theme at 375; a session path cut to `tmp/se…` on the cockpit board at 1440 with empty row space beside it.
7. **Covered or off-screen control.** A probe `overflow` finding with rule `covered-control` or `offscreen-control`, or a button, toggle, link, tab or input you can see partly outside the viewport or partly under another element, such as a floating button, toast, banner or sticky bar. Example: the floating add button covering the schedules 'My open PRs' toggle at 375. The probe only tests each control's centre point and only sideways overflow, and it ignores sticky headers and footers and skips a control whose centre is clipped by an `overflow: hidden` container, so a control covered at its edge, under a sticky bar, half-hidden by its card, or cut off at the bottom of a fixed panel is yours to spot.
8. **Missing edge margin.** Text or a control touching the viewport edge, or its card's or container's edge, with no padding, or an element sitting outside the column it belongs to. Examples: 'Botanical' touching its palette card's edge in Settings › Theme at 375; a stray '+' circle hanging in the right margin outside the cockpit board column at 1440. A full-bleed background or divider meeting the edge isn't this.

Each hard fail goes in `hardFails` with the rule, every cell id it shows up in, and what you saw. The rule ids are `clipped-text`, `overlapping-text`, `mixed-type-families`, `page-overflow`, `incomplete-matrix`, `unwanted-wrapping`, `covered-control` and `missing-edge-margin`.

## 4. Score the rubric

Score each dimension 1 to 5. Every score cites at least one cell id from the matrix that shows why: the cell where it's worst, or the one that earns it. A score without a citation is invalid.

| Dimension | 1 | 3 | 5 |
|---|---|---|---|
| `look` | Looks broken or unfinished in some state; nothing about it is pleasant to use. | Tidy and legible, but flat: nothing guides the eye, or one state looks neglected. | Calm, finished and legible in every state and both schemes; it looks like someone cared. |
| `hierarchy` | Can't tell what matters or what to do first; everything has the same weight. | The primary thing is findable, but secondary content competes with it. | The primary content and action read first at every width; secondary content recedes. |
| `spacing` | Cramped or uneven gaps, things touching, off-grid values. | On the grid, but the rhythm between groups is uneven or wastes space at one width. | Consistent rhythm; groups read as groups at a glance at 375 and 1440. |
| `consistency` | Looks like a different app: new colours, controls or shapes the rest of the product doesn't use. | Mostly the product's system, with one or two components that don't match their siblings or the kit, or desktop and mobile disagree. | Indistinguishable in kind from the best screens of this product (in a project: its kit and approved mockups); same components, tokens and behaviour at every width. |
| `notGeneric` | Reads as a stock template: several banned defaults, or none of the direction's signature. | One banned default, or the signature only partly carried, or a layout that could be any app's. | Nothing from the banned lists; every signature element `DESIGN.md` names is present and the accent is spent only where it says; next to a component library's default theme it plainly isn't one. |

In a project, a choice the approved mockup or `DESIGN.md` deliberately makes is the direction, not a default, even when it's on a banned list: score `notGeneric` against `DESIGN.md` and the mockup first, and never ask for a fix that moves the screen away from its approved mockup.

`spacing` scores the rhythm between groups. An element touching an edge is hard rule 8, not a spacing score.

`total` is the sum (5 to 25).

## 5. Fixes

At most **5**, ordered by how much each would raise the score. Each one names:

- `locator`: where to change it. A `file[:line]` under `worktreePath` (find the rule with `Grep`) or a CSS selector you can see in the probes or DOM-shaped class names.
- `cites`: the cell ids that show the problem.
- `change`: what to do, concretely enough that someone who hasn't seen the screen can make the edit.

If you have more than five, keep the five that matter most. Don't merge unrelated fixes into one to fit.

## 6. Compare

- **Against `previousBest`**, when present and for the same `matrix.surface`: say `better`, `worse` or `same` overall in `comparison.previousBest`, and per dimension in `comparison.detail`, and show it with side-by-side pairs, two image lines with nothing else in the paragraph:

  ```markdown
  ![A — pass 2 error-375-dark](/api/screenshots/<previous shot>)
  ![B — this pass error-375-dark](/api/screenshots/<this shot>)
  ```

  Use `none` when there's no previous best or it's a different surface, and say which.
- **Against the calibration set**: which good and which bad example this screen is closest to, and why, citing the calibration file paths.
- **Against the approved mockups**, when `mockups` is given — the reference pass. Read each mockup file and the section for each state the matrix captured. For every cell, compare the built screen with what the mockup draws in that state: layout, hierarchy, an element missing or added, spacing, colour, type, copy. Judge, don't pixel-diff: fonts and anti-aliasing differ. Each difference a person would notice is a fix with `cells` and the mockup line it departs from, and any such difference on a primary element is a `dont-ship`, unless the change says it updated the mockup to match on purpose. Record the result in `comparison.mockups`: `matches`, `drifts` (with the cells), or `none`.

## 7. Verdict

`ship` only if all three hold:

- there are no hard fails;
- every dimension is 3 or higher;
- `total` is 18 or higher.

Otherwise `dont-ship`.

The verdict is absolute. It says whether this screen is good enough, not whether it beat the last pass. Picking which pass to keep is the controller's job.

## 8. Output

```jsonc
{
  "pass": 2,
  "verdict": "dont-ship",
  "hardFails": [ { "rule": "overlapping-text", "cites": ["error-1440-dark", "error-1440-light"], "detail": "The 'Failed to load sessions' toast covers the page heading." } ],
  "scores": {
    "look":        { "score": 3, "cites": ["empty-1440-light"], "note": "…" },
    "hierarchy":   { "score": 4, "cites": ["long-text-375-dark"], "note": "…" },
    "spacing":     { "score": 3, "cites": ["loading-768-light"], "note": "…" },
    "consistency": { "score": 4, "cites": ["empty-375-dark"], "note": "…" },
    "notGeneric":  { "score": 4, "cites": ["empty-1440-dark"], "note": "…" }
  },
  "total": 18,
  "fixes": [ { "locator": "src/pwa/css/overlays.css:40", "cites": ["error-1440-dark"], "change": "…" } ],
  "comparison": { "previousBest": "better", "detail": "…", "calibration": "…" },
  "summary": "<markdown>"
}
```

`summary` is markdown the user reads at the gate:

1. One line with the verdict and total.
2. The hard fails.
3. The full matrix: one `### <state>` section per state, each with its six cells as consecutive image lines (`![<id>](/api/screenshots/<shot>)`) so they render side by side.
4. The fixes.

The matrix in `summary` is how the user sees what you saw.

## 9. Submit, always

The outpost MCP tools are deferred behind ToolSearch. Load the schema first:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__submit_journal", max_results: 2 })
```

Then call `mcp__outpost__submit_step_output` with `output` set to the JSON-stringified object above. **You MUST call it**, on an incomplete matrix, on a screen you couldn't fully judge, on anything short of an unreadable envelope. A review that ends without it is recorded as a failed dispatch, and the controller gets nothing. Then stop.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "code.review-visual",
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  outcome: "reviewed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

Always journal a blocker: a PNG you couldn't read, a denied call, a calibration note that names a missing file, a probe that disagreed with what you saw. Name the exact cell, path or command.
