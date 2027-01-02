# Storage: typed SQLite tables behind one synchronous store

Every durable record has moved out of JSON files under `~/.outpost/` and into `outpost.db`, apart from the three in D14. The decision and its alternatives are in [ADR 0007](../projects/project-actions/decisions/0007-typed-sqlite-store.md); this file is how the code holds it. Preferences, session-seen, jobs (D5), session metadata and interactive sessions (D6), schedules with their in-flight edits (D7), the action catalog's history (D8), the ledgers (D9), denials with the project registry (D10), the runtime permission groups, allowlists and approval modes (D11), the integration stores (D12), and pending approvals (D13) have moved, each behind its existing interface. Decision sequences (D15) were never files.

## D1. Typed tables over one `DatabaseSync`, not the `Backend`

`src/db/backend.ts` already had a store: generic `rows(collection, key, doc)` tables, commit batches with receipts, an event stream, and sqlite, pg and memory adapters. Nothing but the boot lease used it. It lost because its API is Promise-based, and every store the daemon calls is synchronous: `JobQueue.upsert` and `mutate` return the record and `WorkEngine` relies on it, and the `src/storage/*` stores are plain sync classes.

| Alternative | Why it lost |
|---|---|
| Backend with write-behind: sync methods update a cache and queue an async commit | A crash loses writes the caller was told had landed. |
| Backend with async callers | Every caller, `WorkEngine` included, becomes async. That rewrite is larger than the migration and outside it. |
| A synchronous SQLite commit over `rows(collection, key, doc)` | Durable, but it keeps a key-value blob table with no queries or constraints (majula's ADR 0009 rejected the same table), and Postgres still can't serve sync stores. |

So each record type gets its own table with real columns, and stores write through `node:sqlite`'s synchronous `DatabaseSync`. The store is SQLite only: `bootStore` refuses any `OUTPOST_STORE` but a `sqlite:` path.

## D2. Boot order

`bootStore` (`src/db/lease.ts`), then `runImports` (`src/daemon.ts`):

1. `openOutpostDb` opens the file: WAL, `synchronous=FULL`, `fullfsync`, plus the bootstrap tables (`schema_migrations`, `cp_lease`).
2. Take the `cp_lease` (unchanged: `cp-holder-id`, `OUTPOST_LEASE_FORCE`).
3. Migrate. `runMigrations` refuses an unknown version or a changed checksum before doing anything. When at least one migration is pending and at least one is already applied, it copies the db to `outpost.db.bak-<highest applied version>` with `VACUUM INTO`, then applies the pending ones. A fresh db has nothing to back up. An existing `.bak-<v>` is kept, because it is the pre-migration copy from an earlier failed boot and overwriting it could save a half-migrated db. A failed backup or migration stops boot.
4. `runImports` moves each legacy JSON store in once (D4).
5. The stores construct, each loading its in-memory cache from its tables.

## D3. Writing

`OutpostDb` (`src/db/store.ts`) is the one handle every store gets. Reads are `all` and `get`. Every mutation goes through `write(fn)`:

- `BEGIN IMMEDIATE`, then a check that `cp_lease.epoch` is still the one this daemon booted with. If another holder has forced the lease, it rolls back and throws `LeaseLost` rather than writing under a stale epoch.
- `fn` is synchronous; a Promise return throws. An `await` inside would hold the write lock open across the event loop.
- `write` does not nest. `run` outside a `write` throws.
- It commits before returning, so a store method is durable when it returns. Update the cache only after `write` returns; a throw leaves both the db and the cache as they were.

The `Backend` shares the same `DatabaseSync` (so only one connection opens the file) and still does the lease and migrations at boot. It must run no transaction after boot: its async `withTx` and a sync `write` on one handle would interleave at an `await`.

## D4. Legacy imports

A store that used to be a JSON file exports a `LegacyImport` and registers it in `daemon.ts`'s `runImports` list:

- `parse(raw)` gets the contents of every listed file (only `ENOENT` counts as missing; any other read error fails the import), and throws on anything it can't read whole. A throw logs, leaves the files alone and retries on the next boot; the store starts empty for that boot. `LeaseLost` is the exception: it propagates and stops boot. So does any failure of an import marked `fatal`, for a store whose writes before the import lands couldn't be reconciled with the files afterwards; its error names the store. A store with many independent files can set `skipUnreadable`, so a file that can't be read is left out with a warning instead of failing the import. An import may also read further files inside `parse` (`actionRevisionsImport` reads its bodies there). A store that lists a directory passes `files` as a function built on `listLegacyDir`, which `runImports` calls inside the import: only `ENOENT` on the directory counts as empty, and any other listing failure fails the import rather than recording one of nothing.
- `insert(tx, data)` runs in the same `write` as the `imports` row recording it, so an import lands whole or not at all, and runs once. Use `INSERT OR IGNORE`: a value written after an earlier failed import is newer than the file's.
- A store none of whose files exist records an import of nothing.
- The JSON files are never modified or deleted. They stay as the backup.

## D5. Jobs

`JobQueue` (`src/work/work-queue.ts`) keeps its interface and caches every job in memory; `outpost.db` holds three tables (`0003_jobs.sql`):

- `jobs`: `id`, `state`, `source`, `created_at`, `updated_at` as columns, plus `doc`, the whole `JobRecord` as JSON. Steps, with their write drafts and pins, stay inside `doc`. A `job_steps` table writing only changed steps was deferred: the cost per `mutate` is the `fullfsync` on commit, not the size of the doc. Revisit if mutate latency shows.
- `job_events`: every event of every job. The record keeps only the newest 50. `upsert` inserts each event whose id wasn't in the previous record, in the same `write` as the job row, so an event lands exactly when the record that carries it does and costs no extra commit. `WorkEngine` just appends to `job.events`.
- `jobs_meta`: the one `lastLinearSyncAt` row.

`jobFile(id)` is `jobs/<id>/orchestrator/job.json`, a snapshot `WorkEngine` writes beside the orchestrator envelope for the envelopes that carry `jobFile` (replan, step-review). It is a spawn-time copy, like the envelope's `currentSteps`, and `meta.orchestrate` `jq`s into it unchanged.

The import (`jobsImport`) reads every `jobs/<id>.json`, `jobs/meta.json` and `jobs/<id>/events.jsonl`, applying `migrateJobRecord` once. Unlike D4's default it skips a job file or log line it can't parse instead of throwing: the file-backed queue never loaded those either, and one bad file would otherwise keep every job out on every boot. `delete` removes the rows and the `jobs/<id>/` envelope dir; a legacy `jobs/<id>.json` stays as the backup.

## D6. Sessions

`SessionMetaStore` (`src/session/session-meta-store.ts`) holds what used to be `session-meta/<id>.json`, in `session_meta` (`0004_sessions.sql`): one column per field (action stamp, custom title, runtime, native id, system prompt), with `spawn_env` and `history` as JSON text. Each writer upserts only its own columns, so the action stamp landing right after a spawn no longer races the spawn env on one shared file. `SessionStore` reads the store's cache, so `listProjects` no longer reads a file per session.

`sessionMetaImport` skips a sidecar it can't parse, for the same reason as D5: the file store read one as absent. It is `fatal`: a daemon serving sessions while it was pending would write a default runtime, a history rebuilt without its earlier segments or a fresh native id, and no merge could tell those from values the user chose. So a failed import stops boot, and no `session_meta` row exists before the import is recorded. `interactive_sessions` holds `InteractiveStore`'s set and imports `interactive-sessions.json` per D4's default.

Transcripts, event NDJSON, uploads and runtime logs are logs and stay files. `SessionStore.delete` removes the row; a legacy sidecar stays as the backup.

## D7. Schedules

`SchedulesStore` (`src/schedules/schedules-store.ts`) keeps its methods and cache over `schedules` and `schedule_runs` (`0005_schedules.sql`): key columns plus the record as JSON in `doc`, as D5 does. A schedule's last 200 runs are the newest by `rowid`, so a run changes by `UPDATE`, never `REPLACE`, and `startRun` inserts the run and deletes what it evicts in one `write`.

`schedulesImport` reads `schedules/index.json` and is `fatal`: a store started empty gets its builtins seeded, and the import's `INSERT OR IGNORE` would then keep those defaults over the user's edited builtins on the next boot.

`ScheduleEditsStore` holds the in-flight `meta.build-schedule` drafts in `schedule_edits`, so a redraft after a restart still finds its prompt and proposal. They lived only in memory before, so there is nothing to import. A builder's exit drops its edit, except when the daemon's own shutdown caused it and the edit already holds a proposal: one without a proposal can't be redrafted, so it is dropped and reported failed as before. A redraft re-tags and re-binds the builder it resumes, because the session kind and action binding are in memory only; without them the builder would run outside `meta.build-schedule`'s permissions and its exit wouldn't drop the edit. A row older than 7 days is dropped at load, since an edit nobody redrafts would otherwise stay forever. The builder's `envelope.json` is a spawn-time copy its session reads, and stays a file.

## D8. Action catalog history

Five `src/storage/` stores keep their methods over `0006_action_history.sql`:

- `ActionsStore`: `action_configs`, one row per action holding its hot-added allowlist as JSON. `actionsImport` reads `actions.json`.
- `ActionRevisionsStore`: `action_revisions` (key columns plus the event as JSON) and `action_revision_bodies` (SKILL.md texts by sha256). An action's chain is its events in `rowid` order, and `record` inserts the body and the event in one `write`. Load trims each action to its newest 200 events and deletes bodies `retainedShas` no longer needs, both in one `write`, as the file store's compaction did. `actionRevisionsImport` lists only `action-revisions/index.jsonl`, skipping lines it can't parse, and reads `bodies/*.md` inside `parse`. A body it can't read is left out for good: the old `bodyFor` re-read lazily, but a recorded import never runs again. A line missing a string `id`, `action` or `kind` or a numeric `at` is skipped, since binding it would fail the fatal import on every boot. An unreadable index fails the import, and the import is `fatal`: a daemon started with the table empty records a genesis `created` for each action applied or bundle-updated before the import lands, and the imported chain would land after those in `rowid` order. A skipped index would instead record an import of no history and never retry.
- `ActionEditsStore`: `action_edits`, the in-flight `meta.build-action` and `meta.improve-actions` drafts that used to be `action-edits/<sessionId>/edit.json`. Load drops `applying` rows and rows older than 7 days, as the file loader did. `routes/actions.ts` keeps its live Map and writes through the store. The session's `envelope.json` stays a file.
- `PermissionGroupRevisionsStore`: `permission_group_revisions`, loaded by `at, rowid` so imported history sorts ahead of anything a failed-import boot recorded. Rows are never deleted: `get(id)` must still find a revision trimmed out of a group's newest 200, or its revert breaks.
- `BlobStore`: `blobs`, the run-snapshot texts by digest. `runBlobsImport` drops a file whose content doesn't hash to its name.

Revision bodies and run blobs are both content-addressed but sit in separate tables, because each is garbage-collected against an unrelated keep set (`retainedShas`, `ActionRunsStore.referencedBlobs`). In one table either prune would delete the other's rows.

Only `actionsImport` is D4's plain default. The edits and blobs imports set `skipUnreadable` and drop a file that doesn't parse or hash to its name, the two revision imports skip lines they can't parse or that lack a field they bind, and the action-revisions import skips a body it can't read. The file stores also treated an unreadable entry as absent (the revision bodies lazily, on each read), and one bad entry would otherwise keep the whole store out on every boot. Installed action directories (`~/.outpost/actions/<cat>/<name>/`) and the `SKILL.md` that `applyWrite` writes are installed actions, not records, and stay files.

## D9. Ledgers

Three append-mostly stores keep their methods over `0007_ledgers.sql`. Each row holds the record as JSON (`doc`) beside the few columns a load filters on:

- `RunsStore`: `runs`, one row per finished session, job or schedule run. `runsImport` reads `runs.jsonl` and is `fatal`: with the table empty, `runs-capture` finds no `existsByRef` hit for jobs and sessions that already finished and appends them again under new ids, beside the originals the import later adds.
- `ActionRunsStore`: `action_runs`, one row per round. `open` inserts it and `patch` merges only the fields it is given into `doc` (`json_patch`), so a row always holds the folded record and there are no patch lines. Merging the whole in-memory record instead would persist the cost and denial totals `ActionRunLedger` accumulates on it before the close patch. `actionRunsImport` reads `action-runs.jsonl`, folding its `patch` lines onto their `run` line and dropping a patch whose run is gone, as the file loader did. It is `fatal`: with the table empty, that boot's run-blob prune finds no references and deletes every blob `runBlobsImport` just imported, and the boot-time reconcile never sees the legacy rounds left open.
- `JournalStore`: `journal`, one row per lesson. `recent` returns the newest N oldest-first, ordered by `at, rowid`: lines imported after a failed-import boot still sort ahead of lines that boot wrote, and same-millisecond entries keep their append order. `journalImport` lists `journal/*.jsonl` and sets `skipUnreadable`, since each action's file stands alone. A line is filed under its file's action, whatever its own `action` field says, because that is what the file store's `recent` read.

Rows are never deleted. Runs and action-runs load only the newest rows inside their retention window (`WHERE started_at >= ? … LIMIT ?`) into the in-memory index their readers use, and retention trims that index, as it trimmed the files' served view. All three imports skip lines they can't parse or that lack a field they bind.

## D10. Denials and the project registry

Two stores keep their methods over `0008_denials_projects.sql`:

- `DenialsStore`: `denials`, one row per denial with the record as JSON in `doc`. An action's list is newest-created first by `rowid`. A repeat of the same call is an `UPDATE` in place, so it keeps its position. A new one inserts and evicts that action's rows past 50 in the same `write`. Load deletes rows older than 90 days and past 50 per action, which is the only other place either bound is applied. `denialsImport` reads `denials.json`, whose lists are newest first, and inserts each one in reverse so `rowid` order is creation order. It is `fatal`, and a file that doesn't parse imports as no denials, as the file loader read it. A retry after a boot that had already recorded denials would land the legacy rows above them, so the rowid cap would evict the newer ones, and a repeat recorded that boot would survive beside its legacy row with a fresh id and no verdict.
- `ProjectRegistry`: `projects`, keyed by the normalized `cwd`. `list()` is in `rowid` (insertion) order, and load backfills a missing `project_key` from the origin remote. `projectsImport` reads `projects.json` and owns the trailing-slash dedupe (#39): `/x` and `/x/` become one row with the earlier `addedAt` and the first `projectKey`. It is D4's default.

Skills read the registry over `GET /api/projects` and denials from `GET /api/actions` (`.denials`). `projects.json` and `denials.json` stay as the backup.

## D11. Permission config

`PermissionConfigStore` (`src/storage/permission-config-store.ts`) holds the runtime permission groups (`0009_permission_config.sql`), and the global and per-project allowlists and the per-session approval modes (`0010_allowlists.sql`).

- `permission_groups`: one row per (`kind`, `name`), `kind` being `live` (what the registry resolves against) or `seeded` (the default the live set was last reconciled with; see permissions.md), and the group as JSON in `doc`. A set comes back in `rowid` order, so an upsert keeps a group's place and a new group appends, as in the JS map.
- `setGroup` upserts one live row; it is `applyGroup`'s only group write (the revision row is a separate `write`, after it). `replaceGroups` rewrites both sets in one `write`, so the boot merge can no longer leave live and seeded out of step, as two file renames could.
- `permissionGroupsImport` reads the running checkout's gitignored `config/permission-groups.json` and `config/permission-groups.seeded.json`, runs before the boot merge, and inserts both sets as they are (D4's `INSERT OR IGNORE`). The boot merge then reconciles them against the current default, as the file loader did. A file that isn't a map of groups with string-array rules fails the import, and it is `fatal`, so a hand-edit typo stops boot naming the file instead of silently booting on the default.
- The import runs once per runtime dir, from the checkout of the first daemon that boots on it. The files are per checkout, so checkouts can't share a runtime dir: a dev daemon gets its own `OUTPOST_RUNTIME_DIR` (development.md). Merging several checkouts' groups into one db was tried and dropped. Each checkout carries its own default, and one db holds a single seeded snapshot, so no merge kept every checkout's additions and removals intact.

Both files stay as the backup. Once imported, editing or deleting them does nothing; the group editor is the only way in. The tracked `config/permission-groups.default.json` stays a file, read every boot as the merge base.

- `allowlist_rules`: one row per (`scope`, `kind`, `value`), `scope` being `global` or `project:<cwd with / → ->`, which is the legacy file name. `Allowlist` reads a project on first use, and each add or remove rewrites that scope's rows in one `write`. Session scope is never stored, and action scope lives in `ActionsStore`.
- `allowlist_meta.global_seeded` marks that the global set exists. On a fresh runtime dir with no legacy file, `seedGlobalOnce` inserts the tracked `config/allowlist.default.json` once. It is a marker rather than "no global rows", so revoking every global rule doesn't bring the default back.
- `allowlistImport` reads the checkout's `config/allowlist.json` (or `$OUTPOST_ALLOWLIST_PATH`) and every `~/.outpost/allowlists/*.json`, and sets the marker when the global file existed. It is `fatal` for the same reason as the groups: a file that isn't an allowlist, or holds a bash or MCP pattern that doesn't compile, stops boot naming the file instead of booting without rules the import would later merge back over revocations made in between. It runs once per runtime dir, like the groups.
- `approval_modes`: one row per session. `approvalModesImport` reads `~/.outpost/approval-modes.json` per D4's default, dropping a mode that isn't one of the four.

`config/allowlist.json`, `~/.outpost/allowlists/*.json` and `approval-modes.json` stay as the backup. Once imported, editing them does nothing; the Permissions page and `/api/allowlist/rules` are the only way in.

## D12. Integrations

Six stores keep their methods over `0011_integrations.sql`; each constructor takes `OutpostDb` in place of a path.

- `UsageLedger`: `usage_entries` and `usage_last_seen`. `record` upserts the session's last-seen cost, inserts the delta and prunes both tables (7 days, 24h quiet) in one `write`, so a restart still never replays a session's whole cost as one spike. `usageLedgerImport` reads `usage-ledger.json`.
- `SubscriptionStore`: `push_subscriptions`, the record as JSON in `doc`, listed in `rowid` order. `pushSubscriptionsImport` reads `config.pushSubscriptionsPath`, and bad JSON fails it, so it retries next boot instead of dropping every device; `INSERT OR IGNORE` by endpoint merges with anything subscribed in between.
- `loadOrCreateVapid`: the one `vapid_keys` row, generated on first boot and never rotated. `vapidImport` reads `config.vapidPath` and copies both keys and the subject (NULL when absent) exactly. It is `fatal`: a boot with the import pending would generate a fresh key, the import's `INSERT OR IGNORE` would then keep it over the real one, and every subscribed device would be orphaned. A file missing either key stops boot, as it did before. The row records its `origin`. An import that finds no file is followed, in the same boot, by a `generated` key; on every later boot a legacy file whose keys differ from a `generated` row replaces it (as `imported`), because a restored `vapid.json` holds the key existing devices subscribed with. A corrupt file then stops boot, as a corrupt one at import does. An `imported` row is never replaced.
- `UserPrsWatcher` and `McpConnectorList`: one `integration_snapshots` row each (`user-prs`, `mcp-connectors`). Both are caches of a slow fetch, so a failed write still only warns. `McpConnectorList` reads `~/.claude.json`, which the claude CLI owns, and writes no file of its own.
- `EvalStore`: `evals`, key columns plus the record as JSON. `evalsImport` lists `evals/*.json` with `skipUnreadable`, skipping a file that doesn't parse or lacks a column it binds. It is `fatal` otherwise (an unlistable `evals/`): a boot without the legacy evals re-runs and pays for them under new ids, and the import landing later would leave both.
- `BaselineCache`: `eval_baselines`, pruned past 30 days at construction. The old `eval-baselines/` files are not imported: they are a replay cache, and a miss costs one replay.

The usage, user-prs and mcp-connectors imports read an unreadable or unparseable file as empty (`skipUnreadable`), as their loaders did; a retried usage import would otherwise insert the old entries on top of a boot's worth of new ones. `OUTPOST_VAPID_PATH` and `OUTPOST_PUSH_SUBS_PATH` now only name the legacy file to import. Every legacy file stays as the backup.

## D13. Pending approvals

`ApprovalQueue` writes each card to `pending_approvals` (`0012_pending_approvals.sql`) on enqueue and deletes it on resolve, so a restart doesn't lose one. There was never a file, so there is nothing to import.

- At boot every row comes back as a `restored` card with its original id and `enqueuedAt`, and its timeout runs from `enqueuedAt`, not from the boot.
- The hook call behind a restored card died with the old daemon, and the gate denied it. Approve can only let the *next* identical call run: it writes an `approval_grants` row (session, canonical tool, the input minus what a retry rewrites, 24h expiry), which the gate's interactive branch spends on the session's retry, and the daemon sends the session a turn asking it to retry. An ask or plan answer is sent as that turn instead. Deny only clears the card, and a system decision (a runtime switch) sends nothing.
- A live card for the same call retires the restored one, so the call can't be approved twice.

## D14. What stays a file

`scripts/fitness/no-state-files.sh` lists the only modules that may import a write from `node:fs`, each group with its reason, and fails CI on any other module and on a listed one that no longer writes. What they write isn't a record:

- Worktrees, under `worktrees/`.
- Envelopes, the spawn-time copies a session reads: `jobs/<id>/…`, schedule envelopes, and the schedule and action builders' `envelope.json`.
- Logs: `transcripts/`, `runtime-logs/`.
- Uploads, under `uploads/<sessionId>/`.
- Installed actions and tools: `actions/` (including the `SKILL.md` that `applyWrite` writes), the transient `.action-staging/` they are built in, and `bin/`.
- Screenshots and the fonts their renderer embeds: `screenshots/`, `fonts/`.
- Configs written for external CLIs: `cursor/<sessionId>/`, plus `~/.claude/skills` links and `.title` sidecars beside Claude's own transcripts.
- `outpost.db.bak-<version>`.
- Eval scratch, under `eval-scratch/`, and temp files under the OS temp dir.

`cp-holder-id`, the daemon's lease identity, is a record, but it stays a file because it is read before the lease that guards the db is taken.

Three other records are still files:

- `worktrees/index.json`, which `WorktreeManager.persist` writes, and `action-bundles.json`, which `writeBundleState` writes: the bundled hash each installed action was copied from, plus `editedLocally`, the actions whose local edits kept a newer bundle out (served as `localEdits`). Each describes directories beside it, so neither could commit atomically with what it describes, wherever it lived. Either takes a migration and a `LegacyImport`. `WorktreeManager` is constructed once, in `daemon.ts`, so it can take an optional db handle defaulting to `openScratchDb()`, as `JobQueue` does, and tests stay unchanged. The bundle state is free functions keyed on the runtime dir, reached through `ensureActionsInstalled` from four call sites, so each of those needs a db passed in.
- `acp-agents.json`, the configured ACP agents. `POST`/`DELETE /api/runtimes/acp` rewrite it through `addAcpAgent`/`removeAcpAgent`, and the daemon reads it at boot. It is also meant to be fixable by hand, which a table would make harder. Its readers and writers are free functions taking a path, so moving it means passing a db to them and their callers, besides a migration and a `LegacyImport`.

All three are listed in [deferred.md](deferred.md).

## D15. Decision sequences

`DecisionStore` (`src/decisions/store.ts`) holds a draft decided one decision at a time, over `0016_decisions.sql`:

- `decision_sequence`: one row per decided draft, keyed by job, step, draft kind and `draft_ref` (the caller's stable name for the draft: a write-draft id, a gate's name, `author-draft`, `plan:<n>`). A resubmit revises the newest unresolved row for that key, bumping `version` and appending to `version_events`; once a row is resolved, the next submit starts a new one. A plan's `n` is the number of plan reviews the job has ended (`plan_approved`, `plan_reconciled` and a job reset, counted in `job_events`; the plan editor's own `plan_reconciled` events, `… manually`, don't end one, and `n` never drops below the job's newest plan sequence's, which an earlier count may have set, nor stays on it once a review has ended since it was saved), so a plan sent after one ends starts a new sequence while a resubmit under review revises the open one. A plan sequence also records `plan_target` (`0019_decision_plan_target.sql`), the plan it decides as `{kind, at}`: `submit_plan` takes it from the job after posting, as the pending amendment when that is newer than the posted plan and the posted plan otherwise, since a wholesale replan leaves the amendment it replaced on the job. An auto-approved plan's target comes from its `plan_posted` event instead, because approving an amendment clears it from the job. A plan the daemon approves itself (`planReview` `auto`/`auto-initial`, the single-PR and oversized-split auto-approvals) is approved inside `onPlanReady`, before its sequence is saved, so `submit_plan` accepts every undecided item by `session` with an `auto: <why>` note (one the user rejected stays rejected) and resolves the sequence there.
- A user's edit in the plan editor (add, edit, cancel, reorder) rebases the open sequence for the posted plan under review (`src/decisions/plan-edits.ts`, called from the routes), so the user's own change reopens nothing. A `step:<n>` ref follows its step's id, a decision with a ref to a cancelled step is dropped, and a ref whose step the user changed (a field the editor shows, empty ones it fills in aside, or a cancelled neighbour of a gap) is flagged `edited`: on the planner's next resubmit it takes the hash of the ref at the same index, so restating the edit isn't "Changed without notice". The daemon has no planner-format hash of the edited step, so that first resubmit can't tell a restatement from a further change, an accepted cost: after it the ref compares normally again. The rebase records no verdict and keeps the sequence version, so a card open on it can still decide. A moved item's version goes up, so a card's cached detail reloads, and its queued verdicts move with it and still go out. A drop that leaves every decision accepted moves the sequence version, so the applier doesn't approve the plan on the user's cancel and the user's own Approve finishes it. A standing Decline's version moves with it, so the Decline still applies, and undoing it leaves no accept at the new version. A sequence whose every decision dropped stays open but decides nothing: `openFor` and `openForJob` skip it, unless a Decline on it stands (its card and Undo stay, and the guard refuses), so the plan's own Approve shows. The guard still resolves it once that Approve goes through, and stats count it as `superseded`, not resolved. An amendment's sequence isn't rebased, since the editor doesn't touch its steps. On a resubmit, `step:` refs compare by what they resolve to, as `call:` and `comment:` do, so a renumbered plan reopens nothing by itself.
- `decision_item`: one row per decision, upserted on `(sequence_id, author_id)`, so an item keeps its id across versions and `was_choice` records the choice it replaced. Items a resubmit leaves out are untouched; whether they are dropped or reopened is the caller's call.
- `decision_verdict` (every verdict, undo included) and `decision_message` (an item's Ask thread) are append-only.

There is no `job_id` foreign key: `node:sqlite` enforces foreign keys, so `JobQueue.delete` would fail on a job with a sequence; it calls `deleteJobDecisions` in its own transaction instead. The store keeps no cache, since every read is an indexed point query, and has no `LegacyImport`, since there was never a file.

### Verdicts and apply

The user decides one item at a time on `POST /api/work/jobs/:id/steps/:stepId/decisions/:itemId` (`/api/work/jobs/:id/decisions/:itemId` for a plan, which has no step), sending the sequence `version` the card showed. Every check runs inside the write transaction that records the verdict: the version (a mismatch is a 409, as with `approve-draft`), a resolved sequence, a dropped item, and the item's current state. Two verdicts racing on one item can't both pass. Each verdict row keeps the item's `prior_state` and `prior_reason` (`0017_decision_verdict_prior.sql`), which an undo restores. The verdict commits before any turn is sent.

| Verdict | Item becomes | Author turn | Notes |
|---|---|---|---|
| accept | `accepted` | none | Undoable for `UNDO_MS` (5 s). |
| reject | `rejected`, the reason in `state_reason` | one, through the draft kind's send-back | Needs a reason. |
| ask | unchanged | one, naming the item and the question | Needs `text`. Also writes a `you` line to the item's thread (`decision_message`, `verdict_id` set). Refused on a write draft, whose raiser can't take a turn without the draft moving. |
| undo | the state the item's latest accept found it in, `rejected` with its reason included | none | Only an accept, at most 5 s old, on an unresolved sequence. |

A reject or ask that needs a turn while the author is busy is queued only where nothing can approve the draft past it (the adapter's `queues`): a conversational session working, unless it has asked to approve its own draft (that applies at turn end, outside the queue), or a gate whose controller hasn't yet taken a held question. A write draft refuses while its raiser revises, since a pre-approved redraft auto-approves, and a plan refuses while the planner works. A queued verdict's `sent_at` (`0018_decision_verdict_sent.sql`) stays NULL until the turn goes out. The sweep sends the oldest live one each time the author is idle, one turn each. A queued verdict is live while its item's version is unchanged and it still stands: a reject while it is the item's standing verdict, an ask until a later accept stands. While the author is busy, an accept or ask on an item that is, or depends through `dependsOn` on, a rejected item whose reject went out is refused. A resubmit answers only the rejects that went out (`sentRejectIds`); one still queued keeps its item `rejected` and goes out after, unless the revision changed the item's words. A Retry's fresh author answers every reject. A redraft sent without `decisions[]` settles the sequence, but its queued verdicts are still sent. A send that fails takes its verdict back (a reject is retracted with an `undo` row by `session`, an ask's verdict and line are deleted), so it never blocks the ones behind it, and the route answers 409 when it was the request's own.

The send-back per draft kind:
- a conversational step gets a session turn, as if the user typed it;
- a controller gate is declined with the reject as feedback;
- a write draft goes through `reviseDraft`;
- a plan goes through `onPlanRejected`, or `onReconciliationDiscarded` for an amendment, since `onPlanRejected` would replace an executing job's steps. Which one is read from `plan_target`, as is the approval (`onPlanApproved` or `onReconciliationApproved`). A sequence whose target is no longer the job's plan is not live: the applier resolves it without acting once it is due, queued or declined, a newer row shadows it otherwise, and a send-back or approval that finds the plan moved is refused. Approving a posted plan, through the adapter or an auto-approval at `submit_plan`, also drops an amendment older than it from the job (`dropStaleAmendment`), which a wholesale replan leaves behind and whose Apply would otherwise land it over the approved plan. It goes through `JobQueue.mutate` rather than `onReconciliationDiscarded`, whose tick would race the approval's own and provision the first step twice. A row from before `0019` has no target and falls back to whether an amendment is pending.

An ask goes to the same author: a session turn, or a `user-message` inbox item for a gate (the one delivery a gated controller takes, so it answers and binds the round that opened the gate to open it again). A gate reads as busy while that item waits in its inbox. A plan takes no ask yet: the planner's resubmit can auto-approve a single-PR plan past the sequence. The author answers with `answer_decision`, which appends an `author` line once a question on that item has gone out. `GET …/decisions/:itemId/thread` returns the thread, each `you` line marked `sent`, `queued` or `withdrawn`.

Decline turns down the whole draft: `POST /api/work/jobs/:id/steps/:stepId/decision-sequences/:sequenceId` (no `steps/:stepId` for a plan) with a reason, recorded as a verdict with no item. It can be undone for 5 s. While it stands, item verdicts are refused, nothing queued goes out, and the sequence isn't due. The sweep then applies it through the kind's own path (`declineAuthorDraft`, which declines the step and journals against whoever chose to run it, the gate's decline, the plan's reject, `denyDraft`) and resolves the sequence. A draft that moved past the version the Decline was given on drops it, and so does a Retry's withdrawn draft, which leaves the sequence open for the next attempt. A gate a typed message cleared inside the window still gets the Decline, as a message to its controller. A Decline is refused while a self-approval is pending, since that applies at turn end outside the store.

`src/decisions/apply.ts` sweeps every second, starting once sessions are adopted. That is at the session host's first hello that gets through adoption, or at boot without a host. Before that, a session still mid-turn reads as idle, so the verdict route answers 409 until sweeps start too. Shutdown stops the sweeps first. Each sweep sends queued verdicts, then applies due sequences (skipping one with a verdict still queued), then due Declines. A sequence is due when every non-dropped item is `accepted` or `reworded`, the user recorded an accept at the sequence's current version and after the sequence's newest ask, no Decline stands, and more than 5 s have passed since its newest version event or verdict. All of it is read from rows, so a restart inside the window applies on the first sweep. The ask rule keeps a draft from being approved before the user has read the answer. The version rule means a revision is never applied unseen, even if every item carried its accept over (a reworded item, a write draft's changed calls). If nothing is left to accept at that version, the user finishes the draft through its direct approve route, which a complete sequence leaves open.

Each due sequence is re-read just before it is applied. The route and the applier share an in-flight set, so a verdict can't land on a sequence mid-apply, nor a second verdict while a send-back is out. Applying runs the draft's existing approval (`approveAuthorDraft`, the gate approve, `onPlanApproved` or `onReconciliationApproved`, `acceptDraft` with every call as drafted) and then resolves the sequence.

A draft that is gone resolves its sequence without applying, which is also why a replay after a crash between the two can't approve twice. A draft still to come is not gone, so its sequence stays open for the redraft to revise: a Retry's author-draft step with its draft cleared, a declined gate being redrafted, or a choices gate. A write draft a Retry clears is gone, and its sequence is closed by the sweep below. A `stage` sequence tells the session `Stage accepted. Carry on with the next stage.` and then resolves, without resolving the step. A failed send is retried on the next sweep; a crash between the two sends it twice. There is no accept-all.

A sequence decides a draft only if it was saved for it: its last version event is at or after the draft was posted (`authorDraft.at` with the same `draftVersion`, `gate.requestedAt`, the write draft's `requestedAt`, the plan's `postedAt` or its amendment's `proposedAt`). A redraft sent without `decisions[]` settles the old open sequence, unless a verdict on it is still queued: the sweep delivers that first and then resolves the sequence. A plan auto-approved past its sequence leaves it behind without binding it. A write draft is the exception: with 2-20 plain calls, or 1-20 once its sequence is open, the daemon makes one decision per call itself, and for a review payload whose comments each have a path, line and body it makes one per comment, however few calls, up to 40 comments (`src/decisions/calls.ts`, not for `code.reply-pr-comments`, whose pr-block surface mounts no card), and a call whose hash is unchanged keeps its id and words, wherever it moved, and so its verdict (the daemon's own items only: switching between an author's list and one the daemon makes reopens the calls). Only the same action redrafting its pending draft revises that sequence; a draft from another action under the same raiser settles it once stored, whatever that action is, as does one past 20 calls sent without `decisions[]` (with `decisions[]`, up to 40 decisions are allowed, one per call or per review comment, and more are refused). While such a sequence is open the card holds the calls read-only, so a change is asked for with Reject. A write-draft sequence whose draft can never be approved (the draft gone from its step, the job over, or the step finished other than by an action step's lost session that Resume brings back) is closed by the applier's sweep, since nothing else revisits it; until then every applier path treats it as waiting, and a Decline already standing stays due and applies once the step is live again (a new verdict is refused while the step waits). A dead dispatch's draft still on its step keeps its sequence, so the guard stays in force. A pre-approval never approves a controller's redraft of an action whose draft the user asked to change: a Reject or a Propose changes adds that action to the step's `changesAsked`, kept on the step rather than a draft, so neither a settle past 20 calls, a dropped and re-added call, nor another action's draft in between (pre-approved, denied or superseded) loses it. It lasts until the user approves a draft. Another action's draft under the same raiser is a new proposal and isn't held. A Deny, a skip of every call and a triage gate superseding the draft end the hold on that draft's action. The record belongs to the session that was asked, so it survives a Resume of a lost session, while a Retry or a kept re-run starts a new session and ends it. A pre-approval also waits on a standing Decline or an undelivered verdict on the sequence, read before the redraft can settle it, and refuses if the user asked for changes while it awaited its checks; one it does approve is closed with its undecided items recorded as the session's.

While a binding sequence still has an item that isn't accepted, every approve route answers 409 `decide its decisions`: `approve-draft`, the gate approve, the plan approve, `reconciliation/apply` and a write draft's accept. A kind is in `ENFORCED_KINDS` (`src/decisions/drafts.ts`) only once its surface mounts the decision card (`work/decision-card.js`), since without it nothing can send a verdict and the draft would be unapprovable. All four now are, each surface hiding its own Approve while the sequence is open:
- the conversational draft pane (conversational-steps.md D8);
- plan review and its amendment card (`work/plan-section.js`);
- the controller gate (`work/controller-controls.js`, shared by the step card and the cockpit);
- the write-draft card (`work/write-draft-card.js`).

A choices gate is never decided by a sequence. pr-block's reply drafts don't mount the card yet, so a reply draft sent with `decisions[]` can't be approved there until they do. A step's self-approval (conversational-steps.md D9) calls `approveAuthorDraft` directly and never meets the guard.

Once every item is accepted, every approve route, enforced kind or not, finishes the draft as the applier would. They are how the user finishes a draft with what only they carry: a plan's per-step pre-approvals, or the `ack` on a confirm-risk write call, without which the applier's `acceptDraft` keeps being refused. Each such route runs its approval holding the sequence's slot in the in-flight set, and is refused while the applier holds it. It resolves the sequence once its approval went through, so the applier and a route never both approve. The plan approve also refuses a job no longer in `plan_pending_review`, and `reconciliation/apply` refuses when no amendment is pending: an applied sequence may already have approved the plan, and `onPlanApproved` has no state check of its own.

Those routes also refuse while the author is busy (as the applier waits), while a Decline stands, and while a verdict is still queued, so an approval never overtakes a turn the user has given.

Known gaps:
- A process kill between a send and its `sent_at` sends the turn again on the next sweep.
- The direct plan Reject and amendment Discard routes don't check the planner is idle.
- The approve routes' guard doesn't wait for adoption, so before it a busy author reads as idle.
- A self-approving author that asks to approve itself after a verdict was queued in the same turn approves past it.
- The applier approves a completed plan or gate with no per-step pre-approvals and no gate note. Pre-approvals edited under Whole plan are dropped; they can be set afterwards on each step.
- A plan's ask waits for the engine's plan auto-approve to respect sequences.

## Adding a store

1. Add a numbered migration, `src/db/migrations/sqlite/NNNN_<name>.sql`. Never edit an applied one; the checksum check refuses it.
2. The store's constructor takes `OutpostDb`, loads its cache, and writes through `write`. Method signatures don't change, so callers don't either.
3. Export a `LegacyImport` for its old file(s) and add it to the `runImports` call in `daemon.ts`.
4. Tests boot a db with `bootStore(mkdtempSync(...), {})`, never against `~/.outpost/`. A store that dozens of tests construct synchronously may default its db to `openScratchDb()`, an in-memory db with every migration applied (as `JobQueue` does). It is not durable, so the daemon must always pass `store.db`.

## Deprecated

`Backend`, its pg, pglite and memory adapters, `openStore`, and the generic `rows`, `events`, `changes`, `session_output` and `commands` tables stay only for the lease and the contract tests, until a later step removes them. No new state goes through them.
