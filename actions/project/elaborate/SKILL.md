---
name: project.elaborate
description: Specify the next milestone of a planned project (docs/projects/<slug>/, map at L2) at L3 — test steps and the screenStates each feature builds from the approved mockups (drawing the secondary screens and edge states they lack), an exact contract per interface it uses, its tuning, carry-overs to re-walk, and its standalone milestones/M<n>.md brief for meta.job — without asking anything, then approve its own draft. The daemon refuses that approval when something needs the user (a failed or twice-unverified feature, a build that changed an approved entity, time running out, a change to the plan or the look, a Steer), and the step becomes a conversation that opens with those reasons, where the user settles any real forks one at a time, approves the draft, and it re-plans the horizon with them. Reviews its own draft with fresh context and fixes the flags. Inputs slug and milestone. Conversational, usually silent. Read-only.
outpost:
  kind: action
  category: project
  side_effects: none
  runner: claude
  permissions: [read]
  timeout_sec: 1800
  retries: 0
  conversational: true
  project_model:
    levels: [L3]
    gate: L3
    self_approve: true
  writes: ["{folder}/brief.md", "{folder}/architecture.md", "{folder}/experience.md", "{folder}/gameplay.md", "{folder}/decisions/*.md", "{folder}/screens/*.md", "{folder}/interfaces/*", "{folder}/milestones/*.md", "{folder}/mockups/*.html", "{folder}/DESIGN.md", "{folder}/tokens.json", "scripts/fitness/*.sh"]
---

# project.elaborate

The rolling wave: write the next milestone — and only that one — in full detail, against a plan
and a design the user already approved. Usually nobody needs to look: you specify it and approve
it yourself. The daemon decides whether you may; when it refuses, the user is pulled in with the
reasons, and this becomes the conversation where the plan meets reality. Read-only: never edit,
never post.

## Step 1 — Read

```bash
cat "$OUTPOST_ENVELOPE"
cat ~/.outpost/actions/SHARED-project-folder.md
# ui: SHARED-ux.md (screen states, flows). More than one container: SHARED-architecture.md (contracts, fitness).
cat ~/.outpost/actions/SHARED-ux.md ~/.outpost/actions/SHARED-architecture.md
```

```
ToolSearch({ query: "select:mcp__outpost__submit_step_draft,mcp__outpost__submit_draft_approval,mcp__outpost__query_project_map,mcp__outpost__render_mockup,mcp__outpost__submit_replan_request,mcp__outpost__submit_step_failed,mcp__outpost__submit_journal", max_results: 7 })
mcp__outpost__query_project_map({ jobId, stepId, query: "summary" })
mcp__outpost__query_project_map({ jobId, stepId, query: "slice", milestone: "<milestone>" })
```

| Input | Required | Meaning |
|---|---|---|
| `slug` | yes | The project folder. |
| `milestone` | yes | The milestone to specify, e.g. `M3`. |
| `context` | no | Anything the planner wants weighed. |

A map below `approvedLevel: L2`, or a milestone that is missing, dropped or done: fail with
`submit_step_failed`. Read `SHARED-profile-<profile>.md` for each profile, `brief.md` (its kill
criteria), `progress.md`, the last `project.accept-milestone` output in `previousSteps` (none
before M1), and the prose, entity files and mockups the slice touches.

## Step 2 — Draft the milestone, asking nothing

Write L3 for `<milestone>` only. Finished milestones are frozen; later slices, drops, the appetite
and every other L0-L2 field are the approved plan: change one only when the slice can't be
specified without it, as an op marked `upstream`, which pulls the user in.

- **Features**: `steps` on each — end-to-end, what a person or a driver does and sees, never a unit
  check. Under `ui`/`game`, each feature's `screenStates`: the `"<S-id>#<state>"` entries it builds,
  each a state the screen lists and its approved `mockups/<S-id>.html` has a `data-state` section
  for. A milestone builds part of an approved screen; it never narrows or redraws one. A state a
  feature builds that the screen lists but its mockup has no `data-state` section for — a
  secondary screen's states, or an edge state (empty, offline, error, long text) — you draw in
  this draft, by *Step 4* of `~/.outpost/actions/project/design/SKILL.md`: the section in
  `mockups/<S-id>.html`, its `screens/<S-id>.md` entry, the kit or `tokens.json` only for a new
  part. Submit, then render it (`render_mockup` reads only the submitted draft) and fix what it
  shows in a delta. A feature, screen or state the
  map doesn't list at all is still an op marked `upstream`. Drawing anything means the user
  decides it: the daemon won't let you approve a draft that changes the look.
