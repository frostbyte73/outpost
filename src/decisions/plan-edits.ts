import type { JobRecord, Step } from '../work/work-types.js';
import { canonical, type CheckedDecision } from './check.js';
import { planTargetOf } from './drafts.js';
import type { DecisionStore, PlanRebase } from './store.js';

// What the plan editor can change on a step; a difference marks refs to it edited
const EDITABLE = ['type', 'title', 'description', 'goal', 'inputs', 'action', 'workspace', 'cancelled'] as const;

// The editor re-sends every field it shows, so an empty one it fills in ({}, '', padding) is no edit
const absent = (v: unknown) => v === undefined || v === '' || v === false
  || (!!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
const content = (s: object) => canonical(Object.fromEntries(EDITABLE.flatMap((k) => {
  const v = (s as Record<string, unknown>)[k];
  const t = typeof v === 'string' ? v.trim() : v;
  return absent(t) ? [] : [[k, t]];
})));

type PlanStep = { id: string; cancelled?: boolean };
type Ref = CheckedDecision['refs'][number];

const STEP_REF = /^step:(after-)?(0|[1-9]\d*)$/;

// Refs follow their steps' ids, indexed as job.steps holds them: cancelled steps included, as the card numbers them
export function rebasePlanRefs(items: { authorId: string; refs: Ref[] }[], before: PlanStep[], after: PlanStep[]): PlanRebase {
  const at = new Map(after.map((s, i) => [s.id, i]));
  const was = new Map(before.map((s) => [s.id, content(s)]));
  const edited = (id: string | undefined) => id !== undefined && at.has(id) && was.get(id) !== content(after[at.get(id)!]!);
  const out: PlanRebase = { rewrites: [], drops: [] };
  for (const item of items) {
    let dropped = false;
    const refs = item.refs.map((r): Ref => {
      const m = STEP_REF.exec(r.ref);
      if (!m) return r;
      const n = Number(m[2]);
      let ref: string;
      let changed: boolean;
      if (!m[1]) {
        const id = before[n - 1]?.id;
        if (id === undefined) return r;
        const i = at.get(id);
        if (i === undefined || after[i]!.cancelled) {
          dropped = true;
          return r;
        }
        ref = `step:${i + 1}`;
        changed = edited(id);
      } else {
        if (n > before.length) return r;
        let k = n;
        while (k > 0 && !at.has(before[k - 1]!.id)) k--;
        const to = k === 0 ? 0 : at.get(before[k - 1]!.id)! + 1;
        const [left, right] = [before[n - 1]?.id, before[n]?.id];
        ref = `step:after-${to}`;
        changed = after[to - 1]?.id !== left || after[to]?.id !== right || edited(left) || edited(right);
      }
      return ref === r.ref && (!changed || r.edited) ? r : { ...r, ref, ...(changed || r.edited ? { edited: true as const } : {}) };
    });
    if (dropped) out.drops.push(item.authorId);
    else if (refs.some((r, i) => r !== item.refs[i])) out.rewrites.push({ authorId: item.authorId, refs });
  }
  return out;
}

// Only the posted plan under review: an amendment's steps are pendingReconciliation's, which the editor doesn't touch
export function rebaseOpenPlan(store: DecisionStore, job: JobRecord | undefined, before: Step[]): void {
  if (job?.state !== 'plan_pending_review') return;
  const seq = store.openFor({ jobId: job.id, draftKind: 'plan' });
  if (!seq) return;
  const now = planTargetOf(job);
  const initial = seq.planTarget
    ? seq.planTarget.kind === 'initial' && now?.kind === 'initial' && now.at === seq.planTarget.at
    : !job.pendingReconciliation;
  if (!initial) return;
  const r = rebasePlanRefs(seq.items.filter((i) => i.state !== 'dropped'), before, job.steps);
  if (r.rewrites.length || r.drops.length) store.rebase(seq.id, r);
}
