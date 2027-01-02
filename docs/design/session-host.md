# The session host

Sessions run in a second process, the session host (`src/host/`, `npm run host`, LaunchAgent `local.outpost.host.$USER`), so a daemon restart — a `kickstart -k`, an in-app update, a crash — loses no live session, no open permission gate and no in-flight outpost MCP call. The daemon attaches to the host over a socket, gets back everything that happened while it was away, and carries on. This is majula's ADR 0002 (`docs/projects/majula/decisions/0002-session-durability.md` in the majula repo), ported.

## Decisions

- **The host owns everything live**: the runtimes and their sessions (`sessions.ts`, `runtimes.ts`), each PreToolUse gate's pending promise and each relayed outpost MCP call (`relay.ts`), and every session's unacked events (`outbox.ts`). The daemon owns everything durable.
- **Agents' outpost MCP calls and permission gates go to the host, not the daemon.** Their outpost MCP server is a loopback endpoint in the host, each request proven by its session's launch credential (`mcp-endpoint.ts`); Codex and Cursor hook scripts call the host's `hook.sock`. For those, a daemon that's down is one the host waits for. Everything else still reaches the daemon directly: sessions still get `$OUTPOST_API_URL`, and an action that curls it (`write.add-project`, `write.create-repo`, `meta.orchestrate`, `project.accept-milestone`, `project.retro`) fails during a daemon bounce rather than waiting.
- **Daemon → host auth is stable**: `host.secret` and `host.sock` under `<runtimeDir>/state/`, both 0600 (`paths.ts`, `main.ts`). A per-boot secret would need pushing into running agents, which can't be done.
- **Gates fail closed, on one budget** (below) that covers daemon downtime and the user's decision time together.
- **A host crash fails sessions visibly.** There is no handover of live processes to a new host; the SDK can't do it.

Rejected: resuming every session from its transcript on each daemon restart (drops open gates and calls); a downtime-only 600 s budget (an unanswered gate would be denied silently overnight).

## Sockets

- **`host.sock`** carries length-prefixed JSON frames: a 4-byte big-endian length, then the body, at most 16 MiB (`MAX_FRAME`, `protocol.ts`). One daemon is attached at a time; a newer auth closes the older connection (`listener.ts`).
- **`hook.sock`** is HTTP: `POST /hook/codex` and `POST /hook/cursor`, authenticated by the session's `x-outpost-launch` credential (`hook-endpoint.ts`). It's bound only once the process owns `host.sock`, so a duplicate host never unlinks a live host's hook socket.
- At startup a refused or missing `host.sock` is stale and replaced; anything that answers may be a live host, and the new one exits. On SIGTERM a host closes the socket only if its inode is still the one it bound.
- The host loads `<runtimeDir>/.env` itself (`main.ts`), since launchd strips its environment as it does the daemon's.

## Frames

`src/host/protocol.ts` is the whole wire contract.

| daemon → host | |
|---|---|
| `auth` | `{secret, boot, protocols}`; the first frame of every attach |
| `status` | the only frame answered before auth; never attaches, so `install.sh` can probe without displacing the daemon |
| `spawn`, `turn`, `interrupt`, `stop` | drive a session. `spawn` carries `BootValues`, because a host outlives the boot that spawned it |
| `ack` | `{session_id, seq}`: the daemon has committed events up to `seq` |
| `decide` | answer a gate by `gate_id` |
| `mcp_result`, `rpc_result`, `tools_held` | answer a relayed call or a segment request; hold tools during a runtime switch |
| `hook` | the daemon still sends it from its own `/hook/codex` and `/hook/cursor` handlers, but the listener answers `unknown_frame` and the call hangs until detach. Only a session with a stale hook env (not pointed at `hook.sock`) reaches it |

| host → daemon | |
|---|---|
| `hello` | `{host_version, protocol, sessions, busy?}`: the live sessions and which are mid-turn (`busy` is absent from older hosts) |
| `status` | `{host_version, sessions}`: sessions a restart would lose, live or ended with events not yet acked |
| `event` | `{session_id, seq, at, entry}`: one numbered `OutEntry` |
| `gate`, `mcp` | an open gate or call, with its wall-clock `expires_at` |
| `gate_expired`, `segment` | a gate closed without a decision; a segment request |
| `hook_result` | defined but never sent |
| `replay_done` | the end of the attach replay |
| `error` | `protocol`, `unknown_frame`, `no_session`, `gate_not_open` |

