// One decision sequence shown a decision at a time. Pure: callers pass the sequence and the store's slices in.

// The daemon's undo window (UNDO_MS in src/decisions/store.ts)
const UNDO_MS = 5000;

const AUTHOR = { author_draft: 'Claude', gate: 'the controller', plan: 'the planner', write_draft: 'the author' };

const isAccepted = (i) => i.state === 'accepted' || i.state === 'reworded';

export const isDecidable = (i) => i.state === 'open' || i.state === 'reopened' || i.state === 'updated';

// A verdict the server hasn't confirmed yet shows as given, unless the item has moved on since
export function effectiveItems(items, pending = new Map(), skewMs = 0) {
  return items.map((item) => {
    const p = pending.get(item.id);
    if (!p || p.version !== item.version) return item;
    if (p.verdict === 'accept') return { ...item, state: 'accepted', undoUntil: p.at + skewMs + UNDO_MS };
    if (p.verdict === 'reject') return { ...item, state: 'rejected' };
    if (p.verdict === 'undo') return { ...item, state: item.state === 'accepted' ? item.undoTo ?? 'open' : item.state, undoUntil: undefined };
    return item;
  });
}

// The first open decision after the one just decided, wrapping; with none open, the first one waiting on its author
export function currentItem(items, afterId) {
  const live = items.filter((i) => i.state !== 'dropped');
  const start = afterId ? live.findIndex((i) => i.id === afterId) + 1 : 0;
  return [...live.slice(start), ...live.slice(0, start)].find(isDecidable) ?? live.find((i) => i.state === 'rejected') ?? null;
}

export function nextAfterAccept(seq, itemId, { pending = new Map(), now = Date.now(), skewMs = 0 } = {}) {
  const item = seq.items.find((i) => i.id === itemId);
  if (!item) return null;
  const withAccept = new Map(pending).set(itemId, { verdict: 'accept', version: item.version, at: now });
  return currentItem(effectiveItems(seq.items, withAccept, skewMs), itemId);
}

export function markLabel(mark) {
  switch (mark?.kind) {
    case 'updated': return 'Updated';
    case 'reworded': return 'Reworded';
    case 'changed': return 'Changed without notice';
    case 'reopened': return mark.dependsOnPosition ? `Reopened: depends on ${mark.dependsOnPosition}` : 'Reopened';
    case 'kept': return 'Kept as it was';
    default: return null;
  }
}

// A draft's own sequence among the job's: a plan's has no step, a write draft's is named by its raiser
export function sequenceFor(byJob, jobId, { draftKind, stepId, draftRef }) {
  return (byJob.get(jobId) ?? []).find((q) => q.draftKind === draftKind && q.stepId === stepId
    && (draftRef === undefined || q.draftRef === draftRef)) ?? null;
}

// A screen in the project folder's own mockups/, the only place the route reads one
const MOCKUP_REF = /^mockup:docs\/projects\/[^/#]+\/mockups\/(_kit|[A-Za-z0-9][\w-]*)\.html#(.+)$/;

// draftVersion is the step's live author draft, whose mockup the daemon renders; it only busts the browser's cache
export function mockupFigure(item, { jobId, stepId, mode, draftVersion }) {
  const m = item?.renderAs === 'mockup' && stepId ? MOCKUP_REF.exec(item.refs?.[0]?.ref ?? '') : null;
  if (!m) return null;
  const [, screen, selector] = m;
  // 768 is the matrix width nearest the card's: a 1440 render scales its text past reading
  const params = { width: '768', theme: mode === 'light' ? 'light' : 'dark', v: String(draftVersion ?? item.draftVersion ?? '') };
  return { jobId, stepId, screen, selector, params };
}

function markShape(item, cur) {
  if (item === cur && isDecidable(item)) return 'current';
  if (isAccepted(item)) return 'accepted';
  if (item.state === 'rejected' || item.state === 'reopened') return item.state;
  return 'open';
}

// `working` is the session's own view of a turn, which runs ahead of the snapshot's `busy`
export function sequenceView(seq, { pending = new Map(), details = new Map(), now = Date.now(), skewMs = 0, afterId, working = false } = {}) {
  const items = effectiveItems(seq.items, pending, skewMs).filter((i) => i.state !== 'dropped');
  const cur = currentItem(items, afterId);
  const serverNow = now + skewMs;
  const countdown = (until) => (until !== undefined && until > serverNow ? { msLeft: until - serverNow } : null);
  const busy = seq.busy || working;
  const author = AUTHOR[seq.draftKind] ?? 'the author';

  const undoable = items.filter((i) => i.state === 'accepted' && i.undoUntil > serverNow).sort((a, b) => b.undoUntil - a.undoUntil)[0];
  const complete = items.length > 0 && items.every(isAccepted);
  const queued = items.some((i) => i.queued || pending.get(i.id)?.queued);
  const unconfirmed = items.some((i) => pending.get(i.id)?.version === i.version);
  const detail = cur && details.get(`${cur.id}@${cur.version}`);

  return {
    index: cur ? items.indexOf(cur) + 1 : 0,
    total: items.length,
    label: cur ? `Decision ${items.indexOf(cur) + 1} of ${items.length}` : null,
    item: cur && (detail ? { ...cur, refs: detail.refs } : cur),
    needsDetail: !!cur && !detail && cur.id !== seq.currentItemId,
    mark: cur ? markLabel(cur.mark) : null,
    // Each stage submit carries only its own decisions, so the sequence can't say which stage it is
    stageLabel: seq.stage && cur ? 'stage' : null,
    queuedLabel: queued ? `Sent when ${author} is free` : null,
    undo: undoable ? { itemId: undoable.id, msLeft: undoable.undoUntil - serverNow } : null,
    apply: complete && !busy ? countdown(seq.applyAt) : null,
    // With no live applyAt (none at this version, or the applier's approve was refused) only Approve finishes it; a stage moves on by itself
    approve: complete && !(seq.applyAt > serverNow) && !unconfirmed && !seq.declined && !seq.stage,
    // The daemon refuses every verdict while a Decline stands, even one past its undo window
    canDecide: !seq.declined,
    // The daemon takes no question on a plan, and a write draft's raiser can't answer one without redrafting
    canAsk: !seq.declined && (seq.draftKind === 'author_draft' || seq.draftKind === 'gate'),
    canDecline: !seq.declined && !seq.selfApproving && !busy,
    declineUndo: countdown(seq.declineUndoUntil),
    waitingOnAuthor: !items.some(isDecidable) && items.some((i) => i.state === 'rejected'),
    complete,
    author,
    version: seq.version,
    marks: items.map((i) => ({ id: i.id, position: items.indexOf(i) + 1, shape: markShape(i, cur) })),
  };
}
