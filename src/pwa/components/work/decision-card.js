// One decision at a time above any draft that carries a sequence; it paints itself, because a verdict frame never repaints the card it sits in.

import { decisions } from '../../state/decisions.js';
import { work } from '../../state/work.js';
import { sessions } from '../../state/sessions.js';
import { keymap } from '../../state/keymap.js';
import { workApi } from '../../net/work.js';
import { renderMarkdown } from '../../markdown.js';
import { escapeHtml } from '../../util.js';
import { conversationWorking } from '../../vm/author-draft.js';
import { isDecidable, mockupFigure, sequenceFor, sequenceView } from '../../vm/decision-sequence.js';
import { bindMockupImage, mockupFigureHtml, mockupImageUrl } from './decision-mockup.js';

// UI mode, which outlives the pane repaints that rebuild this card
const uiState = new Map();
const shownAt = new Map();
const threads = new Map();
const detailTried = new Set();
const repaints = new Map();
// The live mount per draft: a host rebuild mounts again, and the one it replaced must let go of its subscriptions and detached DOM
const mounts = new Map();

const KEYS = { 'decision.accept': 'accept', 'decision.reject': 'reject', 'decision.ask': 'ask', 'decision.undo': 'undo', 'decision.screen': 'screen' };
const FIELDS = {
  reject: { heading: (n) => `Why reject decision ${n}?`, placeholder: 'The author revises from this.', submit: 'Reject', tone: 'o-btn--danger' },
  ask: { heading: (n) => `Ask about decision ${n}`, placeholder: 'Your question goes to the author.', submit: 'Send', tone: 'o-btn--primary' },
  decline: { heading: () => 'Why decline the whole draft?', placeholder: 'The author starts again from this.', submit: 'Decline draft', tone: 'o-btn--danger' },
};

const ui = (k) => {
  if (!uiState.has(k)) uiState.set(k, { afterId: undefined, field: null, fieldItem: null, text: {}, whole: false, refusal: null, refusalKey: null, busy: 0, accepting: null, focus: null, screen: new Set(), mockFailed: new Map() });
  return uiState.get(k);
};
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const itemKey = (item) => `${item.id}@${item.version}`;
const MOCK_RETRY_MS = 30_000;
const MOCK_TRIES = 3;
const mode = () => (document.documentElement.dataset.mode === 'light' ? 'light' : 'dark');
const textKey = (u) => `${u.field}:${u.fieldItem}`;

// The card's place in a host ([data-dc-host]) and its Whole toggle, which shows the draft behind the card or the card's body behind the draft
export const decisionMountHtml = (label) => `<div class="dc-mount"></div>
  <button type="button" class="o-chip dc-whole-toggle" data-dc-whole aria-expanded="false" hidden><span>${escapeHtml(label)}</span></button>`;

