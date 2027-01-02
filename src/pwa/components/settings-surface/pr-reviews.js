import { escapeHtml } from '../../util.js';
import { daemonPrefs } from '../../state/daemon-prefs.js';
import { workspace } from '../../state/workspace.js';
import { detailShell, block, DAEMON_NOTE_HTML, paintDaemonGate } from './detail-shell.js';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const OWNER_RE = /^[A-Za-z0-9_.-]+$/;
// Mirrors isReviewerEntry in src/git/pr-reviewers.ts
const REVIEWER_RE = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

export function parseRepo(input) {
  const s = input.trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  return REPO_RE.test(s) ? s.toLowerCase() : null;
}

function parseScope(input) {
  const s = input.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  return OWNER_RE.test(s) || REPO_RE.test(s) ? s.toLowerCase() : null;
}

function listRows(items, attr, empty) {
  return items.length
    ? items.map((v) => `
      <div class="settings-project-row">
        <span class="settings-project-cwd">${escapeHtml(v)}</span>
        <button type="button" class="o-btn o-btn--default sm settings-project-remove" data-${attr}="${escapeHtml(v)}">Remove</button>
      </div>`).join('')
    : `<p class="settings-note">${empty}</p>`;
}

export function renderPrReviews(mount) {
  const body = detailShell(
    mount,
    'PR reviews',
    'Opens a review job for each pull request somebody else opens. Its plan waits for your approval, and nothing is posted to GitHub without approving the draft.',
  );
  const requestedSection = block(body, 'Review requested', `
    <div class="settings-segmented" data-role="review-requested">
      <button type="button" data-value="off">Off</button>
      <button type="button" data-value="all">Everywhere</button>
      <button type="button" data-value="scoped">Only these</button>
    </div>
    <div data-role="scopes-editor">
      <div class="settings-projects" data-role="review-scopes"></div>
      <div class="settings-row">
        <input class="settings-row-input settings-row-input--wide" id="settings-review-scope" type="text"
          spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="org or owner/repo" />
        <button type="button" class="o-btn o-btn--default sm" data-role="scope-add">Add</button>
      </div>
    </div>
    <p class="settings-note">Any open PR that requests your review by name — in any repo, or only in the orgs and repos listed. Requests to a team you're on don't count.</p>
    ${DAEMON_NOTE_HTML}
  `);
  const reposSection = block(body, 'Watched repos', `
    <div class="settings-projects" data-role="intake-repos"></div>
    <div class="settings-row">
      <input class="settings-row-input settings-row-input--wide" id="settings-intake-repo" type="text"
        spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="owner/repo" />
      <button type="button" class="o-btn o-btn--default sm" data-role="intake-add">Add</button>
    </div>
    <p class="settings-note">Every open PR in these repos that you didn't open, including ones already open when you add the repo. Checked every 10 minutes; drafts are skipped until marked ready.</p>
  `);
  const reviewersSection = block(body, 'Reviewers on your PRs', `
    <div class="settings-projects" data-role="pr-reviewers"></div>
    <div class="settings-row">
      <input class="settings-row-input settings-row-input--wide" id="settings-pr-reviewer" type="text"
        spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="org/team or username" />
      <button type="button" class="o-btn o-btn--default sm" data-role="reviewer-add">Add</button>
    </div>
    <p class="settings-note">Requested on every PR Outpost opens. A team is only requested in repos its org owns.</p>
  `);
  const scopesEditor = requestedSection.querySelector('[data-role="scopes-editor"]');
  const scopeRowsEl = requestedSection.querySelector('[data-role="review-scopes"]');
  const scopeInput = requestedSection.querySelector('#settings-review-scope');
  const rowsEl = reposSection.querySelector('[data-role="intake-repos"]');
  const input = reposSection.querySelector('#settings-intake-repo');
  const reviewerRowsEl = reviewersSection.querySelector('[data-role="pr-reviewers"]');
  const reviewerInput = reviewersSection.querySelector('#settings-pr-reviewer');

  // One instance per edit, so the value merged into and the daemon it's saved to are the same backend.
  const activePrefs = () => daemonPrefs.forBackend(workspace.get().activeId);

  function paint() {
    const p = daemonPrefs.get();
    const { repos, reviewRequested, reviewRequestedScopes } = p.prReviewIntake;
    for (const btn of requestedSection.querySelectorAll('button[data-value]')) {
      btn.classList.toggle('active', btn.dataset.value === reviewRequested);
    }
    scopesEditor.hidden = reviewRequested !== 'scoped';
    scopeRowsEl.innerHTML = listRows(reviewRequestedScopes, 'scope', 'No orgs or repos listed, so no requests are picked up.');
    rowsEl.innerHTML = listRows(repos, 'repo', 'No repos watched.');
    reviewerRowsEl.innerHTML = listRows(p.prReviewers, 'reviewer', 'No reviewers requested.');
    paintDaemonGate(requestedSection, p, [
      ...requestedSection.querySelectorAll('button[data-value]'),
      scopeInput, requestedSection.querySelector('[data-role="scope-add"]'), ...scopeRowsEl.querySelectorAll('button'),
      input, reposSection.querySelector('[data-role="intake-add"]'), ...rowsEl.querySelectorAll('button'),
      reviewerInput, reviewersSection.querySelector('[data-role="reviewer-add"]'), ...reviewerRowsEl.querySelectorAll('button'),
    ]);
  }

  function addReviewer() {
    const reviewer = reviewerInput.value.trim().replace(/^@/, '');
    if (!REVIEWER_RE.test(reviewer)) {
      reviewerInput.setCustomValidity('Use org/team or a GitHub username');
      reviewerInput.reportValidity();
      return;
    }
    reviewerInput.setCustomValidity('');
    reviewerInput.value = '';
    const prefs = activePrefs();
    const reviewers = prefs.get().prReviewers;
    if (!reviewers.some((r) => r.toLowerCase() === reviewer.toLowerCase())) void prefs.set('prReviewers', [...reviewers, reviewer]);
  }

  function update(patch) {
    const prefs = activePrefs();
    void prefs.set('prReviewIntake', { ...prefs.get().prReviewIntake, ...patch });
  }

  function addRepo() {
    const repo = parseRepo(input.value);
    if (!repo) {
      input.setCustomValidity('Use owner/repo');
      input.reportValidity();
      return;
    }
    input.setCustomValidity('');
    input.value = '';
    const { repos } = daemonPrefs.get().prReviewIntake;
    if (!repos.includes(repo)) update({ repos: [...repos, repo] });
  }

  function addScope() {
    const scope = parseScope(scopeInput.value);
    if (!scope) {
      scopeInput.setCustomValidity('Use an org or owner/repo');
      scopeInput.reportValidity();
      return;
    }
    scopeInput.setCustomValidity('');
    scopeInput.value = '';
    const { reviewRequestedScopes } = daemonPrefs.get().prReviewIntake;
    if (!reviewRequestedScopes.includes(scope)) update({ reviewRequestedScopes: [...reviewRequestedScopes, scope] });
  }

  requestedSection.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-value]');
    if (btn) { update({ reviewRequested: btn.dataset.value }); return; }
    if (e.target.closest('[data-role="scope-add"]')) { addScope(); return; }
    const remove = e.target.closest('[data-scope]');
    if (remove) update({ reviewRequestedScopes: daemonPrefs.get().prReviewIntake.reviewRequestedScopes.filter((s) => s !== remove.dataset.scope) });
  });
  scopeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') addScope(); });
  scopeInput.addEventListener('input', () => scopeInput.setCustomValidity(''));
  reposSection.addEventListener('click', (e) => {
    if (e.target.closest('[data-role="intake-add"]')) { addRepo(); return; }
    const remove = e.target.closest('[data-repo]');
    if (remove) update({ repos: daemonPrefs.get().prReviewIntake.repos.filter((r) => r !== remove.dataset.repo) });
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') addRepo(); });
  input.addEventListener('input', () => input.setCustomValidity(''));
  reviewersSection.addEventListener('click', (e) => {
    if (e.target.closest('[data-role="reviewer-add"]')) { addReviewer(); return; }
    const remove = e.target.closest('[data-reviewer]');
    if (!remove) return;
    const prefs = activePrefs();
    void prefs.set('prReviewers', prefs.get().prReviewers.filter((r) => r !== remove.dataset.reviewer));
  });
  reviewerInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') addReviewer(); });
  reviewerInput.addEventListener('input', () => reviewerInput.setCustomValidity(''));

  void daemonPrefs.ensureLoaded();
  paint();
  return daemonPrefs.subscribe(paint);
}
