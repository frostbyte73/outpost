# 0003 — Backend clustered by concern, with a module-size ratchet

- Status: accepted, 2026-11-29

## Context

- CLAUDE.md asks for backend code in cluster subdirs of `src/`, routes as factories in `src/routes/`, and an extraction once a file nears ~500 lines.
- Kept as prose, those rules drift. CLAUDE.md puts `daemon.ts` at ~1330 lines; it is 1705. Nine files are over 1000, and `src/work/engine.ts` is 3835.
- `docs/design/repo-layout.md` calls `src/schedules/` dependency-free of `src/work/`. Today it takes only types from it.

## Decision

- The `src/` root holds only the nine files it holds today: `config.ts`, `daemon.ts`, `env-file.ts`, `mcp-server.ts`, `push-keys.ts`, `push-sender.ts`, `push-subscriptions.ts`, `server.ts`, `tailscale.ts`. Any of them may move into a cluster; no file may be added.
- No `.ts`, `.js` or `.mjs` file under `src/` passes 1000 lines. The nine already past it each keep a cap near today's size, listed in `scripts/fitness/module-size.sh`. A cap is only ever lowered: a file at its cap is split before it grows.
- `src/schedules/` imports only types from `src/work/`. The engine reaches it by injection in `src/schedules/wiring.ts`.
- Review still looks at extraction around 500 lines; CI holds the line at 1000.

## Alternatives

- Keep the rules as prose in CLAUDE.md — that is how `daemon.ts` grew 375 lines past its documented size.
- A 500-line ceiling — about 27 files fail it today, and a check that fails on its first run gets switched off.
- ESLint or dependency-cruiser — needs an install and a config for rules a grep already decides.

## Consequences

- A change that would push `engine.ts` past 4000 lines fails CI, so the WorkEngine extraction (`docs/design/deferred.md`) has to come before large engine changes.
- A type import from `src/work/` into `src/schedules/` has to be a one-line `import type`.
- `scripts/fitness/src-root-files.sh`, `module-size.sh` and `schedules-no-work-values.sh` enforce this.