// `scope` holds the host's [data-dc-approve="<draftKind>"] controls when they sit outside it; `passage` draws what a decision refers to
export function mountDecisionCard(mount, { jobId, stepId, draftKind, draftRef, scope, passage, lock }) {
  const k = [jobId, stepId ?? '-', draftKind, draftRef ?? ''].join(':');
  mounts.get(k)?.();
  const host = mount.closest('[data-dc-host]');
  const within = scope ?? host;
  const step = () => work.get().byId.get(jobId)?.steps.find((s) => s.id === stepId);
  const repaintLive = () => repaints.get(k)?.();
  const sessionId = draftKind === 'author_draft' ? step()?.sessionId : undefined;
  let view = null;
  let seq = null;
  let lastKey = '';
  let working = false;
  let lockApplied = false;
  let timer, ticker, mockRetry, attached = false, stopped = false;
  let mockupFig = null;
  const boundAt = Date.now();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubDecisions();
    unsubSlice();
    modeWatch.disconnect();
    clearTimeout(timer);
    clearTimeout(mockRetry);
    clearInterval(ticker);
    if (repaints.get(k) === repaintNow) repaints.delete(k);
    if (mounts.get(k) === stop) mounts.delete(k);
  };

  // A host can be bound before it is in the document, so only a mount that was attached, or never got there, is gone
  function gone() {
    if (mount.isConnected) { attached = true; return false; }
    return attached || Date.now() - boundAt > 2000;
  }

  function paint(force = false) {
    if (gone()) { stop(); return; }
    const u = ui(k);
    const s = decisions.get();
    seq = sequenceFor(s.byJob, jobId, { draftKind, stepId, draftRef });
    // The key is the draft's, not the sequence's: the next sequence on it starts from a clean card
    if (seq && u.seqId !== seq.id) {
      Object.assign(u, { seqId: seq.id, afterId: undefined, field: null, fieldItem: null, text: {}, whole: false, refusal: null, refusalKey: null });
    }
    view = seq && sequenceView(seq, { pending: s.pending, details: s.details, skewMs: s.skewMs, afterId: u.afterId, working });
    // A reason box belongs to the decision it was opened on; once another is current it would send the wrong verdict
    if (u.field && u.field !== 'decline' && u.fieldItem !== view?.item?.id) u.field = null;
    syncHost(view, u);
    const thread = view?.item && threads.get(view.item.id);
    const fig = view?.item && mockupFigure(view.item, { jobId, stepId: seq.stepId, mode: mode(), draftVersion: step()?.authorDraft?.version });
    mockupFig = fig;
    // A failure holds for its URL only, MOCK_RETRY_MS at a time since it may be a daemon restart, and MOCK_TRIES times in all
    const heldFor = (whole) => {
      const failed = fig && u.mockFailed.get(mockupImageUrl({ ...fig, whole }));
      return !failed ? 0 : failed.tries >= MOCK_TRIES ? Infinity : failed.at + MOCK_RETRY_MS - performance.now();
    };
    const wanted = !!fig && u.screen.has(itemKey(view.item));
    const holds = { [wanted]: heldFor(wanted), [!wanted]: heldFor(!wanted) };
    // While one view is held the other stands in, so f always has somewhere to go
    const whole = holds[wanted] > 0 && holds[!wanted] <= 0 ? !wanted : wanted;
    if (fig && whole !== wanted) u.screen[whole ? 'add' : 'delete'](itemKey(view.item));
    const figure = fig && holds[whole] <= 0 ? { ...fig, whole } : null;
    // Armed on every paint, so a card rebuilt during the hold still retries
    clearTimeout(mockRetry);
    const retryIn = Math.min(...Object.values(holds).filter((ms) => ms > 0 && ms !== Infinity));
    if (fig && retryIn !== Infinity) mockRetry = setTimeout(() => paint(true), retryIn + 250);
    const key = JSON.stringify([seq, view && [view.undo != null, view.apply != null, view.declineUndo != null, view.queuedLabel],
      [...s.pending].filter(([id]) => seq?.items.some((i) => i.id === id)), view?.item?.refs, u.field, u.afterId, u.refusal, u.busy, thread, working, figure]);
    if (!force && key === lastKey) return;
    lastKey = key;
    mount.innerHTML = view ? cardHtml(view, seq, u, thread, passage, figure) : '';
    if (!view) { clearTimeout(timer); clearInterval(ticker); return; }
    if (figure) {
      const url = mockupImageUrl(figure);
      bindMockupImage(mount, {
        onLoad: () => {
          if (stopped) return;
          ui(k).mockFailed.delete(url);
          fitBody(mount.querySelector('.dc-body'), { again: true });
        },
        onFail: () => {
          if (stopped) return;
          const held = ui(k);
          held.mockFailed.set(url, { at: performance.now(), tries: (held.mockFailed.get(url)?.tries ?? 0) + 1 });
          paint(true);
        },
      });
    }
    const input = mount.querySelector('[data-dc-input]');
    if (input) input.value = u.text[textKey(u)] ?? '';
    // Focus survives a repaint or a pane rebuild, unless the user has moved it elsewhere
    const free = !document.activeElement || document.activeElement === document.body || mount.contains(document.activeElement);
    const target = u.focus === 'field' ? input : u.focus === 'card' ? mount.querySelector('.dc-card') : null;
    if (target && free) {
      target.focus();
      if (target === input) input.setSelectionRange(input.value.length, input.value.length);
    }
    fitBody(mount.querySelector('.dc-body'));
    if (view.item && !shownAt.has(itemKey(view.item))) shownAt.set(itemKey(view.item), Date.now() + s.skewMs);
    fetchDetail(view, seq);
    fetchThread(view.item);
    schedule(view);
  }

  function syncHost(v, u) {
    if (!host) return;
    const on = !!v;
    // While the approval is the applier's, a whole-draft edit would be dropped by it and an Approve would go past the sequence.
    // Once it is the user's, the draft unfolds: an ack or a pre-approval Approve sends must be on screen beside it.
    const folded = on && !v.approve;
    host.classList.toggle('has-sequence', folded);
    host.classList.toggle('is-whole', folded && u.whole);
    const toggle = host.querySelector('[data-dc-whole]');
    if (toggle) {
      toggle.hidden = !folded;
      toggle.setAttribute('aria-expanded', String(folded && u.whole));
    }
    within?.querySelectorAll(`[data-dc-approve="${draftKind}"]`).forEach((el) => { el.hidden = folded; });
    // The card's Decline draft is the sequence's one refusal, so a host's own stands down while it shows
    within?.querySelectorAll(`[data-dc-refuse="${draftKind}"]`).forEach((el) => { el.hidden = on; });
    // Only what this card locked is unlocked, so a decided draft's disabled inputs stay disabled
    if (lock && (folded || lockApplied)) {
      host.querySelectorAll(lock).forEach((el) => { if (el.type === 'checkbox') el.disabled = folded; else el.readOnly = folded; });
      lockApplied = folded;
    }
    if (on) host.classList.toggle('is-approvable', !working && (!!(v.item && isDecidable(v.item) && v.canDecide) || v.approve));
  }

  function fetchDetail(v, q) {
    const truncated = v.item?.refs?.some((r) => r.truncated);
    if (!v.needsDetail && !(truncated && ui(k).wantWhole === itemKey(v.item))) return;
    const key = itemKey(v.item);
    if (detailTried.has(key)) return;
    detailTried.add(key);
    decisions.loadDetail(jobId, q.stepId, v.item.id).catch(() => { detailTried.delete(key); });
  }

  function fetchThread(item) {
    if (!item || (!item.lastMessageAt && ui(k).field !== 'ask')) return;
    const t = threads.get(item.id);
    if (t && (t.at === item.lastMessageAt || t.loading)) return;
    threads.set(item.id, { ...t, at: item.lastMessageAt, loading: true });
    workApi.getDecisionThread(jobId, stepId, item.id)
      .then(({ messages }) => threads.set(item.id, { at: item.lastMessageAt, messages }))
      .catch(() => threads.set(item.id, { at: item.lastMessageAt, messages: t?.messages ?? [], error: true }))
      .finally(repaintLive);
  }

  // One repaint when the nearest window closes; the seconds tick in place meanwhile
  function schedule(v) {
    clearTimeout(timer);
    clearInterval(ticker);
    const left = [v.undo?.msLeft, v.apply?.msLeft, v.declineUndo?.msLeft].filter((n) => n > 0);
    if (!left.length) return;
    const ends = Date.now() + Math.min(...left);
    timer = setTimeout(() => paint(true), Math.min(...left) + 20);
    ticker = setInterval(() => {
      mount.querySelectorAll('[data-dc-secs]').forEach((el) => { el.textContent = `${Math.max(0, Math.ceil((ends - Date.now()) / 1000))} s`; });
    }, 1000);
  }

  // One verdict at a time, bar an overtaking Undo; a pane rebuilt meanwhile is a new mount, so the outcome paints whichever is live
  async function run(item, fn, afterId, { overtake = false } = {}) {
    const u = ui(k);
    if (u.busy && !overtake) return;
    const before = u.afterId;
    if (afterId !== undefined) u.afterId = afterId;
    u.busy++; u.refusal = null;
    try {
      await fn();
    } catch (err) {
      u.afterId = before;
      u.refusal = err?.reason || err?.message || 'That didn’t go through';
      u.refusalKey = item ? itemKey(item) : 'sequence';
    }
    u.busy--;
    repaintLive();
  }

  const stamp = () => Date.now() + decisions.get().skewMs;
  const verdict = (item, body) => decisions.decide(jobId, stepId, item, { ...body, version: seq.version }, { busy: seq.busy || working });
  const actions = {
    accept() {
      const item = view?.item;
      if (!item || !isDecidable(item) || !view.canDecide) return;
      const u = ui(k);
      u.focus = 'card';
      void run(item, async () => {
        u.accepting = item.id;
        try {
          await verdict(item, { verdict: 'accept', shownAt: shownAt.get(itemKey(item)), pressedAt: stamp() });
        } finally {
          if (u.accepting === item.id) u.accepting = null;
        }
      }, item.id);
    },
    reject() { openField('reject'); },
    ask() { openField('ask'); },
    decline() { openField('decline'); },
    undo() {
      if (view?.declineUndo) {
        void run(null, () => workApi.decideSequence(jobId, stepId, seq.id, { verdict: 'undo', version: seq.version }));
      } else if (view?.undo) {
        const live = seq.items.filter((i) => i.state !== 'dropped');
        const at = live.findIndex((i) => i.id === view.undo.itemId);
        if (at < 0) return;
        // Past its own in-flight Accept only, which the store sends first; any other run could refuse it or move the card
        const overtake = ui(k).busy === 1 && ui(k).accepting === live[at].id;
        // The card shows the first open decision after afterId, so point it just before the one reopened
        void run(null, () => verdict(live[at], { verdict: 'undo' }), live.at(at - 1).id, { overtake });
      }
    },
    cancel() {
      const u = ui(k);
      u.field = null; u.refusal = null;
      u.focus = 'card';
      paint(true);
    },
    submit() {
      const u = ui(k);
      const { field, fieldItem } = u;
      const key = textKey(u);
      const text = (u.text[key] ?? '').trim();
      const item = field === 'decline' ? null : seq.items.find((i) => i.id === fieldItem);
      if (!text || (field !== 'decline' && !item)) return;
      // The box may since belong to another decision; only the one this verdict was for closes
      const done = () => {
        delete u.text[key];
        if (u.field === field && u.fieldItem === fieldItem) u.field = null;
        if (!u.field) u.focus = 'card';
      };
      if (field === 'decline') {
        void run(null, async () => { await workApi.decideSequence(jobId, stepId, seq.id, { verdict: 'decline', version: seq.version, reason: text }); done(); });
      } else if (field === 'reject') {
        void run(item, async () => { await verdict(item, { verdict: 'reject', reason: text, shownAt: shownAt.get(itemKey(item)), pressedAt: stamp() }); done(); });
      } else {
        void run(item, async () => {
          await verdict(item, { verdict: 'ask', text });
          done();
          const t = threads.get(item.id);
          if (t) threads.set(item.id, { ...t, at: -1 });
        });
      }
    },
    whole() { ui(k).wantWhole = itemKey(view.item); detailTried.delete(itemKey(view.item)); paint(true); },
    screen() {
      const item = view?.item;
      if (!item || !mockupFig) return;
      const shown = ui(k).screen;
      if (!shown.delete(itemKey(item))) shown.add(itemKey(item));
      ui(k).focus = 'card';
      paint(true);
    },
    retry() { if (view?.item) threads.delete(view.item.id); paint(true); },
  };

  function openField(field) {
    if (!view?.canDecide && field !== 'decline') return;
    if (field === 'ask' && !view.canAsk) return;
    if (field !== 'decline' && !(view?.item && isDecidable(view.item))) return;
    const u = ui(k);
    u.field = field; u.refusal = null;
    u.fieldItem = field === 'decline' ? null : view.item.id;
    u.focus = 'field';
    paint(true);
  }

  // The host rebuilds the toggle with the mount, so it never carries a second listener
  host?.querySelector('[data-dc-whole]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const u = ui(k);
    u.whole = !u.whole;
    paint(true);
  });
  mount.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dc]');
    if (!btn || btn.disabled) return;
    e.stopPropagation();
    actions[btn.getAttribute('data-dc')]?.();
  });
  mount.addEventListener('input', (e) => {
    if (!e.target.matches('[data-dc-input]')) return;
    const u = ui(k);
    u.text[textKey(u)] = e.target.value;
    const send = mount.querySelector('[data-dc="submit"]');
    if (send) send.disabled = !e.target.value.trim() || u.busy;
  });
  mount.addEventListener('focusin', (e) => { ui(k).focus = e.target.matches('[data-dc-input]') ? 'field' : 'card'; });
  // A removed mount keeps the intent for its replacement; focus moved elsewhere on the page drops it
  mount.addEventListener('focusout', () => setTimeout(() => {
    if (mount.isConnected && !mount.contains(document.activeElement)) ui(k).focus = null;
  }));
  mount.addEventListener('keydown', (e) => {
    if (document.querySelector('[aria-modal="true"]')) return;
    if (e.target.closest('textarea, input')) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); actions.cancel(); }
      else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); actions.submit(); }
      return;
    }
    if (e.target.closest('button, a')) return;
    for (const [id, name] of Object.entries(KEYS)) {
      if (!keymap.matches(e, id)) continue;
      e.preventDefault();
      e.stopPropagation();
      actions[name]();
      return;
    }
  });

  // A mockup figure is rendered in the light or dark theme, so a theme switch repaints it
  const modeWatch = new MutationObserver(() => paint());
  modeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
  const unsubDecisions = decisions.subscribe(() => paint());
  const unsubSlice = sessionId ? sessions.subscribeSlice(sessionId, (slice) => {
    const next = conversationWorking(step(), slice);
    if (next === working) return;
    working = next;
    paint();
  }) : () => {};
  const repaintNow = () => paint(true);
  repaints.set(k, repaintNow);
  mounts.set(k, stop);
  paint(true);
  return stop;
}

