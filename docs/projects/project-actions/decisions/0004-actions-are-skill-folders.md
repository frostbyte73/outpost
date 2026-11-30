# 0004 — Actions are skill folders, bundled in the repo and installed to ~/.outpost/actions/

- Status: accepted, 2026-11-29

## Context

- An action is Outpost's atomic unit of work, and it has to run on any runtime: Claude Code, Codex, Cursor or ACP.
- The planner picks actions from a catalog (`buildActionCatalog`, `src/work/envelope.ts`), and the daemon validates each output against a schema.
- `meta.improve-actions` and the user edit actions as text and approve the edits in the PWA.
- An edited installed copy kept M3's `code.implement` change from reaching the daemon (the M4 drift).

## Decision

- An action is `actions/<category>/<name>/` holding `SKILL.md`, `input.schema.json` and `output.schema.json`, plus an optional `allowlist.json`. The category is one of `read`, `write`, `code`, `meta`, `design`, `arch`, `project`.
- Prose shared across actions is `actions/SHARED-*.md`. Nothing else sits directly under a category dir.
- The repo copy is the source. On start the daemon installs and syncs it into `~/.outpost/actions/` (`src/actions/install.ts`, `src/actions/bundle-sync.ts`). It leaves a user-edited copy alone and reports it.
- What must hold on every run is enforced in daemon policy (`src/steps/orchestrated-policy.ts`, the schemas), not left to SKILL prose.

## Alternatives

- Actions as TypeScript modules — every change would need a code review and a restart, and the improvement loop could no longer propose a text diff for the user to approve.
- Plain Claude Code skills in `~/.claude/skills/` as the source — there are no schemas to validate output against, and the other runtimes don't read them.

## Consequences

- Output is schema-checked at submit, so a malformed step fails at the boundary, not in a later step.
- An installed copy the user edited shadows repo changes until someone reconciles it.
- `scripts/fitness/action-dir-shape.sh` enforces this.
