# Conversational steps: authoring a project folder with the user, not for them

> **Partly superseded by [project-planning.md](project-planning.md).** The conversation mechanics
> here (D1-D3, D5, D8) still hold. Which actions are conversational, what a draft is for a project
> step (ops on the map, not whole files — project-planning D5), how a wrong earlier level is fixed
> (an upstream edit in the same conversation, not a re-run chain), and the Approve gate are now
> project-planning's. D4's path check and D6-D7 describe the old shaping chain, kept below for the
> jobs still running it.

The actions that write a project's folder — `project.shape`, `project.requirements`, `design.language`, `design.ux-flows`, `design.gameplay`, `arch.design`, `project.decompose` — used to run headless. Each guessed, parked up to five `[NEEDS CLARIFICATION]` questions for a separate "Answer clarifications" `meta.session` and a second run, and returned files nobody read until a "Sign off docs/projects/<slug>/" session near the end. By then a wrong guess in the brief had propagated through requirements, design, architecture and the roadmap, and the sign-off became a pile of corrections that re-ran half the chain ([step-reports.md](step-reports.md) D1 describes the sessions this replaced).

Now each of those steps is a conversation: it asks what it needs, shows its newest draft rendered above the conversation, takes corrections, and resolves only when the user clicks **Approve**. The judging actions (`arch.review`, `project.check-readiness`, `project.accept-milestone`, `project.retro`, `arch.spike`) stay headless, and so do code steps and controllers.

## D1. A flag on the action, not a session that invokes the skill

`outpost.conversational: true` in a SKILL.md's frontmatter (`src/actions/registry.ts`) marks the action. The engine spawns its session exactly as for any action step — envelope, `bindAction`, `default` mode, the journal and the run ledger — and only what happens at turn end and at resolution changes. The spawn stamps `step.conversational`, and from then on the engine and the PWA both read the stamp; only a step that hasn't spawned yet asks the registry. The logic lives in `src/steps/conversational.ts`, with thin delegates on `WorkEngine`.

Two alternatives lost. Planning a `meta.session` whose prompt invokes the skill was least code, but it runs with the user's own permissions instead of the action's read-only ones, loses the envelope, journal and ledger, and leaves the catalog action unused. A headless run followed by a draft-review card (approve / send back with notes) kept the permissions but had no back-and-forth, which was the point.

The registry refuses the flag on anything but a `runner: claude` action, and `runtimeFor` forces Claude for a conversational action whatever the job's runtime: the draft and approve flow is built and tested on Claude only. For the same reason `sessionSwitchRefusal` refuses a runtime switch on one.

The flag is deliberately not called `interactive`. That word already means "take the wheel" (`src/session/interactive-store.ts`, `interactiveFor` in `permissions/gate.ts`), which is a different thing — see D3.

## D2. Only the user's Approve resolves the step

A conversational step that resolved on a timeout, on a turn end, or because the session decided it was done would be the failure this design exists to prevent. So:

- **Turn end parks, it doesn't fail.** `armUnresolvedCheck` never arms for a conversational step: its Stop means "waiting on the user", not "forgot to submit". `onConversationalTurnEnded` moves the step `running → waiting` and fires the needs-you push ("Draft v3 is ready", or "Claude is waiting for your answer" before the first draft), whatever the turn's length. A user message (`onConversationalUserMessage`, from the session WS) moves it back. Neither touches a settled step. A turn that ends any other way does the same: an unexpected session exit (`onSessionExit` returns true, and `daemon.ts` sends the push) and an API-error StopFailure (`onTurnFailed` keeps the stall, so Resume still works, and sends the needs-you push in place of the API-error one). Left `running`, the card would say Claude is replying with Approve disabled, and nothing would tell the user.
- **Nothing expires it.** `timeout_sec` isn't enforced anywhere ([orchestrator.md](orchestrator.md)), so the step waits until approved, cancelled or abandoned. A live conversational step is the one mid-turn step `cancelStepManually` accepts — it can't be edited, but the plan editor's Cancel is enabled for it (`stepIsCancellable`) and cancelling closes its session.
- **`submit_step_output` is refused** on a conversational step with a message telling the session to submit a draft and wait. `submit_step_draft` is refused on every other step.
- **Approve is a user HTTP route**, `POST /api/work/jobs/:jobId/steps/:stepId/approve-draft {version}` (`src/routes/author-drafts.ts`). It goes through `onStepResolved` with the draft's `output`, so `readinessHalt` and everything downstream behave as for a headless step, then closes the session; the transcript stays as history.
- **The click names the version the user read.** `approveVersionRefusal` answers 409 unless `version` is the stored draft's, so a draft submitted while the user was reading makes the click stale and the PWA shows the newer one instead. Approving a version the user didn't see is the other failure this design exists to prevent. The route also refuses while a turn is running, since that turn may be about to post a newer draft.
- **With a decision sequence, the last Accept is the Approve.** `approve-draft` answers 409 `decide its decisions` while any decision of a draft sent with `decisions[]` is not yet accepted, and passes once all are. Once the last Accept's undo window closes, `src/decisions/apply.ts` runs the same `approveAuthorDraft` without a click. The one other way such a draft resolves is a self-approval (D9), which accepts the open decisions as the session ([decision-sequences.md](decision-sequences.md) D6).

