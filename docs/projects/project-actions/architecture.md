# Outpost — architecture

Outpost is one Node daemon on the user's Mac that runs agent sessions (Claude Code, Codex, Cursor, ACP agents) against the user's repos as jobs of planned steps, and gates every tool call they make. A plain-ES-module PWA, served by the daemon over the tailnet, is its only UI.

## Context (C4 level 1)

```d2
direction: right
user: "frostbyte73 (phone, desktop browser)" {shape: person}
outpost: "Outpost (daemon + PWA)"
claude: "Claude Code (Anthropic API)"
agents: "Codex, Cursor, ACP agents"
github: GitHub
linear: Linear
tailnet: "Tailscale tailnet"
webpush: "Web Push service"
op: "1Password CLI"
user -> tailnet: HTTPS
tailnet -> outpost: "HTTPS + WS"
outpost -> claude: "Agent SDK sessions"
outpost -> agents: "JSON-RPC over stdio"
outpost -> github: "runGh: PRs, checks, reviews, merges"
outpost -> linear: "issues, comments"
outpost -> webpush: "push payloads"
webpush -> user: notification
outpost -> op: "op:// secret refs"
```

## Containers (C4 level 2)

```d2
direction: right
user: frostbyte73 {shape: person}
pwa: "PWA (src/pwa/)"
daemon: "daemon (src/daemon.ts), launchd local.outpost.USER"
agent: "agent session (src/runtime/: claude, codex, cursor, acp)"
capture: "outpost-screenshot, outpost-ux-probe (~/.outpost/bin/)"
db: "store (src/db/, ~/.outpost/outpost.db)" {shape: cylinder}
rt: "runtime dir (~/.outpost/: actions/, jobs/, .env, runtime-logs/)" {shape: cylinder}
wt: "git worktrees (~/.outpost/worktrees/)" {shape: cylinder}
github: GitHub
user -> pwa: "taps, keys"
pwa -> daemon: "REST /api/*, WS frames (tailnet HTTPS)"
daemon -> pwa: "job and session snapshots (WS)"
daemon -> agent: "spawn: /action + OUTPOST_ENVELOPE"
agent -> daemon: "tool gate + MCP submit_* (127.0.0.1)"
agent -> wt: "Edit, Write, Bash"
agent -> capture: "localhost URL"
capture -> pwa: "headless page load"
daemon -> wt: "worktree add, diff, snapshot"
daemon -> db: "commit batches"
daemon -> rt: "action sync, envelopes, JSON stores"
daemon -> github: runGh
```

- The daemon is one Node process per runtime dir (ADR 0005). Only `src/server.ts` listens on the tailnet; the hook and MCP listener (`src/permissions/hook-server.ts`, `src/mcp-server.ts`) binds 127.0.0.1 and checks `X-Daemon-Auth`.
- Inside it, code is clustered by concern (ADR 0003): `routes/` and `ws/` face the PWA; `work/`, `steps/` and `jobs/` run jobs; `runtime/` is the AgentRuntime boundary; `permissions/` is the gate; then `session/`, `git/`, `integrations/`, `schedules/`, `storage/`, `db/`, `actions/`, `update/`, `eval/`. File by file: `docs/design/repo-layout.md`.
- A job runs `planning → plan_pending_review → executing → done`, or ends `failed` / `abandoned`. `meta.orchestrate` plans it (`docs/design/orchestrator.md`). Each step is an `action` step (one session, one output) or an `orchestrated` step whose controller reports one `NextMove` per turn (`docs/design/controller-loop.md`).
- The PWA's desktop and mobile shells mount the same surface renderers over pure view-models in `src/pwa/vm/` (`src/pwa/DESIGN.md`).

## Key interfaces

