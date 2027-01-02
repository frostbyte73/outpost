import type { DraftedReply, InboxItem, OrchestratedStep, PrComment } from '../work/work-types.js';
import { parseDraftCalls, type PinnedCall, type WriteDraft } from '../work/write-draft.js';
import { sha256 } from './check.js';
import { threadResolver } from './refs.js';
import type { DecisionItem } from './store.js';

// A triage gate decides each PR comment's handling; once every decision is accepted, its replies post as one approved draft

export const REPLY_ACTION = 'code.reply-pr-comments';

const THREAD = 'thread:';
const RECOMMENDATIONS: readonly string[] = ['reply', 'edit', 'ignore'];
const CONFIDENCES: readonly string[] = ['high', 'medium', 'low'];
const SHAPE = 'artifacts.draftedReplies must be a JSON array of {commentId, recommendation, rationale, draftReply, confidence?}.';

type Threads = Parameters<typeof threadResolver>[0];

// The triage round's artifact, checked where the gate takes it; the errors are what that session reads
export function parseDraftedReplies(raw: string | undefined): DraftedReply[] | { error: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(raw ?? ''); } catch { return { error: SHAPE }; }
  if (!Array.isArray(parsed)) return { error: SHAPE };
  const seen = new Set<string>();
  const out: DraftedReply[] = [];
  for (const [i, e] of parsed.entries()) {
    const r = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
    const ok = typeof r.commentId === 'string' && r.commentId !== '' && RECOMMENDATIONS.includes(r.recommendation as string)
      && typeof r.rationale === 'string' && typeof r.draftReply === 'string'
      && (r.confidence === undefined || CONFIDENCES.includes(r.confidence as string));
    if (!ok) return { error: `draftedReplies entry ${i + 1}: ${SHAPE}` };
    if (seen.has(r.commentId as string)) return { error: `draftedReplies: ${r.commentId as string} appears twice.` };
    seen.add(r.commentId as string);
    out.push({
      commentId: r.commentId as string, recommendation: r.recommendation as DraftedReply['recommendation'],
      rationale: r.rationale as string, draftReply: r.draftReply as string,
      ...(r.confidence !== undefined ? { confidence: r.confidence as DraftedReply['confidence'] } : {}),
    });
  }
  return out;
}

function rootOf(byId: Map<string, PrComment>, c: PrComment): PrComment {
  const seen = new Set<string>();
  let r = c;
  while (r.inReplyTo && byId.has(r.inReplyTo) && !seen.has(r.id)) {
    seen.add(r.id);
    r = byId.get(r.inReplyTo)!;
  }
  return r;
}

// Each triaged comment's whole thread, root first, with the reply it would post
export function triageThreads(comments: PrComment[], drafts: DraftedReply[]): Threads {
  const byId = new Map(comments.map((c) => [c.id, c]));
  const out: Threads = {};
  for (const d of drafts) {
    const c = byId.get(d.commentId);
    if (!c) continue;
    const root = rootOf(byId, c).id;
    const chain = comments.filter((x) => rootOf(byId, x).id === root).sort((a, b) => a.createdAt - b.createdAt);
    out[d.commentId] = { comments: chain, proposedReply: d.recommendation === 'reply' ? d.draftReply : '' };
  }
  return out;
}

