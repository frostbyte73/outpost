---
name: design.ux-flows
description: Write a project's UX flows for docs/projects/<slug>/ — a ux-flows.md of at most ~200 lines with user goals, task flows, navigation, an ASCII wireframe per main screen, an empty/loading/error/populated list per component, and acceptance criteria phrased as what a person sees on screen. Returns clarifications[] per SHARED-project-folder.md; when there are any, follow it with a meta.session "Answer clarifications" and a second design.ux-flows. Read-only — the file comes back in the output for a later code.orchestrate-pr step to commit.
outpost:
  kind: action
  category: design
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 1800
  retries: 0
---

# design.ux-flows

Write how a person moves through the project's screens, and what each screen shows in every
state, so a later implement round builds screens it can check against. Read-only: never edit,
never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
```

Load the submit tools now — the failure path below needs `submit_step_failed`:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 3 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | Folder name under `docs/projects/`. |
| `context` | no | The target platform, an input constraint, a screen the planner already knows about. |

Then read, newest copy first per the shared doc:

- `brief.md`. Without one in `previousSteps` or the checkout, call `submit_step_failed`
  naming `docs/projects/<slug>/brief.md`.
- `features.json`, when there is one: it decides which screens and flows the file covers.
- `DESIGN.md`, when there is one: wireframes and the state list use its component names.
- `gameplay.md`, when there is one: a game's screens are its title, play (with the HUD),
  pause and end screens.
- An earlier `design.ux-flows` output in `previousSteps`, and every `meta.session` output's
  `answers`, `corrections` or Done `note`. Any of these makes this run a **revision**: start
  from the newest `ux-flows.md`, apply what they say, keep the rest.

In an existing repo with a UI, skim its current screens so the flows don't contradict them.

## Step 2 — Write `ux-flows.md`

At most ~200 lines: a one-line title, then exactly these seven sections, in this order, with
these headings.

- **`## User goals`** — 3-7 goals, each "<who> wants to <outcome>".
- **`## Task flows`** — one `### <goal>` per user goal: numbered steps, each naming the screen
  and the action ("On **Library**, tap **Add**"), then the failure branch where one exists
  ("If the upload fails: …").
- **`## Navigation`** — every main screen, how each is reached and where back or close goes,
  as an indented tree or an arrow list, not prose.
- **`## Screens`** — one `### <Screen name>` per main screen, at most 5. Each is a one-line
  purpose, then an ASCII wireframe in a ```` ```text ```` block of at most 60 columns and 16
  lines, every component labelled with the name the state list uses:

  ```text
  +------------------------------------------+
  | Library                  [ AddButton ]   |
  +------------------------------------------+
  | [ SearchField....................... ]   |
  | +--------------------------------------+ |
  | | BookRow: title / author / progress   | |
  | | BookRow                              | |
  | +--------------------------------------+ |
  +------------------------------------------+
  ```

- **`## Component states`** — one `### <Component>` for every component in a wireframe that
  shows data or accepts input, each with exactly four bullets: **Empty**, **Loading**,
  **Error**, **Populated**, each saying what is on screen (text, control, placeholder). A
  state that genuinely can't occur is written `cannot occur — <why>`, never left out. Static
  chrome (a title, a divider) gets no entry.
- **`## Acceptance criteria`** — each one "On **<Screen>**, <what a person sees or can do>",
  naming something visible: text, a control, a count, a state. Never internal behaviour ("the
  cache is warmed"). With a `features.json`, tag each with the IDs it covers (`(F-004)`), and
  cover every feature with a UI at least once.
- **`## Assumptions`** — one line per decision you made rather than asked, at most 7.

## Step 3 — Clarifications

At most 5 `[NEEDS CLARIFICATION: <one specific question>]` markers in `ux-flows.md`, per the
shared doc. Ask only what the user alone can settle: who the primary user is when the brief
names two, whether a flow is in scope, a platform or input constraint that changes the
navigation. Decide everything else and list it under Assumptions. `clarifications` lists the
markers still in the file, verbatim and in order.

## Step 4 — Check, then submit

Before submitting, check each of these and fix what fails:

- All seven headings are present, in order, and the file is within ~200 lines.
- Every user goal has its own `###` under Task flows.
- Screens has at most 5 entries, each with a ```` ```text ```` wireframe within 60 columns ×
  16 lines.
- Every component a wireframe labels that shows data or accepts input has a Component states
  entry with all four bullets.
- Every acceptance criterion starts "On **<Screen>**" with a screen from Screens, and names
  something a person can see.
- With a `features.json`, every feature with a UI is covered by at least one tagged criterion.
- `files` has exactly one entry, `ux-flows.md`.

`output` is a JSON string per `output.schema.json`:

```json
{
  "slug": "reading-log",
  "files": [{ "path": "docs/projects/reading-log/ux-flows.md", "content": "# Reading log — UX flows\n\n## User goals\n…" }],
  "summary": "5 screens (Library, Book, Add, Stats, Settings); assumed phone-first.",
  "clarifications": []
}
```

```
mcp__outpost__submit_step_output({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "design.ux-flows", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "designed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
