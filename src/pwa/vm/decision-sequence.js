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

// Each stage submit carries only its own decisions, so a stage is one draft version among the items
export function stageNumber(items, item) {
  const versions = [...new Set(items.map((i) => i.draftVersion))].sort((a, b) => a - b);
  return versions.indexOf(item.draftVersion) + 1;
}

export function sequenceView(seq, { pending = new Map(), details = new Map(), now = Date.now(), skewMs = 0, afterId } = {}) {
  const items = effectiveItems(seq.items, pending, skewMs).filter((i) => i.state !== 'dropped');
  const cur = currentItem(items, afterId);
  const serverNow = now + skewMs;
  const countdown = (until) => (until !== undefined && until > serverNow ? { msLeft: until - serverNow } : null);

  const undoable = items.filter((i) => i.state === 'accepted' && i.undoUntil > serverNow).sort((a, b) => b.undoUntil - a.undoUntil)[0];
  const complete = items.length > 0 && items.every(isAccepted);
  const queued = items.some((i) => i.queued || (seq.busy && pending.get(i.id)?.verdict === 'reject'));
  const detail = cur && details.get(`${cur.id}@${cur.version}`);

  return {
    index: cur ? items.indexOf(cur) + 1 : 0,
    total: items.length,
    label: cur ? `Decision ${items.indexOf(cur) + 1} of ${items.length}` : null,
    item: cur && (detail ? { ...cur, refs: detail.refs } : cur),
    needsDetail: !!cur && !detail && cur.id !== seq.currentItemId,
    mark: cur ? markLabel(cur.mark) : null,
    stageLabel: seq.stage && cur ? `stage ${stageNumber(items, cur)}` : null,
    queuedLabel: queued ? `Sent when ${AUTHOR[seq.draftKind] ?? 'the author'} is free` : null,
    undo: undoable ? { itemId: undoable.id, msLeft: undoable.undoUntil - serverNow } : null,
    apply: complete ? countdown(seq.applyAt) : null,
    // The daemon refuses every verdict while a Decline stands, even one past its undo window
    canDecide: !seq.declined,
    canDecline: !seq.declined && !seq.selfApproving && !seq.busy,
    declineUndo: countdown(seq.declineUndoUntil),
    waitingOnAuthor: !items.some(isDecidable) && items.some((i) => i.state === 'rejected'),
    complete,
  };
}
