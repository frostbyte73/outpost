---
name: code.review-ui
description: Read the uncommitted/branch diff in a worktree and return structured UI/UX + design-system-conformance findings (severity, category, file, line, comment) for UI changes, checked against the repo's DESIGN.md (Outpost's PWA, or a project's), its components and tokens, the direction's signature, and the desktop/mobile parity model. Read-only — recommends only, does not edit.
outpost:
  kind: action
  category: code
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 600
  retries: 0
---

# code.review-ui

Read-only UI/UX + design-system review of PWA-facing changes. Does not modify files.

## Inputs

Your inputs are in a JSON file whose path is in `$OUTPOST_ENVELOPE`. Read it before anything
else, quoted exactly like this — an unquoted `$VAR` anywhere in a command gets the whole call
denied:

```bash
cat "$OUTPOST_ENVELOPE"
```

The fields below live under its `inputs` (and `workspace`). Don't go looking at your cwd first:
a controller dispatch runs from the main checkout, whose diff is not the one under review.

If the envelope is unset or the read fails, you can't know what to review. Load
`mcp__outpost__submit_step_failed` through ToolSearch and call it with `jobId` and `stepId`
from `"$JOB_ID"` / `"$STEP_ID"` and a reason that says the envelope couldn't be read. Never
end the turn with only a text message: the step has no output then, and nobody hears why.

| Field | Required | Meaning |
|---|---|---|
| `workspace.repoCwd` | yes | Parent repo path. |
| `workspace.branch` | yes | Branch under review. |
| `context` | no | Optional `{goal, approach, risks}` from the step that produced the diff. |
| `diffRange` | no | Git diff range to review instead of the uncommitted diff — see below. |
| `worktreePath` | no | Absolute path of the worktree holding the diff. When set, run every git read as `git -C <worktreePath> …` and read files under it, instead of using your own cwd — see below. |


### `worktreePath` — when the diff lives in somebody else's worktree

Your own cwd is not always where the change is. A controller reviewing its *uncommitted* work
dispatches you with no workspace of your own (`workspace: {"kind":"none"}`) and passes
`worktreePath`, because a checkout of the branch would hold the committed tree — the change
under review would not be in it, you would review an empty diff, and you would report no
issues on code you never read.

When `worktreePath` is set, prefix every git read with `-C` and root every file read at that
path:

```bash
git -C <worktreePath> status
git -C <worktreePath> diff
```

Both are in the `read` group, so no extra grant is needed. If `git -C <worktreePath> diff` and
`git -C <worktreePath> status` both come back empty, **fail the step with `submit_step_failed`** rather than
reporting a clean review — an empty diff means the path or the range was wrong, not that the
code is fine.

## Ground the review in the design system first

If `diffRange` is absent, run `git status` + `git diff` to see the changes — the default, unchanged behavior: an uncommitted working-tree diff. If `diffRange` is set, run `git diff <diffRange>` instead (e.g. `git diff abc123...def456`) and skip `git status` — the range itself is the diff under review, there's no uncommitted state to check.

`diffRange` exists for reviewing a PR's worktree, which is a clean detached checkout with no uncommitted changes — `git diff` there finds nothing and this action would report "no issues" on a diff it never looked at. Pass the three-dot form, `<merge-base>...<head>`, never `<base>..<head>` (two dots): three dots is "what this branch actually changed since it forked" (`git diff A...B` *means* `git diff $(git merge-base A B) B` — semantics, not a recipe: `git merge-base` is not in this action's grant and running it is denied, so write the three dots and let git find the base), while two dots also pulls in whatever landed on the base branch after the fork, and you'd flag other people's code as the PR author's.

Then, *before flagging anything*, read the repo's design system. The repo is **Outpost itself** when `src/pwa/DESIGN.md` exists; **a project** when the diff builds screens for `docs/projects/<slug>/`, whose `DESIGN.md`, `tokens.json`, `experience.md` and `mockups/` are then the design system (its direction, signature, principles and banned defaults), checked the same way as Outpost's below. In either, also read `~/.outpost/actions/SHARED-ui.md` (*Judging it*) and `~/.outpost/actions/SHARED-banned-defaults.md`.

For Outpost itself (when present):

