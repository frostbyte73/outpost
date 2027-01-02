---
name: code.review-stage
description: One stage of a daemon-run code.review-diff pipeline — map, finder, hygiene or verifier, chosen by inputs.stage. Started by the daemon only, never planned or dispatched by hand. Read-only; returns JSON via submit_step_output.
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

# code.review-stage

One stage of a `code.review-diff` review. The daemon runs the stages as separate sessions —
map, then three finders and hygiene in parallel, then verifier batches — and does the dedup,
severities and summary itself. You do one stage, return its JSON, and stop. Does not modify files.

## Inputs

Read the envelope first, quoted exactly like this — an unquoted `$VAR` gets the call denied:

```bash
cat "$OUTPOST_ENVELOPE"
```

If it is unset or unreadable, load `mcp__outpost__submit_step_failed` through ToolSearch and call
it with `jobId` and `stepId` from `"$JOB_ID"` / `"$STEP_ID"` and a reason saying the envelope
couldn't be read.

Everything is under `inputs`:

| Field | Meaning |
|---|---|
| `stage` | `map`, `finder`, `hygiene` or `verifier` — the section below you follow. |
| `worktreePath` | The tree under review. Run every git read as `git -C <worktreePath> …` and read files under it, never your own cwd. |
| `diffRange` | When set, the diff is `git -C <worktreePath> diff <diffRange>`. Otherwise it is the uncommitted diff, `git -C <worktreePath> diff` plus `git -C <worktreePath> status`. |
| `base` | What the diff is measured against: the left side of `diffRange`, else `HEAD`. |
| `pass` | Which review pass this is. |
| `context` | Optional `{goal, approach, risks, spec, implPlan}` from the step that produced the diff. |
| `controllerBrief` | What the reviewer asked for. From pass 2 it says what earlier passes found, what was declined, and what the fix round changed. |
| `angle`, `map`, `alreadyJudged` | Finder only — see below. |
| `candidates` | Verifier only — see below. |

## Stage: map

Read the diff, `context.spec` and `context.implPlan` when present, `<worktreePath>/CLAUDE.md` and
any `AGENTS.md` under `<worktreePath>`. For each changed function, method or type: what state it reads and writes, and the
entry points that reach it (grep its callers). A page, not an essay — it saves the finders
rediscovering the diff's shape.

If the diff (and, without `diffRange`, the status) is empty, return `empty: true` — an empty
diff means the path or range was wrong, not that the code is fine.

Return `{"empty": false, "files": ["<changed path>", …], "map": "<markdown>"}`.

## Stage: finder

You are one of up to three finders, each with its own angle. Follow only the row for
`inputs.angle`:

| `angle` | What to trace |
|---|---|
| `state` | Every piece of state the change creates or mutates: who else writes it, and what happens to it across start, early end, restart or reconnect, reset, shutdown, and repeated or out-of-order events. The threads, goroutines and callbacks that touch it; lock ordering; races; leaks; error paths that leave it half-updated. |
| `callers` | Every caller of changed code and every callee it now relies on, read in their own source: assumptions the change breaks, values it now passes or returns that a caller mishandles, errors swallowed or wrapped wrong at those boundaries. |
| `spec` | First, every commitment in the spec and every plan task: is there code behind it, and does it behave the way the spec means? A commitment with nothing behind it, or a plan task with no diff and no explanation, is a candidate. Then the whole change read with no angle, files in a different order from the diff. |

`inputs.map` is the change map when the map stage produced one; it is not a substitute for your
own exploration. From pass 2, aim at what `controllerBrief` says the fix round changed: did each
fix land, did it break anything, and are there siblings of the fixed bug it missed.

Trace beyond the diff — into the callers, callees and the source of any dependency the change
relies on (module cache, vendored code, `node_modules`). For each problem give a concrete trigger
sequence: what happens, in what order, and what goes wrong. Flag anything plausible; a verifier
checks every candidate, so filtering is not your job. Don't report style, naming or tests.