// The two call shapes code.reply-pr-comments drafts, each posting its reply's text verbatim
function replyCalls(stepId: string, prUrl: string | undefined, comments: PrComment[], replies: DraftedReply[]): PinnedCall[] {
  const pr = prUrl ? /\/pull\/(\d+)/.exec(prUrl)?.[1] : undefined;
  if (!pr) throw new Error('the PR number could not be read from pr.prUrl');
  const byId = new Map(comments.map((c) => [c.id, c]));
  const raw = replies.map((r, i) => {
    const found = byId.get(r.commentId);
    // GitHub threads a reply only under an inline thread's top-level comment
    const c = found && rootOf(byId, found);
    if (c?.id.startsWith('review:') && c.file) {
      const id = c.commentId ?? Number(/#discussion_r(\d+)$/.exec(c.url ?? '')?.[1]);
      if (!Number.isInteger(id) || id <= 0) throw new Error(`${r.commentId} has no GitHub comment id to reply to`);
      const path = `/tmp/outpost-reply-${stepId}-${i + 1}.json`;
      return {
        label: r.commentId,
        bash: `gh api --method POST "repos/{owner}/{repo}/pulls/${pr}/comments/${id}/replies" --input ${path}`,
        files: { [path]: JSON.stringify({ body: r.draftReply }) },
      };
    }
    const path = `/tmp/outpost-reply-${stepId}-${i + 1}.md`;
    return { label: r.commentId, bash: `gh pr comment ${pr} --body-file ${path}`, files: { [path]: r.draftReply } };
  });
  const calls = parseDraftCalls(raw);
  if (!calls) throw new Error('the reply calls did not pass the draft check');
  return calls;
}

export interface TriageGateDeps {
  stepId: string;
  getStep(): OrchestratedStep | undefined;
  mutateStep(fn: (s: OrchestratedStep) => OrchestratedStep): void;
  now(): number;
  newId(): string;
  resolveGate(approved: boolean, feedback?: string): void;
  settleGate(): void;
  acceptDraft(draftId: string, calls: PinnedCall[]): Promise<{ ok: true } | { ok: false; reason: string }>;
}

// Posts the accepted replies of the sequence bound to the live gate as one approved draft; a gate it hands back keeps the sequence open
export async function approveTriageGate(d: TriageGateDeps, items: DecisionItem[], feedback?: string): Promise<void> {
  const step = d.getStep();
  const gate = step?.gate;
  if (!step || step.state !== 'gate_pending_approval' || !gate) return;
  const drafts = parseDraftedReplies(step.artifacts?.draftedReplies);
  if ('error' in drafts) return d.resolveGate(false, drafts.error);
  const comments = step.pr?.comments ?? [];
  const live = items.filter((i) => i.state === 'accepted' || i.state === 'reworded').map((i) => i.refs[0]!);
  const resolve = threadResolver(triageThreads(comments, drafts));
  const changed = live.filter((r) => {
    const text = resolve(r.ref);
    return typeof text !== 'string' || sha256(text) !== r.hash;
  });
  if (changed.length) {
    return d.resolveGate(false, `Threads changed since triage: ${changed.map((r) => r.ref.slice(THREAD.length)).join(', ')}. Triage them again.`);
  }
  const accepted = new Set(live.map((r) => r.ref.slice(THREAD.length)));
  const replies = drafts.filter((r) => accepted.has(r.commentId) && r.recommendation === 'reply' && r.draftReply.trim());
  if (!replies.length) return d.resolveGate(true, feedback);
  let calls: PinnedCall[];
  try {
    calls = replyCalls(d.stepId, step.pr?.prUrl, comments, replies);
  } catch (e) {
    return d.resolveGate(false, `Accepted replies not posted: ${(e as Error).message}`);
  }
  const draft: WriteDraft = {
    id: d.newId(), action: REPLY_ACTION, raisedBy: { kind: 'controller' },
    summary: `Post ${replies.length} ${replies.length === 1 ? 'reply' : 'replies'} accepted decision by decision`,
    calls, draftedCalls: calls, requestedAt: d.now(),
  };
  const gateFeedback = step.gateFeedback;
  const approval: InboxItem = { id: d.newId(), at: d.now(), kind: 'gate-resolved', approved: true, ...(feedback ? { feedback } : {}) };
  // Leaving gate_pending_approval in the same write as the draft means neither a re-run nor a second Approve can resolve this gate again
  d.mutateStep((s) => ({
    ...s, state: 'running', gate: undefined, gateResolvedAt: d.now(), gateApproved: true, lastDelivered: [approval],
    drafts: [...(s.drafts ?? []), draft],
    ...(feedback ? { gateFeedback: [...(s.gateFeedback ?? []), feedback] } : {}),
  }));
  const r = await d.acceptDraft(draft.id, calls);
  if (r.ok) return d.settleGate();
  const now = d.getStep();
  // Something else moved the step on meanwhile; restoring the gate over it would race that turn, so the sequence just stays open
  if (now?.state !== 'running' || now.gate || !now.drafts?.some((x) => x.id === draft.id && !x.approvedAt)) return;
  d.mutateStep((s) => ({
    ...s, state: 'gate_pending_approval', gate, gateResolvedAt: undefined, gateApproved: undefined, gateFeedback,
    drafts: (s.drafts ?? []).filter((x) => x.id !== draft.id),
  }));
  d.resolveGate(false, `Accepted replies not posted: ${r.reason}`);
}