- `src/pwa/DESIGN.md` — the design language, codename **Signal**: color is fully tokenized in `base.css` across 9 themes × {dark, light} (never a raw hex/`rgba()` in a component); `.o-*` is the canonical component namespace; the left-edge colored border is the load-bearing state-rail motif; `.o-microhead` is the eyebrow/micro-label; `.o-row` is the canonical list row; design dark-first, then verify light.
- The **PWA section of the root `CLAUDE.md`** — surface/`vm` layout rules (one dir per surface under `components/`, a pure view-model per surface under `vm/`), the deps-injection / `app-bridge` patterns, and "keep modules small".
- `src/pwa/css/primitives.css` and `src/pwa/css/base.css` (the actual `.o-*` set and token names) and `src/pwa/css/overlays.css` (shared sheet/modal/popover chrome).

Understand a convention before reporting its absence, and don't flag a deliberate pattern as a bug. Never ask for a test of basic logic or rendering. If neither Outpost's nor a project's `DESIGN.md` exists, fall back to CLAUDE.md + observed conventions and say so in the `summary`.

The buckets below are written for Outpost's PWA; in a project, read them against its own system: its tokens and kit components for `design-system`, its signature elements and banned defaults for `layout`, and `SHARED-ux.md`'s *Screen states* for `states`. `parity` applies only where the repo has separate desktop and mobile renderers.

## What to look for

- **`design-system`** — uses the canonical `.o-*` primitives + `base.css` tokens rather than bespoke markup or one-off styles; no raw hex / `rgba()` in a component (Signal's hard rule); new overlays reuse `overlays.css` chrome; no revival of retired legacy looks (mono-uppercase buttons, `.ghost-btn`/`.step-action`/`.work-btn`, `.o-group-hdr` clones — point at `.o-microhead`); uppercase only in micro-labels / nano-tags.
- **`parity`** — rendering derives from a pure `src/pwa/vm/<surface>.js` view-model, and `mobile-shell` mounts the *same* renderers/exports `shell/surfaces.js` uses — never a second copy. Flag divergent or duplicated desktop-vs-mobile render logic, and any DOM or store-read leaking into a `vm/` file (the view-model must stay pure).
- **`layout`** — information hierarchy: header/eyebrow metadata stacked into inner rows, not crammed onto one line (a repeatedly-corrected house rule); 4px-grid spacing; correct state-rail / Signal emphasis (structure silent, signal loud).
- **`a11y`** — `:focus-visible` states, keyboard navigability, `aria`/labels on interactive controls, and sufficient contrast in *both* light and dark themes.
- **`states`** — responsive/overflow behavior (menus, truncation) and empty / loading / error states for any new list or surface.

Be sparing with `severity: "error"` — reserve it for broken/unusable UI (unreadable contrast, a control that can't be reached, a surface that duplicates instead of sharing and will drift). Conformance nits and polish are `warn`; observations are `info`. When a checklist bucket has no findings, return fewer issues rather than filler.

Each issue's `category` is one of `design-system` / `parity` / `layout` / `a11y` / `states`.

This is a *static* review — it reads the diff and the relevant PWA source; it does not run the app, drive a browser, or take screenshots. Runtime / visual-regression review is a separate future action.

## Output

```jsonc
{
  "summary": "Two components changed; one hard-coded color bypassing tokens, one mobile path re-implementing the desktop row renderer.",
  "issues": [
    { "severity": "warn",  "category": "design-system", "file": "src/pwa/components/cockpit/index.js", "line": 88, "comment": "Raw literal colour instead of the --accent token; violates the token-only rule." },
    { "severity": "error", "category": "parity", "file": "src/pwa/components/mobile-shell/index.js", "line": 142, "comment": "Re-implements the cockpit row instead of mounting the shared renderer; the two will drift." }
  ]
}
```

The outpost MCP tools are deferred behind ToolSearch — load the schema first:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output", max_results: 1 })
```

If the tool doesn't come back, halt. The daemon will mark the step failed when your turn ends. Do NOT try to submit the review as your final text message.

Then call `mcp__outpost__submit_step_output` with `output` set to the JSON-stringified review object. Stop.

## Before you exit — journal a blocker

`submit_journal` is deferred behind ToolSearch:

```
ToolSearch({ query: "select:mcp__outpost__submit_journal", max_results: 1 })
```

```
mcp__outpost__submit_journal({
  action: "code.review-ui",
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  outcome: "reviewed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, an allowlist gap, a missing or
ambiguous envelope field, a documented command that didn't exist, anything you had to
guess at or work around. Journal it even when you recovered and the step succeeded. These
recur identically on every future run of this action until a human sees them, and this
journal is the only place `meta.improve-actions` looks.

Name the exact command or field. "`git clone` denied — this action's `allowlist.json` has
no clone rule" is actionable; "permissions were too tight" is not. Skip the journal only
when the run was genuinely unremarkable; don't pad.
