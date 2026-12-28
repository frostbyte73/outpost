# 0005 — One local daemon owns ~/.outpost/, on a SQLite store by default

- Status: accepted, 2026-11-29
- Superseded by 0007

## Context

- There is one user. The sessions need the user's checkouts, credentials and Claude login, and those live on their Mac.
- Remote use is from a phone over Tailscale, and nothing should be on the public internet.
- A job's plan, steps, drafts and pins change together, and a crash must not leave half of a change applied.

## Decision

- One daemon process per runtime dir (`~/.outpost/`, or `OUTPOST_RUNTIME_DIR`), run by launchd as `local.outpost.$USER`. It owns all state, and a second daemon never shares the dir.
- Job, step, session and draft state goes through `Backend` (`src/db/backend.ts`) as commit batches of rows, events and receipts. The default store is SQLite via `node:sqlite` at `~/.outpost/outpost.db` (WAL, `synchronous=FULL`). `OUTPOST_STORE` may name Postgres. `memory:` and `pglite:` are test-only, and the daemon refuses them.
- File stores under `~/.outpost/` write by atomic rename. Secrets reach subprocesses through `~/.outpost/.env`, with `op://` values resolved through 1Password.
- Only the HTTPS+WS listener (`src/server.ts`) binds the tailnet. The hook and MCP listener binds 127.0.0.1 and checks `X-Daemon-Auth` on every endpoint.

## Alternatives

- A hosted service — it would need the user's repos, tokens and Claude login off their machine, and Tailscale already gives remote reach without exposure.
- JSON files only — no transaction spans job, step and draft.
- Postgres by default — a server to run for one user. It stays an option.

## Consequences

- There is no horizontal scale and no second user; neither is wanted.
- Side-by-side testing needs its own `OUTPOST_RUNTIME_DIR` (`docs/development.md`).
- A backup is a copy of `~/.outpost/`.
