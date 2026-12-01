# The project folder

A project bigger than one PR keeps its shared memory in the repo it builds, at
`docs/projects/<slug>/`. It is the only memory a project's child jobs share, and it changes only
through PRs. The design is `docs/design/project-planning.md` in the Outpost repo.

## Levels

Planning goes breadth first. Each level covers the **whole** project at one depth; detail is
written only for the next milestone.

| Level | Answers | Written by |
|---|---|---|
| L0 Intent | Why, for whom, how much time it's worth, what's out, when to stop | `project.frame` |
| L1 Shape | Actors, 3-10 activities, screens or the core loop, containers, top risks, the milestone arc | `project.frame` |
| L2 Structure | Features under activities and in slices, navigation, components, interfaces, ADRs, design principles | `project.structure` |
| L3 Spec | One milestone: test steps, screen states, contracts, tuning, its brief — then its mockups | `project.elaborate`, `design.mockups` |

Never write deeper than your level. A planning step may change a shallower level, but only
with the user in the conversation and marked `upstream` (below).

## Files

| Path | Holds | Written by |
|---|---|---|
| `brief.md` | L0 prose: problem, audience, goals, appetite, no-gos, kill criteria. ≤ 1 page | frame (others upstream) |
| `map.json` | The tree: goals, actors, activities, screens, components, containers, interfaces, features, risks, milestones, prerequisites, concerns | **the daemon**, from your ops |
| `architecture.md` | L1-L2: C4 context and container views in d2, cross-cutting concepts. ≤ ~150 lines | frame, structure |
| `experience.md` | UI/game: experience goals, chosen look and its signature, design principles, navigation breadboard, `## Flows` (task flows, `SHARED-ux.md`). ≤ ~150 lines | frame, structure |
| `gameplay.md` | Games: core loop (L1), mechanics (L2). ≤ 80 lines | frame, structure |
| `DESIGN.md`, `tokens.json` | The visual language. `mockups/_tokens.css` is generated from tokens.json — never write it | design.language |
| `decisions/NNNN-<slug>.md` | One ADR each, numbered from the highest existing one, never renumbered | structure, elaborate |
| `spikes/<id>.md` | A spike's or exploration's answer and evidence. ≤ 1 page | project.spike, project.explore, project.survey |
| `screens/<S-id>.md` | L3: purpose, content, each state, behaviour — in words; the mockup is the layout | elaborate |
| `interfaces/<I-id>.<ext>` | L3: the exact contract (OpenAPI, JSON Schema, a message schema) and failure behaviour | elaborate |
| `milestones/M<n>.md` | L3: the milestone's standalone brief for its `meta.job` | elaborate |
| `mockups/_kit.html`, `mockups/<S-id>.html` | The component kit, and each screen in every state | design.language, design.mockups |
| `acceptance/M<n>.json` | Per-feature verdicts with evidence | project.accept-milestone only |
| `progress.md` | Append-only: dates, landings, what changed | the landing steps |

Budgets are ceilings, not targets. A milestone job reads only the files its brief lists.

## Reading

Call `query_project_map` rather than reading `map.json` whole. Start every run with
`{query: "summary"}`; then ask for what you need: `slice` + `milestone`, `activity` + `id`,
`entity` + `id`, `concerns` (+ `state`, `due`), `changed`. It answers from your newest draft over
the folder's newest approved copy, so it is always current. Prose files come from the same place:
`{query: "files"}` lists the folder, `{query: "file", path: "brief.md"}` returns one. A
`previousSteps` output lists only its files' paths; never look for their contents there.

## Writing: ops and files

A project step never writes `map.json`. It sends **ops**, and the daemon applies them, issues
ids and writes the file. With `submit_step_draft` (conversational) each call is a **delta** on
your previous draft; a headless step puts the same `ops`/`files` in its `submit_step_output`.

