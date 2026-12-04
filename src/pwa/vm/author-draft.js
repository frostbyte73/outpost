// View-model for a conversational step's latest draft. Pure: callers pass the step in.

import { changesView, triggersView, checklistView, isProjectDraft, mapFromDraft, mockupsView, storyMapView } from './project-draft.js';

const SHOT = /\/api\/screenshots\/[\w.-]+\.png/g;

function kindOf(path) {
  if (path.endsWith('.md')) return 'markdown';
  if (path.endsWith('/features.json') || path === 'features.json') return 'features';
  if (path.endsWith('.json')) return 'json';
  return 'text';
}

function featureRows(content) {
  let data;
  try { data = JSON.parse(content); } catch { return null; }
  const list = Array.isArray(data) ? data : data?.features;
  if (!Array.isArray(list)) return null;
  return list.map((f) => ({
    id: String(f?.id ?? ''),
    category: String(f?.category ?? ''),
    description: String(f?.description ?? ''),
    steps: Array.isArray(f?.steps) ? f.steps : [],
    dropped: f?.dropped === true,
  }));
}

function prettyJson(content) {
  try { return JSON.stringify(JSON.parse(content), null, 2); } catch { return content; }
}

function parseOutput(output) {
  try {
    const o = JSON.parse(output);
    if (o && typeof o === 'object' && !Array.isArray(o) && Array.isArray(o.files)
      && o.files.every((f) => f && typeof f.path === 'string' && typeof f.content === 'string')) return o;
  } catch { /* fall through */ }
  return null;
}

// Claude is mid-turn: the step says so once the daemon has seen the user's message, the session
// slice (when the caller has one) as soon as the turn starts streaming.
export function conversationWorking(step, sessionSlice) {
  return step?.state === 'running' || !!sessionSlice?.thinking;
}

export function authorDraftView(step, { working }) {
  const draft = step?.authorDraft;
  if (!draft) return { version: null, summary: '', approvable: false, tabs: [] };
  const base = { version: draft.version };
  const parsed = parseOutput(draft.output);
  if (!parsed) {
    return { ...base, summary: '', approvable: false, tabs: [{ path: '', name: 'output', kind: 'text', content: String(draft.output ?? '') }] };
  }
  const shots = [];
  const cite = (text) => { for (const m of text.matchAll(SHOT)) if (!shots.includes(m[0])) shots.push(m[0]); };
  const tabs = parsed.files.map((f) => {
    const kind = kindOf(f.path);
    const tab = { path: f.path, name: f.path.split('/').pop(), kind, content: f.content };
    if (kind === 'features') {
      const rows = featureRows(f.content);
      if (rows) tab.rows = rows; else tab.kind = 'json';
    } else if (kind === 'json') {
      tab.content = prettyJson(f.content);
    }
    cite(f.content);
    return tab;
  });
  cite(JSON.stringify({ ...parsed, files: undefined }));
  if (shots.length) tabs.push({ path: '', name: 'Tiles', kind: 'image', content: shots.join('\n'), images: shots });
  const project = isProjectDraft(parsed);
  const blockers = project ? parsed.warnings.length : 0;
  return {
    ...base,
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    approvable: !working && step.state === 'waiting' && !blockers,
    blockers,
    tabs: project ? [...projectTabs(parsed, step), ...tabs.filter((t) => !t.path.endsWith('/map.json') && !/\/(?:mockups\/[^/]+\.(?:html|css)|spikes\/[^/]+\.html)$/.test(t.path))] : tabs,
  };
}

// A project draft leads with the views that show its shape and what blocks Approve; the raw
// map.json is left out, since the story map and checklist are its readable form.
function projectTabs(o, step) {
  const tabs = [];
  const triggers = triggersView(step.triggers);
  if (triggers.length) tabs.push({ path: '#triggers', name: "Why you're needed", kind: 'triggers', triggers });
  const map = storyMapView(mapFromDraft(o));
  if (map && (map.columns.length || map.rows.length)) tabs.push({ path: '#story-map', name: 'Story map', kind: 'storymap', map });
  const mockups = mockupsView(o);
  if (mockups) tabs.push({ path: '#mockups', name: 'Mockups', kind: 'mockups', mockups });
  const changes = changesView(o);
  if (!changes.empty) tabs.push({ path: '#changes', name: 'Changes', kind: 'changes', changes });
  const checklist = checklistView(o);
  tabs.push({ path: '#checklist', name: checklist.blocking.length ? `Checklist (${checklist.blocking.length})` : 'Checklist', kind: 'checklist', checklist });
  return tabs;
}

export function conversationalLabel(step) {
  const v = step?.authorDraft?.version;
  return v != null ? `Draft v${v} ready` : 'Your turn';
}

// The session a live conversational step talks through; it mounts as a full session view.
export function conversationSessionId(s) {
  if (s?.type !== 'action' || !s.conversational || s.cancelled || s.failure) return null;
  if (s.state !== 'waiting' && s.state !== 'running') return null;
  return s.sessionId ?? null;
}
