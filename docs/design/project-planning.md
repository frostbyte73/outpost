# Project planning: breadth first, refined by level

**Status: built.** This replaces the shaping chain that [conversational-steps.md](conversational-steps.md) D6–D7 describe; the project-folder contract is `actions/SHARED-project-folder.md`. Where the build departed from the proposal, the section says so, and *As built* at the end lists the departures. D16 and the revisions marked *(autopilot)* come from [the autopilot spec](../superpowers/specs/2026-12-04-project-planning-autopilot-design.md): design once, pull the user in only when the daemon can name a reason.

## Why

The current chain is shape → requirements → gameplay → ux-flows → language → spikes → arch.design → arch.review → decompose → land. Each action owns one *document*, at every depth. `project.requirements` writes every user-visible behaviour with end-to-end test steps. `design.gameplay` writes complete tuning tables, with no `TBD` allowed. `design.ux-flows` wireframes every screen in every state. `project.decompose` writes a standalone brief for every milestone, M7's included. Because ownership runs by document, the only possible order is to finish one document and start the next. So the user approves 150 features before anyone has checked the project's structure, approves wireframes before the architecture exists, and sees nothing visual until five approvals in. Going back is a replan request that re-runs every step in between (conversational-steps.md D6), which is expensive enough that a weak structure tends to survive.

The planning literature agrees on the opposite shape:

- **Rolling-wave planning and the WBS 100% rule.** Every level of a breakdown covers all of its parent's scope, but only near-term work is decomposed to the leaves. Far-term work stays as coarse planning packages until it gets close.
- **Patton's story map.** A backbone of user activities comes first, features hang under them, and releases are slices across the whole backbone. Patton calls a flat backlog "context-free mulch".
- **Boehm's spiral model.** Key artifacts are defined *concurrently*. Finishing one before starting the next lowers the odds of meeting the stakeholders' goals. Risk decides where detail goes.
- **Shape Up.** Approval happens at the level of breadboards and fat-marker sketches. Wireframes are "too concrete, too early". The appetite is a fixed budget set before shaping.
- **Game pre-production.** One-page designs, prototypes that find the fun, then a vertical slice built to final quality before full production.
- **Code review.** SmartBear's study puts detection close to zero past about 400 lines per review. A 150-row list approved in one sitting is rubber-stamped.

Sources are at the end.

So: **an action owns a level of detail and writes that level across every aspect of the project at once** — product, experience and system. Depth grows by pass. The deepest level is written one milestone at a time, just before that milestone is built.

## D1. Four levels

| Level | Answers | Covers, across every aspect | When |
|---|---|---|---|
| **L0 Intent** | Why, and is it worth it? | Problem, audience, 2–4 goals each with a measure, appetite, no-gos, kill criteria | `frame` |
| **L1 Shape** | Roughly what is it? | Actors and a 3–10 activity backbone; screens (places) by name and purpose, or a game's core loop and modes; experience goals; C4 context and containers, with each container's repo and data ownership; how containers talk in broad terms; the stack candidate; top risks; prerequisites; the milestone arc (3–8 slices, a title and one line each, M1 a vertical slice) | `frame` |
| **L2 Structure** | What goes where? | Features as one-liners under activities and in slices; a navigation breadboard (screens → affordances → connections); the component list per screen; the interface table; the stack ADR and one per non-obvious choice; the task flows; the chosen look direction, its signature and design principles; a game's mechanics; every remaining concern settled or deferred | `structure` |
| **L3 Spec** | Exactly what gets built next? | For one milestone: test steps for its features, the states and content of each screen it touches, exact contracts for the interfaces it uses, its tuning numbers, component-level architecture, and its standalone `meta.job` brief — then approved high-fidelity mockups of those screens in every state (D15) | `elaborate`, then `design.mockups`, once per milestone |

Two rules hold at every level:

- **100% coverage.** Everything at level *n* traces to something at level *n−1*, and everything at *n−1* is covered at *n*. That makes a shallow plan complete rather than partial. D3 makes it mechanical.
- **Detail only where it's needed now, or where getting it wrong is expensive.** L3 exists only for the next milestone. A high-severity risk can pull a question forward to a spike. Nothing else goes deep early.

## D2. The project model

The folder is still the only memory a project's child jobs share, and it still changes only through PRs. Its contents change:

```
docs/projects/<slug>/
  brief.md               L0 prose, ≤ 1 page
  map.json               the tree: L0–L3 structured entities (D2a) — the daemon writes it (D5)
  architecture.md        L1–L2 prose: C4 context + container d2, cross-cutting concepts, ≤ ~150 lines
  experience.md          UI/game: experience goals, chosen direction, principles, navigation breadboard, ≤ ~150 lines
  gameplay.md            game: core loop (L1), mechanics (L2), ≤ 80 lines
  DESIGN.md, tokens.json visual language (design.language), ≤ ~150 lines
  decisions/NNNN-*.md    ADRs; a planning conversation edits one in place with a dated ## History line (D12)
  spikes/<id>.md         a spike's or exploration's answer and evidence, ≤ 1 page
  screens/<id>.md        L3: purpose, content and data, the states of each component, behaviour — what the person sees, in words
  mockups/_kit.html      the component kit: every component in every state, built from tokens.json (D15)
  mockups/<screen-id>.html  L3: the approved high-fidelity mockup, the states drawn so far in one file (D15)
  interfaces/<id>.*      L3: the exact contract (OpenAPI, JSON Schema, a message schema) plus failure behaviour
  milestones/M<n>.md     L3: the milestone's standalone meta.job brief
  acceptance/M<n>.json   per-feature verdicts with evidence
  progress.md            append-only: dates, landings, correct-courses, appetite spent
  retros/                as today
```

`features.json` and `roadmap.md` go away. Their content lives in `map.json`, and the PWA renders it as a story map and a roadmap (D10).

**Shared files stay bounded, and L3 lives in entity files.** `architecture.md`, `experience.md` and `gameplay.md` hold L1–L2 only and have fixed size budgets, so they don't grow with each milestone. Anything specified for one screen, interface or component goes in that entity's own file, named by its map ID. An entity file is created by the `elaborate` of the first milestone that touches the entity. Later milestones edit it in place, and git keeps the history. A milestone job reads only the entity files its brief lists.

**One writer per file**, so milestones never conflict on the folder:

