---
name: project.spike
description: Answer one risky question of a project (docs/projects/<slug>/) with evidence by building a time-boxed throwaway prototype in its own worktree, then report the answer, a confidence and the evidence (a measurement, a screenshot, a log), write it to spikes/<id>.md and resolve the risk in the project map. Inputs are slug, the question and time_box_min (5-120), plus the risk id it answers and context. Plan it as an action step with a writable workspace on a throwaway branch like spike/<slug>-<short-question>. The prototype is never committed, pushed, put in a PR or merged, and the worktree and its branch are deleted when the job completes. An answer it can't reach within the box comes back partial or unanswered, never extrapolated. For a question only the user can judge by looking or trying, use project.explore.
outpost:
  kind: action
  category: project
  side_effects: worktree-edit
  runner: claude
  permissions: [read, pull, edit]
  timeout_sec: 7800
  retries: 0
  project_model:
    levels: []
    gate: none
  writes: ["{folder}/spikes/*.md"]
---

# project.spike

Answer one risky question with evidence before anything is built for real. The prototype is
throwaway: it never leaves this machine. Never commit, push, open a PR, merge or call
`submit_write_draft`, and never ask for any of them. The worktree and its branch are deleted
when the job completes. Code worth keeping is rebuilt properly by a later `code.orchestrate-pr`
step that reads your answer. The answer itself outlives the job in `spikes/<id>.md`, and
`project.structure` cites it in the ADR it bears on.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
date +%s
```

Keep the `date +%s` reading: it is the start of the time box.

```
ToolSearch({ query: "select:mcp__outpost__submit_step_output,mcp__outpost__query_project_map,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 4 })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder, `docs/projects/<slug>/`. |
| `question` | yes | The one risky question to answer. |
| `time_box_min` | yes | Minutes for the whole spike, building and reporting included. |
| `risk` | no | The map's risk id this answers, e.g. `R2`. |
| `context` | no | What the planner knows: why it's risky, what has been ruled out, constraints. |

`workspace.kind` must be `writable`. Otherwise fail the step with `submit_step_failed`:
"project.spike needs a writable throwaway workspace".

Read `brief.md` and `architecture.md` under `docs/projects/<slug>/`, and `decisions/*.md` when
present, taking each file's newest copy from a `previousSteps` `files[]` entry before the
checkout; `query_project_map {query: "entity", id: "<risk>"}` shows the risk. A spike usually
runs before `project.structure`, so there is no stack decision yet: the question is what it will
be decided on, and you pick whatever prototype answers it fastest. When an accepted ADR does
exist, it constrains the prototype unless the question is about that ADR.

## Step 2 — Frame

Before building anything, write down:

- the question as a claim that evidence can prove false ("the canvas holds 60 fps with 500
  sprites on a 2020 laptop", not "is canvas fast enough");
- the evidence that settles it and the threshold that decides it.

One question only. A second risky question you run into goes in `follow_ups`, not into this
spike.

## Step 3 — Build the smallest thing that produces the evidence

- A worktree with no `node_modules` needs its dependencies first: `npm ci`, or `npm install`
  when there is no lockfile. A repo with no `package.json` gets one written before anything
  runs.
- Make every change with `Edit` / `Write`, inside the worktree only, and never `cd`.
- Run code through the repo's entrypoints: `npm run <script>`, `npm test`, and the other
  runners the `edit` group allows. Bare `node` and `tsx` are denied and `npx` is allowed only
  as `npx tsc --noEmit`, so a throwaway script goes behind a `package.json` script in the
  worktree.
- A page to look at: nothing in your grant can kill a process, so the server stops itself.
  Write a small server script that ends with `setTimeout(() => process.exit(0), 5 * 60e3)`,
  run it from a `package.json` script (`"spike:serve": "node spike-serve.mjs"`), and start
  that with the Bash tool's background mode. `timeout` isn't installed on macOS. Capture the
  page with `outpost-screenshot <http://localhost…>` and cite it as `/api/screenshots/…`
  (`~/.outpost/actions/SHARED-screenshots.md`).
- A measurement records the exact command and its raw output. A log records the lines that
  matter, not a summary of them.

## Step 4 — Keep to the box

Run `date +%s` before each new experiment. When less than a tenth of the box is left (or 3
minutes, whichever is more), stop building and report.

Report only what the evidence shows. An answer you didn't reach is `partial` or `unanswered`,
with what you tried and what is still open. Never extrapolate from a trend you didn't measure
to the threshold you didn't reach.

## Step 5 — Report

Write `docs/projects/<slug>/spikes/<id>.md` — `<id>` is the risk id when there is one (`R2`),
else a short kebab name — with the question, status, answer, confidence, the evidence (commands
with their raw output, screenshots inline), and the follow-ups. When `risk` is set and the
status is `answered`, resolve it: `{op: "upsert", kind: "risk", id: "<risk>", fields:
{resolvedBy: {kind: "spike", ref: "spikes/<id>.md"}}}`. A partial or unanswered spike leaves the
risk open.

`output` is a JSON string per `output.schema.json` — the answer plus the file and the op, which
the daemon turns into the step's `files[]`:

```json
{
  "question": "Does the canvas hold 60 fps with 500 sprites?",
  "status": "answered",
  "answer": "Yes at 500 (59-60 fps); it drops to 41 fps at 2000.",
  "confidence": "medium",
  "evidence": [
    { "kind": "measurement", "source": "npm run spike:fps -- 500", "summary": "median 59.8 fps over 600 frames" },
    { "kind": "screenshot", "source": "/api/screenshots/1795812345678-3fa9c01b.png", "summary": "500 sprites, fps overlay" }
  ],
  "branch": "spike/space-game-canvas-fps",
  "elapsed_min": 38,
  "discarded": true,
  "follow_ups": ["Does WebGL change the 2000-sprite number?"],
  "files": [{ "path": "docs/projects/space-game/spikes/R2.md", "content": "# R2 — …" }],
  "ops": [{ "op": "upsert", "kind": "risk", "id": "R2", "fields": { "resolvedBy": { "kind": "spike", "ref": "spikes/R2.md" } } }]
}
```

- `status`: `answered`, `partial` or `unanswered`. Anything but `unanswered` cites at least
  one piece of evidence.
- `confidence`: `high` only when the evidence meets the threshold directly; `low` when it
  rests on a proxy.
- `branch` is `workspace.branch`, `elapsed_min` comes from your two `date +%s` readings, and
  `discarded` is always `true`.

```
mcp__outpost__submit_step_output({ jobId: "<jobId>", stepId: "<stepId>", output: "<the JSON string>" })
```

An unanswered question is a result, not a failure. Use `submit_step_failed` only when the
spike couldn't run at all.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({
  action: "project.spike", jobId: "<jobId>", stepId: "<stepId>",
  outcome: "answered" | "partial" | "unanswered" | "blocked",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, a missing or ambiguous envelope field,
anything you had to work around. Name the exact command or field. Skip it when the run was
unremarkable.
