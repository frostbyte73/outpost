// Fetch wrappers for the Settings/Permissions endpoints: permission groups (and their
// revision history), allowlist rules, pending classifications, MCP connection health.
//
// The mutating half — PUT /api/permission-groups/:name above all — answers a refused edit
// with 400 and the lint's own plain-text explanation of WHY the rule is unsafe. That text is
// the only explanation a user ever gets, so MetaApiError carries the response body through
// verbatim: callers render `err.body`, never a message of their own invention.

import { apiFetch } from './backend.js';

export class MetaApiError extends Error {
  constructor(status, body) {
    super(body || `meta api ${status}`);
    this.name = 'MetaApiError';
    this.status = status;
    this.body = body;
  }
}

async function request(path, init, backend) {
  const res = await apiFetch(path, init, backend);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new MetaApiError(res.status, text.trim());
  }
  return res.status === 204 ? null : res.json();
}

function jsonBody(body) {
  return { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

function postJson(body) {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

// Without a backend, every call targets whichever backend is active when it's made.
export function createMetaApi(backend) {
  const req = (path, init) => request(path, init, backend);
  return {
    permissionGroups() { return req('/api/permission-groups'); },
    allowlistRules()   { return req('/api/allowlist/rules'); },
    mcpStatus()        { return req('/api/mcp/status'); },
    // Live per-server tools/list probe — slower than mcpStatus, called on its own schedule by
    // the Pending classifications panel so a hung server delays only that sub-panel.
    mcpCatalog()       { return req('/api/mcp/catalog'); },
    pending()          { return req('/api/permissions/pending'); },

    // Cross-device MCP OAuth. `start` blocks until the CLI has printed its authorization URL,
    // `submit` until the token exchange settles, so both are slower than a normal GET.
    mcpAuthFlows()               { return req('/api/mcp/auth/flows'); },
    // Health-checks every server (~11s) and is cached server-side; `refresh` pays it again.
    mcpConnectors(refresh)       { return req(`/api/mcp/connectors${refresh ? '?refresh=1' : ''}`); },
    mcpAuthStart(server)         { return req('/api/mcp/auth/start', postJson({ server })); },
    mcpAuthSubmit(flowId, redirectUrl) {
      return req('/api/mcp/auth/submit', postJson({ flowId, redirectUrl }));
    },
    mcpAuthCancel(flowId)        { return req('/api/mcp/auth/cancel', postJson({ flowId })); },
    // Connectors only — the tap that says "I authorized on claude.ai", which is also what
    // reloads live sessions onto the new grant.
    mcpAuthDone(flowId)          { return req('/api/mcp/auth/done', postJson({ flowId })); },

    // Claude Code's own account, same shape one level up. Worth remembering while debugging it:
    // if this is what's broken, no session can run — the daemon drives the CLI itself.
    claudeAuth()                 { return req('/api/claude/auth'); },
    claudeAuthStart()            { return req('/api/claude/auth/start', postJson({})); },
    claudeAuthSubmit(flowId, code) {
      return req('/api/claude/auth/submit', postJson({ flowId, code }));
    },
    claudeAuthCancel(flowId)     { return req('/api/claude/auth/cancel', postJson({ flowId })); },

    // The runtimes the daemon can run sessions on, with each one's sign-in state. Codex and
    // Cursor sign in through a link the daemon relays; nothing is pasted back, the CLI finishes
    // on its own once the link is approved. `addAcpRuntime` takes an acp-agents.json entry.
    runtimes()                   { return req('/api/runtimes'); },
    runtimeAuthStart(runtime)    { return req('/api/runtimes/auth/start', postJson({ runtime })); },
    runtimeAuthCancel(runtime)   { return req('/api/runtimes/auth/cancel', postJson({ runtime })); },
    addAcpRuntime(agent)         { return req('/api/runtimes/acp', postJson(agent)); },
    removeAcpRuntime(id) {
      return req('/api/runtimes/acp', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
    },

    denialVerdict(actionName, denialId, body) {
      return req(
        `/api/actions/${encodeURIComponent(actionName)}/denials/${encodeURIComponent(denialId)}/verdict`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
      );
    },

    // Replaces the WHOLE group — the caller rebuilds all four pattern arrays.
    putPermissionGroup(name, group, rationale) {
      return req(`/api/permission-groups/${encodeURIComponent(name)}`,
        jsonBody(rationale ? { group, rationale } : { group }));
    },
    groupRevisions(name) {
      return req(`/api/permission-groups/${encodeURIComponent(name)}/revisions`);
    },
    revertGroup(name, revisionId) {
      return req(
        `/api/permission-groups/${encodeURIComponent(name)}/revert/${encodeURIComponent(revisionId)}`,
        { method: 'POST' },
      );
    },

    putAllowlistRule(id, value) {
      return req(`/api/allowlist/rules/${encodeURIComponent(id)}`, jsonBody({ value }));
    },
    deleteAllowlistRule(id) {
      return req(`/api/allowlist/rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
  };
}

export const metaApi = createMetaApi();