// Ends the scroll window on the last section that fits whole, so no label is sliced at its edge; a mockup passage is never cut
function fitBody(body, { again = false } = {}) {
  if (!body) return;
  if (again) {
    body.style.maxHeight = '';
    body.classList.remove('is-overflowing');
  }
  if (body.scrollHeight <= body.clientHeight) return;
  const top = body.getBoundingClientRect().top;
  const gap = parseFloat(getComputedStyle(body).rowGap) || 0;
  let fit = 0;
  for (const sec of body.children) {
    const bottom = sec.getBoundingClientRect().bottom - top;
    if (bottom > body.clientHeight) {
      if (sec.querySelector('.dc-mock')) fit = 0;
      break;
    }
    fit = bottom;
  }
  if (fit > 0) body.style.maxHeight = `${Math.ceil(fit + gap)}px`;
  body.classList.add('is-overflowing');
}

function cardHtml(v, seq, u, thread, passage, figure) {
  const item = v.item;
  const refusal = u.refusal && (u.refusalKey === 'sequence' || (item && u.refusalKey === itemKey(item))) ? u.refusal : null;
  // A reopened decision's reason already says what the mark would
  const reason = item?.state === 'reopened' ? item.stateReason : null;
  const threaded = !!item && (u.field ? u.field === 'ask' : !!item.lastMessageAt);
  return `<div class="dc-card${u.field ? ' has-field' : ''}${threaded ? ' has-thread' : ''}" tabindex="0" role="group" aria-label="${escapeHtml(v.label ?? 'Decisions')}">
    <div class="dc-head">
      <span class="dc-label">${escapeHtml(v.label ?? `${v.total} decisions`)}${v.stageLabel ? ` · ${escapeHtml(v.stageLabel)}` : ''}</span>
      ${v.mark && !reason ? `<span class="dc-mark-tag">${escapeHtml(v.mark)}</span>` : ''}
      <span class="dc-by">${escapeHtml(cap(v.author))} · v${v.version}</span>
    </div>
    <div class="dc-marks">${v.marks.map((m) => `<span class="dc-mark is-${m.shape}" role="img" aria-label="Decision ${m.position}: ${m.shape}"></span>`).join('')}</div>
    ${reason ? `<p class="dc-reason">${escapeHtml(reason)}</p>` : ''}
    ${item ? bodyHtml(v, item, passage, figure) : ''}
    ${threaded ? threadHtml(v, thread) : ''}
    ${u.field ? fieldHtml(v, seq, item, u) : actionsHtml(v, item)}
    ${v.queuedLabel ? `<p class="dc-note">${escapeHtml(v.queuedLabel)}</p>` : ''}
    ${refusal ? `<p class="work-error" role="alert">${escapeHtml(refusal)}</p>` : ''}
    ${toastHtml(v, seq)}
  </div>`;
}

