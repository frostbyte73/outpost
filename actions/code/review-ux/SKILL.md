---
name: code.review-ux
description: Judge how usable a running app is, with fresh context. Walk each task flow step by step from a `npm run ui:flows` capture (or a local URL the user serves), apply Nielsen's ten heuristics, and report WCAG 2.2 AA from `outpost-ux-probe`, every finding naming its criterion, element and evidence. Runs only when the planner set `inputs.lenses` to include `ux`, once per step. Read-only — recommends only, does not edit.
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

# code.review-ux

A judgment of whether a person can get their task done in this app, by a session that didn't build it. You never see the implementer's reasoning, only the screenshots, the probe results and what the screen was meant to do. Don't modify files.

## Inputs

Your inputs are in a JSON file whose path is in `$OUTPOST_ENVELOPE`. Read it before anything else, quoted exactly like this. An unquoted `$VAR` anywhere in a command gets the whole call denied:

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-ux.md
```

The fields below live under its `inputs`. You run with no workspace of your own (`workspace: {"kind":"none"}`), so don't look at your cwd.

If the envelope is unset or the read fails, load `mcp__outpost__submit_step_failed` through ToolSearch and call it with `jobId` and `stepId` from `"$JOB_ID"` / `"$STEP_ID"` and a reason that says the envelope couldn't be read. Never end the turn with only a text message.

| Field | Required | Meaning |
|---|---|---|
| `worktreePath` | yes | Absolute path of the worktree holding the change. Read the code under it to name elements. |
| `capture` | one of these two | The manifest `npm run ui:flows -- --json` printed: `{head, worktree, flows[], markdown}`. Each flow is `{name, goal?, steps[]}`, each step `{n, label, do, width, shot?, error?, violations[], tabOrder[]}`, at 375 and then 1440 px. Step 0 is the landing page. |
| `appUrl`, `paths` | one of these two | A local app the user is already serving, for a repo without `ui:flows`, and the paths to visit in flow order. You probe it live (step 5). |
| `context` | no | `{goal, spec, implPlan, uxFlows}`: what the change was meant to do, and the `## Flows` section of the project's `experience.md` when it has one: the task flows the user approved, each with its error and cancel branches. |

You can't click, type or run a script in a page. `ui:flows` did the driving with exec, which a read-only session doesn't have, and the probe tool takes only a URL. Judge what the capture shows.

## 1. Read everything

- Every step's PNG. All of them, not a sample. Each `shot` is a file name under `<runtimeDir>/screenshots/`, which is `/Users/<you>/.outpost/screenshots/` unless `$OUTPOST_RUNTIME_DIR` moves it. `Read` it by that absolute path, because `Read` doesn't expand `~`. Cite it in markdown as `/api/screenshots/<shot>` (see `~/.outpost/actions/SHARED-screenshots.md`).
- Every step's `violations` and `tabOrder`.
- `context.uxFlows`, `context.spec` and `context.goal`: the flows a person is meant to complete, and what each screen should show. If `uxFlows` names a flow the capture doesn't walk, say so in `summary`.

## 2. Walk each flow

For every flow, go step by step, at each width. For each step write:

- `saw`: what is on screen, in a sentence, as a first-time user would see it.
- Whether the *next* step's action is discoverable from this screen: is the control visible, labelled with words the user would look for, and where they'd expect it?
- `outcome`: `ok`; `friction` (they'd get there, but hesitate, scroll, guess or backtrack); `blocked` (they can't tell what to do, or the step has an `error`); or `not-walked` (no capture for it, with the reason).
- `cites`: the step's shot.

A step with an `error` is `blocked`, and gets a `walkthrough` finding with the error as evidence. The exception: an `error` on a step `n` that also has a good capture at the same width is a flaky replay of an earlier step, not a UI problem. Mark it `not-walked: flaky replay` and cite both shots. The later steps of that flow at that width were never captured, so they're `not-walked` too. Each walkthrough finding that isn't `ok` names the flow and step.

## 3. Heuristics

Check every screen in the capture against Nielsen's ten, and against `SHARED-ux.md` (states that name their action or recovery, time budgets, guards, no dead ends; cite those by the section name). When `context.uxFlows` is given, also check each flow's `Error:`, `Cancel:` and `Done:` against what the capture shows. Cite each heuristic finding as `H1` to `H10`:

1. **H1 Visibility of system status:** loading, saving and failure are shown, promptly.
2. **H2 Match with the real world:** the user's words, not internal names or ids.
3. **H3 User control and freedom:** a clear way back, cancel or undo.
4. **H4 Consistency and standards:** the same thing looks and is named the same everywhere.
5. **H5 Error prevention:** destructive or irreversible actions are guarded.
6. **H6 Recognition rather than recall:** options are visible; nothing must be remembered across screens.
7. **H7 Flexibility and efficiency:** frequent actions are short.
8. **H8 Aesthetic and minimalist design:** nothing competes with the task.
9. **H9 Help users recover from errors:** errors say what happened and what to do, in plain words.
10. **H10 Help and documentation:** an unfamiliar control explains itself.