- **Quality features** (`ui`/`game`): one per touched screen — "S-x matches mockups/S-x.html in
  states a, b, c at 375 and 1440 px, light and dark", naming exactly the states the slice builds —
  plus the profile's concrete checks.
- **Interfaces**: `interfaces/<I-id>.<ext>` for each the slice uses — the exact contract and its
  failure behaviour, naming everything `SHARED-architecture.md`'s *Interfaces and contracts* lists.
  Extend an existing one rather than replacing it. Each new contract gets its CI check as
  `scripts/fitness/<name>.sh`; in the summary, show the one-line change that would make it fail.
- **Tuning** (`game`): the slice's table in `gameplay.md`, real numbers with units.
- **Concerns** due by this milestone: settle every one (`{query: "concerns", due: "<milestone>"}`).
- **Carry-overs**: each feature the last acceptance left `unverified` goes under `## Re-walk` in
  the brief, by id (`F-012 — why it couldn't be checked`), so the next acceptance judges it again.
- **`milestones/<milestone>.md`** — the only thing the child job's planner reads, so it stands
  alone: `## Goal`; `## Scope` (feature ids, one line each); `## Out of scope` (what neighbouring
  milestones own); `## Read` (the exact files: each touched screen's full `mockups/<S-id>.html` and
  `screens/<S-id>.md`, `mockups/_kit.html`, `DESIGN.md`, `experience.md` for its flows and
  signature, the ADRs that bind it, its `interfaces/` contracts — nothing else is required);
  `## Screens` (per touched screen, the states this milestone builds, from the features'
  `screenStates`, and that its other states are out of scope, not missing); `## Re-walk` (the
  carry-overs, or "none"); `## Flows` (the `experience.md` flow ids it builds, so the planner can
  set the `ux` lens); `## Prerequisites` (each `X` id due by now, done by the user); `## Done when`
  (every feature's steps work end to end, the quality features hold, and the PR appends a
  `progress.md` line). M1's brief also says its slice ships at final visual and interaction
  quality, and for a ui project that it builds the repo's `ui:matrix` script
  (`SHARED-profile-ui.md`, *The screenshot matrix*).

```
mcp__outpost__submit_step_draft({ jobId, stepId, ops: [ … ], files: [ … ], summary: "…", decisions: [ … ] })
```

### Decisions — only the forks

