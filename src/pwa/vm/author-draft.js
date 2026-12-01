// View-model for a conversational step's latest draft. Pure: callers pass the step in.

// Same scan as draftDiagramSources in src/work/author-draft.ts — keep the two in step.
export const D2_FENCE = /^```d2[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;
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

export function authorDraftView(step, { working, conversational }) {
  if (!conversational) return null;
  const draft = step?.authorDraft;
  if (!draft) return { version: null, summary: '', label: 'No draft yet', approvable: false, tabs: [] };
  const base = { version: draft.version, label: `Draft v${draft.version}` };
  const parsed = parseOutput(draft.output);
  if (!parsed) {
    return { ...base, summary: '', approvable: false, tabs: [{ path: '', name: 'output', kind: 'text', content: String(draft.output ?? '') }] };
  }
  let diagram = 0;
  const shots = [];
  const cite = (text) => { for (const m of text.matchAll(SHOT)) if (!shots.includes(m[0])) shots.push(m[0]); };
  const tabs = parsed.files.map((f) => {
    const kind = kindOf(f.path);
    const tab = { path: f.path, name: f.path.split('/').pop(), kind, content: f.content };
    if (kind === 'markdown') {
      const n = [...f.content.matchAll(D2_FENCE)].length;
      tab.diagramIndexes = Array.from({ length: n }, () => diagram++);
    } else if (kind === 'features') {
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
  return {
    ...base,
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    approvable: !working && step.state === 'waiting',
    tabs,
  };
}

export function conversationalLabel(step) {
  const v = step?.authorDraft?.version;
  return v != null ? `Draft v${v} ready` : 'Waiting on you';
}

// The session a live conversational step talks through; it mounts as a full session view.
export function conversationSessionId(s) {
  if (s?.type !== 'action' || !s.conversational || s.cancelled || s.failure) return null;
  if (s.state !== 'waiting' && s.state !== 'running') return null;
  return s.sessionId ?? null;
}