function bodyHtml(v, item, passage, figure) {
  const own = passage?.(item) || (figure && mockupFigureHtml(figure));
  const refs = own ? `<section class="dc-sec"><span class="o-microhead">Passage</span>${own}</section>`
    : item.refs?.some((r) => r.text !== undefined) ? `<section class="dc-sec"><span class="o-microhead">Passage</span>${item.refs.map(refHtml).join('')}</section>` : '';
  const alts = item.alternatives?.length
    ? `<ul class="dc-alts">${item.alternatives.map((a) => `<li><span class="dc-alt">${escapeHtml(a.option)}</span> — <span class="dc-why">${escapeHtml(a.whyNot)}</span></li>`).join('')}</ul>`
    : `<p class="dc-why">No real alternative: ${escapeHtml(item.noAlternative ?? '')}</p>`;
  return `<h3 class="dc-title">${escapeHtml(item.title)}</h3>
    <div class="dc-body">
      ${item.background ? `<section class="dc-sec"><span class="o-microhead">Background</span><p class="dc-text">${escapeHtml(item.background)}</p></section>` : ''}
      <section class="dc-sec"><span class="o-microhead">Decision</span><p class="dc-choice">${escapeHtml(item.choice)}</p>
        <p class="dc-text"><span class="dc-why-label">Why:</span> ${escapeHtml(item.reasoning)}</p>
        ${item.wasChoice ? `<p class="dc-was">Was: ${escapeHtml(item.wasChoice)}</p>` : ''}</section>
      <section class="dc-sec"><span class="o-microhead">Instead</span>${alts}</section>
      ${refs}
      ${!figure && item.refs?.some((r) => r.truncated) ? '<button type="button" class="o-btn o-btn--ghost sm" data-dc="whole">Show the whole passage</button>' : ''}
    </div>`;
}

