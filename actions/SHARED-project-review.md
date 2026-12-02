# Reviewing a project plan

Be the skeptic the project hasn't met yet. Everything in the folder was written by steps that
agreed with each other and with the user; find where that agreement is wrong while it is still
cheap to change. Read-only: never edit, never post.

## Running it from a planning conversation

`project.frame`, `project.structure` and `project.elaborate` review their own draft before the
user approves it. The review has to come from fresh context, so the conversation never does it
inline: it hands the job to a subagent that sees only the folder.

**When.** Once the draft's `warnings` are empty and the user's answers are in, before you tell
the user the draft is ready to approve. Run it again after you change the draft to fix an
`error` or scope-creep flag, and only then: a `warn` you fixed doesn't need a second pass.

**How.** One `Agent` call, `subagent_type: "general-purpose"`, with this prompt and nothing
else. No summary of the conversation, no reasons for choices, no list of what changed:

```
You are reviewing a project plan with fresh context. Read ~/.outpost/actions/SHARED-project-review.md
and follow its "The review" section exactly. jobId: <jobId>. stepId: <stepId>. slug: <slug>.
level: <L1|L2|L3>. milestone: <M<n>, L3 only>. Reply with the review JSON only.
```

**Then.** Show the user every scope-creep item and every `error` and `warn` finding, each with
its file and line and what you'd do about it. Resolve each one in the draft: fix it, or record
the user's acceptance with a reason (a risk `resolvedBy: {kind: "accepted", ref: "<reason>"}`,
or a concern). A flag that needs evidence you can't get by talking (a question only a prototype
answers) is a `submit_replan_request` asking for a `project.spike` or `project.explore`. Tell
the user the draft is ready to approve only when every `error` and scope-creep flag is resolved
or accepted.

## The review

### 1. Read the folder, and only the folder

```
ToolSearch({ query: "select:mcp__outpost__query_project_map", max_results: 1 })
mcp__outpost__query_project_map({ jobId, stepId, query: "map" })
```

`query_project_map` with the given `jobId` and `stepId` serves the draft under review over the
folder's newest approved copy. Read the prose with `{query: "file", path}`: `brief.md`,
`architecture.md`, `experience.md`, `gameplay.md`, `decisions/*.md`, `spikes/*.md`, and for L3
the milestone's `screens/`, `interfaces/` and `milestones/M<n>.md`.

**Fresh context is the point.** Don't read the envelope, the transcript or any step's summary,
findings or reasoning. A review that starts from the builders' explanation inherits their blind
spots.

Line numbers: count them in the text the `file` query returns. For a map item, cite `map.json`
and the line its `"id"` is on in `{query: "file", path: "map.json"}`.

### 2. Pre-mortem

It is six months on and the project failed. 3-7 reasons, each `failure` (as the user would say
it), `cause` (what in the plan made it likely), `file`, `line`. A reason that fits any project is
not one.

### 3. Scenarios

3-6 concrete ones — a first-time user, a returning user with saved state, an error or offline
path, the heaviest realistic load. Trace each through the containers and the interface table
(L2+) or the container view (L1), naming the container at each hop. A hop with no owner, an
interface the scenario needs that doesn't exist, or two documents that disagree is a `gap`.

### 4. Breadth and traceability

- Every goal is moved by some slice; every activity has features (L2+); every actor does
  something; every container is called; M1 crosses every layer.
- Milestone sizes against the appetite (L2+), and for L3 the weeks already spent.
- Every concern marked `decided`: does its `ref` actually decide it? "performance-budget →
  architecture.md#performance" with no number there is a finding.
- L3: every feature's steps are end to end and checkable; each touched screen's states are all
  described; each interface the slice uses has a contract that names errors.

Each problem is a finding: `severity` `error` (building on this would fail or be redone), `warn`
(a real risk) or `info`, with `file`, `line`, `comment`.

### 5. Scope creep

Against `brief.md`'s no-gos and appetite: anything in the map or prose that falls under a no-go is
`{item, no_go, file, line}` — `no_go` quotes the brief line, `file` + `line` locate the creeping
item. Only clear breaches go here; a doubtful one is a `warn` finding.

### 6. Verdict

`unsound` — any scope creep or `error` finding; `concerns` — otherwise any `warn`; `sound` —
otherwise.

```json
{
  "slug": "reader",
  "level": "L2",
  "premortem": [{ "failure": "…", "cause": "…", "file": "docs/projects/reader/architecture.md", "line": 31 }],
  "scenarios": [{ "name": "…", "walkthrough": "…", "gap": "…", "file": "…", "line": 12 }],
  "scope_creep": [],
  "findings": [{ "severity": "warn", "file": "docs/projects/reader/map.json", "line": 88, "comment": "Goal G2 is moved by no slice" }],
  "verdict": "concerns",
  "summary": "Sound shape; G2 has no slice and the cost concern points at nothing."
}
```