A milestone usually follows from the plan and design the user already approved, so most drafts
carry no `decisions[]`: send none and the draft gets its ordinary single Approve. A decision is a
fork the user could reasonably settle differently, because it turns on what the folder can't tell
you (their priorities, appetite, plans, taste), and that later milestones build on, so reversing
it means rework. Usually 0-3; never invent one so the list isn't empty, and more than ~5 means
you're listing choices, not surfacing forks. When you approve the draft yourself, open decisions
are recorded as accepted by the session (the daemon's triggers still pull the user in); when the
user is pulled in, they accept each one, and the last Accept is the approval.

- **A fork here:** an interface contract other milestones will build on, where two shapes are
  plausible; a scope cut or carry-over call the plan could be read either way on; an `upstream`
  change to an approved entity.
- **Not one:** each drawn screen state, each ADR written, each assumption; anything the code, the
  folder or the approved plan settles; ordering, or how the slice splits; wording, ids, file
  layout; what follows from an accepted decision; the slice or the draft as a whole — it's shown
  beside the decisions, so none restates or approves it.
- Each: `id` (1-40 of `a-z0-9-`, stable across resubmits), `title`, `background`, `choice`, `alternatives`
  (1-4 `{option, whyNot}`) or `noAlternative`, `reasoning` citing its input, `refs`, `dependsOn`. `title` is the question being decided, not the answer; `background` (at most 600 characters) tells someone who has not seen the job what part of the system this is and what is at stake. No field may point at steps, rules, phases or your inputs ("the approach", "the inputs"): the card doesn't show them, and the daemon refuses the submit, naming the phrase.
  Riskiest first.
- **Refs** resolve in the draft, or the submit is refused: `map:<id>` by its issued or existing id
  (never a tempId; an entity this submit creates has none yet, so ref its file),
  `file:docs/projects/<slug>/<path>#<heading-slug>` (`#key-interfaces`, the GitHub-style slug;
  `#L<a>-L<b>` for a non-markdown file), and for a drawn region
  `mockup:docs/projects/<slug>/mockups/<S-id>.html#<selector>` (tag, #id, .class, [attr]).
- **Nothing qualifies** (everything follows from the approved plan): send none.
- **Once you send decisions, every submit carries the whole `decisions[]`**, even when its files
  and ops are a delta: an id left out is dropped, and Approve then passes without it.
- **A resubmit** names `changed[]` and `reworded[]`; an accepted decision whose ref changes unnamed
  reopens as "Changed without notice".

Then, once `warnings` is empty, run the fresh-context review at `level: "L3"`,
`milestone: "<milestone>"`, as *Running it from a planning conversation* in
`~/.outpost/actions/SHARED-project-review.md` says, and fix what it flags in a delta.

## Step 3 — Approve it yourself, or say why you can't

Three reasons are yours to raise, and only these three: a **kill criterion** in `brief.md` that
the evidence trips; a **question no input answers** whose answer changes the spec — including an
`error` or scope-creep review flag you couldn't fix because the fix is a decision only the user can
make; or an **accepted ADR edited in place or superseded**, which no daemon trigger catches. A
`warn` is never one: list the ones you left in the summary. A preference is not a reason. With any
of them, don't call the tool: go to Step 4 and open with it.

Otherwise, with the newest draft's `version`:

```
mcp__outpost__submit_draft_approval({ jobId, stepId, version })
```

- `{ok: true}` → end your turn now with a one-line summary. Submit nothing more: the approval
  applies when the turn ends, and only if the draft is unchanged and nothing needs the user.
- `{ok: false, reason, triggers}` → the user is needed. Go to Step 4. Never call the tool again in
  this step: once the user is in, only the user approves.
- `{ok: false, reason}` with no triggers: a stale `version` or "the step moved on" → call it once
  more with the newest draft's version. Gate `warnings` you can fix → fix them in a delta and call
  again. A `screenStates` entry with no mockup section → draw it (Step 2) and call again; the
  daemon then pulls the user in to decide the look.

## Step 4 — The conversation

Your first message opens with **why the user is here**: each trigger (or your own reason) as a
heading, with its evidence — the acceptance result and its screenshots inline
(`![label](/api/screenshots/…)`, per `SHARED-screenshots.md`), the entity files the build changed,
weeks spent against the appetite, the changed plan or look. Then the draft, and what you recommend
doing about each reason. Don't ask anything the job, the folder or the evidence already answers.
A reason that is a real fork becomes a decision; resubmit the whole `decisions[]` with
`changed[]`/`reworded[]` after each rejection or answer.

From there, revise with the user, a delta after every answer:

- **The horizon**: move, split, drop or add later slices, change the appetite — ops marked
  `upstream` with the reason, said in the conversation too. When the remaining sizes don't fit the
  time left, recommend a cut, not a stretch.
- **The look**: a state the user asks for, or a screen added upstream, is drawn here, with the
  user, by *Step 4* of `~/.outpost/actions/project/design/SKILL.md` — the screen's
  `states`, `screens/<S-id>.md`, its `mockups/<S-id>.html`, and the kit or `tokens.json` when it
  needs a new part. Render it (`render_mockup`) and fix it before the user looks.
- Evidence you can't get by talking — a question only a prototype answers, or a project that
  should split or stop — is a `submit_replan_request`.

Run the review again after a change that fixed an `error` or scope-creep flag. Never call
`submit_step_output`; the user's Approve (the last Accept, when there are decisions) ends the step once `warnings` is empty.

## Before you exit — journal a blocker

```
mcp__outpost__submit_journal({ action: "project.elaborate", jobId, stepId, outcome: "elaborated" | "blocked", lesson: "<= 300 chars" })
```
