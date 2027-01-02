# The project folder

A project bigger than one PR keeps its shared memory in the repo it builds, at
`docs/projects/<slug>/`. It is the only memory a project's child jobs share, and it changes only
through PRs. The design is `docs/design/project-planning.md` in the Outpost repo.

## Levels

Planning goes breadth first. Each level covers the **whole** project at one depth; detail is
written only for the next milestone.

| Level | Answers | Written by |
|---|---|---|
| L0 Intent | Why, for whom, how much time it's worth, what's out, when to stop | `project.plan` |
| L1 Shape | Actors, 3-10 activities, screens or the core loop, containers, top risks, the milestone arc | `project.plan` |
| L2 Structure | Features under activities and in slices, navigation, components, interfaces, ADRs; each screen's full `states`, design principles | `project.plan`; `project.design` |
| L3 Spec | One milestone: test steps, the screen states each feature builds, contracts, tuning, its brief | `project.elaborate` |

The look is designed once, for the whole product: `project.design` settles it and draws the entry
and important screens, one at a time; `project.elaborate` draws each other screen and state in the
draft for the milestone that builds it. Whatever is drawn is drawn at full product scope, and a
milestone builds part of an approved screen. Nothing redraws one with less in it.

Never write deeper than your level. A planning step may change a shallower level, but only
with the user in the conversation and marked `upstream` (below).

## Files

| Path | Holds | Written by |
|---|---|---|
| `brief.md` | L0 prose: problem, audience, goals, appetite, no-gos, kill criteria. ≤ 1 page | plan (others upstream) |
| `map.json` | The tree: goals, actors, activities, screens, components, containers, interfaces, features, risks, milestones, prerequisites, concerns | **the daemon**, from your ops |
| `architecture.md` | L1-L2: C4 context and container views in d2, cross-cutting concepts. ≤ ~150 lines | plan |
| `experience.md` | UI/game: experience goals, chosen look and its signature, design principles, navigation breadboard, `## Flows` (task flows, `SHARED-ux.md`). ≤ ~150 lines | plan, design |
| `gameplay.md` | Games: core loop (L1), mechanics (L2). ≤ 80 lines | plan |
| `DESIGN.md`, `tokens.json` | The visual language. `mockups/_tokens.css` is generated from tokens.json — never write it | design |
| `decisions/NNNN-<slug>.md` | One ADR each, numbered from the highest existing one, never renumbered | plan, elaborate |
| `spikes/<id>.md` | A spike's or exploration's answer and evidence. ≤ 1 page | project.spike, project.explore, project.survey, design |
| `screens/<S-id>.md` | Every state of the screen, at full product scope: purpose, content, each state, behaviour — in words; the mockup is the layout | design for the entry and important screens; elaborate for the rest, with the user in the conversation |
| `interfaces/<I-id>.<ext>` | L3: the exact contract (OpenAPI, JSON Schema, a message schema) and failure behaviour | elaborate |
| `milestones/M<n>.md` | L3: the milestone's standalone brief for its `meta.job` | elaborate |
| `mockups/_kit.html`, `mockups/<S-id>.html` | The component kit, and each screen in the states drawn so far | design for the kit, the entry and important screens; elaborate for the rest, with the user in the conversation |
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

1. **Read everything the user has written**: the envelope, the job text (`job.description`) and
   every doc or file it names or links, `query_project_map summary`, and the folder's files. Never
   ask what the job text, a linked doc or the folder already answers.
2. **Draft first.** Your first message is the draft. Decide what the inputs leave open, recording
   each guess as an assumption in the file it belongs to, or as a deferred concern. Questions go
   *with* the draft, as one list beside it, and only ones whose answer (a) isn't in the inputs and
   (b) would change the draft. **Zero questions is the normal case** when the user has written the
   project out. Each question carries what you'd pick and why, in a line, so a "yes" settles it:

   > **1. Appetite.** How many weeks is this worth? *I'd say 6: the slices you described fit, and
   > it leaves M4 as a buffer.*

   The one exception is a thin idea — a line with no audience, goals or scope ("make me a game"):
   then up to 3 such questions come first, and the draft follows the answers.
3. **Fix your own review's flags.** Where the step reviews its draft, it fixes every flag it can
   and shows the user only those that need a decision only they can make, in the same list as the
   questions — not as a separate round (`SHARED-project-review.md`).
4. **Revise.** After every answer or change, submit a delta. Ask more only when an answer opens a
   question the draft can't settle — still each with a recommendation. A recommendation the user
   didn't contest is their answer. Never call `submit_step_output`, never say the work is finished:
   the user's Approve ends the step, and it is refused while `warnings` has any. The one exception
   is an action with `self_approve` (`project.elaborate`): it drafts without asking and approves its
   own draft through `submit_draft_approval`, unless the daemon finds a reason the user is needed.
5. A revision (a `previousAttempts[].lastDraft`, or a re-run with a `context` line saying why)
   continues from the newest draft. Never re-ask what an approved output already settles.

An action that sends decisions puts in `decisions[]` each question or flag that passes the bar —
only the user can settle it, and later work rests on it — your pick as its `choice`. The user
answers each with Accept, Reject or Ask; an uncontested recommendation is not an answer, and the
last Accept is the approval. Everything else stays in the list beside the draft; no decisions means
an ordinary Approve.

When something you can't fix by editing turns up — a question only a prototype answers, or a
project that should split or stop — call `mcp__outpost__submit_replan_request`
(`SHARED-replan-requests.md`).

## How the folder lands

Project steps are read-only. Each returns `{slug, files, …}`, and a later `code.orchestrate-pr`
step writes every `files[]` entry byte for byte; when two steps wrote the same path, the later
wins. The only `files[]` paths outside the folder are `scripts/fitness/*.sh` and
`.github/workflows/fitness.yml`, from `project.plan`, and later `scripts/fitness/*.sh`
contract checks from `project.elaborate`. `project.spike` and `project.explore`
build in a throwaway worktree that is never committed.

**Only `project.accept-milestone` records a pass**, with end-to-end evidence. Unit tests, CI and
model-written prose never count.

## A missing file

An action that needs a file the folder doesn't have says so rather than inventing it. A missing
`map.json` is an empty map, not an error: `project.plan` starts one.
