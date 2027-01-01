import { draftKey } from '../work/write-draft-runner.js';
import type { DraftRaisedBy } from '../work/write-draft.js';
import type { ItemRow, MessageRow, SeqRow, StatsSource, VerdictRow } from './stats-source.js';

// How drafts get decided, per draft and per action (a port of majula's inspect-decisions)

export type Outcome = 'open' | 'resolved' | 'declined' | 'superseded';

export interface DraftStatsRow {
  sequence_id: string | null;
  job_id: string;
  step_id: string | null;
  kind: string;
  ref: string;
  action: string;
  sequence: boolean;
  self_approved: boolean;
  versions: number;
  items: number;
  accepted: number;
  dropped: number;
  rejects: number;
  asks: number;
  undos: number;
  reopened: number;
  changed_without_notice: number;
  submitted_at: number;
  resolved_at: number | null;
  outcome: Outcome;
  resolved_s: number | null;
  your_s: number | null;
  author_s: number | null;
  verdicts: {
    item_author_id: string | null; verdict: string; note: string | null; by: string; at: number;
    sent_at: number | null; shown_at: number | null; pressed_at: number | null;
  }[];
}

export interface SummaryRow {
  action: string;
  sequences: number;
  sequence_median_s: number | null;
  sequence_yours_median_s: number | null;
  single: number;
  single_median_s: number | null;
  single_yours_median_s: number | null;
  ratio: number | null;
  self_approved: number;
}

export interface SingleDraft {
  job_id: string; step_id: string | null; kind: 'plan' | 'write-draft'; ref: string; action: string;
  submitted_at: number; resolved_at: number; outcome: 'resolved' | 'declined'; rejects: number; author_s: number;
}

interface DraftView {
  id: string; action: string; raisedBy: DraftRaisedBy; requestedAt: number; approvedAt?: number; approvedBy?: string; feedback?: string[];
}
interface StepView {
  id: string; action?: string; controller?: string; boundAction?: string; drafts?: DraftView[]; dispatches?: { id: string; action: string }[];
}
export interface JobView { id: string; state?: string; pendingReconciliation?: unknown; steps: StepView[] }

export interface JobEventView { kind: string; at: number; who: string; stepId?: string; body?: string }

const PLANNER = 'meta.orchestrate';
const CHANGED_WITHOUT_NOTICE = 'Changed without notice';
// A settle and the event recording why are written by the same call, so they land this close together
const SETTLE_SLACK_MS = 60_000;
// A sequence is saved by the same call that stores its write draft or posts its plan
const SUBMIT_SLACK_MS = 5_000;

const isAccepted = (s: string) => s === 'accepted' || s === 'reworded';

function groupBy<T>(xs: T[], key: (x: T) => string | undefined): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    if (k !== undefined) m.set(k, [...(m.get(k) ?? []), x]);
  }
  return m;
}

const stepAction = (s: StepView | undefined) => s?.boundAction ?? s?.action ?? s?.controller;

const near = (at: number, settled: number | undefined) => settled !== undefined && Math.abs(at - settled) <= SETTLE_SLACK_MS;

// Stored with the sequence since 0019; an older row falls back to what its step looks like now
function actionOf(seq: SeqRow, step: StepView | undefined): string {
  if (seq.action) return seq.action;
  if (seq.draftKind === 'plan') return PLANNER;
  if (seq.draftKind === 'write_draft' && step) {
    const draft = step.drafts?.find((d) => draftKey(seq.jobId, step.id, d.raisedBy).draftRef === seq.draftRef);
    const dispatch = step.dispatches?.find((d) => seq.draftRef === `raiser:${d.id}`);
    return draft?.action ?? dispatch?.action ?? stepAction(step) ?? 'unknown';
  }
  return stepAction(step) ?? 'unknown';
}

// The newest whole-draft verdict is a Decline no Undo took back
function declined(vs: VerdictRow[]): boolean {
  return vs.filter((v) => v.itemId === undefined).at(-1)?.verdict === 'decline';
}