## D3. Talking to the user grants nothing

The session stays action-bound — `core ∪ read ∪ its allowlist.json`, `default` mode, deny-on-miss — for the whole conversation. A user message goes through the ordinary session WS path, which wakes a reaped session and leaves the binding alone.

Taking the wheel would drop the binding (`gate.ts`) and refuse every `submit_*`, so the step could never post a draft or be approved. `wheelRefusal` makes `/api/sessions/:id/interactive` answer 409 on a conversational step, and the PWA hides the toggle.

## D4. The draft is the step's output-in-waiting, checked only for where it writes

`submit_step_draft({jobId, stepId, output})` takes the same JSON string `submit_step_output` does, and `onAuthorDraft` stores it as `step.authorDraft = {version, output, at}` — `authorDraft`, because `drafts` already means write drafts. Versions count from 1, and only the newest is kept; earlier ones live in the transcript. A draft is stored only if the step is still on the session that submitted it once the diagram render returns, so a retry during the render can't receive the old session's draft.

`parseAuthorDraft` (`src/work/author-draft.ts`) checks only that the string is a JSON object with a `slug` and a non-empty `files` array of `{path, content}` strings, and that every path is allowed: `docs/projects/<slug>/…` for all seven, plus `scripts/fitness/<name>.sh` and `.github/workflows/fitness.yml` for `arch.design`, with no empty, `.` or `..` segment and no leading `/`. There is no schema validation beyond that: `submit_step_output` does none either, and the seven output schemas have never been enforced. A project-model action (`outpost.project_model`) doesn't go through `parseAuthorDraft` at all: its delta is applied by `applyProjectDraft`, which checks each path against the action's own `outpost.writes` (project-planning D5). The path check is the one that matters, because a later `code.orchestrate-pr` writes `files[]` byte for byte.

