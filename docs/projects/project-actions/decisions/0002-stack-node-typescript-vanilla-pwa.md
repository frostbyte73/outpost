# 0002 — Stack: Node + TypeScript ESM daemon, plain-ES-module PWA

- Status: accepted, 2026-11-29

## Context

- Outpost already runs: ~76k lines under `src/`, one daemon under launchd, a PWA served from `src/pwa/`. Code that exists is the constraint.
- Its core dependency is `@anthropic-ai/claude-agent-sdk`, a TypeScript package. Codex, Cursor and ACP agents are driven over stdio JSON-RPC, so they don't constrain the language.
- One user on one Mac. A deploy is `git pull` plus `launchctl kickstart`, and `src/update/updater.ts` fast-forwards `main` daily, so any build step would sit between a merge and the code that runs.
- The UI loop (M2) screenshots the PWA straight from source, and `npm run ui:check` lints that source for off-token values and `.o-*` primitive use.

## Decision

- Daemon: Node 22 or later (`node:sqlite`), TypeScript ESM run directly by `tsx`, with no compile step. `npx tsc --noEmit` typechecks. Tests run on vitest and Playwright.
- PWA: plain ES modules and CSS served as written from `src/pwa/`. No framework, no bundler, no npm imports, and the fonts are self-hosted.

## Alternatives

- Python on the Python Agent SDK — rewrites a working backend for no feature the brief asks for, and the daemon and PWA would no longer share a language.
- A Go or Rust single binary — has no first-party Agent SDK, so the Claude runtime would have to drive the CLI's wire protocol by hand.
- React + Vite, or another bundled framework, for the PWA — puts a build and a dependency tree in front of every UI change. The visual loop would review build output, and `ui:check`'s source lints would need source maps.
- Bun or Deno — the SDK and the `node:sqlite` adapter target Node, so switching would be a migration with no feature behind it.

## Consequences

- A merge plus a kickstart is the whole deploy.
- Nothing typechecks at runtime or in `npm test`. CI runs `npx tsc --noEmit` in `fitness.yml`'s `typecheck` job; `npm test` still doesn't.
- The PWA can't take an npm package. A library it needs becomes a local module, or isn't used. `scripts/fitness/pwa-relative-imports.sh` enforces this.
- This ADR binds only this repo. A game Outpost builds picks its own stack in its own `arch.design`.