// No user decided it: the session accepted it item by item (a pre-approved plan, a self-approved draft), or an older D9 self-approval only its job event records
const selfApproved = (seq: SeqRow, vs: VerdictRow[], events: JobEventView[]) =>
  seq.resolvedAt !== undefined && !vs.some((v) => v.by === 'user')
  && (vs.some((v) => v.by === 'session' && v.verdict === 'accept')
    || (seq.draftKind === 'author_draft'
      && events.some((e) => e.kind === 'step_self_approved' && e.stepId === seq.stepId && near(e.at, seq.resolvedAt))));

const savedAt = (seq: SeqRow, at: number) => seq.versionEvents.some((e) => Math.abs(e.at - at) <= SUBMIT_SLACK_MS);

function outcomeOf(seq: SeqRow, items: ItemRow[], vs: VerdictRow[], self: boolean): Outcome {
  if (seq.resolvedAt === undefined) return 'open';
  if (declined(vs)) return 'declined';
  if (self) return 'resolved';
  const live = items.filter((i) => i.state !== 'dropped');
  // Every decision dropped by the user's plan edits: nothing was decided, so the plan's approval isn't timed here
  return live.length && live.every((i) => isAccepted(i.state)) ? 'resolved' : 'superseded';
}

// Each item counted once, by the reason it was reopened with: on a verdict given while it stood reopened, or standing now
function reopenCounts(items: ItemRow[], vs: VerdictRow[]): { reopened: number; changed_without_notice: number } {
  const reason = new Map<string, string>();
  for (const v of vs) if (v.itemId && v.priorState === 'reopened' && !reason.has(v.itemId)) reason.set(v.itemId, v.priorReason ?? '');
  for (const i of items) if (i.state === 'reopened' && !reason.has(i.id)) reason.set(i.id, i.stateReason ?? '');
  const why = [...reason.values()];
  return {
    reopened: why.filter((r) => r !== CHANGED_WITHOUT_NOTICE).length,
    changed_without_notice: why.filter((r) => r === CHANGED_WITHOUT_NOTICE).length,
  };
}

// A sent Reject or Ask is author time until the next version arrives or, for an Ask, the author answers
function authorSpans(seq: SeqRow, vs: VerdictRow[], answers: Map<string, MessageRow[]>): [number, number][] {
  const spans: [number, number][] = [];
  for (const v of vs) {
    if ((v.verdict !== 'reject' && v.verdict !== 'ask') || v.by !== 'user' || !v.itemId || v.sentAt === undefined) continue;
    const start = v.sentAt;
    const revised = seq.versionEvents.find((e) => e.at > start)?.at;
    const answered = v.verdict === 'ask' ? answers.get(v.itemId)?.find((m) => m.at > start)?.at : undefined;
    const ends = [revised, answered].filter((x): x is number => x !== undefined);
    if (ends.length > 0) spans.push([start, Math.min(...ends)]);
  }
  return spans;
}

