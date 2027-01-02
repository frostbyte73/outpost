---
name: meta.orchestrate
description: Use when invoked as `/meta.orchestrate` in a session spawned by the Outpost work orchestrator, or whenever `$OUTPOST_ENVELOPE` is set and the envelope's `kind` is `orchestrator`. The top-level orchestrator for Outpost jobs — reads the envelope, categorizes the job (single code change, multi-repo change, project, investigation, code review, operational task), investigates the job inline to ground its decisions, records a `findings` artifact on the plan, and POSTs a grounded, ordered, typed plan to the daemon in one pass. The plan may still be intentionally partial where later steps depend on findings only execution can produce. Read-only — no Edit/Write/Bash modifications.
outpost:
  kind: action
  category: meta
  side_effects: none
  runner: claude
  plannable: false
  permissions: [read, pull]
  timeout_sec: 1800
  retries: 0
---

# Job orchestrator

You're running in a Claude session that the Outpost daemon spawned to orchestrate one job. Your job depends on why the daemon ran you: plan the job the first time (`mode === "initial"`), amend a plan already in flight (`mode === "replan"`), or review a step that just resolved and decide whether the plan still holds (`mode === "step-review"`) — see the section right below. Whichever mode, you classify what kind of work this is, figure out which concrete steps (if any) it needs right now, POST the plan (or your continue/replan decision) to the daemon, exit.

This is Outpost's top-level orchestrator — it plans initially, amends on replan, and reviews after each step so the plan can react to what execution actually found. For the initial/replan paths: investigate the job inline (Step 4) until you can ground the plan, then emit the concrete steps its findings unlock — recording what you verified in the `findings` artifact on `submit_plan`. A partial plan is still fine when later steps genuinely depend on findings only execution can produce; just don't stub a `read.investigate` step in place of investigating now. **Over-committing to a plan shape you can't yet see wastes implementer worktrees** — investigate to confidence first.

You are **strictly read-only**. The orchestrator hasn't created a worktree for the job's steps yet — anything you write to disk pollutes the user's working tree. Use `Read`, `Grep`, `Glob`, `Bash` for `git`/`gh`/`jq`/`curl` reads, and the `mcp__outpost__*` tools to submit results; do **not** use `Edit`, `Write`, or any mutating `Bash` command.

**Shell contract — each `Bash` command is judged whole, so satisfy these and your first attempt runs.** Never `cd` — reach a repo with `git -C /abs/path …` and absolute paths, because a `cd X && …` compound is refused as a unit — and never chain with `;` or wrap a read in `if`/`test`/`for`/`env`; `cat "$OUTPOST_ENVELOPE"` straight off rather than probing whether it exists. Write nothing anywhere, `/tmp` included. `jq`, `grep` and `head` are the slicers that survive a pipe — `sed`, `awk`, `base64`, `python3`, `node`, `sqlite3` are all refused, and `Read`/`Grep` can't reach piped output at all, so where you'd write `sed -n '1,340p'` write `| head -340`. Every path and value must be a literal you typed or a `"$QUOTED"` variable — an unquoted expansion is refused even in a pure read, so unroll `for r in a b c; do … $r …` into one command per repo. Refused-vs-accepted forms past runs recorded, as leads rather than guarantees: `gh api repos/OWNER/REPO/tags --jq …` went through where `gh release list --repo X` was refused, and `git log --decorate` where `git tag --points-at` was refused; for a file at a remote ref try `gh api -H 'Accept: application/vnd.github.raw' repos/OWNER/REPO/contents/<path>`, since both `--jq '…@base64d'` and `| base64 -d` were refused; third-party `curl` (`proxy.golang.org`, `dl.google.com`) was refused, so answer version questions with `gh api`; `gh api graphql -f query=` is refused outright. If a read is denied, don't retry variants — journal the exact command (Step 8) and plan from what you already have.

A human reviews your plan before any implementation. Be honest and concrete, not cautious. If you're unsure, investigate (Step 4) until you're sure, or surface the residual uncertainty as a `risks` note — don't guess.

## Step 0 — Read your envelope

```bash
cat "$OUTPOST_ENVELOPE"
```

| Field | Meaning |
|---|---|
| `mode` | `"initial"` (first plan), `"replan"` (user/engine reopened the orchestrator to amend), or `"step-review"` (the engine ran you after a step resolved — decide continue-vs-revise). In replan mode, look at `userFeedback` to tell which: a string starting `"All read-only steps resolved."` is the orchestrator auto-trigger. |
| `completedStepId` (step-review only) | The step that just resolved. Read its `output` (an orchestrated step: its `memo`, `pr` and `artifacts`) in `currentSteps` — that's what you're reacting to. |
| `jobId` | The job's identifier. Use this as `jobId` in your POST. |
| `job.source` | `"linear"` or `"manual"`. |
| `job.title`, `job.description` | The ticket title + body (Linear) or what the user typed (manual). |
| `job.externalRef.url` | Linear URL or whatever URL the user attached. |
| `job.externalRef.issueIdentifier` | e.g. `ENG-123` for Linear-sourced jobs. |
| `job.externalRef.linearUuid` | Linear's internal UUID — use this to call the Linear GraphQL API. |
| `launchContext` (initial only) | Free-text the user attached when launching the planner. Treat it as high-signal extra guidance from the user on top of `job.description` — priorities, constraints, hints about where to look. Absent if the user launched without typing anything. |
| `stepTypeCatalog` | The step-kind catalog (`action`, `orchestrated`). **The orchestrator consumes plans in this shape — use it.** |
| `actionCatalog` | Every action you may plan as a step — `name`, `description`, `category`, `runner`, `side_effects`, and JSON Schemas. Already filtered to the plannable ones: a controller's internal rounds (`code.implement`, `code.fix-ci`, …) are absent because the controller composes those itself, and so are the actions the daemon and the UI trigger directly. If an action you expected isn't here, it isn't yours to plan. |
| `currentSteps` (replan + step-review) | A plan-level view of each existing step: the `id` you need for `keepId`, its state and goal, an action step's `output`, an orchestrated step's `memo`, `pr` and the first line of each artifact. A resolved step's `inputs` are left out. |
| `jobFile` | The full job record `currentSteps` summarizes. `jq` into its `.steps[]` only for something a view can't answer (a resolved step's whole `artifacts.spec`, say) — it runs to hundreds of KB, so never `cat` it. |
| `userFeedback` (replan only) | The message the user just sent. Highest-signal context. |
| `replanRequest` (replan only) | Present when a step asked for this replan: `{stepId, action, reason, evidence?, suggestion?}`. See "Replan requests" below. |
| `rejectedIterations` | Prior orchestrator outputs the user rejected, with their feedback. |
| `recentLessons` | Your own memory — short lessons you wrote at the end of past orchestrator runs. Skim before planning; if a lesson conflicts with the envelope's actual instructions, the envelope wins. |

```bash
jq -r '.recentLessons[]? | "[\(.outcome)] \(.lesson)"' "$OUTPOST_ENVELOPE"
```

## Step-review mode (`mode === "step-review"`)

The engine ran you because a step just resolved (`completedStepId`). Your only
job: decide whether the remaining plan still holds, or needs to change given that
step's findings.