| File | Written by |
|---|---|
| `brief.md`, `architecture.md`, `experience.md`, `gameplay.md`, `decisions/` | the planning conversations (`frame`, `structure`, `elaborate`), plus `design.language` for the visual parts of `experience.md`. A milestone job may add an ADR (see D12). |
| `map.json` | the daemon, from the planning conversations' operations (D5) |
| `DESIGN.md`, `tokens.json` | `design.language`; `design.mockups` extends them (a new token or component its slice needs, flagged as upstream) |
| `mockups/` | `design.language` (the kit and the key screens), `design.mockups` (each slice's screens); a milestone job may update a mockup to match a deviation it had to make (D12) |
| `screens/`, `interfaces/`, `milestones/` | `elaborate` creates and revises them; a milestone job may edit an entity file it built against (D12) |
| `spikes/` | `project.spike`, `project.explore` |
| `acceptance/M<n>.json` | `project.accept-milestone` only |
| `progress.md` | the landing steps, append only |

### D2a. `map.json`

```jsonc
{
  "schemaVersion": 1,
  "slug": "space-game",
  "profiles": ["game"],                          // D4; e.g. ["ui", "service"] for a web app with a backend
  "approvedLevel": "L2",                         // the highest level the user has approved
  "appetite": { "weeks": 6, "start": "2026-12-01" },
  "goals":        [{ "id": "G1", "outcome": "…", "measure": "…" }],
  "actors":       [{ "id": "U1", "name": "Player", "has": "a desktop browser" }],
  "activities":   [{ "id": "A1", "actor": "U1", "name": "Play a run", "goals": ["G1"], "order": 1 }],
  "screens":      [{ "id": "S-play", "name": "Play", "purpose": "…", "entry": false, "reachedFrom": ["S-title"],
                     "components": ["K-hud"], "states": ["loading", "playing", "paused"] }],   // states: L3
  "components":   [{ "id": "K-hud", "name": "HUD", "purpose": "…" }],
  "containers":   [{ "id": "C-client", "name": "Game client", "tech": "…", "repo": "owner/name", "owns": ["run state"] }],
  "interfaces":   [{ "id": "I-scores", "from": "C-client", "to": "C-api", "style": "http-json",
                     "ops": ["submit score", "top 10"], "owner": "C-api", "onFailure": "queue locally, retry on next run" }],
  "features":     [{ "id": "F-001", "activity": "A1", "slice": "M1", "summary": "…",
                     "screens": ["S-play"], "interfaces": [], "quality": false,
                     "steps": [] }],              // L3: a feature is "specified" once it has steps
  "risks":        [{ "id": "R1", "question": "…", "severity": "high",
                     "resolvedBy": { "kind": "spike", "ref": "spikes/R1.md" } }],   // spike | explore | adr | accepted
  "milestones":   [{ "id": "M1", "title": "M1 — …", "kind": "vertical-slice", "intent": "…",
                     "dependsOn": [], "status": "planned", "sizeWeeks": 1 }],       // planned | specified | building | done | dropped
  "prerequisites":[{ "id": "X1", "what": "Create a Supabase project and put its key in .env", "neededBy": "M2", "state": "todo" }],
  "concerns":     [{ "id": "perf-budget", "state": "decided", "ref": "architecture.md#performance" }]
}
```

- **IDs come from the daemon** (D5) for numbered kinds (`G`, `U`, `A`, `F-`, `R`, `M`, `X`). Screens, components, containers and interfaces take a kebab slug the author picks (`S-play`), because it names their entity file. No id is ever reused or renumbered. Nothing is deleted: a dropped entity keeps its row with `dropped: true` and a `dropReason`.
- **Every field has a level** (`src/projects/map-model.ts`), and that, not the entity, is what ownership checks. A screen's name is L1, its `reachedFrom` and `components` L2, its `states` L3. A milestone's `building` and `done` statuses are written only by the engine.
- A component lists no screens; a screen lists its components. One direction per link, so the two can't disagree.
- **`passes` isn't in the map.** Acceptance has its own file and its own writer (`acceptance/M<n>.json`). The PWA joins the two when it renders.
- Entity files are found by convention, not by stored path: `screens/<id>.md`, `interfaces/<id>.<ext>`. The daemon knows which exist from the draft plus the checkout.

## D3. Invariants: refused per operation, or blocking Approve

There are two classes, and the split matters. A conversation that has just added a feature hasn't assigned it a slice yet, and it shouldn't be refused for that.

**Refused per operation** — the operation is rejected and the tool returns the error:

- an unknown kind, an unknown field, or the wrong field type;
- a reference that doesn't resolve, such as `activity: "A9"` or `dependsOn: ["M12"]`;
- a `dependsOn` cycle;
- an edit to a `done` milestone, or to a feature in one;
- a write to a level the action doesn't own, unless it carries `upstream` (D7);
- `steps` written on a feature whose milestone isn't being elaborated by this step.

**Completeness** — reported as warnings on every submit, shown in the draft pane, and **Approve is refused** while any check for the level being approved fails:

| Approving | Must hold |
|---|---|
| **L1** (`frame`; part of `plan`) | ≥1 goal, each with a measure; appetite set; ≥1 profile; 3–10 activities, each serving a goal; ≥1 container, each with a repo (or `new`) and data it owns; under `ui`/`game`, ≥1 screen; 3–8 milestones, each with an intent, the first `vertical-slice`; ≥1 risk; the L0 and L1 concerns (D4) not `open` |
| **L2** (`structure`; part of `plan`) | every activity has ≥1 feature; every feature that isn't dropped is in a live slice; every milestone that isn't dropped has ≥1 feature and a `sizeWeeks`; under `ui`/`game`, exactly one `entry` screen, every other screen has a `reachedFrom` and is reachable from the entry through them, every screen lists its components, and every non-quality feature names ≥1 screen; under `ui`, `experience.md` has a `## Flows` section; at least one ADR in `decisions/` (the stack); with >1 container, every container is in ≥1 interface; every `high` risk resolved; **no concern open at any level** (L3 ones are deferred to a milestone at the latest); sizes sum to ≤ the appetite — exceeding it takes an upstream edit to the appetite |
| **L3 for M\<n\>** (`elaborate`) | every feature in M\<n\> has ≥1 step; under `ui`/`game`, every screen the slice touches is named by one of its `quality` features; every `screenStates` entry *(autopilot)* names a state the screen lists and a `data-state` section in its mockup (the draft over the approved folder), and every screen the slice touches has a `screens/` file and a mockup that passes the Mockups row's file checks; likewise every interface has `interfaces/<id>.*`; `milestones/M<n>.md` exists; every concern `deferred` to M\<n\> is now `decided` or `n/a`; every prerequisite `neededBy: M<n>` is listed in the brief |
| **Plan** (`project.plan`) *(autopilot)* | L1 and L2 above, together, minus the concerns the design step owns (`owner: "design"` in the catalog: `look-direction`, `feel-target`, `design-principles`, `tokens`). Approving sets `approvedLevel: L2`. |
| **Design** (`project.design`) *(autopilot)* | The kit as in the next row; the `entry` screen and every `important` screen with a `screens/` file and a mockup that has its defining state (the first it lists) and passes the next row's file checks; every live screen lists `states`; any other mockup present passes the file checks but isn't required; the design-owned concerns `decided`. It replaces the per-milestone mockups row (D15). |
| **Mockups** (`checkMockups`) | `mockups/_kit.html` exists; every screen in scope has `mockups/<id>.html` with a `data-state` section for every state the screen lists in the map; every component it uses is marked `data-component="<id>"` in the kit; neither the kit nor a mockup sets a literal colour, font family or font size; no placeholder text |

Screen `states` is an L2 field *(autopilot)*: the screen's full list, owned by the design step, never narrowed by a milestone. A concern op is checked against the concern's `owner`, not its `level`, so `project.design` can decide `look-direction` without an upstream change. Nor is settling a concern the map deferred to the very milestone the step specifies an upstream change: an elaborate step for M<n> keeps the schedule by deciding what was deferred `by: M<n>`, at any level (`setConcern` in `map-ops.ts`); re-deferring it, or settling one due elsewhere, still is.

Every gate also flags a concern deferred to a milestone that has landed or been dropped. These checks live in one module (`src/projects/map-check.ts`) so the engine, the draft pane and the plan review all apply the same rules. `project.check-readiness` is deleted. Every check it made was mechanical, and the remaining judgement — is this plan any good — belongs to the plan review each planning conversation runs on its own draft.

## D4. Concerns and profiles: a checklist the daemon enforces

The template that stops conversations from leaving things out is data, not prose. `config/project-concerns.json` lists every concern with its id, title, the level that owns it, the profiles it applies to, and what `decided` has to name (a number, a choice or a reference). A project's map must contain every concern that applies to its profiles, each in one of four states:

- `decided` — `ref` points to where (a file and section, an ADR or a spike);
- `deferred` — `by` names the milestone whose `elaborate` must settle it;
- `n/a` — `reason` says why in one line;
- `open` — allowed in a draft, never at Approve of the level that owns it.

A concern can't be skipped quietly. It can be deferred on purpose with a deadline, and the deadline is enforced by D3's L3 row. The plan review then judges the *answers*: "performance budget: decided" pointing at a section with no number is a flag.

First version of the catalog:

| Level | Every project | `ui` | `game` | `service` |
|---|---|---|---|---|
| L0 | problem, audience, goal-measures, appetite, no-gos, kill-criteria | | | |
| L1 | platform-devices, stack, hosting-deploy, data-ownership, identity-auth, prerequisites, assets-content-sourcing, existing-system | experience-goals, look-direction | core-loop, feel-target, look-direction | consumers |
| L2 | data-model, interfaces, errors-offline, security-privacy, performance-budget, observability, testing-strategy, cost, migration-versioning | navigation, design-principles, states-policy, onboarding, copy-tone, responsive-input, motion-feedback, accessibility-target | mechanics, difficulty-curve, save-load, audio, session-length, controls | api-versioning, abuse-limits, slo |
| L3 (per milestone) | — | tokens and component kit (by the first UI milestone); mockups (each UI milestone) | tuning (per slice); mockups of HUD and menus (each milestone that touches them) | — |

`look-direction` is owned by L1 but can only be `decided` by a `project.explore` spike's ref (D6). `tokens` is settled by `design.language`. `existing-system` is `n/a` for a new repo and points to the survey otherwise.

The concerns come from ISO/IEC 25010's quality characteristics and arc42's "Quality requirements" and "Cross-cutting concepts" sections — the lists those templates exist to keep anyone from forgetting. Adding a concern is a config change. A project already past the concern's level gets it as `open` at its next `elaborate`.

**Why data and not prose:** the house rule. `duplicatePrCreate` and `resolve`-means-merged live in policy because skill prose didn't hold. A checklist inside a 250-line skill gets skimmed. A checklist the daemon refuses to approve without gets answered.

## D5. Operation-based drafts

Today `submit_step_draft` takes the whole output — every file in full — on every revision. For `structure`, that means resubmitting `map.json` (60+ features with their concerns), the brief, `architecture.md` and `experience.md` after every answer. It's slow and costly, and worse, a model that rewrites a large JSON file from memory quietly drops or rewords entries. Validation catches structural breakage, not a feature that drifted.

So for the project actions, the daemon owns `map.json`, and a draft is a **delta** on the previous draft:

```
submit_step_draft({
  jobId, stepId,
  ops?:   Op[],                                // applied in order onto the current draft's map
  files?: [{ path, content }],                 // whole-file prose writes: brief.md, an entity file, an ADR…
  removeFiles?: [path],                        // only paths this step created
  summary
})
→ { version, ids: { "<tempId>": "F-031", … }, warnings: [ "<D3 completeness failures>" ] }

Op = { op: "upsert", kind, id?, tempId?, fields, upstream? }   // no id: the daemon allocates the next one
   | { op: "drop",   kind, id, reason, upstream? }
   | { op: "concern", id, state, ref? | by? | reason? }
```

- **The base** is the newest approved project state: the latest approved planning output earlier in the job, otherwise the folder on the fresh base. The first draft starts from it. Every later call applies to the previous draft.
- **The whole call is atomic.** If any op fails a D3 refusal check, nothing is stored, the previous version stays current, and the error names the op's index. That is how `submit_step_draft` already treats a d2 block that won't render.
- **`tempId`** (`$name`) lets one call add a feature and reference it from another op before the daemon has issued its ID. `null` in `fields` clears an optional field; `fields.dropped: false` restores a dropped entity.
- **On Approve**, the step's `output` is materialised exactly as the landing step expects today: `{slug, files: [every changed file, with map.json rendered pretty-printed], summary, ops}`. The landing still writes `files[]` byte for byte. `ops` is kept for the "changed since approved" view (D10) and for `meta.improve-actions` evidence.
- **Prose files are still whole-file writes, but they're small.** The budgets in D2 are what make that affordable.
- `parseAuthorDraft` keeps its path rules, now per action: each project action declares in its frontmatter (`outpost.writes`) the path globs it may write, replacing the `arch.design` special case.
- A conversational action that doesn't declare `outpost.projectModel: true` keeps today's whole-`output` contract unchanged.

## D6. The actions

*(Autopilot)* **`project.plan`** (conversational, L0+L1+L2, gate `plan`) replaces `project.frame` and `project.structure`, and **`project.design`** (conversational, `ui`/`game`, levels `[L2, L3]`, gate `design`) replaces `project.explore` (look), `design.language` and `design.mockups`. Those five, and `project.review`, are `plannable: false` and stay installed until no job's plan holds them. `project.elaborate` is self-closing (D16) and may write `mockups/*.html`, `screens/*.md`, `DESIGN.md` and `tokens.json`, but only in a conversation, which trigger 6 guarantees. The rows below describe the actions as first built; where they conflict with this paragraph, this paragraph wins.

`project.requirements`, `project.decompose`, `project.check-readiness`, `design.ux-flows`, `design.gameplay` and `arch.design` are **deleted**, and `project.shape`, `arch.spike` and `arch.review` are **replaced**. Their useful templates move to where the matching level is written: the state lists to `elaborate`'s screen files, the screen layout to `design.mockups`, the tuning-table rules to `elaborate` for games, the quality-entry rules to `elaborate`, and the ADR shape and fitness functions to `structure`.

Every action lives in both `actions/` and `~/.outpost/actions/` as today. Type-specific guidance goes in `actions/SHARED-profile-{ui,game,service}.md`, and an action reads only the profiles in `map.profiles`. That replaces the planner's pick-the-design-steps-by-type logic and its step-review patching.

| Action | Kind | Level | What it does |
|---|---|---|---|
| **`project.survey`** | headless, read-only | — | **Existing repo only.** Maps what exists: containers, interfaces, screens, data ownership, the stack. Returns `ops` tagged `asIs: true` and a short `spikes/survey.md`. `frame` starts from them, so its conversation is about what changes. Never runs on a repo `write.create-repo` just made. |
| **`project.frame`** | conversational | L0 + L1 | The first thing the user approves: the whole project at low resolution, about one screen. Asks only what the user alone can settle — goals, audience, appetite, kill criteria, experience goals and references, the arc's shape — and decides or defers the rest as concerns. Writes `brief.md`, `map.json` L0–L1, the L1 parts of `architecture.md` and `experience.md`/`gameplay.md`. |
| **`project.explore`** | conversational, read-only | — | The "you judge" spike. **Look**: renders 2–3 visually distinct directions as mock screens of the project's real L1 screens (`render_tile`, side by side per SHARED-screenshots.md), and the user picks, mixes or rejects them. **Feel**: writes a tiny clickable or playable prototype of the core interaction as one self-contained `spikes/feel-<name>.html`, which the draft pane serves sandboxed (`…/prototype/<name>.html`, D15's CSP) for the user to try — no worktree, no server. Writes `spikes/<id>.md` with the verdict, and decides `look-direction` / `feel-target`. Planned after `frame` for every `ui`/`game` project (look; feel too for a game), and again whenever a later conversation asks for one. |
| **`project.spike`** | headless, writable throwaway worktree | — | Today's `arch.spike`, renamed and kept intact (measure mode: time-boxed, evidence, never extrapolated). New: it writes its answer to `spikes/<id>.md` and resolves its risk in the map, so the answer outlives the job without depending on an ADR citing it. |
| **`project.structure`** | conversational | L2 | One conversation across product, experience and system. That's deliberate: splitting them is what made the chain sequential. Works through the L2 concerns in an order the profile gives. Writes the L2 entities, the interface table, the navigation breadboard, the design principles and the ADRs (always one for the stack, naming ≥2 alternatives and why each lost), plus the fitness checks under `scripts/fitness/` and `.github/workflows/fitness.yml`. May edit L0/L1 with `upstream` (D7). |
| **plan review** (`SHARED-project-review.md`) | fresh-context subagent | any | Today's `arch.review` generalised: reads only the folder, never earlier reasoning. `frame`, `structure` and `elaborate` each run it on their own draft before Approve. Pre-mortem; scenario walkthroughs through the containers and the interface table; goal traceability (does every slice move a goal?); appetite fit; no-go violations; **missing breadth** (an actor with no activity, a container nobody calls, a goal no slice moves); concern answers that don't actually decide anything. Flags cite file and line, and the conversation that ran it resolves them with the user before Approve (D8). |
| **`design.language`** | conversational | L2→L3 | Kept, but it now runs after `structure` and produces more: `DESIGN.md` and `tokens.json` as today, plus **the component kit** (`mockups/_kit.html`: every L2 component in every state) and **high-fidelity mockups of the 2–3 key screens** (the ones the main activities centre on), all in the direction `explore` chose. The user approves the look on real screens, not on a style tile. Decides `tokens`. See D15. |
| **`project.elaborate`** | conversational | L3 for one milestone | Runs **before every milestone**. Opens with: what the last milestone proved (its acceptance results, unverified features, retro notes) with **the screenshots `project.accept-milestone` took of the running app** shown inline, appetite spent against the budget (D9), and entity files a milestone job changed (D12). Then re-plans the horizon — move features between future slices, split, drop or add milestones, settle concerns that are due — and writes L3 for the next milestone only: feature steps, screen files (content, states and behaviour in words; no ASCII wireframes, because the mockup is the layout), interface files, its tuning, and `milestones/M<n>.md`. Always pauses for the user, even when nothing changed. This replaces `decompose`, correct-course, and the "Check M\<n\>" session. |
| **`design.mockups`** | conversational | L3 visuals for one milestone | Runs after every `elaborate` whose milestone touches a screen, for `ui`/`game`. Draws each new or changed screen of the slice as `mockups/<screen-id>.html`, built from the kit, with real copy and realistic data, covering every state the screen file lists. Renders the matrix (D15), and the user approves the actual screens. A component or token the slice needs and the kit lacks is added to the kit and `tokens.json` as an upstream change. A mockup that shows the scope is wrong (a missing screen, a state nobody listed) edits the screen file or the map upstream (D7). |
| **`project.accept-milestone`** | headless | — | Evidence-only, the only writer of a pass. Judges the map's slice and writes `acceptance/M<n>.json` instead of editing `features.json`; a quality feature naming a mockup passes only on a side-by-side with the approved mockup's render. Its `project_model.completes` flag makes the daemon mark the milestone `done` when it resolves, the only way a milestone becomes done (and frozen). |
| **`project.retro`** | headless | — | Kept. Its notes feed `elaborate` and `meta.improve-actions`. |