| Interface | Between | Shape | Where |
|---|---|---|---|
| REST API | PWA → daemon | JSON over `/api/*`, one route factory per group | `src/routes/*.ts`, `src/pwa/net/` |
| WS frames | PWA ↔ daemon | typed messages; decoding is isolated so a throw can't kill the daemon | `src/ws/client-messages.ts`, `src/pwa/ws/dispatch.js` |
| Step envelope | daemon → session | `envelope.json` at `$OUTPOST_ENVELOPE`: inputs, job, previousSteps, workspace, catalog | `src/work/envelope.ts` |
| MCP tools | session → daemon | `submit_step_output`, `submit_step_progress`, `submit_plan`, `submit_write_draft`, `submit_journal`, … | `src/mcp-server.ts` |
| Tool gate | runtime hook → daemon | one call per tool use → allow or deny; fails closed | `src/permissions/gate.ts`, `src/runtime/claude/hooks.ts`, `src/runtime/codex/pretool-hook.ts`, `src/runtime/cursor/hooks.ts` |
| AgentRuntime | engine → runtime | `start(opts, cb)` → `RuntimeSession`, `capabilities`, `transcripts`, `deliverActions` | `src/runtime/types.ts`, `src/runtime/registry.ts` |
| Action | repo / installed copy → daemon | `SKILL.md` + `input.schema.json` + `output.schema.json` (+ `allowlist.json`) | `actions/<category>/<name>/`, `src/actions/registry.ts`, `src/actions/install.ts` |
| Controller move | controller → engine | one `NextMove` per turn, checked by the policy guards | `src/steps/orchestrated-policy.ts`, `src/work/orchestrated-runner.ts` |
| Write draft + pin | session → user → gate | the exact command text the user approves; a `push` call needs its pin | `src/work/write-draft.ts`, `src/work/write-draft-runner.ts` |
| Permission groups | config → gate | `core`, `read`, `pull`, `edit`, `push` rule sets | `config/permission-groups.default.json`, `src/permissions/allowlist.ts` |
| Store | daemon → db | `Backend`: commit batches of rows, events, changes, receipts | `src/db/backend.ts`, `src/db/adapters/` |
| GitHub | daemon → GitHub | `runGh(argv)`: the `gh` binary, or the API shim without it | `src/integrations/gh-cli.ts`, `src/integrations/gh-api-shim.ts` |
| Project folder | step ↔ step | `docs/projects/<slug>/` files, landed by PR, or by a direct commit on main under a direct landing | `actions/SHARED-project-folder.md` |
| Child job | `meta.job` step → child job | a new job whose standalone brief names `docs/projects/<slug>/`, or a linked job id; no session is spawned, and the step settles when the child does | `actions/meta/job/`, `src/steps/action.ts` |
| Readiness halt | `project.check-readiness` → engine | its verdict and four reasons; a FAIL fails the step, so the job stops before the build milestone after it | `src/steps/readiness.ts`, `actions/project/check-readiness/` |
| ADR binding | `decisions/` → `code.spec` → controller | accepted, unsuperseded ADRs in `docs/projects/*/decisions/` bind the spec; a conflict writes `artifacts.adrConflict`, and the controller asks for a replan with a superseding ADR | `actions/code/spec/SKILL.md`, `actions/code/orchestrate-pr/SKILL.md`, `src/work/engine.ts` |
| Acceptance evidence | `project.accept-milestone` → commit step | `features.json` in `files[]`, each passed feature citing `results[].evidence`; it is the only setter of `passes: true` | `actions/project/accept-milestone/`, `docs/projects/<slug>/features.json` |

## Stack

Node + TypeScript ESM daemon run by `tsx`, plain-ES-module PWA with no bundler: [ADR 0002](decisions/0002-stack-node-typescript-vanilla-pwa.md).

## Decisions

- [0001 — Bootstrap, then dogfood](decisions/0001-bootstrap-then-dogfood.md)
- [0002 — Stack: Node + TypeScript ESM daemon, plain-ES-module PWA](decisions/0002-stack-node-typescript-vanilla-pwa.md)
- [0003 — Backend clustered by concern, with a module-size ratchet](decisions/0003-clusters-and-module-size-ratchet.md)
- [0004 — Actions are skill folders, bundled in the repo and installed to ~/.outpost/actions/](decisions/0004-actions-are-skill-folders.md)
- [0005 — One local daemon owns ~/.outpost/, on a SQLite store by default](decisions/0005-one-local-daemon-sqlite-store.md)
- [0006 — Every tool call passes one fail-closed gate; writes need an approved pin](decisions/0006-one-fail-closed-gate-for-every-tool-call.md)

## Fitness functions

| Check | Rule | What violates it |
|---|---|---|
| `scripts/fitness/src-root-files.sh` | The `src/` root holds only its nine existing files (ADR 0003) | a new file such as `src/helpers.ts` |
| `scripts/fitness/module-size.sh` | No `src/` source file passes 1000 lines; the nine already past it stay under their caps (ADR 0003) | a 1001-line file, or `src/work/engine.ts` past 4000 |
| `scripts/fitness/schedules-no-work-values.sh` | `src/schedules/` imports only types from `src/work/` (ADR 0003) | `import { WorkEngine } from '../work/engine.js'` in `src/schedules/` |
| `scripts/fitness/action-dir-shape.sh` | Every action dir has `SKILL.md` and both schemas, in one of the seven categories (ADR 0004) | an action dir without `output.schema.json`, or `actions/misc/x/` |
| `scripts/fitness/pwa-relative-imports.sh` | `src/pwa/` JS imports only relative paths, and its HTML, CSS and `sw.js` load no external URL (ADR 0002) | `import { html } from 'lit'` in a PWA module, or a fonts.googleapis.com `<link>` in `src/pwa/index.html` |
| `fitness.yml` job `typecheck` | `npx tsc --noEmit` passes on Node 22 after `npm ci` (ADR 0002) | a type error such as `export const n: number = 'x';` in `src/config.ts` |

Run a check from the repo root with `sh scripts/fitness/<name>.sh`. CI (`.github/workflows/fitness.yml`) runs every one on push and pull request, and its `typecheck` job runs `npx tsc --noEmit`; `npm test` still doesn't typecheck. No grep can check the gate failing closed, one `NextMove` per turn, or writes only in `push`. Those rules stay in ADR 0006, `docs/design/` and the unit tests.
