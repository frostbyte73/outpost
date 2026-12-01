---
name: project.requirements
description: Turn a project's brief.md (plus DESIGN.md / architecture.md when present) into features.json — one acceptance entry per user-visible behaviour, each with end-to-end test steps and passes:false — for docs/projects/<slug>/. For a project with any UI, writes quality-category entries whose steps name concrete checks. Conversational — the user talks to it in the step and approves features.json, so it asks its open questions about which behaviour is wanted in the conversation. Never sets passes to true. Read-only — the file comes back in the output for a later code.orchestrate-pr step to commit (see SHARED-project-folder.md).
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 1800
  retries: 0
  conversational: true
---

# project.requirements

Write the acceptance list every milestone is judged against. Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder, `docs/projects/<slug>/`. |
| `context` | no | Anything else the planner wants weighed. |

Take each file's newest copy (a `previousSteps` `files[]` entry, else the checkout):

- `brief.md` — required. Without it, fail the step with `submit_step_failed` naming the path.
  A brief that contradicts itself, or can't hold what the user asks for, is a replan request
  (below), not something to fix in features.json.
- `DESIGN.md`, `architecture.md` — when present, they sharpen the steps; they don't add scope.
- `features.json` — when present, this run **extends** it. On a re-run its newest copy is
  your own earlier output, or your `previousAttempts[].lastDraft` when there is one
  (*Conversational authoring* in the shared doc).

## Step 2 — Write `features.json`

The schema is in the shared doc. One entry per user-visible behaviour the brief's success
criteria need — no more. Nothing the brief lists as a no-go.

- `steps` are end-to-end: what a person or a browser driver does and sees, not unit checks.
- An existing entry keeps its `id` and its `passes` value. New entries take the next `F-NNN`
  above the highest ID in the file.
- Never delete an entry. A feature the brief no longer wants gets `"dropped": true` and stays,
  so its ID is never issued again.
- **`passes` is `false` on every new entry.** Only `project.accept-milestone` may set it to
  `true`, with evidence. You never do, however sure you are a feature works.
- A behaviour the brief leaves ambiguous gets your best guess in its `description`, marked
  as an assumption, and a question to the user (Step 3) — about which behaviour is wanted,
  never how to build it.
- On a revision, write each answer in and keep every feature ID. An answer that removes a
  behaviour marks its entry `"dropped": true`.

Pretty-print with two-space indent.

### Quality entries

A project with any UI — a screen, page, window, anything rendered that a person looks at —
also gets `category: "quality"` entries covering its **look** (consistent with `DESIGN.md`, or
the brief's direction), its **feel** (responsiveness, motion, feedback on input) and that it is
**not generic** (it doesn't read as a default template). A CLI or a library gets none.

Every step names one concrete check: a viewport width (375 px, 1440 px), a theme (light,
dark), a UI state (empty, loading, error, very long text), a banned pattern (the default system
font stack, a stock purple-gradient hero, lorem ipsum, unstyled browser controls) or a numeric
threshold (text contrast ≥ 4.5:1, input feedback within 100 ms, 60 fps during play). Never
"looks good" or "feels polished". When `DESIGN.md` exists, name its tokens and rules.

```json
{
  "id": "F-012",
  "category": "quality",
  "description": "The HUD stays legible and on-brand at phone and desktop widths.",
  "steps": [
    "Open the game at 375 px wide in the dark theme",
    "Score and lives text has a contrast of at least 4.5:1 against the playfield",
    "No text uses the default system font stack",
    "Resize to 1440 px: the HUD stays anchored to its corners with nothing overlapping"
  ],
  "passes": false
}
```

## Step 3 — Submit a draft, then wait

`output` is a JSON string per `output.schema.json`:

```json
{
  "slug": "space-game",
  "files": [{ "path": "docs/projects/space-game/features.json", "content": "[\n  {\n    \"id\": \"F-001\", …" }],
  "summary": "14 features across core-loop, menus, scoring and quality; F-009 assumes runs reset on reload.",
  "featureIds": ["F-001", "F-002"]
}
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 4 })
mcp__outpost__submit_step_draft({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

Then ask, in the conversation, the few questions that most change which behaviours get built.
After every answer or change the user asks for, revise features.json and submit a new draft.
When the problem is in `brief.md` itself, call `submit_replan_request` naming the file, what
is wrong and the change you suggest, per the shared doc — don't rewrite the brief here.
Never call `submit_step_output` and never say the list is finished: the user's Approve ends
the step.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "project.requirements", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "written" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