export function refHtml(r) {
  if (r.text === undefined) return '';
  const comment = commentHtml(r);
  if (comment) return `<div class="dc-ref">${comment}</div>`;
  const where = r.path ? `${r.path}${r.line ? `:${r.line}` : ''}` : r.ref;
  const body = r.path?.endsWith('.md') ? `<div class="md-body">${renderMarkdown(r.text)}</div>` : `<pre class="md-pre"><code>${escapeHtml(r.text)}</code></pre>`;
  return `<div class="dc-ref"><span class="dc-where">${escapeHtml(where)}</span>${body}</div>`;
}

// A comment: or thread: ref's text is the canonical JSON the daemon hashed; undefined falls back to the raw passage
function commentHtml(r) {
  const scheme = r.ref?.split(':')[0];
  if (scheme !== 'comment' && scheme !== 'thread') return undefined;
  let v;
  try { v = JSON.parse(r.text); } catch { return undefined; }
  if (scheme === 'comment') {
    if (typeof v?.path !== 'string' || typeof v.body !== 'string') return undefined;
    const where = `${v.path}:${v.start_line ? `${v.start_line}-${v.line}` : v.line}`;
    return `<span class="dc-where">${escapeHtml(where)}</span><div class="md-body">${renderMarkdown(v.body)}</div>`;
  }
  if (!Array.isArray(v?.comments) || typeof v.proposedReply !== 'string') return undefined;
  const thread = v.comments.map((b) => `<blockquote class="md-body">${renderMarkdown(String(b))}</blockquote>`).join('');
  const reply = v.proposedReply ? `<div class="md-body">${renderMarkdown(v.proposedReply)}</div>` : '<p class="dc-note">No reply</p>';
  return `${thread}<span class="o-microhead">Proposed reply</span>${reply}`;
}

