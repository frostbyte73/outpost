// Workspace rail: one item per registered backend, with its connection and what waits on you there. Zero DOM.

import { cockpitInbox } from './cockpit.js';
import { relPast } from '../utils/formatting.js';

export function connectionOf(notify) {
  if (notify === 'connected') return 'connected';
  if (notify === 'failed') return 'offline';
  return 'reconnecting';
}

// A backend still making its first connect isn't read-only: nothing was seen yet, and boot-time writes must go through.
export function isReadOnly(snap) {
  if (!snap || snap.notify === 'connected') return false;
  return snap.lastSeenAt != null || snap.notify === 'failed';
}

// Named, because the bar spans the whole window and the rail beside it lists the backends that are fine.
export function stalenessLabel(snap, name, now = Date.now()) {
  if (!isReadOnly(snap)) return null;
  const head = `${name} ${snap.notify === 'failed' ? 'offline' : 'reconnecting'}`;
  return snap.lastSeenAt != null ? `${head} · last seen ${relPast(snap.lastSeenAt, now)}` : head;
}

// What waits on you in one backend: its cockpit inbox's decide and broken items.
export function needsYouCount(snap, now) {
  const inbox = cockpitInbox({
    pendingApprovals: snap.pendingApprovals,
    jobs: snap.jobs,
    actionEdits: snap.actionEdits,
    autoApplied: snap.autoApplied,
    scheduleDrafts: snap.scheduleDrafts,
    runs: snap.runs,
    now,
  });
  return inbox.decide.length + inbox.broken.length;
}

export function monogram(name) {
  const [first = '?', second = ''] = [...String(name)].filter((c) => /[\p{L}\p{N}]/u.test(c));
  return first.toUpperCase() + second;
}

// The active workspace's items show on its own cockpit, so only the other workspaces carry a badge.
export function workspaceItems({ list, activeId, perBackend, shortcuts, now }) {
  return list.map((b, i) => {
    const active = b.id === activeId;
    const snap = perBackend.get(b.id) ?? {};
    return {
      id: b.id,
      name: b.name,
      monogram: monogram(b.name),
      index: i + 1,
      shortcut: i < 9 ? shortcuts[i + 1] ?? null : null,
      active,
      connection: connectionOf(snap.notify),
      needsYou: active ? 0 : needsYouCount(snap, now),
    };
  });
}

export function otherNeedsYou(items) {
  return items.reduce((n, it) => n + it.needsYou, 0);
}

export const badgeText = (n) => (n > 99 ? '99+' : String(n));

export function itemLabel(it) {
  const waiting = it.needsYou ? `${it.needsYou} need${it.needsYou === 1 ? 's' : ''} you` : null;
  return [it.name, it.connection, waiting, it.shortcut].filter(Boolean).join(', ');
}

// Accessible names begin with the text a control shows, so voice control can target it (WCAG 2.5.3).
export function railLabel(it) {
  const shown = it.needsYou ? `${it.monogram} ${badgeText(it.needsYou)}` : it.monogram;
  return `${shown}: ${itemLabel(it)}`;
}

export function barLabel(active, waiting) {
  const elsewhere = waiting ? ` ${badgeText(waiting)} waiting in other workspaces` : '';
  return `${active.name}${elsewhere}, ${active.connection}, switch workspace`;
}
