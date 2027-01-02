# Decision sequences: one informed decision at a time

**Status: built.** The user's words: "I want to make small informed decisions one at a time, instead of approving a massive draft with dozens of ADRs and hundreds of features all at once." A conversational draft, a controller's spec gate, a job plan and a write draft each used to reach the user as one artifact behind one Approve, and details were skimmed and regretted later. Now the author sends the draft together with its real choices, `decisions[]`, and the user decides them one by one. The design is ported from Majula ADR 0006 (decision sequences), 0014 (living ADRs) and 0015 (incremental mockups). The store, the verdict route and the applier are in [storage.md](storage.md#d15-decision-sequences) D15; this doc is the contract authors and the docs around it rely on.

The first cut required every draft from nine actions to carry decisions, and authors answered with an inventory: the planner always sent a "category" decision that was the whole plan, then one per parallelism or split choice. The user's correction: decisions are the consequential forks that everything after is built on, not a list of every choice made. "I don't need to be handed a decision about whether steps 3 and 4 can run in parallel."

## D1. A decision is a fork the user could settle differently, and zero is normal

**A decision is a fork that the user could reasonably settle another way, because it turns on what the author can't know (their priorities, appetite, plans, taste), and that the rest of the work is built on, so reversing it later means rework.** Which datastore or runtime; change the protocol or work around it; a scope cut the job text could be read to include; rewrite or patch; a public interface others will build on.

Not decisions: what the author can settle by reading the code or the inputs; what follows from the job text or an accepted decision; ordering, parallelism, how the work splits into steps, tasks or PRs, and repo routing when it's evident; wording, ids and layout; the draft's category, or a summary of the draft. The draft sits beside the card, so no decision restates or approves it.

**A draft with no fork sends no `decisions[]`, or an empty one, and gets its ordinary single Approve.** That holds for every draft kind and every action. An author never invents a decision to fill the list. Three rules remain:
- `stage: true` without `decisions[]` is refused, since a stage is accepted decision by decision (D6).
- A write draft is decided call by call whether or not its author sends any (D7).
- `code.triage-pr-comments`' gate is refused without `decisions[]` and sends one per drafted reply, and `code.post-pr-review` sends one per comment (D7). Those are per-item approvals, not design forks.

## D2. One schema on every draft-carrying submit

**`submit_step_draft`, `submit_write_draft`, `submit_plan` and a controller `gate` in `submit_step_progress` all take the same `decisions[]`.** Each item is `{id, title, background, choice, alternatives: [{option, whyNot}] | noAlternative, reasoning, refs[], dependsOn[]}`. The card shows title, background, choice with its reasoning, then alternatives, in that order, because the user's correction was that a card assuming the job's context read as "what the fuck is it talking about": each must be decidable cold. So `title` is the question, and `background` says what part of the system this is and what's at stake. A resubmit adds `changed[]` (ids whose choice changed) and `reworded[]` (ids only reworded). `stage: true` marks one stage of a staged draft (D6).

`checkDecisions` (`src/decisions/check.ts`) refuses the whole submit, word for word, on:
- a ref that doesn't resolve in the draft;
- an item with neither alternatives nor `noAlternative`;
- a `dependsOn` naming an id not in the draft, or a cycle;
- a duplicate id;
- a missing `background`, or text in any field that points at what the card doesn't show (`step 3`, `rule 1`, `the approach`, `the inputs`, raw ref syntax), named in the refusal. Prose rules alone didn't hold. Both are skipped when the first ref is `call:`, `comment:` or `thread:`, whose passage is the background, and for a decision carried from a stored stage, which may predate the field;
- more than `MAX_DECISIONS` (40).

Authors aim for 0-3, riskiest first. Past 5 the submit succeeds with a warning, since that many means choices are being listed rather than forks surfaced. Triage is one decision per comment, so `TRIAGE_LIMITS` allows 200 and never warns.

## D3. Refs resolve and are hashed

**Every ref must resolve against the draft being submitted, and the daemon stores the sha256 of what it resolved to.** The hash is what lets a revision reopen a decision whose passage changed without the author saying so (D5). The resolvers are chosen by draft kind in `intake.ts` (`planRefs`, `gateRefs`, `writeRefs`, `authorRefs`, `projectRefs`), and the ref grammar lives in `src/decisions/refs.ts`:

| ref | resolves to |
|---|---|
| `file:<path>`, `file:<path>#<heading-anchor>`, `file:<path>#L<a>-L<b>` | a draft file, one heading's section, or a line range |
| `draft:`, `draft:#<anchor>` | a controller gate's markdown draft, or one section |
| `map:<id>` | this delta's ops on that map entity, else the entity as the draft's map has it |
| `mockup:<path>#<selector>` | the matched elements, hashed with the page's CSS, so a token change reopens it |
| `step:<n>`, `step:after-<n>` | a plan step, or the gap after it |
| `call:<n>`, `comment:<n>` | a write draft's n-th call, or its review payload's n-th comment |
| `thread:<id>` | a PR review thread and its proposed reply |

`call:`, `comment:` and `step:` name a position, and a position shifts when an earlier item goes, so a revision compares them by hash alone (`contentKey`, `src/decisions/revise.ts`). A resent `map:` ref whose entity no op of the delta touches keeps the hash it was accepted on (`mapUntouched`, `withResent`). A user's edit in the plan editor rebases the open plan sequence's `step:` refs onto the new plan (`src/decisions/plan-edits.ts`), so the user's own change reopens nothing.

## D4. Verdicts

**Accept, Reject, Ask, and Decline draft, all on user HTTP routes.** Accept needs no author turn and can be undone for 5 s. Reject needs a reason and costs one author turn, delivered through the draft kind's own send-back. Ask opens a thread on that one decision, which the author answers with `answer_decision`. Only a conversational draft and a controller gate take an Ask. A plan's and a write draft's adapters have none, so the route answers 409 "Ask isn't available on this draft yet — Reject with your question". Decline draft turns the whole draft down, needs a reason, and has its own 5 s undo. The verdict table, queuing while the author is busy, and the send-back per draft kind are in [storage.md](storage.md#verdicts-and-apply) D15.

## D5. A revision reopens what it touches, and only that

**`reviseItems` (`src/decisions/revise.ts`) decides each item's state on a resubmit.** A Reject reopens only what depends on it, so the user never re-decides what they already settled.

- A `changed` item becomes `updated`, with the choice it replaced in `was_choice`.
- A `reworded` item that was accepted stays accepted, as `reworded`. That check runs before the dependency check, so a dependent the author names in `reworded[]` stays accepted even when what it depends on was rejected or changed.
- Any other accepted item that depends, directly or transitively, on a Reject that was sent or on a changed item reopens: "Reopened: it depends on decision n, which you rejected." (or "which changed.").
- An accepted item whose content moved without being named reopens as "Changed without notice". Content is every field the author wrote plus each ref's hash.
- A sent Reject whose item the revision left alone reopens as "The author kept this as it was."
- An item the resubmit omits is dropped, except on a stage submit, which sends only its own stage's items.

A plan, gate or author-draft resubmit with no decisions settles that draft's open sequence, and the new version takes its single Approve. A verdict still queued on the old sequence reaches the author first, and the sweep resolves the sequence once it is sent. A write draft's redraft instead gets server-made items (D7).

A Retry's fresh author rewords freely, so its items keep their verdicts when their refs' hashes match (`refsKey`).

## D6. The last Accept is the approval, and there is no accept-all

**A draft sent with no decisions is approved as it always was, with one Approve.** The rest of this section is about a draft that has them.

**Once every decision is accepted and the last Accept's undo window closes, `src/decisions/apply.ts` runs the draft's existing approval.** That is `approveAuthorDraft`, the gate approve, `onPlanApproved` or `onReconciliationApproved`, or `acceptDraft` with every call as drafted. There is no second approval path to keep in step. Until then each approve route answers 409 `decide its decisions` for any draft kind in `ENFORCED_KINDS` (`src/decisions/drafts.ts`). A kind joins that set only once its surface mounts the decision card. `write_draft` is in it, though pr-block's reply drafts mount no card, so pr-block stays approvable only because `code.reply-pr-comments` sends no `decisions[]` ([gotchas.md](gotchas.md)).

There is no accept-all. It would bring back the one-click wall this design exists to remove. A user accepts each decision. The daemon accepts on the user's behalf, recorded as `decided_by: session`, in three cases only:
- a plan whose review the user pre-approved (`intake.save({auto})`, `DecisionStore.acceptAll`, with the note `auto: <why>`);
- a write draft the step's pre-approval approved (`acceptDraft` with `approvedBy: 'preapproval'` calls `settleBySession`, which is `DecisionStore.acceptOpenAndResolve`, with no note);
- a self-approval (D8), through the same `acceptOpenAndResolve`.

**Stages.** A draft decided in stages sends each stage as a version with `stage: true` (`project.design`'s important screens, [project-planning.md](project-planning.md) D15). Each stage is its own sequence. When every decision in it is accepted, the applier sends the author `STAGE_NUDGE` and resolves that sequence, instead of approving the draft. The author's next version starts the next stage. While a stage is the live version, the approve route refuses with `STAGE_APPROVE`. The final version, sent without `stage`, is decided and approved as usual.

## D7. Write drafts call by call, triage comment by comment

**A write draft of several calls is decided one call at a time.** The intake refuses an author's decision that refs more than one `call:`. `uncoveredRefusal` (`src/decisions/calls.ts`) refuses a draft that leaves a call, or a review payload's comment, with no decision refing it (`call:<n>`, or `comment:<k>` for each comment). A write draft sent without `decisions[]` gets server-made ones (`serverCallDecisions`): one `call:<n>` item per call, and one `comment:<k>` item per comment of a review payload. Plain calls get them from 2 to 20 on a first draft, and from 1 to 20 once a sequence is open, so a redraft that shrinks to one call keeps its verdicts; past 20 the draft is approved whole. A review payload's comments, each with a path, line and body, are decided one by one however few calls the draft has, up to 40 comments. A server-made item whose call is unchanged keeps its id and verdict across a redraft, wherever the call moved. `code.reply-pr-comments` gets no server-made decisions, because pr-block shows its drafts as composers with no decision card (see [gotchas.md](gotchas.md)).

`code.triage-pr-comments` gates one decision per drafted reply, each refing its `thread:<id>`, and the gate intake refuses a triage gate with no `decisions[]`. Approving it posts only the replies the user accepted, through `approveTriageGate` (`src/decisions/triage.ts`), so a drafted reply with no decision is not posted.

## D8. A self-approval records who decided

**`project.elaborate` still approves its own draft when the daemon's triggers are clear ([conversational-steps.md](conversational-steps.md) D9, [project-planning.md](project-planning.md) D16).** The job asked to keep that. Before resolving, the self-approval records every open decision as accepted by `session`, in the same write as the resolve (`DecisionStore.acceptOpenAndResolve`). The record shows what was decided and that the user didn't decide it. A trigger instead opens the step to the user, who decides the sequence like any other. A decision the user rejected, a Decline, or a verdict still on its way refuses the self-approval.

## Storage

`0016_decisions.sql` holds `decision_sequence`, `decision_item`, `decision_verdict` and `decision_message`, behind `DecisionStore` (`src/decisions/store.ts`). How a resubmit revises a row, what binds a sequence to a draft, the applier's sweep and the known gaps are in [storage.md](storage.md#d15-decision-sequences) D15. The PWA reads one snapshot per job (`src/decisions/snapshot.ts`) through `src/pwa/state/decisions.js` and `src/pwa/vm/decision-sequence.js`, and renders it with `work/decision-card.js` ([conversational-steps.md](conversational-steps.md) D8).

## Measuring

`GET /api/decisions/stats` (`npm run decisions:stats`) tells whether authors decompose well. Per draft it gives decisions, rejects, asks, reopens and `resolved_s`, computed by `src/decisions/stats.ts` from what the store already keeps. `resolved_s` is split into `author_s` and `your_s`. `author_s` runs from a Reject or Ask reaching the author to the next version or the author's answer. `your_s` is the rest. `summary=1` gives medians per action over `days` (default 7), sequences beside single drafts.

A single draft is one sent without `decisions[]` that records both ends. A draft sent with them has a sequence saved in the same call, so a draft is a sequence's when one of its versions was saved at the draft's submit time. There are two kinds of single draft:
- A full plan review: from its first `plan_posted` to the user's `plan_approved`, or to a last `plan_rejected` once nothing is revising the plan. System approvals and resets decided nothing. Amendments are left out, because a bare Discard and `submit_continue` record no end.
- A write draft the user approved on its first round, read from the step's live drafts, which a Retry or reset clears.

A revised draft restarts its clock, a denied one leaves the step, and an author draft or gate without decisions keeps no submit time, so none of those count.

Each sequence stores the action that last sent it (`decision_sequence.action`); an older row falls back to its step as it is now. A Deny or skip-all of a sequenced write draft records the user's Decline on it. A sequence no user decided is listed as self-approved but kept out of the medians. That means session accepts and no user verdict (any of D6's three cases), or, for older rows, the `step_self_approved` job event.

## Alternatives

- **Derive decisions from the output heuristically.** Unreliable across actions, and it can't supply alternatives or reasoning.
- **Show everything, collapsed by default.** The wall of text returns behind the collapse.
- **Authors emit decisions live, one call each, waiting on each verdict.** Later decisions could adapt to earlier answers, but each costs 20-60 s of agent time, the session has to stay live, and the count is unknown. `dependsOn` reopening gives most of the adaptiveness.
- **An accept-all button.** See D6.
- **Keep a code spec as one decision, as Majula did.** The user asked to decide specs one at a time too, so `code.spec`'s gate is a sequence ([controller-loop.md](controller-loop.md)). `code.plan` has no gate: it records its decisions in the plan's `## Decisions` section.
- **Require every draft to carry decisions.** The first cut did, for nine actions declaring `outpost.decision: sequence`. Authors then invented filler, a category decision restating the plan, and inventoried trivial choices like parallelism and step splits. The user had to click through each to reach the one fork that mattered.
- **A declared decision kind for every action, as Majula has.** Outpost declares none. Whether a draft has forks is the draft's question, not the action's.