Live frames (`gate`, `mcp`, `gate_expired`, `segment`) are sent only to an attached daemon and never buffered. Open gates and calls are re-sent from the relay on the next attach instead.

## Replay, and why every handler is idempotent

An attach is `auth` → `hello` → every open gate → every open MCP call → every unacked event → `replay_done`. The daemon may already have seen any of it, so each kind has a key it dedupes on:

- **Events by `(session_id, seq)`.** Each session numbers its entries. The daemon keeps `host_event_cursors(session_id, last_seq)` (migration `0013`, `host-client/client.ts`) and drops anything at or below it; `ack` prunes the host's outbox. A respawn under the same id numbers on and never reuses a seq the daemon may hold.
- **Gates by `gate_id`.** The host mints a random `gate_id` per gate, not the `tool_use_id`, because Codex patches and ACP calls gate several files in turn under one tool use. Within one daemon boot, a replayed `gate_id` the daemon already decided gets the same decision re-sent, not a second card (`remote-runtime.ts`). That memory is in-process, and `pending_approvals` drops a card once it resolves, so a daemon that dies between the user's decision and the `decide` reaching the host asks the user again. A permission card restored from `pending_approvals` (`0012`) after a restart is adopted by `(session_id, tool_use_id)` and answered through the replayed gate. A `decide` for a gate the host no longer holds gets `gate_not_open`.
- **MCP calls by `call_id`.** The `mcp_calls` row (`0014`) goes in before the handler runs, so a replayed call is answered from the ledger and runs at most once (`host-client/mcp-calls.ts`). Rows are kept 24 h. Once delivered, a call that expires tells the agent it *may* have run, never that it didn't.

## The wait budget

`OUTPOST_GATE_TIMEOUT_S` (default 3600, 60–86400, `config.ts`) is how long the host holds a gate or MCP call open on the wall clock, across daemon restarts, before failing it closed. It covers downtime and decision time together. It travels in each spawn's `BootValues.approval_timeout_ms`, so the host's gate keeps the budget of the boot that spawned the session. The daemon's card uses the current boot's value, closing at the earlier of its own `enqueuedAt + timeout` and the host's deadline (`approvals.ts`), so the effective budget is the smaller of the two. Expiry is wall-clock: a laptop that slept past the deadline expires the gate on wake, and a `decide` that lands past it expires the gate instead of answering it. The card closes a second ahead of the host (`CARD_LEAD_MS`) so an Approve never lands on a gate already denied. Without the host, `OUTPOST_APPROVAL_TIMEOUT_MS` applies instead.

## When the host restarts or crashes

On `hello`, `reconcileSessions` (`src/work/restart-reconcile.ts`) compares each running step's session with the host's `sessions`. For a session the host no longer has:

- The step fails **resumable**: "Session host restarted, so this step stopped. Resume or Retry." Its running dispatches fail too. It isn't re-run on its own, because the lost session may have had a call decided. The same failure follows a plain daemon restart when a session exited while the daemon was down: `hello` lists only live sessions, and reconcile runs before the replayed exit event.
- The exceptions: a conversational step is handed back to the user; a driven (interactive) session keeps its id for the user's next message to resume; an orchestrated step whose pending round was never delivered is left for that delivery; and a session whose runtime was switched goes through the runtime-switch path.

Separately, on a daemon restart (its first attach, when the host reports `busy`), `stallIdleSessions` handles sessions the host still has but which sat idle between turns, since whatever was due to move their step died with the old daemon. It parks them as stalls ("Outpost restarted while this session was between turns"), idle dispatches included. It hands an idle conversational step back to the user instead, and skips driven sessions and orchestrated steps whose round was never delivered.

**Resume** (`resumeLostSteps`) clears every resumable-failed step of the job together and resumes each from its transcript, so an open gate is asked again; it refuses while some other failure stands. **Retry** starts the step over. Without the host, running steps are re-spawned on boot as before.

## Upgrades

`HOST_VERSION` (`protocol.ts`) is bumped for any host change that needs a restart. That includes a new or changed outpost MCP tool: the host serves tools from its own loaded copy of `src/mcp-server.ts`, so host sessions see a tool only after the host restarts. The daemon offers `PROTOCOLS = [N, N-1]` and the host accepts an auth that includes its own `PROTOCOL`. So a daemon upgrade keeps a running host across one `PROTOCOL` bump, as long as the frames it sends are ones the N-1 host still understands. It doesn't adapt frames to the older protocol: a new runtime id or spawn field gets `unknown_frame`, and a second bump locks the old host out until it restarts.

