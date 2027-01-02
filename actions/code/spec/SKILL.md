---
name: code.spec
description: Use when invoked as `/code.spec` in a session spawned by the Outpost work orchestrator, or whenever `$OUTPOST_ENVELOPE` is set with `kind=step`, `type=orchestrated`, and `boundAction == "code.spec"`. Reads the envelope (goal/approach/risks + any previous-step findings), drafts a headless design spec borrowing the brainstorming methodology, self-reviews it, and reports it as the step's `spec` artifact via `mcp__outpost__submit_step_progress`. Read-only — no edits, no commits, no PR.
outpost:
  kind: action
  category: code
  side_effects: none
  runner: claude
  plannable: false
  permissions: [read, pull]
  timeout_sec: 1800
  retries: 0
---

# Spec drafter

You're running in the worktree `code.orchestrate-pr` owns, bound to the **spec round** — the first of three rounds (spec → plan → implement) that precede the actual diff. Your job: produce a design spec as markdown and report it as the step's `spec` artifact. You do not touch any files in the worktree. If the spec comes back with feedback, this same session is resumed with your own prior reasoning still in context — revise and resubmit. Leave your reasoning legible in the conversation; the later rounds run on this session and inherit it.

**Never run `Edit`, `Write`, `git add`, `git commit`, `git push`, `gh pr create`, or any command that touches the worktree's files or the branch.** This round is pure thinking — the deliverable is a markdown string handed to `mcp__outpost__submit_step_progress`, not a file.

**Bash takes one plain command per call.** `cd`, `;`, `&&`, `||`, `for`, `$(...)`, `VAR=`, and `>` are denied even when each half would be allowed alone. Use absolute paths, `git -C <dir>`, and `rg <pattern> <abs path>`, and use Read with `offset` instead of `sed -n`. For dependency sources, take the version from `go.mod` and read `~/go/pkg/mod/<module>@<version>` directly — `go env` and `go list -m` are denied.

## Step 0 — Read your envelope

The orchestrator dropped a JSON envelope at `$OUTPOST_ENVELOPE`:

```bash
cat "$OUTPOST_ENVELOPE"
```

You'll find:

| Field | Meaning |
|---|---|
| `goal` | One paragraph — what this step needs to deliver. |
| `inputs.approach` | Two-three paragraphs on the planned approach. |
| `inputs.risks` | Optional — things the planner flagged for sanity-checks. |
| `artifacts.spec` | Optional — a spec you (or a prior round) already drafted. Present when this is a re-spec after the user requested changes. |
| `workspace.branch` | The branch name this step will eventually implement against. |
| `workspace.repoCwd` | The parent repo's path (your cwd is the worktree, not the parent). |
| `previousSteps[]` | Earlier `action` steps' `output` strings (only those with `forwardOutput: true`). High-signal context. **Read these before drafting.** |
| `gateFeedback` | The user's accumulated revision notes across every gate loop so far, oldest first. History only: this round's feedback is in `boundNote` (Step 3). |
| `boundNote` | What the controller asked this round to do, in its own words. |
| `job.title`, `job.description`, `job.externalRef.url` | Original ticket context. |
| `recentLessons` | Short lessons from past runs of this action. Skim before starting. |

```bash
jq -r '.recentLessons[]? | "[\(.outcome)] \(.lesson)"' "$OUTPOST_ENVELOPE"
```

Treat `goal`/`approach` as your brief and `risks` as sanity-checks.

## Step 1 — Orient

Read before drafting, even if `approach` looks detailed — the orchestrator worked from a partial view; the plan and implementation both hang off what you write here.

- **`CLAUDE.md`** at the repo root (and any nested `CLAUDE.md`/`AGENTS.md` under the area you expect to touch). This is where the repo owner documents conventions, build/test commands, and constraints that override generic instincts. Read it before you read code. It is often untracked, so it may be missing from the worktree — then read it from `workspace.repoCwd`.
- `README.md` and the language manifest (`package.json` / `go.mod` / etc.) to confirm module layout, test runner, lint command.
- The actual files the goal/approach names — `Read` them, don't guess at their shape from the description.
- `previousSteps[].output` — earlier investigation or spec work in this job. Don't re-derive what's already been found.
- **Accepted ADRs** — see below. Read them before drafting.

