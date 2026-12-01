---
name: project.shape
description: Shape a project idea into a one-page brief.md — problem, audience, appetite (time budget), no-gos, rabbit holes, success criteria, assumptions — for docs/projects/<slug>/. Conversational — the user talks to it in the step and approves the brief, so it asks about scope, audience or appetite only, in the conversation, and records every other unknown as an assumption. Read-only — the file comes back in the output for a later code.orchestrate-pr step to commit (see SHARED-project-folder.md).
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

# project.shape

Turn an idea into the brief every later step of the project plans against. Read-only: never
edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
```

| Input | Required | Meaning |
|---|---|---|
| `idea` | yes | The user's description of the project, in their words. |
| `slug` | no | Folder name under `docs/projects/`. Derive a short kebab-case one from the idea when absent. |
| `context` | no | Anything else the planner knows: constraints, the target repo, who it's for. |
| `answers` | no | Answers the planner already has to scope, audience or appetite questions. |

Also read, newest first per the shared doc:

- An earlier `project.shape` output in `previousSteps`, or your own
  `previousAttempts[].lastDraft` — this run is then a **revision** (see *Conversational
  authoring* in the shared doc).
- `docs/projects/<slug>/brief.md` in the workspace, when the repo already has one.

The workspace is `readonly` on the target repo, or `none` for a project with no repo yet. In
an existing repo, skim its `README.md` and `CLAUDE.md` so the brief doesn't contradict them.

## Step 2 — Write `brief.md`

One page at most. Seven sections, each a few lines:

- **Problem** — what is wrong or missing today, and for whom.
- **Audience** — who uses the result and what they already have.
- **Appetite** — how much time this is worth (a budget the scope fits into, not an estimate).
- **No-gos** — what is deliberately out, so a later step doesn't build it.
- **Rabbit holes** — the risky unknowns, each with how the project will de-risk it.
- **Success criteria** — observable outcomes that mean done.
- **Assumptions** — every unknown the user hasn't settled, one line each, saying what
  you assumed so a later step can revisit it.

Write the first draft from what you have: guess where you must and list each guess under
Assumptions. On a revision, start from the newest draft and keep what it settled.

## Step 3 — Submit a draft, then wait

`output` is a JSON string per `output.schema.json`:

```json
{
  "slug": "space-game",
  "files": [{ "path": "docs/projects/space-game/brief.md", "content": "# Space game\n\n## Problem\n…" }],
  "summary": "Brief for a browser space shooter; assumes desktop browsers and a 2-week appetite."
}
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__submit_replan_request,mcp__outpost__submit_journal", max_results: 3 })
mcp__outpost__submit_step_draft({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

Then ask, in the conversation, only what the user alone can settle — a few questions at a
time, each about **scope** (what's in or out), **audience** (who it's for) or **appetite**
(how much time it's worth). Anything else — platform, stack, art style, controls, naming —
you decide and list under Assumptions. With more candidates than you can ask at once, ask
first the ones that most change what gets built.

After every answer or change the user asks for, revise the brief and submit a new draft.
Never call `submit_step_output` and never say the brief is finished: the user's Approve ends
the step.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "project.shape", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "shaped" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
