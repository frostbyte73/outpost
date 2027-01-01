# Architecture: planning a system before it exists

An architecture planned from a brief tends to fail in two ways. It over-builds: services, queues and caches for load nobody has, new technology because it's interesting, and extension points for futures nobody asked for. Or it looks plausible but skips the hard constraints: who owns which data, what happens when a call fails, and what "fast enough" means in numbers. Models do both readily, because a familiar stack of boxes reads as competent. This file is the bar for every action that plans or reviews a project's architecture: its containers, interfaces, decisions and checks.

Precedence: the repo's `CLAUDE.md` / `AGENTS.md` and an accepted ADR win, then this file. An accepted ADR stands until it is edited in place or superseded (*Decisions* below).

## Start small (L1, `project.plan`)

- **One deployable and one data store is the default.** Every extra container states its reason, and the reason is one of:
  - it needs a different runtime;
  - a numbered quality scenario requires it;
  - a different team or system owns it;
  - an external constraint imposes it.

  "Scalability" and "separation of concerns" are not reasons. A module boundary inside one deployable gives you separation.
- **Spend few innovation tokens.** List every technology the user hasn't run before or that isn't widely proven for this use. Keep it to about three, each with a line on what it buys that a boring option doesn't. First ask: can the stack the user already runs solve this with nothing new?
- **Nothing speculative.** No plugin system, extension point, queue, cache, event bus or abstraction layer unless a feature or quality scenario needs it in a planned milestone.
- **Ask about what's mandated.** A required platform, language, host, budget or existing system is the user's to state; ask in the conversation before choosing a stack.

## The C4 views (L1)

- **Context view:** the system as one box in the centre, its users and the external systems it talks to, with no technology on it.
- **Container view:** each deployable and each data store, named with its technology. Every arrow carries its protocol and what flows over it. No load balancers, replicas or clusters; that is deployment, and it gets its own view only if it matters.
- **Every diagram** has a title, says what kind of view it is, and gives each element a name, a type and a one-line description. Every arrow is labelled with intent ("reads articles from", not "uses").

## Data and failure (L1-L2)

- **One owner per piece of data.** Each entity in the data model has exactly one owning container, which is its only writer. Another container that needs it reads through the owner's interface or keeps a named, derived copy. No database is shared between containers.
- **Every call between containers states its failure behaviour**: the timeout, whether and how it retries, and what the caller shows or does when it gives up.

## Quality scenarios (L1-L2)

- **"Fast", "reliable" and "secure" are not requirements.** Each quality attribute the project cares about is a scenario: source, stimulus, environment, the part affected, response, and a numeric response measure. Example: "200 readers open the library at once on 4G; p95 time to first article under 1.5 s."
- **Use percentiles, not averages**, and at most a handful of scenarios. At least one is a failure case: a dependency down, the network dropping, the disk full.
- **The review walks every scenario** through the containers and interfaces.

## Decisions (ADRs, L2)

- **Write one for the stack, and one for each choice a newcomer would ask about**: the store, sync vs async, the auth model, a library the project bets on. Don't write one for a choice that's obvious or easy to reverse.
- **Shape:**
  - `Status` (proposed, accepted, superseded by NNNN);
  - neutral `Context`;
  - `Decision` in the form "We will…";
  - `Alternatives`: at least two that someone could reasonably pick, and for the stack at least three, including the boring one and anything the user already runs;
  - `Consequences`, at least one of them negative;
  - `Confirmation`: the fitness check that enforces it, or "manual review" with the reason;
  - `History`: a dated line per change (`- YYYY-MM-DD: what changed and why`), starting with `written`.
- **Failures:**
  - only pros;
  - hidden costs;
  - an alternative nobody would choose;
  - a single option;
  - pages of design detail inside the record.
- **An accepted ADR is edited in place when a decision changes how it works.** Edit its sections and append a dated line to `## History` saying what changed and why; git keeps every past version. Each in-place edit is its own decision in the step's sequence, never silent. A new ADR that supersedes the old one is only for a decision replaced by a different one (another store, another runtime): the old one's Status then reads `superseded by NNNN`, and that is the only edit it gets.

## Interfaces and contracts (L2 table, L3 contract)

- **Every cross-container interface states:**
  - who owns it;
  - its style (request/response, events, a file, a queue);
  - its main operations;
  - its failure behaviour.

  This applies to every project with more than one container, not only services.
- **A contract (L3) names:**
  - every operation with its input and output schema;
  - every error and what the caller does about it;
  - auth;
  - idempotency: writes take a client-supplied request id, and a duplicate gets the original response;
  - limits;
  - versioning;
  - delivery semantics for messages (at least once, at most once).

  Each contract has a CI check: a schema lint, a contract test, or a breaking-change diff.

## Fitness functions

- **A fitness function is a fast pass/fail check in CI** that enforces a decision. Examples:
  - dependency direction;
  - no import cycles;
  - a dependency allowlist, which enforces the innovation tokens;
  - a contract lint;
  - a size ceiling;
  - a secret scan.
- **Each one traces to an ADR's Confirmation line**, passes on the current tree, and is shown failing once against a deliberate violation. A check that can't fail checks nothing.

## The walking skeleton (M1)

M1 is a tiny end-to-end slice that crosses every container and interface once, deployed the way the real thing will be. It proves the architecture before features pile onto it. A container M1 doesn't touch is a container nobody has proved is needed.

## Reviewing a plan against this file

Findings to look for:

- an unjustified container;
- a technology that spends an innovation token for nothing;
- data with two writers;
- a call with no failure behaviour;
- a quality attribute with no number;
- an ADR with one real option or no negative consequence;
- a contract with no errors;
- a fitness check that can't fail.

A finding that contradicts the brief's no-gos or an accepted ADR is an `error`; the rest are `warn`.