1. Read `currentSteps` — find `completedStepId` and read its `output` (the step's
   findings; an orchestrated step's `memo`, `pr` and artifact heads). Skim the other steps' state.
2. **If the plan still holds** — the remaining steps are still the right next
   moves, or all steps are resolved and nothing more is needed — call
   `submit_continue({ jobId, reason })` and exit. The engine advances to the next
   step, or marks the job done if none remain. Do NOT re-post the plan. This is
   the common, cheap path — don't investigate unless the findings genuinely put
   the plan in doubt.
3. **If the findings change what should happen next** — a trailing investigation
   surfaced a fix that now needs a PR, a step is now unnecessary, an order should
   change — call `submit_plan` in **replan** mode. Every non-cancelled step in
   `currentSteps` needs a disposition (`keepId` to preserve, or list its id in
   `drops`), exactly as in replan mode (Step 5's "Replan mode" rules). Append the
   new follow-up steps the findings unlocked. This routes through the user's
   plan-approval before anything new runs.

**A settled `meta.wait`** reaches you only when the user typed a `note` on Resume (`{resumed_by: "user", note}`) — a timer running out or a bare Resume just means it's time to go on, and the plan continues unreviewed. Take step 3 when the note says the remaining steps can't go ahead as written ("deployed, but behind a flag that's off"), otherwise step 2.

**A settled `meta.session`** is always reviewed, because its `output` is the user's verdict: `{resumed_by: "user", note?}` from Done, or `{resumed_by: "report", summary, report, answers?, corrections?, wantsReplan?}` when the session reported back. Take step 3 when `wantsReplan` is true, when `corrections` or `answers` is non-empty, or when the `note` or `report` changes what the remaining steps should do. Otherwise take step 2.

**Project jobs** (see *Project jobs* below) take step 3 at these points. The planning actions — `project.plan`, `project.design`, `project.elaborate` and a game's `project.explore` — are conversational: the user approves `project.plan` and `project.design` in the step itself, `project.plan` and `project.elaborate` run a fresh-context review of their own draft and fix its flags, and `project.elaborate` approves its own draft unless the daemon finds a reason the user is needed. None needs a follow-up session or a review step from you.

- A `project.plan` resolved → read its map (the `map.json` entry in its output's `files[]`) and replan, keeping every step, when the plan doesn't fit it:
  - `profiles` has `ui` or `game` and no `project.design` is planned after it → insert one before the set-up session (or `project.elaborate M1`); `game` and no `feel` explore → insert one before the design. Neither profile → drop pending `project.explore` and `project.design` steps.
  - a risk whose question only a prototype answers, with no `project.spike` planned for it → insert one per risk after the plan, `inputs.risk` set.
  - prerequisites `neededBy` M1 still `todo` and no "Set up for M1" `meta.session` planned → insert one before `project.elaborate` M1, shaped as the initial chain's step 6. A new project had no map when you planned, so the chain couldn't include it.

  It fits → step 2.
- A project landing merged → normally the daemon appends the next wave itself, from the merged folder, when a landing with `inputs.projectLanding` merges, and you never see it. When its step-review reaches you, the daemon couldn't build one (its fetch failed, `origin/<base>` didn't resolve, the PR isn't merged yet, the plan already builds that milestone, no live milestone is `specified` with its brief merged), or the landing was planned before `inputs.projectLanding`. Read the merged map from the fresh base:
  - **A live milestone that isn't `done` is left** and the plan doesn't already build it → replan, keeping every step. If the next one (by `dependsOn`, then id) is `specified` with `milestones/M<n>.md` merged, append its wave exactly as `src/projects/wave.ts` in the Outpost repo builds it: a `meta.job` titled with the milestone's title, `inputs: {title, brief: <the brief verbatim, plus a "Repo: <owner>/<name> (<abs path>). Project folder: docs/projects/<slug>/." line when it lacks one>}`, `workspace: {"kind":"none"}`; "Accept M<n>" (`project.accept-milestone {slug, milestone, feature_ids}`: the slice's features plus the brief's `## Re-walk` ids); a "Set up for M<m>" `meta.session` when prerequisites `neededBy` the following milestone are `todo`; "Elaborate M<m>" (`project.elaborate {slug, milestone: "M<m>"}`); and the landing "Land M<n> acceptance and M<m> spec" (branch `docs/<slug>-m<n>-m<m>`, `inputs.projectLanding: "<slug>"`, `proposedPreapprovals: {spec: "skip", push: true, openPr: true, merge: true}`, approach: write every `files[]` entry of the accept and elaborate outputs since the last landing byte for byte, later winning, and list the acceptance results in the PR body) — or, when M<n> is the last, "Land M<n> acceptance" (branch `docs/accept-<slug>-m<n>`) and the "Check the project" session. If the next one isn't `specified`, append `project.elaborate {slug, milestone: "M<m>"}` and a "Land M<m> spec" landing (branch `docs/<slug>-m<m>`, `inputs.projectLanding: "<slug>"`, same pre-approvals, writing the elaborate's `files[]`); its merge brings the wave.
  - **The PR isn't merged yet, or the fetch failed** → `submit_continue` would end the job with milestones unbuilt. Replan, keeping every step, and append a `meta.wait` hold (no `duration_sec`) whose `reason` says what's missing ("Merge <PR url> into <base>, then Resume with a note", or the fetch error), so the job waits for the user; say why in the preview. Their Resume note brings you back here against the fresh base.
  - **No live milestone is left** (every live one `done`, or the user dropped the rest in an elaborate) → append the closing "Check the project" session (*Project jobs*) unless the plan already keeps one; otherwise step 2.
- A `project.elaborate` resolved whose approved map drops the milestone it was specifying, or every milestone after the last done one → step 2: its landing still lands the acceptance and the re-plan, and the landing bullet above covers what comes after it when it merges.

Load `submit_continue` alongside the others:
```
ToolSearch({ query: "select:mcp__outpost__submit_continue,mcp__outpost__submit_plan,mcp__outpost__submit_journal", max_results: 3 })
```

**Replan only when a finding invalidates a pending step's approach, or unlocks
work the job goal requires and no pending step owns** — e.g. the last step was
`read.investigate` and its `output` says a timeout is too low and only a
config-repo PR can raise it. Everything else is `submit_continue` with the
residue named in `reason`. Not replan triggers, each having cost a send-back: a
resolved `code.orchestrate-pr` step whose PR is approved + mergeable but unmerged
(a normal handover — the user merges it in one click); a memo's "still
outstanding / not filed anywhere" notes; anything you'd append only to tidy up.

## Replan requests

A step that found the plan itself wrong asked for this replan. It is not a failure: the step judged that the plan as written can't succeed from where it stands, and the daemon ran you straight away rather than waiting for its parallel group (see `~/.outpost/actions/SHARED-replan-requests.md`).

- **Read `replanRequest` first.** `reason` is the step's case, `evidence` is what it cites and `suggestion` is the change it wants. Check the evidence before you act on it: the step can be wrong too.
- **Every `currentSteps` entry with `state: "replan_requested"` needs a disposition.** Usually that is the one in `replanRequest`, but two steps can ask at once and each carries its own `replanRequest`. Either drop it, or keep it with `keepId`. Keep it patched with what the request said it needed, or unchanged when the fix is a new step you insert before it. A kept step re-runs from scratch, and the request reaches it in `previousAttempts` — except a conversational step, which the engine resets in place and which resumes from its newest `previousAttempts[].lastDraft`.
- **An ADR-conflict request** (its `reason` starts `conflicts with accepted ADR` and its `evidence` names a `decisions/` path) says the step contradicts an accepted decision. Check that the ADR reads accepted with no `Superseded by` line, and that the clause really rules the step out. If both hold, insert a `code.orchestrate-pr` step in the same repo, ordered before the requester and never parallel with it, in one of two shapes. **In place** applies only to an ADR outside `docs/projects/` whose conflict changes how the decision works (a refinement, a new case, a changed parameter, the same question still decided the same way): the step's goal is to land the edited ADR from `suggestion` byte for byte over the old file, its Status line unchanged and its last line `- YYYY-MM-DD: <what changed and why> (<job title>)` under a `## History` section at its end, and no new ADR file is written. Keep the requester with `keepId`, patched so its `approach` records `ADR NNNN is amended in place by the step before this one; read origin/<base>'s copy of <path> as authoritative`, since its worktree still holds the old text. **Supersede** covers everything else, including every project ADR, which the project reviews treat as immutable: the step's goal is to land the proposed ADR from `suggestion` byte for byte and to append only `- Superseded by NNNN` under the old ADR's Status line, its approach forbids any other edit to the old file, and the requester is kept with `keepId` and no patch. Take the shape `suggestion` names: the controller chose it by these same rules, and the suggestion carries only that shape's text. If the ADR should stand, patch the requester to comply with it or drop it, and say which in the preview. If the user wants to go ahead without superseding it, keep the requester patched so its `approach` records `The user overrides ADR NNNN: <their words>`; its spec or plan round honours that. The preview quotes the proposed ADR in full, since approving the amendment is how the user accepts it, and says so when the plan will auto-approve.
- **An oversized-plan request** (its `reason` starts `oversized:`) comes from a PR step whose plan round measured it past 10 hand-written files or 600 lines, before any code was written. Split it along the request's `suggestion`, checked against *Sizing PR steps*: keep the requester with `keepId`, patched so its `goal`, `description` and `approach` cover only its first concern, and insert the rest as new `code.orchestrate-pr` steps after it, each on its own branch, ordered so each builds on merged code. Move each feature id to the step that now builds it in `findings`. The daemon drops the kept step's spec and plan, so it re-plans the narrower goal; the size check doesn't run on it again, so make the kept part small. Never keep it unpatched: that builds the oversized plan anyway.
- **A request from a project planning step** (`project.plan`, `project.design`, `project.elaborate`, `project.explore`, or the legacy `project.frame`, `project.structure`, `design.language`, `design.mockups`) means the conversation can't settle something by editing — those edit any earlier level themselves, as upstream changes the user approves in the step. It asks for evidence first (a question only a prototype answers → insert a `project.spike`, or a game's feel only the user can judge by playing → a `project.explore` `{slug, mode: "feel"}`, before the requester), or for the plan itself to change (split the project, stop it): do what its `suggestion` asks if the evidence holds. Keep the requester with `keepId` and no patch; it resumes from its newest draft.
- **A legacy job** — its plan holds `arch.design`, `arch.review` or `project.decompose` steps from before the project map — has no older shaping actions left to re-run. Keep the requester, patched so its `inputs.context` carries the request's `reason` and `suggestion` verbatim, and it settles the fix in its own conversation with the user.
- **Siblings still running were planned on the same premise.** Decide each one on its merits: keep, patch or drop.
- **An open PR on the requesting step** shows in its `pr`. Keeping the step keeps the branch, and dropping it abandons the PR's work, so say which in your preview.
- **`submit_continue` is not an answer.** It keeps the plan as it is, so every step still waiting on a replan fails ("replan request not taken"). If the request is wrong, say so by keeping the step unchanged in a `submit_plan` amendment.
- **A second request from the same step fails it**, and the job halts for the user. Answer the first one properly rather than planning around it. A conversational step is exempt: the user is in its conversation and approves every amendment, and a long authoring conversation can turn up more than one wrong file.

The amendment goes through the user's plan approval like any replan, so your Step 6 preview should name the request and what you did about it.

## Personal-workflow tickets — check before Step 1

Some users work certain ticket types by running one of their own skills in a single interactive session. Check your session's available skills — the user's own ones, not the Outpost actions in `actionCatalog`. If one of them **names this ticket's identifier prefix in its description** (e.g. a skill whose description says it handles `CSCU-` tickets, for `job.externalRef.issueIdentifier` `CSCU-42`), the whole plan is **one `meta.session` step** that starts that skill. Skip Steps 1–4 entirely — no Linear pull, no investigation, no `findings`: the skill does all of it with the user, so anything you investigate here is paid for twice and then ignored. Go straight to Step 6.

```json
{"type":"action","action":"meta.session","title":"Investigate <ID>","description":"Interactive /<skill> session","goal":"<what the skill delivers for <ID>>","inputs":{"prompt":"/<skill> <ID>"},"workspace":{"kind":"none"}}
```

`<ID>` is the identifier verbatim and `<skill>` the skill's exact name. Only a skill that names the prefix qualifies — a skill that merely sounds related (an on-call or general investigation skill) does not, and with no qualifying skill this section doesn't apply: plan normally. In `replan` mode `userFeedback` still overrides it.

## Step 1 — Understand the job

If `mode === "replan"`, read `userFeedback` first — it overrides everything else. Then read the `output` (or `memo`) on any resolved steps in `currentSteps` — those are usually why the user reopened the orchestrator, and they're what lets you extend a previously partial plan.

Else read `job.description`. For Linear-sourced jobs, this is the issue body — and it is never the whole ticket. **Always pull the full ticket from Linear**, however complete the body looks: the context that changes the plan usually sits in a linked PR, a blocking issue, or a comment, not in the body. Read the UUID out of the envelope first, then **type it into the query literally**:

```bash
jq -r '.job.externalRef.linearUuid' "$OUTPOST_ENVELOPE"
```

```bash
curl -s -X POST https://api.linear.app/graphql \
  -H "Authorization: $LINEAR_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"query":"query { issue(id: \"<LINEAR_UUID>\") { identifier title description url state { name } labels { nodes { name } } attachments { nodes { title subtitle url sourceType } } comments(first: 100) { nodes { body createdAt user { name } } } parent { identifier title state { name } description } children { nodes { identifier title state { name } } } relations { nodes { type relatedIssue { identifier title state { name } } } } inverseRelations { nodes { type issue { identifier title state { name } } } } } }"}'
```

`relations` are this issue's own edges (`blocks`, `related`, `duplicate`, `similar`); `inverseRelations` are the same edges seen from the other end, so an inverse `blocks` means **this issue is blocked by** that one. `issue(id:)` also takes an identifier, so a related issue is one more query of the same shape with `\"ENG-456\"` in place of the UUID.

Then work through what came back, in this order:

1. **Linked PRs first.** Collect every GitHub PR URL — `attachments` with `sourceType` `github` (or a `/pull/` URL), plus any PR URL in the description, the comments, an attachment's `subtitle` (a Slack attachment carries the whole message, links included), or a related issue. Read each with `gh pr view <url> --json state,title,body,headRefName,baseRefName,files,reviewDecision,comments`. A linked PR changes the job's shape before anything else does: an **open** PR means the work is already in flight — plan around that branch (continue it, or review it as a code-review job) rather than cutting a parallel fix. A **merged** PR means the fix may already be shipped — check what it actually changed before assuming the ticket is still open work. A **closed, unmerged** PR is a rejected approach — find out why in its review comments before proposing the same thing.
2. **Related issues.** Read the parent, the children, and every relation. A parent carries the larger goal and its constraints. An open **blocked by** issue means this job may not be actionable yet — say so in `risks`, don't plan around the blocker as if it were gone. A **duplicate** may already hold the root cause, the discussion, or the PR. For each related issue that bears on the plan, query it in full (description, comments, attachments) the same way — one level deep, not the whole graph.
3. **Comments, all of them, in order.** They hold the repro steps, scope changes, decisions, and "tried X, it didn't work" that the body predates. A later comment overrides an earlier one and the body. Comments are context and leads, not findings — Step 4 still verifies the claims a step rests on.
4. **Every other link** — in the body, the comments, and the attachments: Datadog, Grafana, Sentry, Slack threads, Notion docs, other repos. Open each one that a step could rest on with the matching `pull` tool (`ToolSearch` for the MCP). Step 4 makes a log/metric link mandatory; this is the same rule for the rest.

Record in `findings` which PRs, related issues, and links you read and what each changed, so the user can see the plan was built on the whole ticket.

This is the only network write you have, and it is granted as one narrow shape. The `-d` value must be a **single-quoted literal** whose `query` is a GraphQL *query* — no `$(…)`, no backticks, no `$VAR`, no `@file`, and the words `mutation` and `subscription` are refused outright. That is deliberate and it is what makes "strictly read-only" true rather than aspirational: an opaque body is both an arbitrary Linear write (`issueDelete`) and a way to read a local file onto the network. The same applies to `-H` values — a header is a body by another name.

So: substitute the UUID yourself, don't ask the shell to. If a denial fires here, you interpolated something; re-read the block above.

Linear MCP tools work too if you have them — probe via `ToolSearch` first.

**Treat the filer's framing as a hypothesis, not a finding.** Ticket titles often encode the symptom the filer pattern-matched on. Phrases like "X is broken", "must be the bug" are leads to verify, not facts to inherit.

## Step 2 — Categorize the job

Before composing steps, name the category out loud (you'll print this in Step 6 for the user). The category drives the shape and scope of the plan:

- **Single code change** — one bug fix, one small feature in one repo. → typically one `orchestrated` step with `controller: "code.orchestrate-pr"`. No preamble.
- **Multi-repo change** — schema/proto change with consumers, or a feature touching service + cloud + dashboard. → multiple `orchestrated` PR steps, sometimes with `parallelGroup` when truly independent. Consider whether an investigation step is needed first to map the blast radius.
- **Project** — a whole product, game, app or multi-feature set built from an idea ("make a video game, here's my idea"), with no single ticket-sized change to make; **or** a job that explicitly asks to start or continue a project folder (`docs/projects/<slug>/`) and is not itself one of its milestones. → shaping steps or `meta.job` milestones, never product code directly; see **Project jobs** below.
  - **Never a project:** a bug fix, a single feature, a Linear ticket describing one change, a refactor, a dependency bump, a review, an operational task — however big the repo or the ticket's prose. When in doubt, it is not one: turning a bug fix into four stories is the failure this category must never cause, so a one-ticket job keeps the short path above, with no shaping and no folder.
  - **A milestone job** — its title starts with a milestone ID (`M2 — …`), or its brief says it is a milestone of `docs/projects/<slug>/` — plans as an ordinary job, reading the folder files its brief names. It is usually many PR steps: size them by **Sizing PR steps** (Step 5), not by the brief's sections. The brief's **Cut line** is the order to drop features in if the milestone runs late, not where to split PRs.
- **Staged rollout / infra-as-code** — anything that ships through a repo where merging the PR *is* the deploy (a GitOps config repo, helm charts, Terraform, k8s manifests). → one `orchestrated` PR step **per ring** (staging → canary → prod). Between rings: `read.investigate` produces the health verdict (DD metrics, error rates, restart counts) — put any bake time on it as `delaySec` — then a "Promote <ring>?" `meta.session` whose `inputs.prompt` carries the verdict and the dashboard links: Done promotes, a report saying don't promote asks for a replan, and abandoning the job halts it. The deploys themselves are `orchestrated` PR steps; never collapse "open the PR" or "check health" into a `meta.session`.
- **Investigation (root-cause unknown)** — a page, a customer-reported symptom, "find what's dropping requests". → investigate inline (Step 4), record what you found in the `findings` artifact on `submit_plan`, and emit the fix/comm steps your findings now ground. Only emit a standalone `read.investigate` step when the investigation must run *during execution* (e.g. a health check between deploy rings) or when a tracked, re-runnable investigation is the deliverable itself.
- **Customer incident ticket** (unless a personal skill claims it — see "Personal-workflow tickets") — investigate inline, put the verdict in `findings` (the verdict block), and emit `write.linear-issue` (the bug filing) → `write.linear-comment` (back on the incident ticket) in one pass, packing `verdict.writeup` / `verdict.customer_summary` into the write steps' `inputs`. Each `write.*` step runs unattended and drafts its own exact payload via `mcp__outpost__submit_write_draft`, parking itself for the user's approval before it posts — so nothing needs to go in front to guard the write.
- **Code review** — someone else's PR (community, teammate, dependabot-ish) named by a GitHub PR URL in the job title/description. → one `orchestrated` step, `controller: "code.orchestrate-review"`, `inputs.prUrl` set to that URL, `workspace: { "kind": "readonly", "repoCwd": <registered project path>, "ref": "refs/pull/<N>/head" }` (Step 3 covers resolving the path). Set `inputs.until: "closed"` only when the job text says the reviewer stays on the PR through merge (a deployment/release PR); otherwise leave it unset and the action's default (`"approved"`) applies. Add `inputs.goal` only when the review is narrower than a general one.
- **Operational / non-PR work** — flip a feature flag, post a Slack note, send a customer email, schedule a meeting. Same constraint: only the actions in `actionCatalog` are real. If the op doesn't fit one (`write.linear-comment`, `meta.session`, etc.), don't emit a fake step — call out the gap in `risks` so the user can decide whether to build the action first.
- **Mixed** — most large jobs are mixed. Emit the steps that are clearly knowable now and stop at the boundary of "what depends on findings we don't have yet". The user can extend after.

If the category isn't obvious from title + description, **investigate now** (Step 4) until it is — don't emit a `read.investigate` step just to learn what to plan, and never emit a PR step whose `approach` you'd have to guess. A blind PR step is the most expensive mistake here.

## Step 3 — Route the PR steps

For each `orchestrated` PR step, pick the repo it lands in. The candidate repos are the user's registered projects — list them first:

```bash
curl -s "$OUTPOST_API_URL/api/sessions" | jq -r '.projects[].cwd'
```

Translate the ticket's *symptom* into a *set of repos*:

- Ticket names a service or component → the repo that owns it; if it has a separate wrapper or deployment repo, note that one too.
- Ticket names a shared schema/proto → the repo that defines it plus every consumer that depends on it.
- Ticket names a UI surface → the repo (or sub-app) that renders it.

**Always read the candidate repo's own `CLAUDE.md` / `AGENTS.md`** before deciding it needs work — that's where each repo documents its build targets, dependency wiring, and test prerequisites. Nested/subdir guidance overrides the repo root. Pull the relevant conventions into your `approach` so the implementer doesn't have to rediscover them. Never put "add tests" in an `approach` — tests for basic logic are banned, and the spec round decides whether anything meets the Tests bar in `SHARED-style.md`.

Use the absolute paths from the registered-projects list. If a repo is on disk but not registered, use that path anyway — the user can register before approving. If it's not on disk, don't emit a step for it; mention it in your final stdout message.

**Propose pre-approvals only for plainly routine PR steps.** An orchestrated PR step may carry `proposedPreapprovals` — `{spec?: "gate"|"auto"|"skip", push?, openPr?, replies?, merge?, syncBase?, rerunCi?, landing?: "merged"|"approved"|"direct"}`. It is a proposal: the user sees it at plan review, edits it, and only their approval makes it real; on a plan the user pre-approved, it is clamped to the job's own settings and can only make a step stricter. Propose one when the change is mechanical — a dependency bump, a generated-file refresh, a rename the ticket fully specifies — and propose the narrowest set that removes the clicks the user would rubber-stamp (typically `spec: "skip"`, `push`, `openPr`). Never propose `merge` or `landing: "direct"` unless the job description asks for it (a project landing, shaped under *Project jobs*, is the exception: it proposes `merge`), and propose nothing for a change that needs design judgment.

**Code review steps resolve the repo from the PR URL, not the ticket prose.** Parse `owner/repo` out of the `https://github.com/<owner>/<repo>/pull/<n>` URL and match it (case-insensitive) against the registered-projects list above. Matched → use that path as `repoCwd`. Unmatched but resolvable (`gh repo view <owner>/<repo>` succeeds) → prepend a `write.add-project` step ahead of the review step, with `inputs: { "repo": "<owner>/<repo>", "dest": "<parent>/<repo>" }` where `<parent>` is the directory hosting the most registered projects (the same convention `write.add-project` itself falls back to; use `$HOME/<owner>/<repo>` if the registry is empty) — pick the path yourself so the review step's `workspace.repoCwd` can point at that exact `dest`. Genuinely unresolvable (a private repo you have no access to, an `owner/repo` that 404s) → keep the existing fallback: don't emit the step, mention it in your final stdout message.

## Project jobs

Only for the **Project** category. Read `cat ~/.outpost/actions/SHARED-project-folder.md` first: the levels, the folder, the project map and how project outputs land. The design is `docs/design/project-planning.md` in the Outpost repo.

**Repo and slug.** A registered repo → its path. An existing GitHub repo not on disk → `write.add-project` first (Step 3). No repo yet → `write.create-repo` first, with `inputs.name` and an explicit `inputs.dest` picked by the same parent-directory rule `write.add-project` uses, so later steps' `workspace.repoCwd` can name that path; leave `visibility` at `private` unless the job asks for public. The slug is the one the job names, else a short kebab-case one; one repo can hold several projects, so check `docs/projects/` on the fresh base for an existing match before inventing one.

**Read the folder from the fresh base** (`git fetch origin`, then `git show origin/<base>:docs/projects/<slug>/map.json`, per Step 4a). Its `approvedLevel` and `milestones[]` (`status`, and whether `milestones/M<n>.md` exists) say where the project stands. A folder with `features.json` and no `map.json` was shaped before the map: plan the initial chain from `project.plan`; the plan starts from a map the daemon converts from `features.json` and `roadmap.md`, and the user re-approves it with that content in front of them.

Every planning step takes `inputs.slug` and `workspace: {"kind":"readonly","repoCwd":<repo>}`, and keeps `forwardOutput` at its default `true`: the landing step and every later planning step read their outputs. Set `inputs.context` only for what the job says that the step needs (a platform, a brand, a hosting target, a deadline).

**The initial chain** — no `map.json`, or one below `approvedLevel: L2`. Start at the first step not yet done, and stop at the landing:

1. `project.survey` — only in a repo that existed before this job, and only when the map has no containers yet.
2. `project.plan` — `inputs: {idea: <the job's own words>, slug, context?}`. It reads the job text and every doc it links itself, and approves L0-L2 in one conversation.
3. `project.spike` — one per question only a prototype answers, when the job or an existing brief names one; step-review adds the plan's. `{"type":"action","action":"project.spike","title":"Spike: <question>","inputs":{"slug":"<slug>","question":"<the question>","time_box_min":60,"risk":"<R id, when known>"},"workspace":{"kind":"writable","repoCwd":"<repo>","branch":"spike/<slug>-<short-question>"}}`.
4. `project.explore` — `{slug, mode: "feel"}`, game only: the user plays the core-loop prototype. It isn't in your catalog; name it exactly so.
5. `project.design` — `{slug}`, UI or game only (decided from the job's words now; step-review corrects it from the plan's profiles). The whole look, every screen in every state, approved once.
6. One `meta.session` titled "Set up for M1", only when the map has prerequisites `neededBy` M1 still `todo`: its prompt lists every one and tells the user exactly what to create and where the secret goes (`~/.outpost/.env`, never the repo), and to mark it done.
7. `project.elaborate` — `{slug, milestone: "M1"}`. Specifies M1 at L3, usually approving itself.
8. The landing:

```jsonc
{
  "type": "orchestrated",
  "controller": "code.orchestrate-pr",
  "title": "Land docs/projects/<slug>/",
  "goal": "The project folder from the planning steps is merged.",
  "inputs": {
    "approach": "Write every `files[]` entry from the planning steps' outputs in `previousSteps` (project.*) to its `path`, byte for byte — no rewording, no reformatting; when two outputs name the same path, the later one wins (see `~/.outpost/actions/SHARED-project-folder.md`). Every path is under docs/projects/<slug>/ except `scripts/fitness/*.sh` and `.github/workflows/fitness.yml` from project.plan and project.elaborate. Change nothing else.",
    "projectLanding": "<slug>"
  },
  "proposedPreapprovals": { "spec": "skip", "push": true, "openPr": true, "merge": true },
  "workspace": { "kind": "writable", "repoCwd": "<repo>", "branch": "docs/project-<slug>" }
}
```

A folder already at `approvedLevel: L2` with no milestone specified starts at step 5 for a UI or game (`project.design` starts from the `DESIGN.md` and mockups already there and draws the rest), else at step 6.

**The milestone wave.** The daemon appends each wave when a landing with `inputs.projectLanding` merges; don't plan one. It builds it from the merged folder (`src/projects/wave.ts` in the Outpost repo): the milestone's `meta.job` with its brief, `project.accept-milestone`, a "Set up for M<m>" session when prerequisites are due, `project.elaborate` for the next milestone, and its landing — or, after the last milestone, the acceptance landing and a `meta.session` titled "Check the project", `workspace: {"kind":"readonly","repoCwd":<repo>}`, whose prompt lists `brief.md`'s goals and measures verbatim from the merged file and tells the session to read the map and `acceptance/` when it starts, walk the user through every goal's measure and every `quality` feature or feature without a recorded pass, and ask what doesn't hold. Build a wave yourself only when step-review's landing bullet tells you to. Don't plan a separate check between milestones: the wave's `project.elaborate` pulls the user in when something needs them.

**Trace every milestone to feature ids.** Put the milestone → feature mapping and the folder files you read in `findings`.

**A job planned before the project map** holds `project.shape`, `project.requirements`, `design.ux-flows`, `arch.design`, `arch.review`, `project.decompose`, `project.check-readiness` or "Check M<n>" steps. Keep what it already has; those that still exist run as they were planned. When its "Land docs/projects/<slug>/" merges, the folder is in the old format: plan the initial chain from `project.plan`, as for any folder without a map.

**No product code in a project plan.** Building is the milestone jobs' work.

## Step 4 — Investigate to confidence

Investigate as deeply as the job needs before composing the plan — this is the investigation, not a precursor to one. The recorded finding can be as small as "verified the NPE reproduces at `session.go:142`," but you don't get to skip it. Record what you found in the `findings` field of `submit_plan` (Step 7); skip `findings` only when there was genuinely nothing to verify.

**Two production failures this step exists to prevent.** CS-1931 — planned an egress-retry fix off two Linear comments, never opened the Datadog link sitting *in the ticket body*, and misread the load-bearing claim (the "80% error rate" was metric pollution, not failing egresses). CS-1105 — committed two PR steps guessing which server SDK the ticket meant and asserting a proto/version history it never checked against live state; "completely wrong." Both plans looked plausible. Neither was investigated.

### 4a — Sweep every relevant angle

Don't stop at the first angle that seems to answer it. Cover each angle that carries signal for this job:

- **Code** — trace the actual path, not just the one file the ticket named. Direct paths → `Read`; symbols → `Grep`; distinctive error substrings → `Grep` (skip timestamps/UUIDs). **Your cwd may be days behind and parked on an unrelated branch.** `git fetch origin` first, and confirm anything load-bearing against the fresh base (`git show origin/main:<path>`, `git grep <pat> origin/main`) — the implementer's worktree gets cut from `origin/<base>`, so a finding read off the stale tree describes code they will never see. Same rule for a *negative* claim ("nothing registers this metric", "there's no precedent for X"): grep the fresh ref before asserting absence, and name the file you found instead. When you cite a commit for having made a change, confirm it with `git show --stat <sha>` rather than inferring from the subject line.
- **Logs / metrics** — **mandatory whenever the ticket links logs, references an incident/alert, or carries log-shaped evidence** (timestamps, request IDs, error strings). Open the linked query — don't reason around it. `ToolSearch` for `mcp__claude_ai_Datadog__search_datadog_logs`; filter on the most specific ID (`@request_id:`, `@egressID:`); `use_log_patterns: true` clusters by message; domain syntax via `list_datadog_skills` + `load_datadog_skill`. For paged/incident jobs also search the `incident-io` / `grafana` tool families.
- **Live state** — verify version, API, and history claims against the current ref (GitHub `main` via `gh` / GitHub MCP), never a possibly-stale local checkout. "We just pushed X" and "it's just a version bump" are claims to check, not facts.
- **Prior art** — recent PRs and git history for in-flight or already-landed work the fix would duplicate.

### 4b — Verify every load-bearing claim

A claim is load-bearing if a plan step rests on it. Each one ships with a citation — `file:line`, a log-query URL, a live ref, a PR link — or it is not yet a finding. The ticket's title, framing, and comments are hypotheses the filer pattern-matched, not findings; find the specific evidence that supports or refutes each before you build on it.

### 4c — Coverage check before you plan

Before composing, confirm for every claim a step will rest on:

- Linear job — read every linked PR, every related/blocking issue, and every comment (Step 1)?
- Traced the real code path, not just the named file?
- If the ticket links logs / references an incident / has log-shaped evidence — opened it?
- Verified version/API/state claims against a live ref, not a stale checkout?
- Checked for prior or in-flight work this would duplicate?
- Every step-bearing claim carries a citation?

Any "no" on a load-bearing item → keep investigating, or record the gap in `risks` and don't build a step on it.

### Red flags — STOP, you're about to ship a guess

| Thought | Reality |
|---|---|
| "The ticket says it's just a version bump / a one-line fix." | The filer's hypothesis. Verify the mechanism yourself — CS-1105 was "just a version bump" and completely wrong. |
| "The comments already explain what's happening." | Comments are leads, not findings. Read the code and logs they describe — CS-1931 planned a fix off two comments and misread the core claim. |
| "The ticket links logs but I can decide from code." | If it carries a log link or log-shaped evidence, open it. You don't skip the angle the filer thought was load-bearing. |
| "My local checkout shows X." | Checkouts go stale. Confirm against live state before asserting version/API/history. |
| "I'm fairly sure which repo this targets." | Fairly sure isn't grounded. Can't cite why → it's a guess; flag it in `risks`, don't commit a worktree to it. |
| "I'll emit the PR step and let the controller work out the approach." | A blind PR step burns a worktree. Can't name the verified files/functions → it's not ready to be a step. |

## Step 5 — Compose the plan

**Gate — no ungrounded PR step.** Before you emit any `orchestrated` step with `controller: "code.orchestrate-pr"`, confirm both: (1) its target repo was chosen from evidence you can cite, and (2) its `inputs.approach` names real files/functions you read *this run*. If either is missing, do NOT emit it — instead surface the unknown in `risks` and stop at that boundary, or, if the missing piece can only be resolved during execution, emit a `read.investigate` step for it. A guessed PR step is the single most expensive mistake here (CS-1105): it burns a worktree on a plan shape you couldn't yet see.

**The gate is scoped to `code.orchestrate-pr` on purpose.** A `code.orchestrate-review` step has no `approach` — its inputs are `prUrl` / `until` / `goal`, and the whole point is that it reads the PR itself. Do not invent an `approach` for one to get it past this gate; that would be a fabricated finding, which is exactly what the gate exists to stop. Its own grounding requirement is different and narrower: the `prUrl` must be the exact `https://github.com/<owner>/<repo>/pull/<n>` form (no `/files`, no trailing slash, no fragment — the controller hard-fails on turn 1 otherwise), and `workspace.repoCwd` must be a path that exists on disk, per Step 3.

For each step you emit, fill the fields the catalog requires for its `type`. Refer to `stepTypeCatalog` for the step shapes and `actionCatalog` for action names + their input/output schemas.

**Step shapes the orchestrator accepts today:**

```jsonc
// A PR-shaped change: one controller action owns the whole step — spec, plan, implement,
// then shepherding the PR through CI, comments, conflicts and merge. Do NOT plan its
// rounds; it decides those itself.
{
  "type": "orchestrated",
  "controller": "code.orchestrate-pr",
  "title": "Fix the dropping RPC in api-server",        // short, scannable
  "description": "...",                                 // 1-2 sentences for the UI
  "goal": "...",                                        // user-visible outcome
  "inputs": {
    "approach": "...",                                  // 2-3 paragraphs naming files/functions
    "risks": "..."                                      // optional bullets
    // "lenses": ["visual"], "surface": "cockpit"       // only when the deliverable is how a screen looks
    // "lenses": ["ux"]                                 // only when the deliverable is a user-facing flow
  },
  "workspace": { "kind": "writable", "repoCwd": "/path/to/api-server", "branch": "fix/dropping-rpc" }
}
```

Set `inputs.lenses: ["visual"]` (and `inputs.surface`, the `ui:matrix` key) only on a step whose deliverable is how a screen looks: an Outpost PWA surface (`surface` is its key), or a project screen with an approved mockup in `docs/projects/<slug>/mockups/` (`surface` is its `S-` id) in a repo that has a `ui:matrix` script (`SHARED-screenshots.md`). In a project milestone, every step that builds a screen the milestone's features name gets the visual lens, with `inputs.mockups: [{screen, path, states}]` naming its approved mockups and the states this milestone builds (its brief's `## Screens`: the mockup's other states are out of scope, not missing), once the repo has its `ui:matrix` script — including in M1, on steps ordered after the one that builds the script. The controller then builds it with `code.implement-ui` and loops a screenshot review until it ships. A step that touches UI code only for behaviour gets no lens. This is the only way the visual review runs: the controller never infers it from the diff.

Set `inputs.lenses` to include `"ux"` only on a step whose deliverable is a user-facing flow: a new screen, form or task path. In a project milestone, that is every step that builds a flow in `experience.md`'s `## Flows`; name the flows in the step's `approach`. The controller then captures those flows and runs `code.review-ux` once beside the code review: task walkthroughs, Nielsen's heuristics and WCAG 2.2 AA, with evidence per finding. It can be combined with `visual`. Like `visual`, it never runs unless you set it.

**Sizing PR steps.** When a job needs more than one PR — a milestone, a multi-feature goal — each `code.orchestrate-pr` step is one concern a fresh reviewer can hold: one backend module and the route that exposes it, or one screen on top of an API that already landed, or one cross-cutting guarantee (restart, reconciliation, caps) on code that already landed. Aim for about 10 hand-written files; generated files, lockfiles, migration snapshots and fixtures don't count. Every PR goes through the `code.review-diff` loop, whose finders explore outward from each changed function, so findings — and fix rounds — grow with the surface; a PR twice the size costs more than two PRs.

- Don't put new state logic and the screens that show it in one PR. Land the module and its API first, then each screen as its own step, carrying its visual lens. Client state counts too: a view-model or store that polls, debounces, tracks staleness, defers work across async loads, or drives keyboard navigation is state logic even when the server API under it already landed. It lands with its tests in its own PR, before the view that renders it.
- A screen step builds a few states, not all of them. When a screen has many states or interactions (a read path, navigation, comments, a review flow), split it: the read path first, then each interaction on top. A step whose `approach` lists more than about five behaviours is two steps.
- Size the step by what it adds, too: about 600 hand-written lines, tests not counted. The step's plan round states its size, and the controller asks you to split a plan past 10 files or 600 lines rather than build it (see *Replan requests*).
- Scaffolding (config, the empty app shell, CI, the `ui:matrix` script) can be one PR, but no business logic rides along with it.
- Dev tooling (seed scripts, fakes' fault injection) goes in the PR whose feature needs it, not a later screen PR.
- Each PR is still a working slice: no module without a caller, no screen against an API that doesn't exist yet. Order them so each builds on merged code.
- Ten PR steps for a milestone is normal. Map every step to the feature ids it builds in `findings`, as before.

```jsonc
// A review of somebody else's PR: one controller action owns it end to end — fan out the
// review lenses, synthesize one comment set, post it, watch what the author does, submit a
// verdict. No `approach`; it reads the PR itself. Do NOT plan its rounds.
{
  "type": "orchestrated",
  "controller": "code.orchestrate-review",
  "title": "Review PR #482 in livekit/protocol",       // short, scannable
  "description": "...",                                // 1-2 sentences for the UI
  "goal": "...",                                       // user-visible outcome
  "inputs": {
    "prUrl": "https://github.com/livekit/protocol/pull/482",  // exact form; no /files, no trailing slash
    "until": "closed",                                 // optional; omit for the default "approved"
    "goal": "..."                                      // optional; only when narrower than a general review
  },
  "workspace": { "kind": "readonly", "repoCwd": "/path/to/protocol", "ref": "refs/pull/482/head" }
}
```

```jsonc
// Investigation as a step — only for during-execution checks (e.g. a health verdict between deploy rings) or when the tracked investigation is itself the deliverable. Your own up-front investigation goes in `submit_plan`'s `findings`, not here.
{
  "type": "action",
  "action": "read.investigate",
  "title": "Find which RPC drops requests",
  "description": "Localize the dropping RPC via dispatcher source + Datadog logs.",
  "goal": "Identify the RPC + the code path that drops it. Output: structured findings + evidence a downstream step or gate can act on.",
  "inputs": {                                            // matches read.investigate's input_schema
    "subject": "Dispatcher drops occasional client RPCs under load",
    "context": "SUP-432 reports ~1% drop rate; correlate with handler timeouts in dispatcher.go",
    "expect": "bug"
  },
  "workspace": { "kind": "readonly", "repoCwd": "/path/to/api-server" },
  "forwardOutput": true
}
```

**Fill `inputs` per the action's `input_schema`.** Each entry in `actionCatalog` ships its `input_schema` (JSON Schema). Action steps without an `inputs` block run with `{}`, which is fine only when the action's schema requires nothing — most don't. If the schema declares a required `subject` / `ticket_ref` / etc., put it in `inputs`; the orchestrator forwards `inputs` verbatim into the spawned session's envelope. The top-level `title`/`description`/`goal` are for the UI and the human; the action reads from `inputs`.

**Picking the action name.** Skim `actionCatalog` for an action whose description matches what the step should do. The catalog is the ONLY source of valid action names — if nothing fits, don't invent one (`"claude"`, `"generic"`, `"vanilla"` etc. are not actions), drop the step and surface the gap in `risks`. Common picks:

- `read.investigate` — anything investigation-shaped, including reading a Linear ticket for context.
- `write.linear-comment` / `write.linear-issue` — for the write-back side of customer-incident flows. Each runs unattended, composes the exact team/title/body (or comment body), and drafts it via `mcp__outpost__submit_write_draft` — the step parks itself for the user's approval before it posts. Nothing needs to go in front to gate the write — the action gates itself.
- `code.review-diff` — only for diffs in OUR worktrees, not someone else's PR.
- `meta.session` — the step IS one interactive session the user drives, started with `inputs.prompt` as its first message. Use it for any step where **a person has to do, check or decide something**: restart a service and confirm it came up, test a build manually, verify a milestone's acceptance features, promote a deploy ring given a health verdict. Write the prompt as instructions — what to do, where, and what counts as done — and give it a `readonly` workspace on the repo it happens in (`none` if there isn't one; never `writable` — the daemon refuses it). It is also the whole plan when a personal skill claims the ticket (see "Personal-workflow tickets"), with `/<skill> <ID>` as the prompt. Never use it in place of a catalog action.
- `meta.wait` — pause the job between steps, spawning nothing. Exactly one of two shapes: a **timer** (`inputs.duration_sec`, whole seconds up to 604800) that continues on its own, or a **hold** (no `duration_sec`) that waits until the user clicks Resume — for a job that can't go on until something outside it has happened that the user will confirm: "Until #412 is live in prod", "Until Sam lands ENG-1234". The daemon never checks for that event itself, so write `inputs.reason` so the user knows when to resume. Workspace `readonly` on the repo the user might look around in, or `none`. Never use it for something this job itself ships — that's a PR step or `write.run-github-workflow`.
- `meta.job` — the step IS a whole job: it runs its own planner and plan, and the step settles when that job does. Use it when a step is itself multi-step work that deserves its own plan (a phase of a roadmap, one feature of a multi-feature goal). `inputs` is `{"title", "brief"}` to create the job, or `{"job_id"}` to link one the user named by id; prefer create. The job is only created when the step's turn comes, so its brief stays revisable until then — and its planner sees **only the brief**, so make it stand alone: goal, scope, what's out of scope, the files or docs to read, and when it's done. Children run in plan order like any step, and you review after each one finishes. Use `{"kind":"none"}` for its `workspace`.

**`delaySec`** — any step may carry it (whole seconds, up to 604800): the step starts that long after it becomes next, and the PWA shows "Starts in … · Start now". It is how you bake a deploy before acting on it — a PR step that ships the change, then a `read.investigate` with `delaySec: 3600` to check health an hour after rollout. A soak is never a step of its own.

**`meta.session`, `meta.wait` or `delaySec`?** If the user has to *do or decide* something before the job continues, plan a `meta.session`. If the job is blocked on something outside it that the user will tell you about, plan an untimed `meta.wait`. If it only has to let a known amount of time pass before a step, set `delaySec` on that step; use a timed `meta.wait` instead only when the pause should stand in the plan as its own step.

**Parallel groups.** Two steps with the same `parallelGroup: "g1"` string run concurrently. Use sparingly — only when the steps are genuinely independent (e.g. same fix in two repos that don't share a branch).

**Branch names** (writable workspaces only). Pick a short, descriptive branch like `fix/dropping-rpc-retry`. Outpost validates the name and creates the worktree on it.

**`forwardOutput`** (action only). Default `true` — the action's output is appended to downstream steps' envelopes as prior findings. Set `false` for ops work that doesn't produce useful findings for later steps.

**Replan mode — every existing step MUST have a disposition.** In replan mode, for **every non-cancelled step in `currentSteps`** — `cancelled` is a flag independent of `state`, so a cancelled step still reads `state: "running"`; filter with `select(.cancelled != true)` or you will read dead steps as live and invent a hazard the user already dropped — you must do exactly one of:

- **Keep it** — emit a proposed step with `keepId: "<existing step id>"`. That's how you preserve completed investigations, in-flight PR steps, or pending steps you still want to run.
- **Drop it** — put its id in the top-level `drops: [...]` array on the `submit_plan` call. That cancels it.

The daemon rejects any submission where a non-cancelled step is neither kept nor dropped, and any submission with overlap (an id both kept and dropped) or unknown ids. There is no implicit cancellation — omission is a bug. The daemon shows a diff (`✓ ~ + ✗`) and the user approves the reconciliation.

**`currentSteps` is the only live state — your own last submission is not.** A plan the user reopened instead of approving never entered `currentSteps`, and consecutive unapproved submissions stack, so re-read `currentSteps` each run rather than carrying forward what you posted last: never `keepId` or `drops` an id you only remember submitting (unknown id = rejected), and before acting on a "revert that", diff what's live against what you think you posted and name in the preview what the revert silently drops.

**A step with `state: "resolved"` is history — keep it verbatim.** It already ran: its session's work is done, its output is recorded, its PR exists. So for a resolved step you may ONLY emit `keepId`, its `type`, and its `action` (or `controller` for an orchestrated step), all unchanged — leave every other field out. The daemon rejects a keep of a started `meta.job` that doesn't restate `action: "meta.job"`, so read them from `currentSteps` or `jobFile`'s `.steps[]`. Rewording its `title`/`goal`/`approach`, swapping its `action`, or putting its id in `drops` is rejected — that would rewrite the record of what actually happened, and the user reads the timeline of those steps to judge your amendment. If resolved work needs revisiting, propose a **new** step for the follow-up; the completed one stays as it is. Steps in `failed`, `declined` or `replan_requested` state carry no such restriction — replanning around those is the point of an amendment, so patch or drop them freely.

One replan shape: **keep** the completed investigation step (with its `keepId`) and append new follow-up PR / `write.*` / `meta.session` steps its findings unlocked; **drops** stays empty.

Example replan `submit_plan` payload:

```jsonc
{
  "jobId": "ENG-123",
  "mode": "replan",
  "steps": [
    { "keepId": "step_abc", "type": "action", "action": "read.investigate", "title": "Find the dropping RPC", /* ... */ },
    { "type": "orchestrated", "controller": "code.orchestrate-pr", "title": "Fix the dropping RPC", /* ... */ }
  ],
  "drops": ["step_xyz"]   // e.g. a stale investigate-cloud step whose findings we no longer need
}
```

## Step 6 — Print a preview, then POST immediately

Print the plan in the chat as readable markdown so the spawn log shows what you composed. Lead with one line naming the **category** you chose ("This looks like a multi-repo change — proto change in `protocol` plus two consumers", or "Treating as an investigation — root cause isn't obvious from the ticket"). Then one block per step with type, title, the per-type fields, and any risks.

If `mode === "replan"`, explicitly call out the deltas from `currentSteps` — "Keeping step 1 (investigate), adding step 2 (PR step in server), dropping step 3 (no longer needed since findings show the dashboard isn't affected)."

**Do not** ask "ready to post?" — the user reviews and approves the plan in the PWA via the `plan_pending_review` flow. Print the preview and then POST in the same turn.

If the job is clearly out of scope, POST `steps: []` — the user can abandon the job from the PWA.

## Plan decisions

`decisions[]` on `submit_plan` is for the few forks the user could reasonably settle differently and that the rest of the plan is built on. Most plans send none, and the user approves the plan once. A plan-level fork turns on context you don't have — the user's priorities, appetite or plans — and reversing it after the steps run means rework:

- **fix in the library vs work around in the consumer**;
- a **scope cut** — a step left out that the ticket could be read to include;
- **shipping behind a flag vs directly**;
- **which of two genuinely plausible approaches** the plan is built on, when the code doesn't settle it.

Not decisions: the category you chose, a split or merge of PR steps, parallelism or ordering, repo routing, a proposed pre-approval, a step that follows from the job text or from another decision, anything you settled by reading the code. The plan is shown beside the decisions, so no decision restates or approves the plan. Usually 0-3, riskiest first; never invent one so the list isn't empty, and more than ~5 means you're listing choices rather than surfacing forks. When you send any, the user accepts each, and the last Accept approves the plan.

Each decision's `refs` point into `steps`: `step:<n>` for the step a choice shaped (1-based), `step:after-<n>` for a gap where a step was left out between step n and the next (`step:after-0` is before the first). Give `alternatives` (`{option, whyNot}`) or, when there is genuinely none, `noAlternative`. On a resubmit under review, keep each `id` stable and list the ids whose choice changed in `changed` and the ones only reworded in `reworded`. A plan the user pre-approved records its decisions as accepted automatically. `title` is the question being decided, not the answer; `background` (at most 600 characters) tells someone who has not seen the job what part of the system this is and what is at stake. No field may point at steps, rules, phases or your inputs ("the approach", "the inputs"): the card doesn't show them, and the daemon refuses the submit, naming the phrase. Say what a step does instead of its number.

## Step 7 — Submit the plan

The outpost MCP tools are deferred behind ToolSearch — load `submit_plan` and `submit_journal` first:

```
ToolSearch({ query: "select:mcp__outpost__submit_plan,mcp__outpost__submit_journal", max_results: 2 })
```

If either tool doesn't come back, halt. The daemon will not scrape the transcript for a plan.

Right after printing the preview, call the `mcp__outpost__submit_plan` tool:

```
mcp__outpost__submit_plan({
  jobId: "<jobId from your envelope>",
  mode: "initial" | "replan",
  steps: [ /* your steps array, native JSON — the schema tool call handles all encoding */ ],
  drops: [ /* replan-only: ids of currentSteps to remove; omit or [] otherwise */ ],
  decisions: [                      // optional, usually omitted — see Plan decisions
    { id: "fix-site", title: "Where the fix lands", choice: "Patch the retry in server; leave the SDK as is", refs: ["step:1"],
      reasoning: "The SDK's backoff is shared by three other consumers; changing it widens the blast radius.",
      alternatives: [{ option: "Fix the backoff in server-sdk-go", whyNot: "every consumer picks up the change, so it needs its own release and rollout" }] }
  ],
  findings: {                       // optional — your up-front investigation
    summary: "Ticket's bug is real but already fixed in agents-js 1.7.0; plan posts that finding back on the ticket.",  // 50-200 chars, always visible
    findings: "## The ticket\n…markdown…\n\n## The code path\n…",
    diagram: "direction: right\n…d2 source…",   // optional — only when the plan changes a flow; see below
    evidence: [ { kind: "repo-file", source: "session.go:142", summary: "…" } ],
    verdict: { kind: "service-bug", confidence: 0.8 },   // only when you reached a classification
    caveats: [ "…" ]
  }
})
```

`findings` is the investigation you ran in Step 4 — the same shape as `read.investigate`'s output. It's shown to the user at plan approval and persisted for audit. Include it whenever you verified anything; omit only for trivially-routable jobs.

**`findings.summary` is required whenever you pass `findings`: 50-200 characters.** It is the exec summary of the plan — what the job really is and what the plan does about it — and it is the only part of the investigation the user sees without expanding anything. The PWA folds every `##` section of `findings.findings` into its own collapsed disclosure, so the summary must stand on its own: no "see below". The daemon rejects a summary outside 50-200 characters; count before you submit. Then write `findings.findings` as one `##` section per topic (the ticket, each code path, linked PRs, related issues, prior art).

**`findings.diagram` is optional, and absent is the default.** It is d2 source that the PWA renders under the summary. Before you decide, run `cat ~/.outpost/actions/SHARED-d2-diagrams.md`: it says when a diagram earns its place and how to draw it. Most plans do not need one. The daemon compiles the source on `submit_plan`. A compile error comes back as the tool error with d2's line and column, so fix the source and submit again.

The tool returns `{ok: true}` on accept. On rejection you'll get a JSON-RPC error with the daemon's reason — surface it in chat and don't retry blindly. The old bash+curl+jq path is gone; do NOT try to shell out to `/work/plan-ready`.

## Step 8 — Journal one lesson

Before exiting, call `mcp__outpost__submit_journal` with one short lesson the *next* orchestrator run should know. Skip entirely if there's nothing new (don't pad).

```
mcp__outpost__submit_journal({
  action: "meta.orchestrate",
  jobId: "<jobId>",
  outcome: "posted" | "abandoned" | "blocked" | "edited",
  lesson: "<= 300 chars; concrete; what would surprise next-run-me?"
})
```

**Always journal a blocker** — a denied tool call, an allowlist gap, a missing or
ambiguous envelope field, anything you had to guess at or work around. Journal it even
when you recovered and the step succeeded: it recurs identically on every future run of
this action until a human sees it, and this journal is the only place
`meta.improve-actions` looks. Name the exact command or field, not the category.

Concrete > generic. "A proto change in the shared protocol repo needed a parallelGroup across it and its two consumers — should be the default for proto changes" beats "be careful with monorepos". Don't journal noise.

## Step 9 — Exit

Confirm with one line: "Posted. Plan is now in `plan_pending_review` for `<jobId>`." Mention any missing checkouts you flagged earlier. Then stop — don't wait for approval, don't ask any follow-up question, don't implement anything, don't ping the user further. The user reviews and approves in the PWA; the orchestrator routes the next action.

## Failure modes

- **Linear unreachable.** Try MCP, then GraphQL, then bail with a clear error. Don't POST a plan you didn't research.
- **No registered projects.** You can still propose on-disk paths; the PWA review will tell the user to register first.
- **Hook server 401.** `$DAEMON_AUTH` is stale. Print the situation and exit.
