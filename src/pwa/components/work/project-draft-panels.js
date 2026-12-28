// The project-draft tabs of the draft pane (docs/design/project-planning.md D10): the story map,
// the changes against the base, and the checklist that gates Approve. HTML only; the pane binds them.

import { escapeHtml } from '../../util.js';
import { apiUrl } from '../../net/backend.js';

const esc = (v) => escapeHtml(String(v ?? ''));

function cardHtml(f) {
  const cls = ['pd-card', f.dropped ? 'is-dropped' : '', f.quality ? 'is-quality' : ''].filter(Boolean).join(' ');
  const tags = [f.quality ? 'quality' : '', f.specified ? 'specified' : ''].filter(Boolean);
  return `<div class="${cls}"><span class="type-mono pd-id">${esc(f.id)}</span>
    <span class="pd-text">${esc(f.summary)}</span>${tags.length ? `<span class="pd-tags">${tags.map((t) => `<span>${t}</span>`).join('')}</span>` : ''}</div>`;
}

function milestoneMeta(r) {
  return [r.kind, typeof r.sizeWeeks === 'number' ? `${r.sizeWeeks} wk` : '', r.status && r.status !== 'planned' ? r.status : ''].filter(Boolean).join(' · ');
}

export function storyMapHtml(m) {
  const over = m.appetite != null && m.totalWeeks > m.appetite;
  const head = `<div class="pd-map-head">
    <span>${m.counts.features} feature${m.counts.features === 1 ? '' : 's'}${m.counts.dropped ? ` · ${m.counts.dropped} dropped` : ''}</span>
    ${m.appetite != null ? `<span class="${over ? 'pd-over' : ''}">Milestones ${m.totalWeeks} of ${m.appetite} weeks</span>` : ''}
  </div>`;
  if (!m.columns.length) return `${head}<div class="ad-empty">No activities yet.</div>`;
  const cols = m.columns.map((c) => `<th scope="col"><div class="pd-act"><span class="type-mono pd-id">${esc(c.id)}</span> ${esc(c.name)}</div>
    ${c.goals.length ? `<div class="pd-goal">${c.goals.map(esc).join(' · ')}</div>` : ''}</th>`).join('');
  const rows = m.rows.map((r) => `<tr>
    <th scope="row"><div class="pd-ms">${esc(r.title)}</div>${milestoneMeta(r) ? `<div class="pd-ms-meta">${esc(milestoneMeta(r))}</div>` : ''}</th>
    ${r.cells.map((cell) => `<td>${cell.map(cardHtml).join('')}</td>`).join('')}
  </tr>`).join('');
  return `${head}<div class="pd-map-wrap"><table class="pd-map"><thead><tr><th class="pd-corner"></th>${cols}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function triggersHtml(lines) {
  return `<section class="pd-upstream"><div class="o-microhead">Why you're needed</div>
    <ul class="pd-list">${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></section>`;
}

export function changesHtml(c) {
  const upstream = c.upstream.length ? `<section class="pd-upstream">
      <div class="o-microhead">Changes to earlier levels</div>
      <ul class="pd-list">${c.upstream.map((u) => `<li><span class="type-mono">${esc(u.label)}</span><span class="pd-reason">${esc(u.reason)}</span></li>`).join('')}</ul>
    </section>` : '';
  const rows = c.changes.map((x) => `<li class="pd-change is-${esc(x.change)}">
      <span class="pd-word">${esc(x.word)}</span><span class="type-mono">${esc(x.id)}</span><span class="pd-kind">${esc(x.kind)}</span>
      ${x.fields.length ? `<span class="pd-fields">${x.fields.map(esc).join(', ')}</span>` : ''}
    </li>`).join('');
  return `${upstream}${rows ? `<ul class="pd-list">${rows}</ul>` : ''}`;
}

export function checklistHtml(c) {
  const blocking = c.blocking.length
    ? `<section class="pd-blocking" role="status"><div class="o-microhead">Blocks approve · ${c.blocking.length}</div>
        <ul class="pd-list">${c.blocking.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></section>`
    : `<div class="pd-ready">Nothing blocks approve for the ${esc(c.gate)} gate.</div>`;
  const groups = c.groups.map((g) => `<section class="pd-group">
      <div class="o-microhead">${esc(g.level)} · ${esc(g.name)}</div>
      <ul class="pd-list">${g.items.map((i) => `<li class="pd-concern is-${esc(i.state === 'n/a' ? 'na' : i.state)}" title="${esc(i.decides)}">
        <span class="pd-state">${esc(i.state)}</span><span class="pd-ctitle">${esc(i.title)}</span>${i.detail ? `<span class="pd-detail">${esc(i.detail)}</span>` : ''}
      </li>`).join('')}</ul>
    </section>`).join('');
  return `${blocking}${groups}`;
}

const WIDTHS = ['375', '768', '1440'];
const THEMES = ['light', 'dark'];
// Which viewport the user is looking at outlives the repaint a new draft triggers.
const viewport = new Map();

function mockupUrl(ids, screen, ext, params) {
  const base = apiUrl(`/api/work/jobs/${encodeURIComponent(ids.jobId)}/steps/${encodeURIComponent(ids.stepId)}/mockup/${encodeURIComponent(screen)}.${ext}`);
  return params ? `${base}?${new URLSearchParams(params)}` : base;
}

function protoUrl(ids, name) {
  return apiUrl(`/api/work/jobs/${encodeURIComponent(ids.jobId)}/steps/${encodeURIComponent(ids.stepId)}/prototype/${encodeURIComponent(name)}.html`);
}

function cellHtml(ids, screen, state, vp) {
  const params = { width: vp.width, theme: vp.theme, ...(state ? { state } : {}) };
  const label = `${screen}${state ? ` · ${state}` : ''} at ${vp.width} px, ${vp.theme}`;
  return `<a class="pd-mock-cell" href="${esc(mockupUrl(ids, screen, 'png', params))}" target="_blank" rel="noopener">
    <img loading="lazy" alt="${esc(label)}" data-mock-screen="${esc(screen)}" data-mock-state="${esc(state ?? '')}" src="${esc(mockupUrl(ids, screen, 'png', params))}">
    ${state ? `<span class="pd-mock-state">${esc(state)}</span>` : ''}</a>`;
}

// Screens down, states across, at one viewport and theme at a time: 3 widths x 2 themes of every
// cell at once would be dozens of renders nobody asked to see yet.
export function mockupsHtml(m, ids) {
  const k = `${ids.jobId}:${ids.stepId}`;
  const vp = viewport.get(k) ?? { width: '1440', theme: 'light' };
  const chips = (name, values) => values.map((v) => `<button type="button" class="o-chip${vp[name] === v ? ' is-selected' : ''}"
      aria-pressed="${vp[name] === v}" data-mock-${name}="${v}">${name === 'width' ? `${v} px` : v}</button>`).join('');
  const rows = m.screens.map((s) => `<section class="pd-mock-row">
      <div class="pd-mock-head"><span class="type-mono">${esc(s.kit ? 'Component kit' : s.id)}</span>
        <button type="button" class="o-btn o-btn--ghost sm" data-mock-proto="${esc(s.id)}" data-src="${esc(mockupUrl(ids, s.id, 'html'))}">Click through</button></div>
      <div class="pd-mock-cells">${(s.states.length ? s.states : [null]).map((st) => cellHtml(ids, s.id, st, vp)).join('')}</div>
    </section>`).join('');
  const protos = (m.prototypes ?? []).map((p) => `<section class="pd-mock-row">
      <div class="pd-mock-head"><span class="type-mono">${esc(p)} · prototype</span>
        <button type="button" class="o-btn o-btn--ghost sm" data-mock-proto="${esc(p)}" data-src="${esc(protoUrl(ids, p))}">Try it</button></div>
    </section>`).join('');
  if (!m.screens.length) return `${protos}<div class="pd-mock-proto" hidden></div>`;
  return `${protos}<div class="pd-mock-bar" data-mock-key="${esc(k)}">
      <div class="pd-mock-chips" role="group" aria-label="Width">${chips('width', WIDTHS)}</div>
      <div class="pd-mock-chips" role="group" aria-label="Theme">${chips('theme', THEMES)}</div>
    </div>${rows}<div class="pd-mock-proto" hidden></div>`;
}

export function bindMockups(pane) {
  const bar = pane.querySelector('.pd-mock-bar');
  if (!bar && !pane.querySelector('[data-mock-proto]')) return;
  const k = bar?.getAttribute('data-mock-key') ?? '';
  const repoint = () => {
    const vp = viewport.get(k) ?? { width: '1440', theme: 'light' };
    pane.querySelectorAll('img[data-mock-screen]').forEach((img) => {
      const url = new URL(img.getAttribute('src'));
      url.searchParams.set('width', vp.width);
      url.searchParams.set('theme', vp.theme);
      img.setAttribute('src', url.href);
      img.parentElement?.setAttribute('href', url.href);
      const state = img.getAttribute('data-mock-state');
      img.setAttribute('alt', `${img.getAttribute('data-mock-screen')}${state ? ` · ${state}` : ''} at ${vp.width} px, ${vp.theme}`);
    });
  };
  for (const name of bar ? ['width', 'theme'] : []) {
    bar.querySelectorAll(`[data-mock-${name}]`).forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      const vp = { ...(viewport.get(k) ?? { width: '1440', theme: 'light' }), [name]: b.getAttribute(`data-mock-${name}`) };
      viewport.set(k, vp);
      bar.querySelectorAll(`[data-mock-${name}]`).forEach((x) => {
        const on = x === b;
        x.classList.toggle('is-selected', on);
        x.setAttribute('aria-pressed', String(on));
      });
      repoint();
    }));
  }
  const proto = pane.querySelector('.pd-mock-proto');
  pane.querySelectorAll('[data-mock-proto]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const vp = viewport.get(k) ?? { width: '1440', theme: 'light' };
    // allow-scripts without allow-same-origin: the mockup runs with an opaque origin, so it can't
    // reach the PWA's storage, cookies or API. The route's CSP says the same thing server-side.
    proto.innerHTML = `<div class="pd-mock-head"><span class="type-mono"></span>
      <button type="button" class="o-btn o-btn--ghost sm" data-mock-close>Close</button></div>
      <iframe class="pd-mock-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" style="width: min(100%, ${Number(vp.width)}px)"></iframe>`;
    proto.querySelector('.type-mono').textContent = `${b.getAttribute('data-mock-proto')} — ${b.textContent.trim().toLowerCase()}`;
    proto.querySelector('iframe').setAttribute('src', b.getAttribute('data-src'));
    proto.hidden = false;
    proto.querySelector('[data-mock-close]').addEventListener('click', (ev) => { ev.stopPropagation(); proto.hidden = true; proto.innerHTML = ''; });
    proto.scrollIntoView?.({ block: 'nearest' });
  }));
}
