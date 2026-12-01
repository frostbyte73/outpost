// A conversational step's draft pane: one tab per drafted file and the Approve button. The
// approve route is the only thing that resolves such a step, so the button carries the exact
// version on screen — a newer draft landing while the user read this one makes the click a 409.

import { work } from '../../state/work.js';
import { renderMarkdown } from '../../markdown.js';
import { D2_FENCE } from '../../vm/author-draft.js';
import { diagramSrc } from './finding.js';
import { escapeHtml } from '../../util.js';

// UI mode, not job state: which tab is open and the last refusal both outlive the repaint a
// draft or a refetch triggers.
const openTab = new Map();
const refusals = new Map();
const key = (jobId, stepId) => `${jobId}:${stepId}`;
const tabKey = (t) => t.path || t.name;

// Letters and digits only, so no inline markdown rule touches it on the way through.
const marker = (n) => `OUTPOSTDRAFTDIAGRAM${n}X`;

function diagramHtml(url, n) {
  const src = diagramSrc(url);
  return `<a class="plan-diagram" href="${escapeHtml(src)}" target="_blank" rel="noopener"><img src="${escapeHtml(src)}" data-diagram-url="${escapeHtml(url)}" alt="Diagram ${n + 1}" loading="lazy"></a>`;
}

function markdownHtml(tab, { jobId, stepId }) {
  const indexes = tab.diagramIndexes ?? [];
  let i = 0;
  const src = tab.content.replace(D2_FENCE, () => `\n\n${marker(indexes[i++] ?? 0)}\n\n`);
  let html = renderMarkdown(src);
  for (const n of indexes) {
    const url = `/api/work/jobs/${encodeURIComponent(jobId)}/steps/${encodeURIComponent(stepId)}/draft-diagram/${n}.svg`;
    html = html.replace(new RegExp(`<p>\\s*${marker(n)}\\s*</p>|${marker(n)}`), diagramHtml(url, n));
  }
  return `<div class="md-body">${html}</div>`;
}

function featuresHtml(rows) {
  const body = rows.map((r) => `
    <tr${r.dropped ? ' class="ad-dropped"' : ''}>
      <td class="type-mono">${escapeHtml(r.id)}</td>
      <td>${escapeHtml(r.category)}</td>
      <td>${escapeHtml(r.description)}</td>
      <td>${r.steps.length ? `<ol>${r.steps.map((s) => `<li>${escapeHtml(String(s))}</li>`).join('')}</ol>` : ''}</td>
    </tr>`).join('');
  return `<div class="ad-table-wrap"><table class="ad-table">
    <thead><tr><th>ID</th><th>Category</th><th>Description</th><th>Steps</th></tr></thead>
    <tbody>${body}</tbody></table></div>`;
}

function imagesHtml(images) {
  return `<div class="ad-images">${images.map((src) =>
    `<a href="${escapeHtml(src)}" target="_blank" rel="noopener"><img src="${escapeHtml(src)}" alt="${escapeHtml(src.split('/').pop())}" loading="lazy"></a>`).join('')}</div>`;
}

function panelHtml(tab, ids) {
  if (tab.kind === 'markdown') return markdownHtml(tab, ids);
  if (tab.kind === 'features') return featuresHtml(tab.rows);
  if (tab.kind === 'image') return imagesHtml(tab.images ?? []);
  return `<pre class="ad-pre">${escapeHtml(tab.content)}</pre>`;
}

function approveHtml(view, { settled }) {
  if (settled || view.version == null) return '';
  const label = `Approve draft v${view.version}`;
  const hint = view.approvable ? '' : '<span class="ad-hint">Claude is replying — approve once it finishes.</span>';
  return `${hint}<button type="button" class="o-btn o-btn--primary" data-author-draft="approve"
    data-version="${view.version}"${view.approvable ? '' : ' disabled'}>${escapeHtml(label)}</button>`;
}

// A step that failed, was cancelled or asked for a replan settled without anyone approving it.
function draftWord({ settled, approved }) {
  if (!settled) return 'Draft';
  return approved ? 'Approved' : 'Last draft';
}