### The milestone brief

`milestones/M<n>.md` is what the child job's planner sees, so it stands alone. It has six parts:

- Goal;
- Scope — its features by ID with a one-line summary;
- Out of scope — what neighbouring milestones own;
- **Read** — the exact list of files: entity files, the slice's approved mockups and the kit, the shared files, the relevant ADRs. Nothing else in the folder is required reading;
- Prerequisites the user has completed;
- Done when — every feature's steps work end to end, the quality features hold, and the PR appends to `progress.md`.

M1's brief also requires **final visual and interaction quality on its thin slice**. It's a vertical slice, not a grey skeleton, so look and feel are judged on real software in week one.

## D7. Revising together, without the replan cascade

Because each level is written breadth-first, there is little below a change to go stale: when `structure` changes a goal, no L3 exists yet. So:

- **Draft first, ask only what the inputs don't settle** *(autopilot; this replaces the rule below)*. `project.plan` starts from the job text, every doc it names and the existing folder, and its first message is the draft. Questions go with it, only ones whose answer isn't in the inputs and would change the draft; zero is normal. A one-line idea is the exception: up to 3 questions come first, each with a recommendation. The step runs its own review and fixes every flag it can, showing the user only those needing their decision.
- ~~**Ask first, then draft.**~~ Each planning conversation opens with 3-5 questions only the user can settle, most consequential first, each carrying the step's recommendation and why, so "yes" settles it; the first draft is written from the answers. The old chain drafted first on guesses, and the user spent each step undoing them. A step whose inputs already settle every such question drafts straight away and says so (`SHARED-project-folder.md`, *Conversational steps*).