function threadHtml(v, thread) {
  const who = (m) => (m.role === 'you' ? 'You' : cap(v.author));
  const note = (m) => (m.status === 'queued' ? ' · waiting to send' : m.status === 'withdrawn' ? ' · withdrawn' : '');
  const msgs = (thread?.messages ?? []).map((m) => `<li class="dc-msg"><span class="dc-who">${escapeHtml(who(m))}${note(m)}</span><p class="dc-text">${escapeHtml(m.text)}</p></li>`).join('');
  return `<section class="dc-sec dc-thread"><span class="o-microhead">Decision ${v.index} · thread</span>
    ${msgs ? `<ul class="dc-msgs">${msgs}</ul>` : thread && !thread.loading ? '<p class="dc-note">No questions yet.</p>' : ''}
    ${thread?.error ? '<p class="work-error" role="alert">Couldn’t load the thread. <button type="button" class="o-btn o-btn--ghost sm" data-dc="retry">Retry</button></p>' : ''}
  </section>`;
}

function fieldHtml(v, seq, item, u) {
  const f = FIELDS[u.field];
  const dependents = u.field === 'reject' && item && seq.items.some((i) => i.dependsOn?.includes(item.id) || i.dependsOn?.includes(item.authorId));
  const heading = f.heading(v.index);
  return `<div class="dc-field">
    <label class="o-microhead" for="dc-input-${escapeHtml(seq.id)}">${escapeHtml(heading)}</label>
    <textarea class="dc-input" id="dc-input-${escapeHtml(seq.id)}" data-dc-input rows="3" placeholder="${escapeHtml(f.placeholder)}"></textarea>
    ${dependents ? '<p class="dc-note">Decisions that depend on this one reopen if it changes.</p>' : ''}
    <div class="dc-actions">
      <span class="dc-hint">⌘↩ to send · Esc to cancel</span>
      <button type="button" class="o-btn o-btn--default" data-dc="cancel">Cancel</button>
      <button type="button" class="o-btn ${f.tone}" data-dc="submit"${(u.text[textKey(u)] ?? '').trim() && !u.busy ? '' : ' disabled'}>${f.submit}</button>
    </div>
  </div>`;
}