// `ids` is `{ jobId, stepId, settled, approved }`; a settled step shows its last draft read-only,
// and calls it approved only when `approved` says the user's click is what settled it.
export function authorDraftPaneHtml(view, ids) {
  if (!view) return '';
  const k = key(ids.jobId, ids.stepId);
  const tabs = view.tabs;
  const sel = tabs.some((t) => tabKey(t) === openTab.get(k)) ? openTab.get(k) : (tabs[0] && tabKey(tabs[0]));
  const strip = tabs.length > 1
    ? `<div class="ad-tabs" role="tablist">${tabs.map((t) => `<button type="button" role="tab" class="o-chip${tabKey(t) === sel ? ' is-selected' : ''}"
        aria-selected="${tabKey(t) === sel}" data-ad-tab="${escapeHtml(tabKey(t))}" title="${escapeHtml(tabKey(t))}"><span>${escapeHtml(t.name)}</span></button>`).join('')}</div>`
    : '';
  const panels = tabs.map((t) => `<div class="ad-panel" role="tabpanel" data-ad-panel="${escapeHtml(tabKey(t))}"${tabKey(t) === sel ? '' : ' hidden'}>${panelHtml(t, ids)}</div>`).join('');
  // A refusal is about the version the user clicked; once a different draft renders (usually
  // the newer one the refusal pointed at) it no longer describes what's on screen.
  const stored = refusals.get(k);
  if (stored && stored.version !== view.version) refusals.delete(k);
  const refusal = ids.settled || stored?.version !== view.version ? null : stored.reason;
  const title = view.version == null ? view.label : `${draftWord(ids)} v${view.version}`;
  return `
    <div class="ad-head">
      <span class="o-microhead">${escapeHtml(title)}</span>
      ${view.summary ? `<span class="ad-summary">${escapeHtml(view.summary)}</span>` : ''}
    </div>
    ${view.version == null ? '<div class="ad-empty">Claude posts a draft here once it has one. Reply in the conversation meanwhile.</div>' : ''}
    ${strip}
    ${panels}
    <div class="ad-foot">
      ${refusal ? `<span class="ad-error" role="alert">${escapeHtml(refusal)}</span>` : ''}
      ${approveHtml(view, ids)}
    </div>`;
}

function selectTab(root, k, name) {
  openTab.set(k, name);
  root.querySelectorAll('[data-ad-tab]').forEach((b) => {
    const on = b.getAttribute('data-ad-tab') === name;
    b.classList.toggle('is-selected', on);
    b.setAttribute('aria-selected', String(on));
  });
  root.querySelectorAll('[data-ad-panel]').forEach((p) => { p.hidden = p.getAttribute('data-ad-panel') !== name; });
}

async function approve(root, btn, jobId, stepId) {
  const k = key(jobId, stepId);
  const version = Number(btn.getAttribute('data-version'));
  const label = btn.textContent;
  refusals.delete(k);
  root.querySelector('.ad-error')?.remove();
  btn.disabled = true;
  btn.textContent = 'Approving…';
  try {
    // Success repaints the card from the returned job, which drops this element.
    await work.approveAuthorDraft(jobId, stepId, version);
  } catch (err) {
    const reason = err?.reason || err?.message || 'Approve failed';
    refusals.set(k, { reason, version });
    btn.disabled = false;
    btn.textContent = label;
    const note = document.createElement('span');
    note.className = 'ad-error';
    note.setAttribute('role', 'alert');
    note.textContent = reason;
    btn.parentElement?.prepend(note);
    // A 409 most often means the draft moved on under the user; show them the one that's current.
    void work.loadOne(jobId);
  }
}

export function bindAuthorDraftPane(root, jobId, stepId) {
  const pane = root?.querySelector('.ad-pane');
  if (!pane) return;
  const k = key(jobId, stepId);
  pane.querySelectorAll('[data-ad-tab]').forEach((b) => {
    b.addEventListener('click', (e) => { e.stopPropagation(); selectTab(pane, k, b.getAttribute('data-ad-tab')); });
  });
  pane.querySelector('[data-author-draft="approve"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    void approve(pane, e.currentTarget, jobId, stepId);
  });
}