// Total length of the spans inside [lo, hi], overlaps counted once
function unionMs(spans: [number, number][], lo: number, hi: number): number {
  const clipped = spans
    .map(([a, b]) => [Math.max(lo, a), Math.min(hi, b)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of clipped) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function sequenceRows(src: StatsSource, jobs: Map<string, JobView>, events: Map<string, JobEventView[]>): DraftStatsRow[] {
  const itemsBySeq = groupBy(src.items, (i) => i.sequenceId);
  const verdictsBySeq = groupBy(src.verdicts, (v) => v.sequenceId);
  const answers = groupBy(src.authorMessages, (m) => m.itemId);
  return src.sequences.map((seq) => {
    const items = itemsBySeq.get(seq.id) ?? [];
    const vs = verdictsBySeq.get(seq.id) ?? [];
    const step = jobs.get(seq.jobId)?.steps.find((s) => s.id === seq.stepId);
    const jobEvents = events.get(seq.jobId) ?? [];
    const action = actionOf(seq, step);
    const userOn = (verdict: string) => vs.filter((v) => v.by === 'user' && v.itemId !== undefined && v.verdict === verdict).length;
    const self = selfApproved(seq, vs, jobEvents);
    const outcome = outcomeOf(seq, items, vs, self);
    const submittedAt = seq.versionEvents[0]?.at ?? seq.createdAt;
    const timed = (outcome === 'resolved' || outcome === 'declined') && seq.resolvedAt !== undefined;
    const resolvedS = timed ? Math.round((seq.resolvedAt! - submittedAt) / 1000) : null;
    const authorS = timed ? Math.round(unionMs(authorSpans(seq, vs, answers), submittedAt, seq.resolvedAt!) / 1000) : null;
    return {
      sequence_id: seq.id, job_id: seq.jobId, step_id: seq.stepId ?? null, kind: seq.draftKind.replace(/_/g, '-'), ref: seq.draftRef,
      action, sequence: true, self_approved: self,
      versions: seq.versionEvents.length,
      items: items.filter((i) => i.state !== 'dropped').length,
      accepted: items.filter((i) => isAccepted(i.state)).length,
      dropped: items.filter((i) => i.state === 'dropped').length,
      rejects: userOn('reject'), asks: userOn('ask'), undos: userOn('undo'),
      ...reopenCounts(items, vs),
      submitted_at: submittedAt, resolved_at: seq.resolvedAt ?? null, outcome,
      resolved_s: resolvedS, author_s: authorS, your_s: resolvedS === null ? null : Math.max(0, resolvedS - authorS!),
      verdicts: vs.map((v) => ({
        item_author_id: v.authorId ?? null, verdict: v.verdict, note: v.note ?? null, by: v.by, at: v.at,
        sent_at: v.sentAt ?? null, shown_at: v.shownAt ?? null, pressed_at: v.pressedAt ?? null,
      })),
    };
  });
}

interface PlanReview { posts: number[]; rejects: number[]; end?: JobEventView }

const AMENDMENT = 'amendment proposed';

const endsReview = (e: JobEventView) => e.kind === 'plan_approved' || (e.kind === 'state_changed' && e.body === 'job reset');
const answered = (r: PlanReview) => r.rejects.length > 0 && r.rejects.at(-1)! > r.posts.at(-1)!;

// Full plans only: an amendment's end isn't always recorded (a bare Discard and submit_continue leave none), so amendments and their rejections are skipped
function planReviews(events: JobEventView[]): PlanReview[] {
  const out: PlanReview[] = [];
  let cur: PlanReview | undefined;
  let amending = false;
  for (const e of events) {
    if (e.kind === 'plan_posted' && e.stepId === undefined) {
      amending = e.body === AMENDMENT;
      if (amending) continue;
      cur ??= { posts: [], rejects: [] };
      cur.posts.push(e.at);
    } else if (e.kind === 'plan_rejected' && e.who === 'user') {
      if (!amending) cur?.rejects.push(e.at);
    } else if (endsReview(e)) {
      if (cur) out.push({ ...cur, end: e });
      cur = undefined;
    }
  }
  return cur ? [...out, cur] : out;
}

const reviewPending = (job: JobView) => job.state === 'planning' || job.state === 'plan_pending_review' || job.pendingReconciliation !== undefined;

// A review the user ended, or a last one left on their rejection once nothing is revising it; auto approvals and resets decided nothing
function planSingle(job: JobView, r: PlanReview, last: boolean): SingleDraft | undefined {
  const lastReject = r.rejects.at(-1);
  const end = r.end
    ? (r.end.who === 'user' && r.end.kind !== 'state_changed' ? { at: r.end.at, outcome: 'resolved' as const } : undefined)
    : (last && answered(r) && !reviewPending(job) ? { at: lastReject!, outcome: 'declined' as const } : undefined);
  if (!end) return undefined;
  const spans = r.rejects.map((at): [number, number] => [at, r.posts.find((p) => p > at) ?? at]);
  return {
    job_id: job.id, step_id: null, kind: 'plan', ref: 'plan', action: PLANNER, submitted_at: r.posts[0]!, resolved_at: end.at,
    outcome: end.outcome, rejects: r.rejects.length, author_s: Math.round(unionMs(spans, r.posts[0]!, end.at) / 1000),
  };
}

// Drafts sent without decisions[] that record both ends: one sent with them has a sequence saved at its submit time
export function singleDrafts(jobs: JobView[], events: Map<string, JobEventView[]>, sequences: SeqRow[]): SingleDraft[] {
  const out: SingleDraft[] = [];
  for (const job of jobs) {
    const plans = sequences.filter((s) => s.jobId === job.id && s.draftKind === 'plan');
    const reviews = planReviews(events.get(job.id) ?? []);
    reviews.forEach((r, i) => {
      if (r.posts.some((at) => plans.some((s) => savedAt(s, at)))) return;
      const single = planSingle(job, r, i === reviews.length - 1);
      if (single) out.push(single);
    });
    for (const step of job.steps) {
      for (const d of step.drafts ?? []) {
        // A revised draft is a new one timed from the revision, so its first round is lost
        if (d.approvedAt === undefined || d.approvedBy === 'preapproval' || (d.feedback?.length ?? 0) > 0) continue;
        const ref = draftKey(job.id, step.id, d.raisedBy).draftRef;
        if (sequences.some((s) => s.draftKind === 'write_draft' && s.jobId === job.id && s.stepId === step.id && s.draftRef === ref
          && savedAt(s, d.requestedAt))) continue;
        out.push({
          job_id: job.id, step_id: step.id, kind: 'write-draft', ref: d.id, action: d.action, submitted_at: d.requestedAt,
          resolved_at: d.approvedAt, outcome: 'resolved', rejects: 0, author_s: 0,
        });
      }
    }
  }
  return out;
}

export function singleRow(s: SingleDraft): DraftStatsRow {
  const resolvedS = Math.round((s.resolved_at - s.submitted_at) / 1000);
  return {
    sequence_id: null, job_id: s.job_id, step_id: s.step_id, kind: s.kind, ref: s.ref, action: s.action, sequence: false,
    self_approved: false, versions: 1, items: 1, accepted: s.outcome === 'resolved' ? 1 : 0, dropped: 0,
    rejects: s.rejects, asks: 0, undos: 0, reopened: 0, changed_without_notice: 0,
    submitted_at: s.submitted_at, resolved_at: s.resolved_at, outcome: s.outcome,
    resolved_s: resolvedS, author_s: s.author_s, your_s: Math.max(0, resolvedS - s.author_s), verdicts: [],
  };
}

// Per action, decided drafts submitted since sinceMs: sequences against single drafts. Self-approved sequences are only counted
export function summarize(rows: DraftStatsRow[], sinceMs: number): SummaryRow[] {
  const decided = rows.filter((r) => (r.outcome === 'resolved' || r.outcome === 'declined') && r.resolved_s !== null && r.submitted_at >= sinceMs);
  const byAction = groupBy(decided, (r) => r.action);
  return [...byAction.keys()].sort().map((action) => {
    const rs = byAction.get(action)!;
    const seq = rs.filter((r) => r.sequence && !r.self_approved);
    const single = rs.filter((r) => !r.sequence);
    const seqMedian = median(seq.map((r) => r.resolved_s!));
    const singleMedian = median(single.map((r) => r.resolved_s!));
    return {
      action,
      sequences: seq.length,
      sequence_median_s: seqMedian,
      sequence_yours_median_s: median(seq.map((r) => r.your_s!)),
      single: single.length,
      single_median_s: singleMedian,
      single_yours_median_s: median(single.map((r) => r.your_s!)),
      ratio: seq.length >= 3 && single.length >= 3 && singleMedian ? Math.round((seqMedian! / singleMedian) * 10) / 10 : null,
      self_approved: rs.filter((r) => r.self_approved).length,
    };
  });
}
