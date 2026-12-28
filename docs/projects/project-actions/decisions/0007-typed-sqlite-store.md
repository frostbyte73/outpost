# 0007 — Every durable record in typed SQLite tables behind one synchronous store module

- Status: accepted, 2026-12-27
- Supersedes 0005

## Context

- There is one user, whose checkouts, credentials and Claude login live on their Mac. Remote use is from a phone over Tailscale.
- Every store interface the daemon's code calls is synchronous: `JobQueue.upsert`/`mutate` return the stored record and `WorkEngine` relies on it, and `PreferencesStore`, `SessionSeenStore` and the other `src/storage/*` stores are sync. Changing every caller to async would be larger than moving the data.
- `node:sqlite`'s `DatabaseSync` is synchronous. `Backend` (`src/db/backend.ts`) is Promise-based, and nothing but the boot lease uses it.
- Jobs, sessions, schedules and most other state are JSON files under `~/.outpost/`, and pending approvals live in memory, so a restart loses them.

## Decision

- One daemon process per runtime dir (`~/.outpost/`, or `OUTPOST_RUNTIME_DIR`), run by launchd as `local.outpost.$USER`, owns all state. A second daemon never shares the dir.
- All durable state goes through `src/db/store.ts`, the only module that opens `outpost.db` (`node:sqlite`, WAL, `synchronous=FULL`, `fullfsync`). Each record type gets its own table with real columns and constraints.
- Store methods stay synchronous. A write is one `BEGIN IMMEDIATE` transaction that first checks the `cp_lease` epoch against the one this daemon booted with, and it commits before the method returns. In-memory caches are rebuilt from the db at boot.
- Schema changes are numbered, forward-only migrations in `src/db/migrations/sqlite/`. Before any pending migration runs, the db is copied to `outpost.db.bak-<current version>`.
- Each legacy JSON store is imported once at boot, all or nothing, and recorded in an `imports` table. The JSON files are kept as the backup.
- The store is SQLite only. `OUTPOST_STORE` may name only a `sqlite:` path, and the daemon refuses `postgres:`, `memory:` and `pglite:`. No new state goes through `Backend` or its generic `rows` table. `Backend` stays for the boot lease until a later step removes it.
- File stores not yet moved keep writing by atomic rename. When the last one moves, a fitness test lists the only modules allowed to write files under `~/.outpost/`.
- Secrets reach subprocesses through `~/.outpost/.env`, with `op://` values resolved through 1Password.
- Only the HTTPS+WS listener (`src/server.ts`) binds the tailnet. The hook and MCP listener binds 127.0.0.1 and checks `X-Daemon-Auth` on every endpoint.

## Alternatives

- **Backend with write-behind**: sync methods update a cache and queue an async commit. A crash loses writes the caller was told had landed.
- **Backend with async callers**: every store caller, `WorkEngine` included, becomes async. That is a rewrite larger than the migration and outside it.
- **Backend with a synchronous SQLite commit over `rows(collection, key, doc)`**: durable, but it keeps a key-value blob table with no queries or constraints (majula's ADR 0009 rejected the same table), and Postgres still can't serve sync stores.
- **Keep JSON files**: no transaction spans related records, and approvals can't survive a restart.

## Consequences

- Postgres and multi-node are no longer options. Bringing them back means async callers, which needs its own decision.
- A backup is a copy of `~/.outpost/`. The `outpost.db.bak-<version>` files are the rollback point for a migration.
- Tests open a db in a temp `OUTPOST_RUNTIME_DIR`, never `~/.outpost/`.
- A store write can throw when another holder has forced the lease, instead of writing under a stale epoch.
