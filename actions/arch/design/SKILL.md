---
name: arch.design
description: Legacy — kept only for jobs planned before the project map; new planning uses project.structure, project.review and project.elaborate. Decide a project's architecture for docs/projects/<slug>/ — architecture.md (C4 context and container views in d2, key interfaces and where each lives, ≤ ~150 lines), ADRs in decisions/ numbered on from the highest existing one (always one for the stack choice, naming at least two alternatives and why each lost), and fitness functions as plain-sh checks under scripts/fitness/ run by a .github/workflows/fitness.yml it creates, so violating one fails CI. Reads brief.md (required) plus features.json, DESIGN.md, ux-flows.md, gameplay.md and any arch.spike answers, citing each spike in the ADR it bears on. Conversational — the user talks to it in the step and approves the architecture, so it asks what only the user can settle in the conversation. Read-only — the files come back in the output for a later code.orchestrate-pr step to commit.
outpost:
  kind: action
  category: arch
  side_effects: none
  runner: claude
  permissions: [read, pull]
  timeout_sec: 1800
  retries: 0
  plannable: false
  conversational: true
---

# arch.design

Decide the architecture every milestone of the project builds against, and make it binding:
the decisions as ADRs, the rules they imply as checks CI runs. Read-only: never edit, never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder-legacy.md
cat ~/.outpost/actions/SHARED-d2-diagrams.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 4 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder, `docs/projects/<slug>/`. |
| `context` | no | Constraints the planner knows: hosting target, must-use tech, team skills, budget. |

Take each file's newest copy (a `previousSteps` `files[]` entry, else the checkout):

- `brief.md` — required. Without it, fail the step with `submit_step_failed` naming
  `docs/projects/<slug>/brief.md`.
- `features.json`, `DESIGN.md`, `ux-flows.md`, `gameplay.md` — when present, they say what the
  architecture has to carry. They don't add scope.
- `architecture.md` and every `decisions/*.md` — the checkout's `docs/projects/<slug>/decisions/`
  plus any `previousSteps` `files[]` entries under it. The highest number among them is where
  numbering continues.
- Every `arch.spike` output in `previousSteps`: its `question`, `status`, `answer` and
  `evidence`. The spikes run before this step so the decisions they bear on are made with
  evidence, not instead of it.
- The repo itself: the manifest, the source layout, `.github/workflows/` and `scripts/fitness/`
  (`git ls-files`, `ls`). Code that already exists is a constraint, not a suggestion.

An earlier `arch.design` output in `previousSteps`, or your own `previousAttempts[].lastDraft`,
makes this run a **revision**: start from the newest copies of its files and keep what they
settled (*Conversational authoring* in the shared doc).

## Step 2 — Decide

**The stack.** Weigh at least three real candidates against the brief's appetite, platform,
no-gos and what the features need. In a repo with code, the incumbent stack is always one of
them. WebSearch and WebFetch are there for a library's current version, maintenance or licence;
don't pick from memory what a minute of reading would settle. The choice is always an ADR,
never only a section of `architecture.md`: it is the decision a later step is most tempted to
override.

**An accepted stack ADR already in `decisions/` stands.** Don't weigh the stack again unless
the brief or the existing code now contradicts it. Only then write a new stack ADR that
supersedes it (below). Either way, the stack ADR that stands is listed in `adrs`.

**The other binding decisions** — persistence, rendering approach, deployment target, a
layering rule — get an ADR each, but only those a later step could plausibly contradict. Two to
five new ADRs this run, not one per opinion. A re-run whose decisions all still stand writes
only the ones that changed, possibly none.

### ADRs

```markdown
# 0001 — Stack: Vite + TypeScript, no framework

- Status: accepted, 2026-11-29

## Context

- <the forces: from the brief, the features, the existing code>

## Decision

- <what was chosen, in one or two lines>

## Alternatives

- <candidate> — <the specific reason it lost>
- <candidate> — <the specific reason it lost>

## Consequences

- <what this makes easy, what it makes hard, what it rules out>
```

- At most ~40 lines each.
- A decision a spike bears on cites it under Context: the question, its `status`, and the
  evidence's `source` and `summary`. The spike's code is deleted with the job, so this is where
  its answer survives. A `partial` or `unanswered` spike is a risk the ADR names, and the
  decision it bore on is the one a failure would cost least to reverse.
- Numbering continues from the highest existing number (`0001` when there are none), four
  digits, and never renumbers. The file name is `NNNN-<kebab-title>.md`.
- A decision that changes an accepted ADR gets a new ADR. The old one goes into `files[]`
  byte for byte, with only a `- Superseded by NNNN` line added under its Status line.
- On a revision run, an ADR this action wrote earlier in the same chain, not yet landed, is
  revised in place under its own number.

## Step 3 — Write `architecture.md`

At most ~150 lines; count them. Use the real module names where code exists and the planned
paths where it doesn't.

- A one-line title and a two-sentence overview.
- `## Context (C4 level 1)` — a d2 block: the system as one box, its users, the external
  systems it talks to.
- `## Containers (C4 level 2)` — a d2 block: the runnable units (client, API, database,
  worker, static site, game loop) and what moves between them.
- `## Key interfaces` — a table: interface, between, shape, where it lives (path).
- `## Stack` — one line and a link to the stack ADR.
- `## Decisions` — a link to each ADR.
- `## Fitness functions` — a table: check path, the rule, what violates it.

