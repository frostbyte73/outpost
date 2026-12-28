import { apiFetch } from './backend.js';

async function request(path, init = {}, backend) {
  const res = await apiFetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  }, backend);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`actions api ${res.status}: ${text.slice(0, 200)}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

// Without a backend, every call targets whichever backend is active when it's made.
export function createActionsApi(backend) {
  const req = (path, init) => request(path, init, backend);
  return {
    list()                  { return req('/api/actions'); },
    createNew(feedback = '', name = '', category = '') { return req('/api/actions/new', { method: 'POST', body: JSON.stringify({ feedback, name, category }) }); },
    createNewSkill(feedback = '') { return req('/api/skills/new', { method: 'POST', body: JSON.stringify({ feedback }) }); },
    edit(name, feedback = '')     { return req(`/api/actions/${encodeURIComponent(name)}/edit`, { method: 'POST', body: JSON.stringify({ feedback }) }); },
    editSkill(name, feedback = '') { return req(`/api/skills/${encodeURIComponent(name)}/edit`, { method: 'POST', body: JSON.stringify({ feedback }) }); },
    approveProposal(sessionId)      { return req(`/api/action-edits/${encodeURIComponent(sessionId)}/approve`, { method: 'POST', body: '{}' }); },
    feedbackProposal(sessionId, feedback) { return req(`/api/action-edits/${encodeURIComponent(sessionId)}/proposal-feedback`, { method: 'POST', body: JSON.stringify({ feedback }) }); },
    cancelEdit(sessionId)           { return req(`/api/action-edits/${encodeURIComponent(sessionId)}/cancel`, { method: 'POST', body: '{}' }); },
    remove(name)            { return req(`/api/actions/${encodeURIComponent(name)}`, { method: 'DELETE' }); },
    // Skills-library detail: recent journal entries + the permission-groups
    // catalog (src/routes/meta.ts). Colocated here rather than a new net file —
    // both are action-metadata reads, same shape of concern as the rest of this module.
    journal(name, limit) {
      return req(`/api/actions/${encodeURIComponent(name)}/journal${limit ? `?limit=${encodeURIComponent(limit)}` : ''}`);
    },
    scorecard(name, window = '30d') {
      return req(`/api/actions/${encodeURIComponent(name)}/scorecard?window=${encodeURIComponent(window)}`);
    },
    revisions(name) {
      return req(`/api/actions/${encodeURIComponent(name)}/revisions`);
    },
    revertRevision(name, eventId) {
      return req(
        `/api/actions/${encodeURIComponent(name)}/revisions/${encodeURIComponent(eventId)}/revert`,
        { method: 'POST', body: '{}' },
      );
    },
    permissionGroups() { return req('/api/permission-groups'); },
    undoRevision(name, eventId) {
      return req(
        `/api/actions/${encodeURIComponent(name)}/revisions/${encodeURIComponent(eventId)}/undo`,
        { method: 'POST', body: '{}' },
      );
    },
    evalAgreement() { return req('/api/evals/agreement'); },
  };
}

export const actionsApi = createActionsApi();