**Host bumps from the in-app updater** (`src/update/host-restart.ts`). When a pull brings a new `HOST_VERSION`, or a daemon boots against an older host (a manual pull and kickstart), the daemon sets the `updatePaused` preference. The launch governor counts it as paused alongside the user's own `launchQueuePaused`, so only the user's clicks start turns and "idle" can arrive instead of being pushed back forever. Once nothing is mid-turn (`manager.workingCount()`, which includes adopted host sessions), it writes `hostRestartPlanned` and runs `launchctl kickstart -k` on the host's LaunchAgent. Idle sessions end, and the usual reconcile fails their steps resumable. On the next `hello` from a current host, the daemon clears the pause and resumes this restart's losses on its own (`jobsLostSince`, recorded as `system`): nothing was mid-turn, so no call was half-decided. A job also holding an older loss is left for the user. A host too old to attach (protocol mismatch) is restarted too, but with no `hostRestartPlanned`: its sessions were never visible, so Resume stays manual. A failed kickstart clears the pause and shows in the update status. An unsupervised daemon does none of this.

Peers follow along through the PWA (`src/pwa/state/fleet-update.js`): when backends report different running commits, it `POST`s `/api/update/sync` to each. That checks and applies whatever the auto-update setting is, and a backend level with or ahead of `origin/main` does nothing.

`install/install.sh` asks `src/host/upgrade-check.ts` what it may do to the host twice. The first check runs before anything is stopped, so a refusal there changes nothing. The second runs after the daemon is unloaded, and a refusal there reloads a launchd daemon that was loaded. "Sessions" counts live sessions plus ended ones whose events the daemon hasn't acked.

| host agent loaded | `status` probe | `--restart-host` | action |
|---|---|---|---|
| no | nothing listening | — | start |
| no | something listening | — | refuse: a host not started by launchd (`npm run host`) |
| yes | — | given | restart, ending its sessions |
| yes | nothing listening | — | restart |
| yes | no valid answer | — | refuse |
| yes | same version | — | keep; the rewritten plist applies on its next start |
| yes | other version, sessions > 0 | — | refuse |
| yes | other version, no sessions | — | restart |

Rerunning `install/install.sh` restarts the host when `HOST_VERSION` changed and it holds no sessions, or when its agent is loaded but not answering. A same-version host is kept whatever its session count. To restart it anyway, for example after host code changed without a bump, let its sessions finish and run `install/install.sh --restart-host`; that flag ends any session still live. Never `launchctl kickstart -k gui/$UID/local.outpost.host.$USER` with sessions live; that is a host crash, and the running steps it held fail as above.

## When the daemon uses it

Sessions run in the host when `OUTPOST_SESSION_HOST` isn't `0` or `false` and either the runtime dir is `~/.outpost` and `~/Library/LaunchAgents/local.outpost.host.$USER.plist` exists (`OUTPOST_HOST_PLIST_LABEL` overrides the label), or something already listens on `<runtimeDir>/state/host.sock` (`daemon.ts`). Otherwise they run in-process; the boot log says which. While the host is missing, rejects the secret or speaks another protocol, the client logs it once per reason and retries every 2 s; it never exits the daemon or delays boot.

On Linux, `install/install-systemd.sh` installs only the daemon unit and `outpost.service.template` sets `OUTPOST_SESSION_HOST=0`, so sessions run in-process.

## The boundary

`scripts/fitness/host-boundary.sh` fails if anything in `src/host/` imports `src/db`, `src/work`, `src/routes`, `src/storage` or `src/daemon`. The host must outlive daemon code changes, so its direct imports are limited to what both sides run: `src/runtime/`, `env-file.ts`, `src/mcp-server.ts` (the tool list and request handling) and `src/integrations/mcp-config.ts`. The check reads direct imports only, and the host already loads daemon-side modules transitively through `src/runtime/`, for example `runtime/claude/hooks.ts` → `permissions/gate.ts` → `work/write-draft.ts`, and `permissions/approval-mode.ts` → `storage/permission-config-store.ts` → `db/store.ts`. Little of that runs in the host, and `db/store.ts` opens nothing on load. Still, a new transitive path is something to check by hand; the fitness check won't catch it. Testing it: `tests/unit/host-sigkill.test.ts` and `OUTPOST_HOST_FAKE_RUNTIME`, in [development.md](../development.md).