- **A planning conversation may edit any level at or above its own**, by marking the op `upstream: {reason}`. The draft pane lists upstream changes in their own section ahead of everything else ("This changes goal G2: …"). Approving the draft approves them.
- **Nothing is ever re-run to apply a change.** The conversation applies the change itself, with the user present.
- `elaborate` may edit L0–L2 the same way, and that is the normal way the plan adapts mid-project. Landed milestones are frozen (D3's refusal).
- **`submit_replan_request` remains** for the cases a conversation can't handle by editing: it needs a spike or an exploration first, or the job's plan itself has to change shape (abandon the project, split it into two). The planner inserts the spike/explore before the requester, and the requester resumes from its `lastDraft` as today.

The chain-rerun rules in `meta.orchestrate` (*Replan requests* → "A request from a conversational authoring step") are deleted.

## D8. The plan

*(Autopilot)* The flow is now plan, design, elaborate M1, land; per milestone the daemon appends the wave (D16). Its shape:

```
New project:
  [project.survey]              existing repo only
  project.plan                  approve L0+L1+L2
  [project.spike × high risks]
  [project.explore feel]        game only
  project.design                ui/game: look, tokens, kit, entry + important screens, staged
  [Set up for M1]               one meta.session, only if prerequisites are todo
  project.elaborate M1          self-closing, usually silent
  land the folder               code.orchestrate-pr

Per milestone, appended by wave.ts:
  meta.job M<n>  ->  project.accept-milestone M<n>  ->  [Set up for M<n+1>]  ->  project.elaborate M<n+1>  ->  land M<n> acceptance + M<n+1> spec
```

The legacy shape, still what jobs planned before this ran:

```
New project (or a folder without map.json):
  [project.survey]                        — existing repo only
  project.frame                           — approve L0+L1
  project.explore  look  [, feel]         — ui/game (feel: game); the user judges
  project.spike              × questions  — measure; step-review adds the frame's high risks
  project.structure                       — approve L2
  design.language                         — ui/game: approve tokens, the kit and the key screens
  "Set up: …" sessions due by M1          — meta.session, one each
  project.elaborate M1                    — approve L3(M1)
  design.mockups M1                       — ui/game: approve M1's screens in every state
  land the folder                         — one code.orchestrate-pr, files[] byte for byte

Per milestone n (appended when the previous landing merges):
  meta.job M<n>                           — brief = milestones/M<n>.md verbatim
  project.accept-milestone M<n>           — and M<n> becomes done
  "Set up: …" sessions due by M<n+1>
  project.elaborate M<n+1>                — reviews what M<n> proved, re-plans the horizon, specs M<n+1>
  design.mockups M<n+1>                   — ui/game
  land M<n> acceptance + M<n+1> spec      — one PR

After the last milestone:
  land M<n> acceptance
  "Check the project" meta.session        — walks the brief's goals and measures, and every quality feature
```

- **Up front, the approvals are frame, structure and design.language,** each at one level, plus the `explore` pick for a UI. Then, per milestone, `elaborate` and, when it touches screens, `design.mockups`.
- **The daemon appends the next milestone's group when the previous landing merges** *(autopilot: `wave.ts`, not step-review; D16)*. The plan holds only the next wave, the same rolling-wave rule as the content.
- **A FAIL is a mechanism, not a judgement:** a `structure` or `elaborate` can't be approved while D3 fails, so nothing unready reaches a `meta.job`. `readinessHalt` is removed.
- **The review happens inside the conversation it reviews.** `frame`, `structure` and `elaborate` each run the fresh-context plan review on their draft before Approve and resolve every flag with the user — fixed, or accepted with a reason recorded as an `accepted` risk or a concern. A separate review step whose flags re-ran the conversation, then the review, looped: review → re-elaborate → re-review → re-elaborate, each a step the user waited on.
- **Kill criteria are checked at every `elaborate`**, but it no longer asks "continue, reshape, or stop?" *(autopilot)*: a kill criterion the evidence trips is trigger 8, raised by the session.

## D9. Appetite

The appetite was set and never measured. Now:

- Every milestone has a `sizeWeeks` from `structure`.
- `progress.md` records when each milestone starts and lands.
- `elaborate` opens with weeks spent against the appetite, and the remaining slices' sizes against the time left.
- **When the remaining work doesn't fit, the conversation has to cut** — drop or defer features in later slices, which Shape Up calls scope hammering. It can't extend the appetite. Only an `upstream` edit to the brief does that, and the draft pane shows it as such.
- The plan review flags a plan whose sizes don't fit.

## D10. What the user sees

The draft pane gets these views for `projectModel` steps. *(Autopilot)* When the daemon stored triggers on the step, a **"Why you're needed"** tab (a tab of the draft pane, `src/pwa/vm/author-draft.js`) lists each with its evidence, ahead of everything else; a **Steer** button on the job (`POST /api/work/jobs/:id/steer`; `DELETE` disarms it) arms trigger 7.

1. **Story map.** Activities as columns, milestones as rows, features as one-line cards (dropped ones struck through, specified ones marked), with the goal each activity serves in the header. This is how L2 is approved: look at its shape, not at 60 rows.
2. **Changed since approved.** A diff between the draft and its base, grouped by level, with upstream changes first. Every pass after the first changes several files together, and the user reviews the change, not the whole folder again.
3. **Checklist.** Every concern for the profiles, with its state and ref; the D3 warnings; the review flags. Approve stays disabled while something blocking is shown, and the reason is visible right there.
4. **Mockup matrix**, for `design.language` and `design.mockups`. Screens as rows and states as columns, switchable between phone, tablet and desktop width and light and dark, every cell a render; click a cell for full size. A changed screen shows the previous approved render beside the new one. **Click-through** opens the mockups as a linked prototype (D15).

The prose files still render as today, with d2, tables and screenshots.

## D11. Look and feel, end to end

The failure this exists to prevent is reaching M5 and finding the product looks or feels awful.

| When | What happens |
|---|---|
| `frame` | Experience goals: 3–5 adjectives, 2–3 it must *not* feel like, 2–3 reference products, devices and the main input |
| `explore` | 2–3 rendered directions of the real screens to choose from; a prototype of the core interaction to try. The user decides, from images and from something they have used |
| `structure` | The direction is locked: design principles, banned defaults, navigation breadboard, components per screen, motion and latency budgets |
| `project.design` *(legacy: `design.language`)* | Tokens, the component kit and the entry screen, then each important screen as its own stage (D15). The user approves the look on real screens, one decision at a time |
| `elaborate M1` | M1 is a vertical slice at final quality: each screen's content, states and behaviour, and quality features with concrete checks |
| `elaborate`, every UI milestone *(legacy: `design.mockups`)* | Draws the secondary screens and states the milestone builds, in its own draft, so the user approves them before they're built (D15) |
| Every `elaborate` | Opens with screenshots of the running app before any planning. The user looks at the real thing every milestone |
| Every milestone | `code.implement-ui` builds from the approved mockups; `code.review-visual` compares the built screens against them; `code.review-ux` walks the flows; acceptance cites the comparison (D15) |

No checklist catches "I don't like how this feels". Reacting early to concrete options, judging real software early, and looking at it every milestone are what catch it.

## D12. Interfaces, end to end, and drift

| Level | Interfaces |
|---|---|
| L1 | Containers, the data each owns, how they talk in broad terms (sync/async, push/poll, protocol family) |
| L2 | The interface table: caller → callee, style, main operations in a line each, owner, failure behaviour. An ADR for each non-obvious choice. The plan review walks scenarios through it |
| L3 | `interfaces/<id>.*`: the exact contract, for the interfaces the next slice uses, each with a contract test or fitness check so drift fails CI |

M1 uses every interface, so M1's `elaborate` writes a first contract for each. A later slice extends contracts. It can't invent an interface the L2 table doesn't have: that is a D3 refusal, so the table has to be updated first.

**When the build disagrees with the plan.** A milestone job that has to change a contract, screen or component it built against edits that entity file in its own PR. That follows the existing rule that the folder changes only through PRs, and it is the one exception to `elaborate` being the entity files' writer. A change that contradicts an accepted ADR still stops for a superseding ADR ([controller-loop.md](controller-loop.md)). The step that lands it only marks the old one superseded, appending `- Superseded by NNNN` under its Status line. Changes that weren't written down fail the contract tests. The next `elaborate` opens with every entity file changed since it last ran, so the plan catches up with the code in front of the user.

**ADRs are living documents** (Majula ADR 0014). When a planning conversation (`project.plan`, `project.elaborate`) changes how an accepted ADR works — a refinement, a new case, a changed parameter, the same question still decided the same way — it edits the ADR in place. It rewrites the sections and appends a dated line under `## History` saying what changed and why, and that edit is its own decision in the draft's sequence ([decision-sequences.md](decision-sequences.md)), never silent. In those conversations a new superseding ADR is only for a decision replaced by a different one, and the old ADR's Status line is then its only edit. One decision used to be spread across a chain of near-duplicate ADRs, each partly stale. The rule lives in `actions/SHARED-architecture.md` (*Decisions*). It covers the planning conversations only. A build step whose change contradicts a project ADR still goes through the controller's ADR-conflict replan, which always supersedes a project ADR (above).

## D13. Agent context

These rules exist because a long conversation over a large folder degrades:

- **Shared files have hard budgets** (D2), and L3 is per entity. An action reads only what its level needs. A milestone job reads only its brief's **Read** list.
- **`query_project_map`, a read-only MCP tool** (`src/projects/map-query.ts`), answered from the step's newest draft over the base:
  - `summary`: counts, milestones, concern states and what blocks Approve. Every project skill calls it first.
  - `slice` + `milestone`: its features, the screens and interfaces they use, the concerns due by it, and its prerequisites.
  - `activity` + `id`, `entity` + `id` (with everything that references it).
  - `concerns`, filtered by `state` (including `unsettled`) or `due`, with each concern's catalog text.
  - `changed`: the draft against its base, entity by entity (`diffMaps`, which the draft pane reuses).
  - `map`: the whole map, as a last resort.
  - `files`, and `file` + `path`: the folder's prose, so the envelope needn't carry it.

  It's an MCP tool rather than a CLI because `^mcp__outpost__` is already in the core group: no binary to install in the runtime dir and no pinned bash rule to keep safe. Agents ask for what they need instead of loading `map.json` whole.
- **Earlier outputs reach the envelope slimmed** (`forwardedOutput`). Their draft bookkeeping (`ops`, `checklist`, `changes`, …) is dropped everywhere, and a project step or the planner sees file paths only. Full copies made one `project.explore` envelope 136 KB, which the session could only page through. The landing step keeps the contents it commits.
- **The summary is fetched, not stamped in the envelope.** An envelope is written once, at spawn, and the map changes with every draft, so a stamped summary would be stale after the first turn.
- **Every answer becomes an op in the same turn.** The draft is the record of decisions, so context compaction in a long conversation loses nothing that matters. The skills say so, and an answered question that left no op is something `meta.improve-actions` can find in the transcript.
- **Skills stay short.** The checklist, the invariants and the ID rules are in code and config, so a skill says how to hold the conversation, not what to check. Target ≤ 150 lines per skill, ≤ 100 per profile doc.

## D14. Migration and versioning

- `map.json` carries `schemaVersion`. The daemon migrates on read, and every write is at the current version.
- **An existing folder** (`brief.md`, `features.json`, `roadmap.md`, no `map.json`) is converted by `legacySeed` (`src/projects/legacy.ts`) the first time a planning step touches it: the converted `map.json` (and `acceptance/legacy.json` for its passes) seed the step's draft as changes, so they land with it.
  - features become features under a single `A1 — Unsorted (from features.json)` activity, keeping their ids, slices (from `roadmap.md`'s Acceptance lines), steps and drops;
  - milestones come from `roadmap.md`, with `done` for each `progress.md` records as landed (a top-level `- <date> · M<n> — …` entry);
  - passes go to `acceptance/legacy.json`.

  The planner then runs the initial chain from `project.frame`, whose conversation — and structure's after it — sorts the unsorted activity with the user.
- Jobs already on disk keep their planned steps, as with every earlier migration.

## D15. Mockups: the user approves the actual screens before they're built

A style tile and ASCII wireframes let the user approve a palette and a layout, but never the screen they'll actually get. The first time they see a real screen is after it's built, which is the most expensive time to say it's wrong. So every screen is approved as a high-fidelity mockup before any code is written for it, and the approved mockup is what the build is checked against.

**What a mockup is.** One HTML file per screen, `mockups/<screen-id>.html`:

- **Built from the kit.** Colours and type come only from CSS custom properties. The daemon generates them from `tokens.json` into `mockups/_tokens.css` (`tokensCss` in `src/projects/mockups.ts`), and a mockup links it with `<link rel="stylesheet" href="_tokens.css">`. Writing `_tokens.css` by hand is refused. A literal colour, font family or font size, including one hidden in a `var()` fallback, is a mockups-gate warning that blocks Approve. Spacing isn't checked.
- **Real content.** Real copy in the brief's tone and realistic data, including the long name, the 0-item list and the 10,000-item list. Placeholder text (`lorem ipsum`, `TODO`, `TBD`, `placeholder`) blocks Approve (D3).
- **Every state of the screen in one file.** Each state the screen lists in the map is one `<section data-state="<name>">`: empty, loading, error, populated, long text, plus screen-specific ones such as offline or permission denied. The renderer shows one section at a time. Renders run with JavaScript off, so an interaction state (an open menu, a hover) is its own section, not a script.
- **Linked.** Links between screens use `href="<screen-id>.html#<state>"`, so the set clicks through as a prototype of the navigation breadboard.
- **Self-contained.** Inline CSS, and images as `data:` URIs. Renders and the prototype allow no network at all, so an external image fails the render. Fonts are named by family only: before a render or a click-through, the daemon embeds every Google Fonts family the HTML names (`src/permissions/screenshot/fonts.ts`, latin subset, cached under `~/.outpost/fonts/`) and reports any it couldn't as `missingFonts`. Without that, a chosen typeface silently fell back to a system face and the user approved a look they never saw.

**The kit**, `mockups/_kit.html`, comes from `design.language`. It shows every L2 component in every state, laid out like a storybook page. Screens are composed from it. A component a screen needs and the kit lacks gets added to the kit first, as an upstream change in `design.mockups`, so the user sees a new component once, in the kit, rather than as a one-off on some screen.

**The matrix.** Each screen × state renders at 375, 768 or 1440 px, in light or dark — the same matrix `code.review-visual` already judges. The pane shows one viewport and theme at a time with toggles, because a slice of 5 screens with 5 states each is 150 cells across all six. Each cell is `GET …/steps/:stepId/mockup/<screen>.png?state&width&theme` (`src/routes/mockups.ts`), rendered by `renderMockupCell` on `render_tile`'s headless Chromium and its one-at-a-time queue, and cached by content hash under the screenshots dir, so a repaint costs nothing.

**Click-through.** The pane opens a screen as a prototype in a `sandbox="allow-scripts"` iframe. `GET …/mockup/<screen>.html` serves it with the tokens inlined and a CSP of `sandbox allow-scripts; default-src 'none'` plus inline style and script and `data:` images and fonts. The CSP's own `sandbox` keeps the origin opaque even when the URL is opened top-level, so model-written HTML never runs with the PWA's origin.

**Approval.**

- *(Autopilot)* Mockups are drawn in stages (Majula ADR 0015), each a decision sequence. `project.design` settles tokens, the kit and the `entry` screen's defining state first, then proposes which screens are `important` (those serving a core activity's main flow) as one decision and draws each in its defining state as its own `stage: true` version of the same draft. Secondary screens and the other states are drawn by `project.elaborate` in the draft that specifies the milestone building them: the L3 gate needs every `screenStates` entry (`["S-cockpit#plan"]`) to have its `data-state` section in that draft over the approved folder, and a draft that draws anything raises `look-changed`, so it opens to the user rather than approving itself. Whatever is drawn is drawn at full product scope, so a milestone builds part of an approved screen and is checked against it. `milestones/M<n>.md` lists the mockups under **Read** and the states to build under `## Screens`, and `meta.orchestrate`'s `inputs.mockups` carries `states` so `code.implement-ui` and `code.review-visual` treat the rest as out of scope, not missing.
- Legacy: `design.language` approved the kit and the 2–3 key screens, and `design.mockups` approved each slice's screens in every state.
- Approving is subject to D3's Design, L3 and Mockups rows, so an approval can't skip a state that stage or milestone needs.

**What the build does with them.**

- `code.implement-ui` gets the slice's mockup paths and the kit in its envelope. The mockup is the target: the implementer matches it, and may reuse its structure and token variables, but isn't required to copy its markup.
- `code.review-visual` gains a **reference pass**: each built cell beside the approved mockup cell, with a finding for every deviation in layout, hierarchy, a missing or extra element, spacing, colour or type. It's judgement, not a pixel diff, since font rendering and anti-aliasing differ. A perceptual-diff score per cell is attached as a hint for where to look.
- `elaborate` writes one quality feature per screen in the slice — "`S-play` matches `mockups/S-play.html` in every state at 375 and 1440 px, light and dark" — and `accept-milestone` passes it only with the side-by-side screenshots as evidence.
- **A deviation the build has to make** — the mockup can't be built as drawn, or it doesn't work once the screen is interactive — updates the mockup in the milestone job's PR (D12). The next `elaborate` opens with every mockup changed during the build, old beside new, so the user approves the change rather than discovering it.

**Games.** The title, pause and end screens, menus and the HUD over a representative still of play are mockups like any other. In art-bible mode the kit holds the sprite and tile samples at their real scale. How the game *feels* in motion can't be mocked: `explore`'s playable prototype covers that, and the M1 vertical slice confirms it.

**Why HTML rather than images or a design tool.** HTML renders in the same engine the product uses, can only use the real tokens, can be checked mechanically, diffs in git, and the implementer can reuse it. Generated images drift from the tokens, can't be checked, and can't be reused. A design tool like Figma needs an account and an API the agent can't drive reliably, and keeps the source of truth outside the repo. A user who has their own reference images or mockups hands them to `explore` or `design.mockups` as input, and the step matches them in HTML.

## D16. Autopilot: a milestone spec approves itself, and the next wave appends itself

**Self-approval.** `project.elaborate` drafts a milestone's L3 without asking, then calls `submit_draft_approval` and ends its turn (the mechanism is [conversational-steps.md](conversational-steps.md) D9). The daemon approves at the turn end, as a user Approve would (event `who: 'session'`), only when `computeTriggers` in `src/projects/triggers.ts` finds nothing. Otherwise the step stays a conversation that opens with the triggers and their evidence, and from then on only the user approves. The session can add reasons but never clear one. Gate warnings block either approval.

| # | Trigger | Computed from |
|---|---|---|
| 1 | A feature **failed** acceptance | the latest earlier `acceptance/M<n>.json`: a result with `status: "fail"`. Read from the fresh base overlaid with earlier resolved steps' output (`overlayEarlierOutputs`), because accept M<n> lands only after elaborate M<n+1> runs |
| 2 | **Unverified twice** | `unverified` in the two most recent acceptances for the same id, read from the same overlay as trigger 1 |
| 3 | **The build changed an approved entity** | `screens/`, `mockups/`, `interfaces/`, `DESIGN.md`, `tokens.json` at the fresh base differ from the landed copy (`project-base.ts`); only landed entity files are compared, against the base alone. The base is the workspace's ref, else `origin/HEAD`, else origin's default branch; when none resolves the base is unknown and this trigger doesn't fire, rather than compare against a stale local HEAD |
| 4 | **Out of time** | once a live milestone is `done`: weeks elapsed since `appetite.start` plus `sizeWeeks` of live, not-done milestones exceeds `appetite.weeks` by more than `max(0.5, 0.1 × appetite.weeks)`. The map is the draft's over the same overlay, so a milestone accept just closed counts as done. Before M1 is done, elapsed time is planning and doesn't count |
| 5 | **The draft changes the plan** | any `upstream` op |
| 6 | **The draft changes the look** | the draft writes under `mockups/` (not `_tokens.css`), `screens/`, `DESIGN.md` or `tokens.json` |
| 7 | **The user asked to steer** | `job.steerNext`, set by Steer |
| 8 | **The session declared one** | a kill criterion the evidence trips, or a question no input answers |

Triggers 1-7 are code. Trigger 8 is prose in `project.elaborate`'s skill: nothing in the daemon takes a session-declared reason, so the session raises it by not calling `submit_draft_approval` and putting the reason in the conversation. `results[]` in `acceptance/M<n>.json` carries a required `status: "pass" | "fail" | "unverified"` (`passes` stays `status === "pass"`; a result with only `passes` reads as `unverified` when false). An `unverified` feature that isn't trigger 2 yet goes under `## Re-walk` in the next brief and into the next accept step's `feature_ids`.

**Waves.** When a project landing merges, `appendProjectWave` (`src/projects/wave-runner.ts`) holds the landing as `reviewingStepId`, fetches the remote base, reads the folder from `origin/<base>`, and `buildWave` (`wave.ts`) fills the template: the milestone's brief verbatim plus a repo line, accept, one batched "Set up for M<n>" session for every `todo` prerequisite due, elaborate, and the landing; or the closing check after the last milestone. The engine appends it with a `plan_posted` event (`who: 'orchestrator'`), marks the landing reviewed in the same write, and applies the landings' `proposedPreapprovals` clamped to the ceiling, as an `auto` plan's are. There is no amendment and no approval. A milestone `meta.job` step sets `childPlanReview: 'auto-initial'`: the child's first plan approves itself and every later one gates, so a mid-build failure or scope change still reaches the user. `auto-initial` covers a job's first plan only; a later wholesale replace is an amendment.

Guards on the wave: the landing's PR must be merged (or the landing have none), and the plan must not already build that milestone, keyed on the accept step's `milestone` input (`meta.job`'s inputs are schema-closed). A job that left `executing` during the fetch is released without appending. `mark-done` waits while `reviewingStepId` is set (`src/jobs/lifecycle.ts`), so an appended wave can't race the job finishing.

**Fallback.** A wave that can't be built (fetch failed, the base doesn't resolve, the next milestone isn't `specified`, an unmerged or failed landing) runs the ordinary LLM step-review. `meta.orchestrate`'s skill rebuilds the wave from `wave.ts`'s rules, or holds with a `meta.wait` when the landing isn't merged. Replan requests and failures still go through step-review, and their amendments still need the user.

## Deferred

- **Parallel milestones.** `dependsOn` allows it, and one writer per file keeps it possible, but `elaborate` runs one milestone at a time. Two milestones elaborated in parallel would need to merge their horizon re-plans.
- **Running the measure checks.** The plan review judges whether a goal's measure is checkable. Nothing collects the measure after launch.
- **Cross-project dependencies.** One project can't depend on another project's milestone.
- **The previous approved render beside a changed one.** The pane shows the current draft's renders only. Showing the approved version alongside needs the base's mockups served too.
- **Binary assets.** Mockups take images as `data:` URIs only, and fonts only from Google Fonts. A `mockups/assets/` directory would need the base read as bytes, not text.

## As built

Every step of the original implementation order landed. Where it departed from the proposal above:

- **`query_project_map` is an MCP tool, and the summary is fetched** (D13), not a CLI or an envelope stamp.
- **`render_mockup`** is an MCP tool too: a planning session renders one state of its own draft's mockup, exactly as the pane does, and reads the PNG — `render_tile` can't, because it allows no network and a mockup links the generated `_tokens.css`.
- **`project.explore` is read-only.** A feel prototype is one self-contained HTML file served sandboxed, so it needs no worktree or dev server.
- **Milestones close through `completes`**, a `project_model` flag `project.accept-milestone` carries: no op may set `done`, and the engine has no hook of its own.
- **`project.elaborate` shows the acceptance step's screenshots** rather than capturing the running app itself: it is read-only and can't start the app.
- **Legacy jobs.** Two live jobs were mid-way through the old chain when this landed. `legacySeed` (`src/projects/legacy.ts`) converts a folder's `features.json` and `roadmap.md` into a map the first time a planning step touches it, so no folder needs a hand migration. `arch.design`, `arch.review` and `project.decompose` stay, `plannable: false`, reading `SHARED-project-folder-legacy.md`, until no job's plan holds them; then delete them from `actions/` and `~/.outpost/actions/` together. `project.shape`, `project.requirements`, `design.ux-flows`, `design.gameplay`, `project.check-readiness` (and `readinessHalt`) and `arch.spike` are gone.
- **Autopilot** ([spec](../superpowers/specs/2026-12-04-project-planning-autopilot-design.md)) landed as D16, and departed from it here:
  - The wave event is `plan_posted` (`who: 'orchestrator'`), not the spec's `plan_extended` with `who: 'system'`; no new event kind was added.
  - "Why you're needed" is a tab of the draft pane, not a section ahead of the upstream changes.
  - Trigger 8 is skill prose, not code (no `needsUser` field on the draft).
  - `planReview: 'auto-initial'` gates every plan after the job's first, not only amendments.
  - A merged-or-no-PR check and an idempotency key on the accept step guard the wave, which the spec didn't have.
  - A wave that can't be built falls back to an LLM step-review whose skill rebuilds it or holds with `meta.wait`.
  - The landings' `proposedPreapprovals` are applied clamped on append, since no plan review shows them.
  - `mark-done` holds while `reviewingStepId` is set (see `deferred.md` for the session that never clears it).
  - Not migrated: Majula's job amends once by hand, per the spec.
- **Not done yet**: the previous approved render beside a changed one in the matrix, binary mockup assets, and a literal-spacing check (see *Deferred*).

## Sources

- Rolling-wave planning: GAO Schedule Assessment Guide, https://gaoinnovations.gov/schedule-guide/rolling-wave-planning.html
- WBS 100% rule: https://en.wikipedia.org/wiki/Work_breakdown_structure
- User story mapping: Jeff Patton, "The new user story backlog is a map", https://www.jpattonassociates.com/the-new-backlog/
- Spiral model invariants and anchor points: https://en.wikipedia.org/wiki/Spiral_model
- Shape Up, levels of abstraction and appetite: https://basecamp.com/shapeup/1.1-chapter-02, https://basecamp.com/shapeup/1.3-chapter-04; hill charts: https://basecamp.com/shapeup/3.4-chapter-13
- Walking skeleton: Freeman & Pryce, *Growing Object-Oriented Software*, ch. 10
- C4 model: https://c4model.com/diagrams; just enough up-front design: https://www.infoq.com/news/2014/05/minimal-architecture-design/
- Impact mapping: https://www.impactmapping.org/about.html
- Game pre-production and one-page designs: https://www.gamedeveloper.com/design/-the-goal-of-design-is-to-efficiently-communicate-ideas-
- Review size and defect detection: https://smartbear.com/learn/code-review/best-practices-for-peer-code-review/
- Last responsible moment: https://blog.codinghorror.com/the-last-responsible-moment/
- Quality model and cross-cutting concepts: ISO/IEC 25010; arc42 sections 8 and 10, https://arc42.org/overview
- Outline-first generation and decompose-as-needed: DOC (ACL 2023), https://aclanthology.org/2023.acl-long.190; ADaPT, https://arxiv.org/abs/2311.05772