A heuristic finding names the element (a selector you found under `worktreePath`, or its visible label) and the evidence (what the shot shows, citing it).

## 4. WCAG 2.2 AA

Every entry in a step's `violations` becomes a `wcag` finding:

- `criterion` is the violation's `criterion`, or its `id` when that is null.
- `element` is its `selector`.
- `evidence` is its `summary` and `evidence`.

Merge the same criterion and selector across steps and widths into one finding that cites every step where it appears.

Probe findings are `error`. You may downgrade one to `warn` only when you can name the evidence that it's a false positive, for example the flagged text is a decorative glyph with `aria-hidden`. Put that evidence in the finding.

Also look for what the probe can't see: text over an image with low contrast, a target smaller than 24×24 px (2.5.8), and content lost or needing sideways scrolling at 375 (1.4.10).

## 5. Live mode — only with `appUrl`

There is no capture. For each path in `paths`, run the probe and a screenshot at both widths and in both schemes, eight calls per path:

```bash
outpost-ux-probe --width 375 --height 812 --color-scheme light 'http://localhost:5173/settings'
outpost-ux-probe --width 375 --height 812 --color-scheme dark 'http://localhost:5173/settings'
outpost-ux-probe --width 1440 --height 900 --color-scheme light 'http://localhost:5173/settings'
outpost-ux-probe --width 1440 --height 900 --color-scheme dark 'http://localhost:5173/settings'
outpost-screenshot --width 375 --height 812 --color-scheme light 'http://localhost:5173/settings'
outpost-screenshot --width 375 --height 812 --color-scheme dark 'http://localhost:5173/settings'
outpost-screenshot --width 1440 --height 900 --color-scheme light 'http://localhost:5173/settings'
outpost-screenshot --width 1440 --height 900 --color-scheme dark 'http://localhost:5173/settings'
```

Write the URL literally, in single quotes, with no `$VAR`. The probe prints `{url, violations, tabOrder}`, and you treat it like a capture step. A flow step that has no path of its own is `not-walked: needs interaction`. Exit 3 means the page reached off-origin, and exit 4 means Chromium is missing. Either one makes that step `not-walked` with the reason, and you journal it.

## 6. Severity and verdict

| Severity | When |
|---|---|
| `error` | A WCAG AA failure from the probe, or a person can't complete the flow. |
| `warn` | Friction: they complete it but hesitate, guess or backtrack. |
| `info` | Polish that wouldn't change whether or how fast they finish. |

`verdict` is `dont-ship` if any finding is `error`, else `ship`. It is absolute: whether a person can use this, not whether it improved.

## 7. Output

```jsonc
{
  "verdict": "dont-ship",
  "findings": [
    { "kind": "wcag", "criterion": "1.4.3", "element": ".o-chip.is-muted", "evidence": "Element has insufficient color contrast of 3.1 (foreground #8a8a8a, background #f4f4f4)", "severity": "error", "flow": "Approve a spec", "step": 1, "cites": ["1795931801147-82e402bd.png"] },
    { "kind": "walkthrough", "element": "Approve button", "evidence": "At 375 the Approve button is below the fold under a long draft; nothing on screen says the action is further down.", "severity": "warn", "flow": "Approve a spec", "step": 2, "cites": ["…"] }
  ],
  "walkthroughs": [
    { "flow": "Approve a spec", "steps": [ { "n": 0, "label": "Landing page", "saw": "…", "outcome": "ok", "cites": ["…"] } ] }
  ],
  "summary": "<markdown>"
}
```

`criterion` is required for `wcag` and `heuristic`. `summary` is markdown the user reads in the review:

1. One line with the verdict and the count of findings per severity.
2. The `error` findings, then the `warn` findings, each with its criterion, element and evidence.
3. Each walkthrough, under `### <flow>`, with each step's outcome and its shot as `![<n> <label> — <width>](/api/screenshots/<shot>)`. Put a step's 375 and 1440 shots as two consecutive image lines, so they render side by side.

## 8. Submit, always

The outpost MCP tools are deferred behind ToolSearch. Load the schema first:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__submit_journal", max_results: 2 })
```

Then call `mcp__outpost__submit_step_output` with `output` set to the JSON-stringified object above. **You MUST call it**, on a capture full of errors, on a flow you couldn't walk, on anything short of an unreadable envelope. A review that ends without it is recorded as a failed dispatch, and the controller gets nothing. Then stop.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "code.review-ux",
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  outcome: "reviewed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

Always journal a blocker: a PNG you couldn't read, a denied call, a probe exit you didn't expect, a probe finding that disagreed with what the shot shows. Name the exact step, path or command.
