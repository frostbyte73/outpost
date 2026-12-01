# Profile: service

For an API, a CLI, a library, a worker — something used by programs or typed at a terminal, with
no screen of its own. Read with `SHARED-project-folder.md`. A web app with a backend is
`["ui", "service"]`.

## What each level holds

| Level | In the map | In the prose |
|---|---|---|
| L1 | Actors are the consumers (a client app, an operator, another service); activities are what they do with it. Containers and the data each owns | `architecture.md`: C4 context and containers, how they talk in broad terms (sync or async, push or poll, protocol family) |
| L2 | Interfaces (`I-`): from, to, style, the main operations in a line each, owner, failure behaviour. Features name the interfaces they use | `architecture.md`: the interface table and cross-cutting concepts. An ADR per non-obvious choice (REST or RPC, queue or direct call, the store) |
| L3 | — | `interfaces/<I-id>.<ext>` for each interface the slice uses: OpenAPI, JSON Schema or a message schema, plus failure and retry behaviour; a contract test or fitness check for each |

## Interfaces

The walking skeleton (M1) crosses every interface, so M1's `elaborate` writes a first contract
for each. A later milestone extends contracts; it never invents an interface the L2 table
doesn't have — add it to the map first, upstream if you're past L2.

A contract names: every operation with its input and output, the errors and what the caller
does about each, idempotency, auth, versioning, and limits.

## Quality features

Each milestone has `quality: true` features with concrete checks: a latency budget at a stated
load, an error rate, a payload size, the CLI's `--help` and exit codes, a contract test passing
against the real service.