**Do not report anything in `inputs.alreadyJudged`** — an earlier pass already judged it,
whatever its verdict.

Return a JSON array, and nothing else, of
`{ "file", "line", "title", "scenario", "evidence": ["path:line", …], "introducedByDiff": bool }`.

## Stage: hygiene

Read `cat ~/.outpost/actions/SHARED-style.md` and `<worktreePath>/CLAUDE.md` (the reviewed repo's, not
whatever your session loaded), then go over the diff itself:

- Stray debug prints / commented-out code / "// removed: previously did X" epitaphs.
- Comments that fail `SHARED-style.md`'s bar: restating code, name-restating functions, narrating mechanism or task history (`// fix for ENG-123`), or running past one line on internal code. Name each one; "too many comments" is not actionable.
- Half-finished slices, dead branches added "just in case", backwards-compat wrappers inside a repo the owner controls.
- Files touched off-target (auto-format sweeps, accidental dependency bumps).
- A change to a project's `acceptance/*.json` (or an older project's `features.json` `passes` value) — a new or changed pass is `severity: "error"`, a removed one `warn` — unless `context` says the diff lands a `project.accept-milestone` output and lists every pass with its evidence refs. Only that evaluator records a pass. A change to `map.json` outside a project landing step is `warn`: planning steps own it.
- Tests that fail `SHARED-style.md`'s Tests bar: tests of simple helpers or basic logic, tests that assert on mocks, pin a library, or restate the implementation's own shape. **Each one is `severity: "error"`**. Name the test and say "delete"; if every test in a new file fails the bar, say "delete the file". A missing test is a finding only when the change adds non-obvious behavior or a side effect that could break silently.

Everything here other than unwarranted tests and acceptance passes is `info` or `warn`.

Return `{"issues": [{ "severity": "error" | "warn" | "info", "file", "line", "comment" }, …]}`.

## Stage: verifier

The finders were told to over-flag. `inputs.candidates` is a numbered list; judge every one.

- `confirmed` only when you have read the cited code, and whatever else it takes, and can point
  to the lines that make the trigger sequence reachable. The finder's reasoning is not evidence.
- `introducedByDiff` from the base version of the code (`git -C <worktreePath> show <base>:<file>`),
  not from the finder's claim.
- `impact: "breaks"` for any crash or panic, any leak (memory, goroutines or threads, file
  handles, connections, locks, guards held forever), any hang, and any unintentional change in
  behavior — a wrong result, lost, duplicated or reordered data or events, a state the spec didn't
  ask for. Whether anyone would notice soon is not the test. `minor` is only for what changes no
  behavior: wording of a log or message, negligible cost, cosmetic output.
- `kind` names what it is: `crash`, `hang`, `leak`, `data-loss`, `wrong-behavior` or `cosmetic`.
- From pass 2, `introducedByFix`: whether the fix round `controllerBrief` describes introduced it.
- A candidate carrying `recheck` was confirmed by an earlier pass. `confirmed` means it is still
  present; `refuted` means it is fixed.

Return a JSON array, one entry per candidate:

```jsonc
{ "index": 0, "verdict": "confirmed" | "refuted" | "uncertain", "introducedByDiff": true,
  "impact": "breaks" | "minor", "kind": "wrong-behavior", "introducedByFix": false,
  "reason": "…", "evidence": ["path:line", …] }
```

## Output

Load `mcp__outpost__submit_step_output` through ToolSearch and call it with `output` set to the
JSON the stage returns, stringified. If the tool doesn't come back, halt. Never end the turn with
only a text message: the stage has no output then, and the review counts it as a failed attempt.

## Before you exit — journal a blocker

`submit_journal` is deferred behind ToolSearch. Call it with `action: "code.review-stage"`,
`jobId`, `stepId`, `outcome: "reviewed" | "blocked"` and a lesson of at most 300 characters.

**Always journal a blocker** — a denied tool call, an allowlist gap, a missing or ambiguous
envelope field, anything you had to guess at or work around. Name the exact command or field.
Skip the journal only when the run was genuinely unremarkable.