```
{ "op": "upsert", "kind": "feature", "tempId": "$search", "fields": { "activity": "A1", "summary": "Search by title", "slice": "M2" } }
{ "op": "upsert", "kind": "feature", "id": "F-004", "fields": { "slice": "M3" } }
{ "op": "upsert", "kind": "screen", "id": "S-library", "fields": { "name": "Library", "purpose": "Browse owned books" } }
{ "op": "upsert", "kind": "project", "fields": { "appetite": { "weeks": 6 }, "profiles": ["ui"] } }
{ "op": "drop", "kind": "feature", "id": "F-009", "reason": "cut to fit the appetite" }
{ "op": "concern", "id": "performance-budget", "state": "decided", "ref": "architecture.md#performance" }
{ "op": "concern", "id": "tokens", "state": "deferred", "by": "M1" }
```

- Omit `id` to create a numbered entity (`G`, `U`, `A`, `F-`, `R`, `M`, `X`); give a `tempId`
  (`$name`) to reference it in the same call. Screens (`S-`), components (`K-`), containers
  (`C-`) and interfaces (`I-`) take a kebab id you choose — it names their file.
- `null` clears an optional field. Nothing is deleted: `drop` keeps the row and its id, and
  `fields: {dropped: false}` restores it.
- A concern is `decided` (with `ref`), `deferred` (with `by: <milestone>`), `n/a` (with
  `reason`) or `open`. `{query: "concerns", state: "open"}` lists what's left, with what each must decide.
- **Every answer the user gives becomes an op or a file edit in the same turn.** The draft is
  the record of what was decided; the conversation can be compacted, the draft can't.
- **Upstream.** An op that changes a level above yours needs `"upstream": {"reason": "…"}`. The
  user sees those first, apart from the rest. Say so in the conversation too. Never make one
  silently.
- `files` are whole-file writes of the prose you own, repo-relative. A path your action may not
  write, or `map.json`, refuses the whole call — nothing is stored. Fix and resubmit.

The tool returns the issued ids, the changed paths and `warnings`: what still blocks Approve.

## Conversational steps

1. **Read**: the envelope, `query_project_map summary`, and the prose files you own.
2. **Ask first — 3 to 5 questions, each with your recommendation.** Before any draft, send one
   message with the questions only the user can settle that most change what the draft will
   say, most consequential first. Each one carries what you'd pick and why, in a line, so a
   "yes" settles it:

   > **1. Appetite.** How many weeks is this worth? *I'd say 6: the slices you described fit, and
   > it leaves M4 as a buffer.*

   Then end your turn. No draft yet: a draft built on guesses is a draft the user has to undo.
   Skip straight to step 3 only when the inputs and approved files already settle every such
   question — and say that's why.
3. **First draft, from the answers.** A recommendation the user didn't contest is their answer.
   Everything else you decide, recording it as an assumption in the file it belongs to, or as a
   deferred concern; don't open a second round of questions before the first draft exists.
4. **Revise.** After every answer or change, submit a delta. Ask more only when an answer opens a
   question the draft can't settle — still a few at a time, still each with a recommendation.
   Never call `submit_step_output`, never say the work is finished: the user's Approve ends the
   step, and it is refused while `warnings` has any.
5. A revision (a `previousAttempts[].lastDraft`, or a re-run with a `context` line saying why)
   continues from the newest draft. Never re-ask what an approved output already settles.

When something you can't fix by editing turns up — a question only a prototype answers, or a
project that should split or stop — call `mcp__outpost__submit_replan_request`
(`SHARED-replan-requests.md`).

## How the folder lands

Project steps are read-only. Each returns `{slug, files, …}`, and a later `code.orchestrate-pr`
step writes every `files[]` entry byte for byte; when two steps wrote the same path, the later
wins. The only `files[]` paths outside the folder are `scripts/fitness/*.sh` and
`.github/workflows/fitness.yml`, from `project.structure`, and later `scripts/fitness/*.sh`
contract checks from `project.elaborate`. `project.spike` and `project.explore`
build in a throwaway worktree that is never committed.

**Only `project.accept-milestone` records a pass**, with end-to-end evidence. Unit tests, CI and
model-written prose never count.

## A missing file

An action that needs a file the folder doesn't have says so rather than inventing it. A missing
`map.json` is an empty map, not an error: `project.frame` starts one.
