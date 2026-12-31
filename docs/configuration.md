# Configuration

The defaults work for most people. The one file worth knowing about is `~/.outpost/.env`.

## Secrets in `~/.outpost/.env`

The background service doesn't inherit your shell's environment, so anything Claude's subprocesses need at runtime goes in `~/.outpost/.env`, which the daemon reads at startup:

```bash
# The daemon's GitHub identity: PR creation, the PR watcher, review intake.
# `gh` uses it when installed; without `gh`, Outpost calls the GitHub API
# directly with it. With neither, GitHub features are off.
GITHUB_TOKEN=ghp_...

# Turns on the built-in hourly Linear intake routine (one job per issue assigned to you).
LINEAR_API_TOKEN=lin_api_...

# Let the PWA served by another of your daemons talk to this one (exact origins, comma-separated).
# OUTPOST_PEER_ORIGINS=https://work-laptop.tailXXXX.ts.net:8443

# One push signing key for all your daemons (npx web-push generate-vapid-keys); the same pair on each.
# OUTPOST_VAPID_PUBLIC_KEY=...
# OUTPOST_VAPID_PRIVATE_KEY=...

# Any other secrets your MCP servers or hooks expect.
```

Standard `KEY=value` syntax, `#` comments allowed, `export KEY=value` tolerated. Run `chmod 600 ~/.outpost/.env` after creating it, then restart Outpost.

### Or keep the secrets in 1Password