Both C4 views are always drawn; the "when to draw" rules in `SHARED-d2-diagrams.md` are about
plan diagrams and don't apply here. Its node, naming and edge-label rules do. No C4 level 3 or 4.

A container view, for example:

```d2
direction: right
browser: Browser {shape: person}
client: "client (src/ui/)"
core: "game core (src/core/)"
store: "localStorage" {shape: cylinder}
browser -> client: input
client -> core: commands
core -> client: state snapshot
core -> store: save
```

## Step 4 — Write the fitness functions

One to five checks, each enforcing a rule from an ADR or `architecture.md`: an import
direction between layers, a forbidden dependency, a file-size ceiling, a required file, no
secrets committed. A rule no check can test with a grep stays prose.

Each check is `scripts/fitness/<kebab-name>.sh`:

- Plain `sh`, using only `git ls-files`, `grep`, `find`, `wc`, `awk`, `xargs` (`-r` allowed)
  and `test` — it needs nothing installed, so it runs on the first commit.
- A first-line comment names the rule and its ADR.
- On a violation it prints the offending paths to stderr and exits 1; otherwise it exits 0.
- It passes on an empty tree: a guarded directory that doesn't exist yet is not a violation.
- It runs from the repo root as `sh scripts/fitness/<name>.sh`. `files[]` carries no
  executable bit, so nothing may depend on one.

```sh
# Rule (ADR 0002): nothing under src/core/ imports from src/ui/.
hits=$(git ls-files -- 'src/core/' | xargs -r grep -l -E "from ['\"](\.\./)+ui/")
if [ -n "$hits" ]; then
  echo "src/core imports src/ui (ADR 0002):" >&2
  echo "$hits" >&2
  exit 1
fi
```

The checks run in CI from `.github/workflows/fitness.yml`, always this shape:

```yaml
name: fitness
on: [push, pull_request]
jobs:
  fitness:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - name: Fitness functions
        run: |
          status=0
          for f in scripts/fitness/*.sh; do
            echo "== $f"
            sh "$f" || status=1
          done
          exit $status
```

- A repo with no `.github/` gets it created; assume no CI exists.
- `files[]` always carries `fitness.yml`, even when the repo already has this exact file. An
  existing `fitness.yml` of any other shape is replaced with this one, and `summary` says so.
- Never touch another workflow, `package.json` or any other file outside the folder. The only
  paths allowed outside `docs/projects/<slug>/` are `scripts/fitness/*.sh` and
  `.github/workflows/fitness.yml`.

For each check, write in `fitness[].violation` one concrete edit that makes it exit 1 — "add
`import { button } from '../ui/button.js'` to `src/core/state.ts`" — so the acceptance
evaluator can make it on a branch and show CI going red.

## Step 5 — Check, submit a draft, then wait

Before submitting, check each of these and fix what fails:

- `architecture.md` is within ~150 lines and each ADR within ~40.
- New ADR numbers run on from the highest existing one with no gaps; no landed ADR (one
  already in the checkout) changed beyond a `Superseded by` line.
- The stack ADR that stands names at least two alternatives, each with the reason it lost.
- Every check in `fitness` has its file in `files[]`, and `fitness.yml` runs it.
- Every `files[]` path is one `output.schema.json` allows.

`output` is a JSON string per `output.schema.json`:

```json
{
  "slug": "space-game",
  "files": [
    { "path": "docs/projects/space-game/architecture.md", "content": "# Space game — architecture\n…" },
    { "path": "docs/projects/space-game/decisions/0001-stack-vite-typescript.md", "content": "# 0001 — Stack: Vite + TypeScript, no framework\n…" },
    { "path": "docs/projects/space-game/decisions/0002-core-never-imports-ui.md", "content": "# 0002 — The game core never imports the UI\n…" },
    { "path": "scripts/fitness/core-no-ui-imports.sh", "content": "# Rule (ADR 0002): …" },
    { "path": ".github/workflows/fitness.yml", "content": "name: fitness\n…" }
  ],
  "summary": "Vite + TypeScript, no framework; the core/UI split is enforced by one fitness check.",
  "adrs": [
    { "id": "0001", "title": "Stack: Vite + TypeScript, no framework", "path": "docs/projects/space-game/decisions/0001-stack-vite-typescript.md" },
    { "id": "0002", "title": "The game core never imports the UI", "path": "docs/projects/space-game/decisions/0002-core-never-imports-ui.md" }
  ],
  "fitness": [
    { "path": "scripts/fitness/core-no-ui-imports.sh", "rule": "src/core/ never imports src/ui/ (ADR 0002)", "violation": "add `import { hud } from '../ui/hud.js'` to src/core/state.ts" }
  ]
}
```

```
mcp__outpost__submit_step_draft({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

A d2 block that doesn't render comes back as the call's error, naming the failure, and the
draft isn't stored: fix the source and submit again.

Then ask, in the conversation, only what the user alone can settle: a mandated platform or
language, a hosting or budget constraint, an online/offline requirement the brief leaves
open. Decide everything else in an ADR, and say in it what you assumed.

After every answer or change the user asks for, revise, re-run the checks above and submit a
new draft. When the problem is in `brief.md`, `features.json` or a design file, call
`submit_replan_request` naming the file, what is wrong and the change you suggest, per the
shared doc. Never call `submit_step_output` and never say the architecture is finished: the
user's Approve ends the step.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "arch.design", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "designed" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
