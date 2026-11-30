# 0006 — Every tool call passes one fail-closed gate; writes need an approved pin

- Status: accepted, 2026-11-29

## Context

- Sessions run unattended with the user's GitHub, Linear and shell rights.
- The brief makes loosened permissions an anti-goal: grants are anchored whitelists, and writes live only in `push`.
- Each runtime has its own hook mechanism, and Codex and Cursor both let a call through when their hook misbehaves (`docs/design/gotchas.md`).

## Decision

- Every runtime's tool calls reach `gateToolCall` (`src/permissions/gate.ts`) through its PreToolUse equivalent. An error, a timeout or an unknown answer is a deny.
- An action-bound call gets `core` ∪ its declared groups (`read`, `pull`, `edit`, `push`) ∪ its `allowlist.json` ∪ session scope. It never falls back to global or project scope.
- Writes live only in `push`. A `push` call also needs a pin from a write draft the user approved, and the pin matches the exact command text.
- A new grant is an anchored whitelist pinned to its destination. It is designed in `docs/design/permissions.md` and lands as its own PR.

## Alternatives

- Each runtime's own permission settings — they differ per runtime, none of them has pins, and the per-action scoping would be lost.
- Asking the user about every call — the controller loop would then block on the user every round.
- A sandbox with broad rights inside — the work is on the user's real checkouts, GitHub and Linear, so a sandbox doesn't stop an unapproved push.

## Consequences

- Actions hit denials. An action that needs a new command proposes a rule rather than working around the denial.
- Which files a bash clause touches is decided by the structural bars in `allows()`, never by a rule's regex.
- No grep can check this, so it stays prose here, held by the tests under `tests/unit/`.
