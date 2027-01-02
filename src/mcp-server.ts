// MCP (Model Context Protocol) surface for the daemon-side "submit-your-output"
// endpoints that Outpost actions used to hit via bash+curl+jq. Speaks Streamable
// HTTP transport: one POST /mcp per JSON-RPC message (or batch), synchronous JSON
// response. No SSE — every tool here is a short synchronous write to daemon state.

// Not routes/util.js: the session host serves these tools and must not import daemon routes
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: object;
}

export interface McpDispatch {
  [name: string]: (args: Record<string, unknown>) => Promise<unknown>;
}

// A JSON-RPC 2.0 message from the client. Requests have an id; notifications don't.
type JsonRpcMessage = {
  jsonrpc?: '2.0';
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
};

const PROTOCOL_VERSION = '2024-11-05';

export interface McpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export async function handleMcpRequest(rawBody: string, tools: McpTool[], dispatch: McpDispatch, serverName = 'outpost'): Promise<McpResponse> {
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody); }
  catch { return jsonResponse(400, jsonRpcError(null, -32700, 'parse error')); }

  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  // `handleOne` reads `msg.id`/`msg.method` — a literal `null`/array/primitive element
  // (top-level or inside a batch) would throw there instead of degrading gracefully.
  // Reject the whole batch with the same shape a parse failure already returns.
  if (candidates.some((m) => !isPlainObject(m))) {
    return jsonResponse(400, jsonRpcError(null, -32700, 'parse error'));
  }
  const messages = candidates as JsonRpcMessage[];
  const responses: unknown[] = [];
  for (const msg of messages) {
    const reply = await handleOne(msg, tools, dispatch, serverName);
    if (reply !== undefined) responses.push(reply);
  }
  if (responses.length === 0) return { status: 202, headers: {}, body: '' };
  const body = Array.isArray(parsed) ? JSON.stringify(responses) : JSON.stringify(responses[0]);
  return { status: 200, headers: { 'content-type': 'application/json' }, body };
}

async function handleOne(msg: JsonRpcMessage, tools: McpTool[], dispatch: McpDispatch, serverName: string): Promise<unknown> {
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined || msg.id === null;
  const method = msg.method;

  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: serverName, version: '0.1.0' },
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return undefined;
  }
  if (method === 'tools/list') {
    return jsonRpcResult(id, { tools });
  }
  if (method === 'tools/call') {
    const params = msg.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (!name || !dispatch[name]) return jsonRpcError(id, -32601, `unknown tool: ${name}`);
    try {
      const result = await dispatch[name](args);
      return jsonRpcResult(id, {
        content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }],
      });
    } catch (e) {
      return jsonRpcResult(id, {
        isError: true,
        content: [{ type: 'text', text: (e as Error).message }],
      });
    }
  }
  if (isNotification) return undefined;
  return jsonRpcError(id, -32601, `unknown method: ${method}`);
}

