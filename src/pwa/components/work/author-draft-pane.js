// A conversational step's draft pane: one tab per drafted file and the Approve button. The
// approve route is the only thing that resolves such a step, so the button carries the exact
// version on screen — a newer draft landing while the user read this one makes the click a 409.

import { work } from '../../state/work.js';
import { renderMarkdown } from '../../markdown.js';
import { diagram } from './finding.js';
import { escapeHtml } from '../../util.js';
import { apiUrl } from '../../net/backend.js';
import { bindMockups, changesHtml, checklistHtml, triggersHtml, mockupsHtml, storyMapHtml } from './project-draft-panels.js';
import { mountDecisionCard, toggleWhole } from './decision-card.js';

// UI mode, not job state: which tab is open and the last refusal both outlive the repaint a
// draft or a refetch triggers.
const openTab = new Map();
const refusals = new Map();
const key = (jobId, stepId) => `${jobId}:${stepId}`;
const tabKey = (t) => t.path || t.name;

// `counter` runs across the draft's markdown tabs in file order, which is how
// draftDiagramSources (src/work/author-draft.ts) numbers the d2 blocks the route serves.
function markdownHtml(tab, { jobId, stepId }, counter) {
  const fence = (lang) => {
    if (lang !== 'd2') return undefined;
    const n = counter.n++;
    const url = apiUrl(`/api/work/jobs/${encodeURIComponent(jobId)}/steps/${encodeURIComponent(stepId)}/draft-diagram/${n}.svg`);
    return diagram(url, `Diagram ${n + 1}`);
  };
  return `<div class="md-body">${renderMarkdown(tab.content, { fence })}</div>`;
}

function featuresHtml(rows) {
  const body = rows.map((r) => `
    <tr${r.dropped ? ' class="ad-dropped"' : ''}>
      <td class="type-mono">${escapeHtml(r.id)}</td>
      <td>${escapeHtml(r.category)}</td>
      <td>${escapeHtml(r.description)}</td>
      <td>${r.steps.length ? `<ol class="md-list">${r.steps.map((s) => `<li>${escapeHtml(String(s))}</li>`).join('')}</ol>` : ''}</td>
    </tr>`).join('');
  return `<div class="md-table-wrap"><table class="md-table">
    <thead><tr><th>ID</th><th>Category</th><th>Description</th><th>Steps</th></tr></thead>
    <tbody>${body}</tbody></table></div>`;
}

function imagesHtml(images) {
  return `<div class="ad-images">${images.map((route) => {
    const src = escapeHtml(apiUrl(route));
    return `<a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="${escapeHtml(route.split('/').pop())}" loading="lazy"></a>`;
  }).join('')}</div>`;
}

function panelHtml(tab, ids, counter) {
  if (tab.kind === 'markdown') return markdownHtml(tab, ids, counter);
  if (tab.kind === 'features') return featuresHtml(tab.rows);
  if (tab.kind === 'image') return imagesHtml(tab.images ?? []);
  if (tab.kind === 'storymap') return storyMapHtml(tab.map);
  if (tab.kind === 'triggers') return triggersHtml(tab.triggers);
  if (tab.kind === 'changes') return changesHtml(tab.changes);
  if (tab.kind === 'checklist') return checklistHtml(tab.checklist);
  if (tab.kind === 'mockups') return mockupsHtml(tab.mockups, ids);
  return `<pre class="md-pre"><code>${escapeHtml(tab.content)}</code></pre>`;
}

function approveHtml(view, { settled }) {
  if (settled || view.version == null) return '';
  const label = `Approve draft v${view.version}`;
  const hint = view.approvable ? ''
    : view.blockers ? `<span class="field-hint">${view.blockers} item${view.blockers === 1 ? '' : 's'} on the checklist block approve.</span>`
      : '<span class="field-hint">Claude is replying — approve once it finishes.</span>';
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
  const k = key(ids.jobId, ids.stepId);
  const tabs = view.tabs;
  const sel = tabs.some((t) => tabKey(t) === openTab.get(k)) ? openTab.get(k) : (tabs[0] && tabKey(tabs[0]));
  const strip = tabs.length > 1
    ? `<div class="ad-tabs" role="tablist">${tabs.map((t) => `<button type="button" role="tab" class="o-chip${tabKey(t) === sel ? ' is-selected' : ''}"
        aria-selected="${tabKey(t) === sel}" data-ad-tab="${escapeHtml(tabKey(t))}" title="${escapeHtml(t.path && !t.path.startsWith('#') ? t.path : t.name)}"><span>${escapeHtml(t.name)}</span></button>`).join('')}</div>`
    : '';
  const counter = { n: 0 };
  const panels = tabs.map((t) => `<div class="ad-panel" role="tabpanel" data-ad-panel="${escapeHtml(tabKey(t))}"${tabKey(t) === sel ? '' : ' hidden'}>${panelHtml(t, ids, counter)}</div>`).join('');
  // A refusal is about the version the user clicked; once a different draft renders (usually
  // the newer one the refusal pointed at) it no longer describes what's on screen.
  const stored = refusals.get(k);
  if (stored && stored.version !== view.version) refusals.delete(k);
  const refusal = ids.settled || stored?.version !== view.version ? null : stored.reason;
  const title = view.version == null ? 'No draft yet' : `${draftWord(ids)} v${view.version}`;
  // The warn rail marks the user's move (DESIGN.md §6): a draft they can approve right now.
  const yourMove = view.approvable && !ids.settled;
  return `<div class="ad-pane${yourMove ? ' is-approvable' : ''}">
    <div class="ad-head">
      <span class="o-microhead">${escapeHtml(title)}</span>
      ${view.summary ? `<span class="ad-summary">${escapeHtml(view.summary)}</span>` : ''}
    </div>
    ${view.version == null ? '<div class="ad-empty">Claude posts a draft here once it has one. Reply in the conversation meanwhile.</div>' : ''}
    ${ids.settled || view.version == null ? '' : `<div class="dc-mount"></div>
      <button type="button" class="o-chip ad-whole-toggle" data-ad-whole aria-expanded="false" hidden><span>Whole draft</span></button>`}
    <div class="ad-draft">
      ${strip}
      ${panels}
    </div>
    <div class="ad-foot">
      ${refusal ? `<span class="work-error" role="alert">${escapeHtml(refusal)}</span>` : ''}
      ${approveHtml(view, ids)}
    </div>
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
  root.querySelector('.ad-foot > .work-error')?.remove();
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
    note.className = 'work-error';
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
  bindMockups(pane);
  const mount = pane.querySelector('.dc-mount');
  if (mount) mountDecisionCard(mount, { jobId, stepId });
  pane.querySelector('[data-ad-whole]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleWhole(jobId, stepId);
  });
  pane.querySelector('[data-author-draft="approve"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    void approve(pane, e.currentTarget, jobId, stepId);
  });
}