function actionsHtml(v, item) {
  const off = !item || !v.canDecide || !isDecidable(item) ? ' disabled' : '';
  const decide = v.waitingOnAuthor ? `<p class="dc-note">${escapeHtml(cap(v.author))} is revising after your reject.</p>`
    : item ? `<button type="button" class="o-btn o-btn--primary" data-dc="accept"${off}>Accept <kbd class="o-kbd">a</kbd></button>
    <button type="button" class="o-btn o-btn--default" data-dc="reject"${off}>Reject <kbd class="o-kbd">x</kbd></button>
    ${v.canAsk ? `<button type="button" class="o-btn o-btn--default" data-dc="ask"${off}>Ask <kbd class="o-kbd">q</kbd></button>` : ''}`
    : v.approve ? '<p class="dc-note">Every decision stands. Approve the draft below to finish.</p>' : '';
  return `<div class="dc-actions">${decide}<span class="dc-spacer"></span>
    <button type="button" class="o-btn o-btn--danger" data-dc="decline"${v.canDecline ? '' : ' disabled'}>Decline draft</button>
  </div>`;
}

function toastHtml(v, seq) {
  const bar = (ms) => `<span class="dc-bar" style="animation-duration:${Math.round(ms)}ms"></span>`;
  const secs = (ms) => `<span class="dc-secs" data-dc-secs>${Math.ceil(ms / 1000)} s</span>`;
  const undo = '<button type="button" class="o-btn o-btn--ghost sm" data-dc="undo">Undo <kbd class="o-kbd">u</kbd></button>';
  if (v.declineUndo) return `<div class="dc-toast" role="status">Draft declined ${secs(v.declineUndo.msLeft)} ${undo}${bar(v.declineUndo.msLeft)}</div>`;
  if (seq.declined) return `<div class="dc-toast" role="status">Declined — waiting for ${escapeHtml(v.author)}</div>`;
  if (v.apply) return `<div class="dc-toast" role="status">${seq.stage ? 'Stage accepted' : 'All decisions accepted'} · applying in ${secs(v.apply.msLeft)}${v.undo ? ` ${undo}` : ''}${bar(v.apply.msLeft)}</div>`;
  if (v.undo) {
    const pos = v.marks.find((m) => m.id === v.undo.itemId)?.position;
    return `<div class="dc-toast" role="status">Accepted decision ${pos} ${secs(v.undo.msLeft)} ${undo}${bar(v.undo.msLeft)}</div>`;
  }
  return '';
}
