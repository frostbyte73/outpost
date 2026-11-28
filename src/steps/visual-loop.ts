import type { Dispatch, OrchestratedStep, UiSnapshot } from '../work/work-types.js';

export const VISUAL_REVIEW = 'code.review-visual';
export const UI_IMPLEMENT = 'code.implement-ui';

export interface VisualPass {
  pass: number;
  dispatchId: string;
  snapshotId: string;
  total: number;
  verdict: 'ship' | 'dont-ship';
  hardFails: number;
}

export interface VisualLoop {
  status: 'off' | 'running' | 'shipped' | 'exhausted';
  passes: VisualPass[];
  best?: VisualPass;
  bestSnapshot?: UiSnapshot;
  latestSnapshot?: UiSnapshot;
  // The loop is over and the worktree's latest snapshot is the best pass's tree.
  kept: boolean;
  unreviewedSnapshot: boolean;
}

export function visualLensOn(step: Pick<OrchestratedStep, 'inputs'>): boolean {
  const lenses = step.inputs?.lenses;
  return Array.isArray(lenses) && lenses.includes('visual');
}

function parsePass(output: string | undefined): Pick<VisualPass, 'total' | 'verdict' | 'hardFails'> | undefined {
  try {
    const o = JSON.parse(output ?? '') as { total?: unknown; verdict?: unknown; hardFails?: unknown };
    if (typeof o.total !== 'number' || (o.verdict !== 'ship' && o.verdict !== 'dont-ship')) return undefined;
    return { total: o.total, verdict: o.verdict, hardFails: Array.isArray(o.hardFails) ? o.hardFails.length : 0 };
  } catch {
    return undefined;
  }
}

// A clean pass outranks any pass with a hard fail, whatever the totals.
const beats = (a: VisualPass, b: VisualPass) =>
  (a.hardFails === 0) !== (b.hardFails === 0) ? a.hardFails === 0 : a.total > b.total;

const IN_FLIGHT = new Set(['queued', 'running', 'awaiting_approval']);

// A review that finished without a parseable score covers nothing, so it can be retried.
const coversSnapshot = (d: Dispatch) => IN_FLIGHT.has(d.status) || (d.status === 'done' && parsePass(d.output) !== undefined);

// Derived from the dispatch records and snapshots alone, so a controller's artifacts can't move it.
export function visualLoop(step: OrchestratedStep): VisualLoop {
  const snapshots = step.uiSnapshots ?? [];
  const latestSnapshot = snapshots.at(-1);
  const reviews = step.dispatches.filter((d) => d.action === VISUAL_REVIEW && d.snapshotId);
  const unreviewedSnapshot = latestSnapshot !== undefined
    && !reviews.some((d) => d.snapshotId === latestSnapshot.id && coversSnapshot(d));
  if (!visualLensOn(step)) return { status: 'off', passes: [], latestSnapshot, kept: false, unreviewedSnapshot };

  const passes: VisualPass[] = [];
  for (const d of reviews) {
    const parsed = d.status === 'done' ? parsePass(d.output) : undefined;
    if (parsed) passes.push({ pass: passes.length + 1, dispatchId: d.id, snapshotId: d.snapshotId!, ...parsed });
  }

  let best = passes[0];
  for (const p of passes) if (best && beats(p, best)) best = p;
  const last = passes.at(-1);
  let status: VisualLoop['status'] = 'running';
  if (last?.verdict === 'ship') {
    status = 'shipped';
    best = last;
  } else if (best && passes.length - best.pass >= 2) {
    status = 'exhausted';
  }

  const bestSnapshot = best && snapshots.find((s) => s.id === best.snapshotId);
  const kept = status !== 'running' && !!bestSnapshot && latestSnapshot?.tree === bestSnapshot.tree;
  return { status, passes, best, bestSnapshot, latestSnapshot, kept, unreviewedSnapshot };
}

export function renderVisualScores(loop: VisualLoop): string {
  const { status, passes, best, bestSnapshot, kept } = loop;
  const last = passes.at(-1)?.pass;
  const head = status === 'shipped' ? `shipped at pass ${last}`
    : status === 'exhausted' ? `exhausted after pass ${last}`
      : 'running';
  const keep = status === 'running' || !best ? '' : kept ? ', kept' : `, restore ${bestSnapshot?.id ?? best.snapshotId}`;
  const bestLine = best ? `; best pass ${best.pass} (${best.snapshotId})${keep}` : '';
  const rows = passes.map((p) => `pass ${p.pass} — ${p.total}/25 — ${p.verdict} — hard fails ${p.hardFails} — ${p.snapshotId}`
    + (p === best ? ' ← best' : ''));
  return [`visual loop — ${head}${bestLine}`, '', ...rows].join('\n');
}