function jsonRpcResult(id: number | string | null, result: unknown): unknown {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id: number | string | null, code: number, message: string): unknown {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function jsonResponse(status: number, body: unknown): McpResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

const FORKS = 'Only the forks the user could settle differently and the rest of the work is built on, riskiest first; usually 0-3. '
  + 'Omit for an ordinary single Approve; never restate or approve the draft as a whole.';

const decisionProps = (what: string) => ({
  decisions: {
    type: 'array',
    description: `${what} Each gives alternatives (1-4, each {option, whyNot}) or noAlternative (one line on why there is none). `
      + 'Write for someone who has not seen the job: background says what part of the system this is and what is at stake, '
      + 'and no field points at steps, rules, phases or your inputs ("the approach"), which the card does not show. '
      + 'background is required unless the first ref is call:, comment: or thread:. '
      + 'Every ref must resolve in this draft; dependsOn names other ids here.',
    items: {
      type: 'object',
      required: ['id', 'title', 'choice', 'reasoning', 'refs'],
      properties: {
        id: { type: 'string', description: '1-40 of a-z, 0-9 and -; stable across resubmits.' },
        title: { type: 'string', description: 'The question being decided, not the answer.' },
        background: { type: 'string', description: 'At most 600 characters.' },
        choice: { type: 'string' },
        reasoning: { type: 'string' },
        alternatives: {
          type: 'array',
          items: { type: 'object', required: ['option', 'whyNot'], properties: { option: { type: 'string' }, whyNot: { type: 'string' } } },
        },
        noAlternative: { type: 'string' },
        refs: { type: 'array', items: { type: 'string' } },
        dependsOn: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  changed: { type: 'array', items: { type: 'string' }, description: 'Resubmit only: ids of decisions whose choice changed.' },
  reworded: { type: 'array', items: { type: 'string' }, description: 'Resubmit only: ids of decisions only reworded, choice unchanged.' },
});

export const OUTPOST_MCP_TOOLS: McpTool[] = [
  {
    name: 'submit_plan',
    description: 'Post the orchestrator\'s ordered, typed plan to the daemon. Call once per orchestrator run, right after printing the preview. `steps` follows the shape in the stepTypeCatalog / actionCatalog fields of your envelope. In `mode: "replan"`, every non-cancelled step in `currentSteps` must have a disposition — either a proposed step with matching `keepId` or an entry in `drops`. Omission is rejected. Pass `findings` when you investigated up front so the user sees your evidence at approval. An orchestrated step may carry `proposedPreapprovals` ({spec?: gate|auto|skip, push?, openPr?, replies?, merge?, syncBase?, rerunCi?, approvePr?, landing?: merged|approved|direct}); it is a proposal the user edits and approves, never a grant. Any step may carry `delaySec` (whole seconds, up to 604800): it won\'t start until that long after it becomes next — use it to let time pass (a deploy soak before a health check), never a meta.session. On a kept step, `delaySec: 0` removes its delay. `decisions[]` is optional: pass it only for the plan\'s consequential forks (refs `step:<n>` or `step:after-<n>`).',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'mode', 'steps'],
      properties: {
        ...decisionProps(FORKS),
        jobId: { type: 'string' },
        mode: { type: 'string', enum: ['initial', 'replan'] },
        steps: { type: 'array', items: { type: 'object' } },
        drops: {
          type: 'array',
          items: { type: 'string' },
          description: 'Replan-only: ids of currentSteps to remove from the plan. Every non-cancelled currentStep must be either kept (via a proposed step\'s keepId) or dropped here.',
        },
        feedback: { type: 'string', description: 'Optional prose feedback shown to the user alongside the plan.' },
        findings: {
          type: 'object',
          description: 'Optional structured investigation the orchestrator ran up front — markdown writeup + evidence + optional verdict + caveats. Same shape as read.investigate output. Shown to the user at plan approval and persisted for audit. Omit for trivially-routable jobs, but record at least a one-line verification when there was a claim to check.',
          required: ['summary', 'findings'],
          properties: {
            summary: { type: 'string', minLength: 50, maxLength: 200, description: 'Exec summary of the plan in 50-200 characters: what the job really is and what the plan does about it. The only part of the investigation the user sees without expanding anything.' },
            findings: { type: 'string', description: 'Primary markdown writeup. Specific, cited, calibrated.' },
            diagram: { type: 'string', description: 'Optional d2 source (https://d2lang.com) for the flow the plan changes — see ~/.outpost/actions/SHARED-d2-diagrams.md for when to draw one. Compiled on submit: a compile error rejects the plan with d2\'s message. No imports (`@file`) and no `icon:`.' },
            evidence: {
              type: 'array',
              items: {
                type: 'object',
                required: ['kind', 'summary'],
                additionalProperties: false,
                properties: {
                  kind: { type: 'string' },
                  source: { type: 'string' },
                  summary: { type: 'string' },
                  excerpt: { type: 'string' },
                },
              },
            },
            verdict: {
              type: 'object',
              required: ['kind', 'confidence'],
              properties: {
                kind: { type: 'string', enum: ['service-bug', 'outage', 'client-side', 'external', 'unknown'] },
                confidence: { type: 'number', minimum: 0, maximum: 1 },
                responsible_team: { type: 'string' },
                suggested_title: { type: 'string' },
                writeup: { type: 'string' },
                customer_summary: { type: 'string' },
              },
            },
            caveats: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  },
  {
    name: 'submit_continue',
    description: 'Step-review only: signal that the plan still holds after the just-completed step. The engine advances to the next step, or marks the job done if none remain. Use instead of submit_plan when nothing needs to change.',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string' },
        reason: { type: 'string', description: 'Optional one-liner for the timeline, e.g. "findings confirm the plan".' },
      },
    },
  },
  {
    name: 'submit_journal',
    description: 'Append one short lesson (≤300 chars) the next run of this action should know. Skip when there is nothing new.',
    inputSchema: {
      type: 'object',
      required: ['action', 'jobId', 'outcome', 'lesson'],
      properties: {
        action: { type: 'string', description: 'Action name, e.g. `meta.orchestrate`.' },
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        outcome: { type: 'string', description: 'One of: posted, abandoned, blocked, edited (or action-specific).' },
        lesson: { type: 'string', maxLength: 300 },
      },
    },
  },
  {
    name: 'submit_step_output',
    description: 'Post a completed step\'s structured output back to the orchestrator. `output` is a JSON-encoded string (the orchestrator forwards it as `output` on the step and, when `forwardOutput` is true, appends it to downstream envelopes).',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        output: { type: 'string' },
      },
    },
  },
  {
    name: 'submit_step_draft',
    description: 'Post your newest draft of this conversational step for the user to read. The step resolves only when the '
      + 'user approves a draft; never call submit_step_output on this step. A plain authoring action sends `output`: the '
      + 'whole JSON-encoded string its final output takes. A project-planning action (one whose skill says it edits the '
      + 'project map) instead sends a delta on its previous draft: `ops` applied in order to map.json, `files` as whole-file '
      + 'writes of the prose files it owns, `removeFiles` for files it created and no longer wants, and `summary`. A delta is '
      + 'atomic — one refused op stores nothing. Returns the version, and for a project step the ids issued for each '
      + 'tempId, the changed paths, and `warnings`: what still blocks Approve. `decisionWarnings` are advisories on '
      + 'decisions[] that block nothing.',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        output: { type: 'string', description: 'Plain authoring actions only: the whole output as a JSON string.' },
        ops: {
          type: 'array',
          description: 'Project steps: {op:"upsert", kind, id?, tempId?, fields, upstream?} | {op:"drop", kind, id, reason, upstream?} '
            + '| {op:"concern", id, state, ref?|by?|reason?, upstream?}. kind "project" upserts appetite and profiles. '
            + 'upstream: {reason} is required on any op that changes a level above this step\'s own.',
          items: { type: 'object' },
        },
        files: {
          type: 'array',
          description: 'Project steps: whole-file writes, repo-relative paths.',
          items: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } } },
        },
        removeFiles: { type: 'array', items: { type: 'string' } },
        summary: { type: 'string', description: 'Project steps: 1-3 lines on what this draft holds.' },
        ...decisionProps(FORKS),
        stage: { type: 'boolean', description: 'A staged version, accepted decision by decision; needs decisions[].' },
      },
    },
  },
  {
    name: 'submit_draft_approval',
    description: 'Project steps whose skill allows it: approve your own newest draft. Applies when your turn ends, only if '
      + 'nothing needs the user; otherwise returns the triggers — open the conversation with them.',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId', 'version'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        version: { type: 'integer', description: 'The draft version submit_step_draft returned.' },
      },
    },
  },
  {
    name: 'answer_decision',
    description: 'Answer the question the user asked about one decision of your draft, in that decision\'s thread. '
      + 'If the answer changes the draft, resubmit the draft as well, naming the decision in changed[].',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'itemId', 'text'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string', description: 'Absent for a plan.' },
        itemId: { type: 'string', description: 'The itemId the question named.' },
        text: { type: 'string' },
      },
    },
  },
  {
    name: 'query_project_map',
    description: 'Read the project map of a project-planning step: your newest draft over the folder\'s newest approved '
      + 'copy. Ask for what you need rather than reading map.json whole. query: "summary" (counts, milestones, concern '
      + 'states, what blocks Approve — start here), "slice" + milestone (its features, screens, interfaces, concerns due, '
      + 'prerequisites), "activity" + id, "entity" + id (and what references it), "concerns" (+ state: open|deferred|'
      + 'decided|n/a|unsettled, + due: <milestone>), "changed" (what your draft changed against the base), "map" (all of it), '
      + '"files" (the folder\'s paths), "file" + path (one file\'s text, folder-relative, e.g. brief.md or spikes/look.md).',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId', 'query'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        query: { type: 'string', enum: ['summary', 'slice', 'activity', 'entity', 'concerns', 'changed', 'map', 'files', 'file'] },
        milestone: { type: 'string' },
        path: { type: 'string' },
        id: { type: 'string' },
        state: { type: 'string' },
        due: { type: 'string' },
      },
    },
  },
  {
    name: 'submit_write_draft',
    description:
      'Submit the exact payload of an external write for the user\'s approval, and DO NOT perform '
      + 'the write. `calls` is the ordered list of calls you will make once approved — each is either '
      + '`{bash}` (the literal command text) or `{tool: {name, args}}` (an MCP tool and its arguments '
      + 'verbatim). The user sees every field and may edit any of them. If a `bash` call references a '
      + 'file via --input/--body-file/--notes-file, draft its body inline as `files: {"<path>": '
      + '"<content>"}` instead of writing the file yourself — the user edits the body directly in the '
      + 'approval card, and the daemon writes your approved (possibly user-edited) content to that '
      + 'exact path itself at accept time, then pins the write to that content\'s digest. Every `files` '
      + 'key must be a path the same call\'s `bash` actually references and must be under /tmp/, or the '
      + 'whole draft is refused. `evidence` is read-only context for their decision (a staged diff, a '
      + 'rendered preview); `summary` is one line naming what will happen. Parks this unit for '
      + 'approval. The user accepts (→ you resume with writeGate.phase === "commit" and approvedCalls, '
      + 'which you must run VERBATIM — the hook denies anything else), proposes changes (→ you resume '
      + 'in the draft phase with their feedback), or denies (→ the write never happens). Call this '
      + 'instead of writing; a gated write attempted without an approved pin is denied.',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId', 'summary', 'calls'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        ...decisionProps('Usually omitted, and the daemon makes them. If sent, one per call (call:<n>), or one per review comment (comment:<k>) for a call posting a review.'),
        dispatchId: { type: 'string', description: 'Set only if you are a dispatched child.' },
        summary: { type: 'string', description: 'One line naming what will happen.' },
        evidence: { type: 'string', description: 'Read-only markdown context for the decision.' },
        calls: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              bash: { type: 'string', description: 'Literal command text, exactly as it will run.' },
              tool: {
                type: 'object',
                required: ['name', 'args'],
                properties: { name: { type: 'string' }, args: { type: 'object' } },
              },
              files: {
                type: 'object',
                description:
                  'Only for a `bash` call: path -> file body, for each --input/--body-file/'
                  + '--notes-file path this call references whose content you want editable inline '
                  + 'in the approval card. Every key must be one of this call\'s own referenced '
                  + 'paths and must be under /tmp/.',
                additionalProperties: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
  {
    name: 'submit_step_failed',
    description: 'Report that this step could not be completed and why. Terminal — the orchestrator will not retry.',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId', 'reason'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        reason: { type: 'string' },
      },
    },
  },
  {
    name: 'submit_session_report',
    description:
      'For a meta.session step only: report back what this session did and what the user decided. '
      + 'Call it only when the user says they are done or asks you to report back — never because the '
      + 'task looks finished. Resolves the step; the planner then reviews it, and re-plans when '
      + 'wantsReplan is true or the report carries answers or corrections.',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId', 'summary', 'report'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        summary: { type: 'string', description: 'One line.' },
        report: { type: 'string', description: 'Markdown: what was checked, what was found, what the user decided.' },
        answers: {
          type: 'array',
          description: 'The user\'s answers to the step\'s questions (e.g. accepted review flags), verbatim.',
          items: {
            type: 'object',
            required: ['question', 'answer'],
            properties: { question: { type: 'string' }, answer: { type: 'string' } },
          },
        },
        corrections: { type: 'array', items: { type: 'string' }, description: 'Changes or fixes the user asked for, one per entry.' },
        wantsReplan: { type: 'boolean', description: 'True when the user decided the plan should change.' },
      },
    },
  },
  {
    name: 'submit_replan_request',
    description:
      'Ask for a replan when the plan as written cannot succeed from this step — a false premise, a '
      + 'missing prerequisite step, inputs that cannot be right. Never because the work is hard: that is '
      + 'submit_step_failed. The job goes back to the planner at once and the user approves the amendment. '
      + 'A second request from the same step after an amendment fails it, except on a conversational step, '
      + 'which is exempt and, when reset, resumes from its newest previousAttempts[].lastDraft '
      + '(see ~/.outpost/actions/SHARED-project-folder.md). Controllers use '
      + 'submit_step_progress next: {kind:"replan"} instead; dispatched children cannot ask. See '
      + '~/.outpost/actions/SHARED-replan-requests.md.',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId', 'reason'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        reason: { type: 'string', description: 'Why the plan as written cannot succeed from here.' },
        evidence: { type: 'string', description: 'Citations: file:line, an output, a URL.' },
        suggestion: { type: 'string', description: 'The plan change you think it needs.' },
      },
    },
  },
  {
    name: 'submit_step_progress',
    description:
      'Report this orchestrated step\'s progress and declare your next move. Call exactly once at the '
      + 'end of every turn. `memo` is your note to your next turn — rewrite it each turn with what a '
      + 'future you (after a compaction or a cold resume) would need to know; it is replayed in your '
      + 'envelope. It is REPLACED wholesale each turn, so it is not a record — anything a human should '
      + 'be able to read later goes in `artifacts`, named markdown blobs merged into the step and kept '
      + '(spec, implPlan, review, ...). '
      + '`next` is one of: {kind:"self-round",action?,note?} continue on your own session, optionally '
      + 'rebound to another action\'s skill and permissions; {kind:"dispatch",dispatches:[{action,brief}]} '
      + 'fan out to fresh sessions, each seeing only its brief; {kind:"wait",wait:{reason,events?,'
      + 'untilAllDispatchesDone?}} park until the daemon wakes you (you cannot arm a timer of your '
      + 'own — name the events you are waiting for); {kind:"gate",draft,question} '
      + 'ask the user to approve; {kind:"resolve",output} finish; {kind:"fail",reason} give up; '
      + '{kind:"replan",reason,evidence?,suggestion?} the plan itself is wrong — send the job back to the '
      + 'planner (refused while dispatches are in flight; see SHARED-replan-requests.md). '
      + 'External writes are gated by the daemon whether or not you ask.',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId', 'next'],
      additionalProperties: false,
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        memo: { type: 'string', description: 'Your note to your next turn. REPLACED wholesale each turn; replayed in your envelope. Not a record — use `artifacts` for anything a human reads later.' },
        phase: { type: 'string', description: 'Short label for where the step is, e.g. spec, implement, pr_open.' },
        artifacts: {
          type: 'object',
          description: 'Named markdown blobs merged into the step (spec, implPlan, review, ...).',
          additionalProperties: { type: 'string' },
        },
        next: {
          description: 'Exactly one move.',
          oneOf: [
            {
              type: 'object', required: ['kind'], additionalProperties: false,
              properties: {
                kind: { const: 'self-round' },
                action: { type: 'string', description: "Catalog action whose skill and permissions to wear this turn." },
                note: { type: 'string' },
              },
            },
            {
              type: 'object', required: ['kind', 'dispatches'], additionalProperties: false,
              properties: {
                kind: { const: 'dispatch' },
                dispatches: {
                  type: 'array', minItems: 1,
                  items: {
                    type: 'object', required: ['action', 'brief'], additionalProperties: false,
                    properties: {
                      action: { type: 'string' },
                      brief: { type: 'string', description: 'All the context this child gets. It sees nothing else.' },
                      inputs: { type: 'object' },
                      workspace: { type: 'object' },
                      retryOf: {
                        type: 'string',
                        description:
                          'Only when re-running a dispatch that FAILED for a transient reason — an MCP server '
                          + 'that was not authenticated, a network blip, an infra hiccup. Set it to that '
                          + "dispatch's id. Required to repeat an identical (action, brief); without it a "
                          + 'duplicate is rejected. If the child failed because it misunderstood the brief, '
                          + 'do not retry — write a better brief. Each dispatch gets a hard cap of retries; '
                          + 'once reached, further retries of it are refused — do the work yourself in a '
                          + 'self-round, or fail the step.',
                      },
                    },
                  },
                },
              },
            },
            {
              type: 'object', required: ['kind', 'wait'], additionalProperties: false,
              properties: {
                kind: { const: 'wait' },
                wait: {
                  type: 'object', required: ['reason'], additionalProperties: false,
                  properties: {
                    reason: { type: 'string', description: 'Shown to the user while parked.' },
                    events: {
                      type: 'array',
                      items: { enum: ['pr-comments', 'ci', 'review-state', 'pr-state', 'head-moved', 'dispatches'] },
                    },
                    untilAllDispatchesDone: { type: 'boolean' },
                  },
                },
              },
            },
            {
              type: 'object', required: ['kind', 'draft', 'question'], additionalProperties: false,
              properties: {
                kind: { const: 'gate' },
                draft: { type: 'string', description: 'Markdown the user is approving.' },
                question: { type: 'string' },
                choices: {
                  type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4,
                  description: 'Labels the user picks between instead of Approve. The pick arrives as gate-resolved.choice.',
                },
                ...decisionProps(`A code.triage-pr-comments gate sends one per drafted reply (refs ["thread:<commentId>"]) and is refused without them. Any other gate: ${FORKS}`),
              },
            },
            {
              type: 'object', required: ['kind', 'output'], additionalProperties: false,
              properties: { kind: { const: 'resolve' }, output: { type: 'string' } },
            },
            {
              type: 'object', required: ['kind', 'reason'], additionalProperties: false,
              properties: { kind: { const: 'fail' }, reason: { type: 'string' } },
            },
            {
              type: 'object', required: ['kind', 'reason'], additionalProperties: false,
              properties: {
                kind: { const: 'replan' },
                reason: { type: 'string', description: 'Why the plan as written cannot succeed from this step.' },
                evidence: { type: 'string', description: 'Citations: file:line, an output, a URL.' },
                suggestion: { type: 'string', description: 'The plan change you think it needs.' },
              },
            },
          ],
        },
      },
    },
  },
  {
    name: 'submit_action_proposal',
    description: 'Deliver an action proposal (new or revised SKILL.md + optional allowlist additions) to the daemon — posted by meta.build-action and meta.improve-actions alike. The user reviews it inline in the PWA. `skillMdAfter` is required unless `noChange` is true.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        actionName: { type: 'string' },
        summary: { type: 'string' },
        skillMdAfter: { type: 'string' },
        noChange: {
          type: 'boolean',
          description: 'Set true to record that the action was reviewed and nothing was worth changing. Omit skillMdAfter. Produces a history entry, not a review card.',
        },
        evidence: {
          type: 'array',
          items: { type: 'string' },
          description: 'Short cited observations backing this proposal (which runs, which failures). Shown on the review card so the user sees why, not just a diff.',
        },
        citedRunIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Run ids (from the pack) this change claims to fix. The eval replays exactly these.',
        },
        cutOnly: {
          type: 'boolean',
          description: 'A pure deletion that fixes no particular run; judged on no-regression alone. Omit citedRunIds.',
        },
        allowlistAdds: {
          type: 'array',
          items: {
            type: 'object',
            required: ['kind', 'value'],
            properties: {
              kind: { type: 'string', enum: ['tool', 'bash', 'mcp', 'path'] },
              value: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'submit_schedule_proposal',
    description: 'Deliver a meta.build-schedule draft (name + trigger + what) to the daemon. It lands in the schedule editor for the user to test and save.',
    inputSchema: {
      type: 'object',
      required: ['scheduleEditSessionId', 'name', 'trigger', 'what'],
      properties: {
        scheduleEditSessionId: { type: 'string' },
        name: { type: 'string' },
        summary: { type: 'string' },
        trigger: { type: 'object' },
        what: { type: 'object' },
      },
    },
  },
  {
    name: 'create_job',
    description: 'Enqueue an Outpost job from a skill or script. Idempotent on dedupeKey — a key that already maps to a job returns that job instead of creating a duplicate. Use for job-source polling (e.g. one job per open ticket).',
    inputSchema: {
      type: 'object',
      required: ['source', 'title'],
      properties: {
        source: { type: 'string', description: 'Job source id, e.g. "linear" or your own source name.' },
        title: { type: 'string' },
        body: { type: 'string' },
        dedupeKey: { type: 'string', description: 'Idempotency key. Same key never enqueues twice.' },
        externalRef: {
          type: 'object',
          properties: { url: { type: 'string' }, issueIdentifier: { type: 'string' }, linearUuid: { type: 'string' } },
        },
      },
    },
  },
  {
    name: 'render_mockup',
    description: 'Render one state of a mockup from this step\'s newest draft (docs/projects/<slug>/mockups/<screen>.html, with '
      + 'its generated _tokens.css inlined) exactly as the user\'s draft pane shows it, and get back the PNG\'s absolute path to '
      + 'Read and look at. screen is the file name without .html (an S- id, or _kit); width 375, 768 or 1440; theme light or dark. '
      + 'JavaScript is off and nothing loads from the network. The daemon embeds every Google Fonts family the tokens name; '
      + 'missingFonts in the result lists any it couldn\'t, which render in a fallback face.',
    inputSchema: {
      type: 'object',
      required: ['jobId', 'stepId', 'screen'],
      properties: {
        jobId: { type: 'string' },
        stepId: { type: 'string' },
        screen: { type: 'string' },
        state: { type: 'string' },
        width: { type: 'string', enum: ['375', '768', '1440'] },
        theme: { type: 'string', enum: ['light', 'dark'] },
      },
    },
  },
  {
    name: 'render_tile',
    description: 'Render one self-contained HTML document (e.g. a style tile) to two PNG screenshots, light and dark (prefers-color-scheme), and get back their /api/screenshots/<name>.png paths to cite in markdown. Self-contained only: inline <style>, data: images, inline SVG. Name typefaces by family in font-family or a --font-* property, with no @font-face or font link: the daemon embeds any Google Fonts family it names, and missingFonts in the result lists any it could not (those render in a fallback face — pick another). JavaScript is off, and ANY network request (an external image, font, stylesheet, CSS url(), iframe) fails the render. Limits: html at most 256 KiB; width 320-1920 (default 1200) and height 200-2400 (default 900) set the viewport, and the capture is that viewport, not the full page.',
    inputSchema: {
      type: 'object',
      required: ['html'],
      properties: {
        html: { type: 'string' },
        width: { type: 'integer' },
        height: { type: 'integer' },
      },
    },
  },
];