Every ```` ```d2 ```` block in a markdown file is checked at submit time (`diagramRefusal` plus a trial render), and a failure comes back as the tool's error so the session can fix the source; the previous version stays current. A host without the `d2` binary accepts the block, since that is a missing tool, not a bad draft. The PWA fetches each diagram on demand from `GET …/draft-diagram/:n.svg`, themed like the plan diagram (both routes render through `sendThemedDiagram`). `n` counts d2 blocks across the draft's markdown files in order, and the pane numbers them through `renderMarkdown`'s `fence` hook, so `draftDiagramSources` finds fences by exactly the renderer's rule (`tests/unit/draft-diagram-fence-parity.test.ts`): a block whose info string carries more than the language, or trailing space, is not a d2 block to either side.

## D5. The conversation outlives the process; a reset revises

- **Idle reap and daemon restart keep the step.** A reaped session's step keeps its `sessionId`, and the next message resumes it. `reconcileInterruptedSteps` turns a conversational step that was `running` at shutdown into `waiting` with its `sessionId` and `authorDraft` intact, instead of cold-respawning it and discarding what the user agreed.
- **A retry or a replan reset starts a fresh session**, but `resetStep` carries the draft into the new attempt as `StepAttempt.lastDraft`, which reaches the session through the envelope's `previousAttempts`. Only the newest attempt keeps a `lastDraft`: replans are unlimited, so carrying every one would grow the envelope a draft per reset. The skill starts from the newest attempt's `lastDraft` and revises rather than restarts (`actions/SHARED-project-folder.md`, *Conversational authoring*).

## D6. A wrong earlier document is a replan request, and two strikes doesn't apply (legacy chain)

A conversational step that finds an earlier, approved file wrong — decompose finding the brief's scope doesn't fit its appetite, requirements finding the brief contradicts itself, or the user saying so — calls `submit_replan_request` naming the file, what's wrong and the change it suggests ([step-reports.md](step-reports.md) D3). It never edits the other file in its own draft, and it doesn't wait for the user's say-so: the amended plan goes through plan approval anyway.

`meta.orchestrate` answers by inserting, before the requester, a re-run of the action that owns the file (with the request in its `context`) and of every resolved step between the two in the chain, since each reads the files before it. The requester is kept and reset in place and resumes from its `lastDraft`. Each re-run is conversational again and starts from the newest approved copy.

The two-strikes rule (`onReplanRequested`: a second request from the same step fails it) is skipped for a conversational step. It exists because a second request means the step and the planner disagree with no one to settle it. Here the user is in the conversation and approves every amendment, and a long authoring conversation can legitimately turn up more than one cross-document problem.

## D7. The planner drops its question and sign-off sessions (legacy chain)

The shaping chain is shape → requirements → design steps (gameplay, ux-flows, language) → any spikes → `arch.design` → `arch.review` → decompose → landing, with no "Answer clarifications" sessions and no folder sign-off: the user has read and approved every file by the time the landing runs. The skills lost their `clarifications[]` output and `[NEEDS CLARIFICATION]` markers; `project.shape` no longer takes an `answers` input.

`arch.review`'s scope-creep and error flags used to be settled at the sign-off. Now step-review answers flags with a "Resolve review flags" `meta.session` that lists them: an accepted flag comes back as an `answers` entry (`answer: "accepted"`), which `project.check-readiness` reads as resolving it exactly as it read sign-off answers, and a fix comes back as `corrections`, which re-run the owning step and what follows it through a fresh review. No flags, and the chain goes straight on. A correct-course decompose needs no sign-off either, since its own conversation shows the reshaped roadmap.

Jobs already on disk keep their planned "Answer clarifications" and sign-off sessions; they are ordinary `meta.session` steps and still run. Stored outputs that carry `clarifications` stay readable, and nothing reads the field any more.

## D8. The PWA shows the draft above the conversation, never behind a click

The step card (`work/step-card.js`, with `work/author-draft-pane.js`) puts a full-width draft pane above the live session's conversation: one tab per file, markdown rendered with d2 blocks as `<img>`s of the draft-diagram route, `features.json` as a table, other JSON pretty-printed, the style tile in light and dark. The header reads "Draft v<n>" with the summary, or "No draft yet". Approve is disabled while a turn runs. The derived state (version, working, approvable) is a pure function in `src/pwa/vm/author-draft.js`, so desktop and mobile — which mounts the same export — show the same thing. The draft sits on top at every width — side by side starved its tables and diagrams of room — and its panel scrolls in a window short enough to keep the composer under it on screen. The conversation mounts `bare` (no session header or mode row: the card names the step, and an action-bound session takes no runtime or mode), and the pane carries the warn rail while its draft is approvable. The board, inbox and pill count a waiting conversational step as needing you.

A draft sent with `decisions[]` puts the decision card (`work/decision-card.js`) at the top of the pane, one decision at a time: "Decision n of m" with a mark per decision, then the current one's title, choice (with what it replaced, after a revision), alternatives and why each lost, reasoning and the passage it refers to. Accept (`a`), Reject (`x`), Ask (`q`) and Decline draft are the verdicts of [decision-sequences.md](decision-sequences.md) D4. Accept moves to the next open decision. Reject and Ask open a reason box, and an asked decision shows its thread. The whole draft sits behind the pane's Whole draft toggle. Approve is hidden until every decision is accepted, since the last Accept is the approval (D2). The derived state is `src/pwa/vm/decision-sequence.js`, fed by `src/pwa/state/decisions.js`. The store shows a verdict as given until a snapshot taken after the server committed it, and sends one item's verdicts in click order.

## D9. A step may approve its own draft, at the turn end, when nothing needs the user

Only an action whose `outpost.project_model` sets `self_approve` (today `project.elaborate`) can. The session calls `submit_draft_approval({jobId, stepId, version})` (`src/mcp-server.ts`, `src/steps/conversational.ts`) and ends its turn. The tool is refused when the action never self-approves, when `userEngaged` is set, or when `version` isn't the newest draft. Otherwise the daemon computes the triggers (`src/projects/triggers.ts`; [project-planning.md](project-planning.md) D16). Triggers present: they are stored on the step (`triggers`), the call is refused with the list, and the step stays a conversation that opens with them. None: it records `selfApprove: version`.

The approval itself happens **at the end of the turn**, where `flipConversationalState` would move the step to `waiting`, because `approveAuthorDraft` refuses while the session is working. If `selfApprove` is still the newest version, the user hasn't engaged and the triggers are still clear (recomputed against the fresh base), the daemon approves through the same path as a user Approve (`approveAuthorDraft`, event `who: 'session'`) instead of flipping, so the step never shows as waiting and nothing notifies. A trigger that appeared meanwhile, or a throw anywhere in this path, falls back to the ordinary flip to `waiting`: a failing self-approval is contained, never a stuck step. Before resolving, the self-approval records every open decision of the draft's sequence as accepted by `session` (`DecisionStore.acceptOpenAndResolve`, one write with the resolve), so the record shows what was decided and by whom ([decision-sequences.md](decision-sequences.md) D8). A decision the user rejected, a declined draft, or an Ask or Reject not yet sent to the author (resolving would strand it) refuses it and falls back to the flip. A user Approve goes through the route's decision guard instead.

**`userEngaged`** is the one-way latch. Any user message, or a flip to `waiting`, sets it and clears `selfApprove`. From then on only the user approves, so a step the user has entered can't be closed behind their back. The session may add reasons of its own (trigger 8) but can never clear a daemon-computed one.

## Measuring

`GET /api/decisions/stats` measures every kind of draft, not only conversational ones, so it is described in [decision-sequences.md](decision-sequences.md#measuring).