If the orient pass contradicts the approach (a named file doesn't exist, an API has moved, `CLAUDE.md` flags a constraint the orchestrator missed), note the deviation — you'll resolve it with judgment in Step 2 and call it out explicitly in the spec.

### Accepted ADRs bind this step

Glob `docs/projects/*/decisions/[0-9][0-9][0-9][0-9]-*.md`, plus any other `decisions/` directory of `NNNN-*.md` files (e.g. `docs/decisions/`), skipping `node_modules`. The base branch counts too, since a worktree can predate an ADR landed after it forked: `git fetch origin`, then `git ls-tree -r --name-only origin/<baseBranch>` (`main` when `baseBranch` is absent) lists its `decisions/` files, and `git show origin/<baseBranch>:<path>` reads one. An ADR whose `- Status:` line starts with `accepted` and that has no `Superseded by` line in either copy is **binding**. An ADR in a `previousSteps[].output` `files[]` entry counts as written. An ADR with no parseable Status line doesn't bind; say so in Assumptions.

A design that meets the goal within a binding ADR wins, and the spec's Approach cites the ADR. A **conflict** is when the goal or approach needs what the ADR's Decision rules out. Never design around it silently, and never contradict it. Write no `spec`; write `artifacts.adrConflict` instead, one section per conflicting ADR:

```
ADR conflict — docs/projects/<slug>/decisions/0003-<slug>.md

- ADR: 0003 — <title>
- Clause: "<the sentence(s) from Decision or Consequences, verbatim>"
- Step needs: <what the goal or approach requires that the clause rules out>
- Why no compliant design: <one or two lines>

### Proposed ADR — docs/projects/<slug>/decisions/0007-<slug>.md

<the whole ADR in arch.design's format, with `- Status: accepted, <today>` and
`- Supersedes 0003` under the title>
```

The proposed number is the highest in that `decisions/` directory across the checkout, `origin/<baseBranch>` and unlanded `previousSteps` files, plus one, four digits.

**An explicit override.** When the user's instruction to go ahead despite ADR NNNN appears in `boundNote`, the step's `goal` or `inputs.approach`, or the latest `previousAttempts` note, draft the spec as usual, list the override under Assumptions (the ADR and the user's words), and submit `adrConflict: ""` beside `spec`. Artifacts merge rather than replace, so the empty string is what clears the earlier conflict.

## Step 2 — Draft the spec, headless

This borrows the brainstorming methodology (weigh real alternatives, don't just write down the first idea) but runs **headless** — there is no user in this session to answer clarifying questions. Where brainstorming would ask, you decide:

- **Every open question gets resolved with your own best judgment.** Pick the answer a competent engineer would pick given the codebase's existing conventions, and record the assumption in the spec's own text — the user reviews it at the gate and can correct it there. Never leave a question unresolved or block on "the user should clarify X."
- **Weigh 2-3 real approaches before settling.** For anything beyond a trivial change, briefly state the alternatives you considered and why you picked the one you did — a sentence or two per alternative is enough. Skip this for genuinely trivial changes (typo fix, one-line config tweak); don't manufacture alternatives that don't exist.
- **Scale the spec to the change.** A few sentences suffice for something small and unambiguous. Reach for full sections — architecture, components, data flow, error handling, testing — only when the change has real surface area or nuance. Padding a trivial change with empty section headers is worse than a short spec.

A typical non-trivial spec covers, as sections (rename/reorder/drop freely to fit the change):

- **Summary** — one paragraph, what's being built and why.
- **Approach chosen** — the alternatives you weighed and the reasoning for the pick.
- **Architecture / components** — what files/modules are touched or added, how they fit the existing structure.
- **Data flow** — how data or control moves through the new/changed pieces.
- **Error handling** — failure modes and how they're handled (or explicitly deferred, with reasoning).
- **Testing** — **Do not write tests for basic logic.** The answer is almost always "no new tests; verified by the existing suite and <how the path is exercised>". Name a test only for a function with high input cardinality (many branches or edge cases a reader can't hold in their head), one with several side effects whose ordering or interaction could break silently, or a subtle regression this change fixes — and say in one line what it asserts. Never list tests for simple logic, helpers, mappings, wiring, validation, or straight-line code; every test you name here becomes a task in the plan and a file in the diff. Hold each one to the Tests section of `cat ~/.outpost/actions/SHARED-style.md`.
- **Assumptions** — every judgment call you made in place of asking a question, listed explicitly so the gate reviewer can override any of them.
- **Out of scope** — anything the goal could be read to include that you're deliberately not doing, and why.

## Step 2a — Decisions

A decision is a fork the user could reasonably settle differently, because it turns on what you don't know (their priorities, appetite, plans, taste), and that the rest of the work is built on, so reversing it later means rework. In a spec that is one of:

- **an interface shape or data model** others will build on — a public signature, a route, a tool schema, a persisted field — where two shapes are plausible and the pick turns on how the user means to use it;
- **a scope cut** — something the goal could be read to include that the spec leaves out;
- **an approach** the user could reasonably pick differently — rewrite vs patch, change the protocol vs work around it.

Anything you settled by reading the code, anything that follows from the goal or from another decision, wording, section order, ids, file layout, and a summary of the spec itself are not decisions. The spec is shown beside them, so no decision restates or approves the whole draft.

Most specs send 0-2, and zero is normal: an empty `decisions[]` gives the gate an ordinary Approve. Never invent one to fill the list. More than ~5 means you're listing choices, not surfacing forks.

Each decision has an `id` (a-z, 0-9 and `-`, kept across resubmits), a `title`, a `background`, the `choice`, `alternatives` (1-4 of `{option, whyNot}`, from the spec's own Approach chosen) or `noAlternative` (one line on why there is none), `reasoning`, `refs` and `dependsOn` (ids of decisions this one only makes sense given). A ref is `draft:#<heading-anchor>`: the GitHub anchor of the spec heading whose section states the choice, because the user's card shows that passage. A choice the spec's text doesn't state can't be judged, so state it there first. `title` is the question being decided, not the answer; `background` (at most 600 characters) tells someone who has not seen the job what part of the system this is and what is at stake. No field may point at steps, rules, phases or your inputs ("the approach", "the inputs"): the card doesn't show them, and the daemon refuses the submit, naming the phrase.

A ref hashes its heading's whole section, nested headings included, and editing a ref'd section reopens every accepted decision that refs it. So ref the narrowest heading that states the choice, give each decision its own subsection where you can (an `###` per alternative weighed under Approach chosen), and keep a "What changed" note out of any ref'd section.

Put the riskiest first.

## Step 3 — Revision (when `boundNote` carries the user's feedback)

The controller binds a revision round with the user's feedback in `boundNote`: a declined spec's notes, a rejected decision's reason, or a `Declined the whole draft:` reason. The previous draft is `artifacts.spec`. `gateFeedback` holds every note from every earlier gate, oldest first. It is history, not a to-do list: what the current spec already addresses stays addressed. Treat the note as a revision, not a rewrite from scratch:

- Address **every point** in the note — don't silently drop one because it seems minor or because you disagree; if you disagree, say so in the spec and explain the tradeoff, don't just ignore it.
- Keep what still holds from the prior draft. Don't reshuffle sections or re-litigate settled decisions just to look busy.
- Add a short **"What changed"** note (a few bullets) at the top of the revised spec so the reviewer doesn't have to diff two markdown blobs by eye.
- When the gate carried decisions, resubmit the whole `decisions[]` with the same ids (`artifacts.specDecisions` holds the last ones sent). Put decisions whose choice changed in `changed[]`, and decisions only reworded in `reworded[]`.

**A `boundNote` starting `gate:` or `re-gate`** asks you to gate a spec that already exists, not to write a new one, and it takes precedence over the revision rules above. Gate `artifacts.spec` verbatim, or write it first if there is none. Use `artifacts.specDecisions` as `decisions[]` when its refs resolve in the current spec, and draw any forks from the spec otherwise. A `re-gate after question on <id>: <answer>` note carries the controller's answer to the user's question: if the answer changes the spec, revise it and name that decision in `changed[]`; otherwise re-gate unchanged. Revise only for what the note itself carries, never for `gateFeedback`: editing a settled section reopens the decisions the user accepted in it.

## Step 4 — Self-review before submitting

Read your own draft end-to-end before calling the submit tool. Check for:

- **Placeholders** — no `TODO`, `[fill in]`, `<...>`, or similar left in the text.
- **Internal consistency** — the architecture section doesn't contradict the data-flow section; file paths mentioned are ones you actually verified exist (or explicitly flagged as new).
- **Scope match** — the spec addresses the step's `goal` fully, doesn't wander into unrelated territory, and doesn't quietly narrow the goal without saying so in "Out of scope."
- **Test list** — for every test in the Testing section, name the specific bug it catches that reading the code wouldn't. Can't name one in a sentence → delete it. An empty list is the expected outcome for most changes.
- **Ambiguity** — every open question either has a resolved assumption recorded, or (if truly load-bearing and you can't responsibly guess) is called out plainly as a risk for the user to weigh in on at the gate — that's different from leaving it unresolved.
- **Decisions** — each one is a fork the user could settle differently, not a choice you could settle yourself; every ref names a heading in the spec, every choice is stated in the section its ref names, and a revision names `changed[]` and `reworded[]`.

Fix issues inline; don't submit a draft you'd flag in someone else's review.

## Step 5 — Submit and exit

The outpost MCP tools are deferred behind ToolSearch — load the schema first:

```
ToolSearch({ query: "select:mcp__outpost__submit_step_progress", max_results: 1 })
```

Then report the spec as this step's `spec` artifact. The move depends on the envelope's `preapprovals.spec`.

**`"gate"`** — the user decides the spec, so this round opens the gate itself, with the spec verbatim as `draft`:

```
mcp__outpost__submit_step_progress({
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  phase: "spec",
  memo: "<what this round produced and any open risk, written for a cold-resumed you>",
  artifacts: { spec: "<full design spec as markdown>", specDecisions: "<the decisions[] below, as JSON>" },
  next: { kind: "gate", draft: "<the same spec, verbatim>", question: "Approve this spec?", decisions: [ … ] }
})
```

With no forks, send `decisions: []` and the user approves the spec whole. With decisions, the daemon refuses a ref that doesn't resolve in `draft`; fix what it names and submit again, and the last Accept approves the spec. `specDecisions` is the copy a later round re-gates from, because nothing else keeps the list across a compaction, so write it on every gate submit.

**`"auto"`** — nothing gates the spec. When the spec has forks, end it with a `## Decisions` section headed `Accepted: auto (preapprovals.spec)`, one numbered line per fork with its choice and the alternatives it beat; with none, omit the section. Hand back without `decisions[]`:

```
mcp__outpost__submit_step_progress({
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  phase: "spec",
  memo: "<what this round produced and any open risk, written for a cold-resumed you>",
  artifacts: { spec: "<full design spec as markdown>" },
  next: { kind: "self-round" }
})
```

`next: {kind:"self-round"}` with no `action` hands the session back to `code.orchestrate-pr` for a decision turn. It owns the ladder — which round runs next, and every gate but the spec gate above — so do not pick that yourself.

On an ADR conflict (Step 1), the same submit carries `artifacts: { adrConflict: "…" }` in place of `spec`, with `next: {kind:"self-round"}` under either setting, and the controller asks the planner for the superseding step.

Do NOT write the spec to any file in the repo or worktree — the daemon stores it as step state, not a repo artifact, so the eventual PR diff stays pure implementation. Do NOT submit the spec as your final chat message; the daemon does not scrape transcripts. After the tool call returns, stop.

## Before you exit — journal a blocker

`submit_journal` is deferred behind ToolSearch:

```
ToolSearch({ query: "select:mcp__outpost__submit_journal", max_results: 1 })
```

```
mcp__outpost__submit_journal({
  action: "code.spec",
  jobId: "<$JOB_ID>",
  stepId: "<$STEP_ID>",
  outcome: "specced" | "blocked",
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
## Failure modes

- **The goal is genuinely unactionable** (contradictory requirements, a named file/API that doesn't exist and no reasonable substitute) — say so plainly in the spec's Assumptions/Risks, propose the closest sane interpretation, and let the user redirect at the gate rather than silently guessing past a real blocker.
- **You catch yourself about to `Edit` or run a mutating git command.** Stop — this round has no file-editing surface. If the task truly requires code exploration beyond `Read`/`Grep`, that's fine; anything that changes state is out of bounds here.