Any value that starts with `op://` is a [1Password CLI](https://developer.1password.com/docs/cli/) reference. The daemon resolves it through `op` at startup, so the file holds a pointer rather than the secret:

```bash
# Reference an item, not a value. Titles work, including ones with spaces;
# an item ID works too and survives a rename.
LINEAR_API_TOKEN=op://Employee/linear-api-key/password
GITHUB_TOKEN=op://Employee/github-pat/token
```

`op read` runs once per distinct reference, and plain `KEY=value` lines in the same file are unaffected. The CLI has to be signed in. With the desktop app, expect an unlock prompt when the daemon starts if 1Password is locked, and again when the session host starts, since it loads the same file.

A reference that won't resolve (1Password locked, item renamed, `op` missing) logs a warning and leaves that key unset until the next restart. The daemon still boots. If the unlock prompt goes unanswered for 60 seconds, the remaining references are skipped rather than each waiting out its own timeout, so a locked vault delays startup by at most a minute. To make an unresolvable reference fatal instead:

```bash
echo 'OUTPOST_ENV_STRICT=1' >> ~/.outpost/.env
```

If `op` isn't on the daemon's `PATH` (launchd doesn't inherit your shell's), name it outright. `/opt/homebrew/bin/op` and `/usr/local/bin/op` are searched automatically:

```bash
echo 'OUTPOST_OP_BIN=/path/to/op' >> ~/.outpost/.env
```

Both lines are read from this file, so there's no need to touch the plist.

## Environment variables

Precedence: **plist `EnvironmentVariables` > `~/.outpost/.env` > built-in defaults.** To override one permanently, add it to `~/.outpost/.env`, or to the plist under `<key>EnvironmentVariables</key>`, then restart.

| Var | Default | Purpose |
|---|---|---|
| `OUTPOST_HTTP_PORT` | `8080` | Plain-HTTP loopback listener port. Set to `0` to disable it — with Tailscale also unavailable, the daemon refuses to boot rather than start with no listener. |
| `OUTPOST_HTTPS_PORT` | `8443` | Port the PWA + WebSocket listen on over the tailnet. |
| `OUTPOST_HOOK_PORT` | `8444` | The daemon's loopback-only hook endpoint: orchestrator callbacks, and the outpost MCP server and Codex/Cursor hooks for sessions running in-process. Sessions in the session host use the host's own sockets instead. |
| `OUTPOST_PLIST_LABEL` | `local.outpost.$USER` | LaunchAgent label. Export **before** running `install/install.sh` for an org-style prefix like `com.example.outpost`. |
| `OUTPOST_RUNTIME_DIR` | `~/.outpost` | Where certs, jobs, worktrees, the installed action tree, and `.env` live. |
| `OUTPOST_PROJECTS_ROOT` | `~/.claude/projects` | Where the daemon scans for projects/sessions. |
| `OUTPOST_HOST` | auto-detected | Tailnet hostname used to locate the TLS cert+key in `OUTPOST_RUNTIME_DIR`. Override if auto-detection picks the wrong one. |
| `OUTPOST_BIND_ADDRESS` | auto-detected | Address the HTTPS listener binds. |
| `OUTPOST_PEER_ORIGINS` | unset | Comma-separated exact origins of your other Outpost daemons whose PWA may call this daemon's `/api` and open its WebSockets, e.g. `https://work-laptop.tailXXXX.ts.net:8443`. Each entry must be `http(s)://host[:port]` with no path or wildcard; invalid entries are logged and ignored. Other cross-origin pages can't read `/api` responses or open WebSockets. |
| `OUTPOST_SESSION_HOST` | on | Sessions run in the session host, which keeps them alive across daemon restarts, whenever its LaunchAgent is installed (for the default `~/.outpost` runtime dir) or a host is already listening on `<OUTPOST_RUNTIME_DIR>/state/host.sock` (e.g. `npm run host`). The daemon attaches over that socket, authenticating with the `host.secret` beside it, so start the host with the same `OUTPOST_RUNTIME_DIR` as the daemon. While the host is missing, rejects the secret or speaks another protocol, the daemon logs it once and retries every 2 s; it never exits or delays boot. `0` or `false` opts out: sessions run inside the daemon and end when it restarts. |
| `OUTPOST_VAPID_PUBLIC_KEY`, `OUTPOST_VAPID_PRIVATE_KEY` | unset (each daemon uses its own key) | A Web Push keypair for all your daemons to sign pushes with, so they share one key instead of each having its own. Generate it once with `npx web-push generate-vapid-keys`, put the same pair in each daemon's `.env` (`op://` references work), and restart. Setting or changing it invalidates existing push subscriptions; re-enable push in Settings on the daemon that serves the PWA. Both must be set; a partial or malformed pair is logged and ignored in favour of the daemon's own key. |
| `OUTPOST_APPROVAL_TIMEOUT_MS` | `600000` (10 min) | How long a pending approval card waits before the hook auto-rejects. Ignored when sessions run in the session host, which uses `OUTPOST_GATE_TIMEOUT_S`. |
| `OUTPOST_GATE_TIMEOUT_S` | `3600` (1 h) | When sessions run in the session host, how long the session host holds an open permission gate on the wall clock, across daemon restarts, before denying the call. Between `60` and `86400`. The card, a restored one included, closes a second before the host's deadline and can't be decided later. |
| `OUTPOST_STOP_THRESHOLD_MS` | `30000` | How long a session must be idle before a stop-hook counts it as done (drives "needs you" notifications). |
| `OUTPOST_PUSH_TTL_SECONDS` | `60` | TTL on outgoing Web Push messages. |

Anything else (`OUTPOST_CERT_PATH`, `OUTPOST_KEY_PATH`, `OUTPOST_ALLOWLIST_PATH`) exists for power users — see `src/config.ts` for the full list. `OUTPOST_VAPID_PATH` and `OUTPOST_PUSH_SUBS_PATH` only name the legacy VAPID-key and push-subscription files imported into `outpost.db` once; after that, the db is the only copy that changes. `OUTPOST_ENV_STRICT` and `OUTPOST_OP_BIN` are covered under [Or keep the secrets in 1Password](#or-keep-the-secrets-in-1password).

## Running the service

`install/install.sh` writes and loads two LaunchAgents: `local.outpost.$USER`, the daemon, and `local.outpost.host.$USER`, the session host your sessions run in, so a daemon restart or update keeps them. Re-run it any time. It always replaces the daemon. The host is left running when its version is unchanged, and restarted when the version changed and it holds no sessions. That count includes sessions that ended with events the daemon hasn't received yet. If the version changed and it holds sessions, the installer refuses. A refusal found before anything is stopped changes nothing. One found after the daemon was stopped reloads the daemon's LaunchAgent if it was loaded. `install/install.sh --restart-host` forces the restart and ends the host's sessions. It finds every project under `~/.claude/projects/` on its own, so there's no workspace to pick.

Before loading, the installer refuses to start if one of Outpost's ports is already in use, and names the process holding it. Any `OUTPOST_HTTP_PORT` / `OUTPOST_HTTPS_PORT` / `OUTPOST_HOOK_PORT` set on the install command line is saved to `~/.outpost/.env`, so `OUTPOST_HTTP_PORT=8090 install/install.sh` changes the port for good.

- **Logs:** `~/Library/Logs/outpost.{log,err.log}`, and the host's in `~/Library/Logs/outpost-host.{log,err.log}`
- **Restart:** `launchctl kickstart -k gui/$UID/local.outpost.$USER`. Live sessions carry on. Don't kickstart the host agent while sessions are live, because that ends them. Rerunning `install/install.sh` restarts the host only when its version changed and it holds no sessions, or when its agent is loaded but not answering. To restart it otherwise, let its sessions finish and run `install/install.sh --restart-host`.
- **Sleep:** Outpost is only reachable while the Mac is awake. The service blocks idle sleep while plugged in, but closing the lid without an external display still sleeps the machine.

## Updates

Outpost checks for new commits once a day. When there are some, an **Update available** link appears in the sidebar (on mobile, the header) and opens **Settings › Updates**, with **Update now** and **Pull updates automatically**. An update pulls, reinstalls dependencies if they changed, and restarts once no session is mid-turn. Updating is disabled while the checkout is off `main` or has local changes. An update restarts the daemon only, and the session host keeps running. An update that bumps the host's version takes effect when you next run `install/install.sh` with no sessions live.

## Uninstall

```bash
launchctl bootout gui/$UID/local.outpost.$USER
launchctl bootout gui/$UID/local.outpost.host.$USER
rm ~/Library/LaunchAgents/local.outpost.$USER.plist ~/Library/LaunchAgents/local.outpost.host.$USER.plist
rm -rf ~/.outpost
```

`~/.outpost` holds your jobs, worktrees, run history, and action tree — back it up first if you might want any of it. On Linux, see [Linux / WSL2](linux-wsl.md).
