import { describe, it, expect } from 'vitest';
import { checkDecisions, TRIAGE_LIMITS } from '../../src/decisions/check.js';
import { threadResolver } from '../../src/decisions/refs.js';
import type { DecisionItem } from '../../src/decisions/store.js';
import { approveTriageGate, triageThreads, type TriageGateDeps } from '../../src/decisions/triage.js';
import type { DraftedReply, OrchestratedStep, PrComment } from '../../src/work/work-types.js';
import type { PinnedCall } from '../../src/work/write-draft.js';

const PR = 'https://github.com/o/r/pull/7';
const comment = (c: Partial<PrComment> & { id: string }): PrComment => ({ author: 'rev', body: `body of ${c.id}`, createdAt: 1, ...c });

describe('approveTriageGate', () => {
  const comments = [
    comment({ id: 'review:A', file: 'a.ts', commentId: 42, createdAt: 1 }),
    comment({ id: 'issue:5', createdAt: 2 }),
    comment({ id: 'issue:6', createdAt: 3 }),
  ];
  const drafts: DraftedReply[] = [
    { commentId: 'review:A', recommendation: 'reply', rationale: 'dispute', draftReply: 'Deliberate: see the ADR.' },
    { commentId: 'issue:5', recommendation: 'edit', rationale: 'real bug', draftReply: '' },
    { commentId: 'issue:6', recommendation: 'ignore', rationale: 'thanks', draftReply: '' },
  ];

  function accepted(): DecisionItem[] {
    const sent = drafts.map((d, i) => ({
      id: `c${i + 1}`, title: d.commentId, choice: d.recommendation, reasoning: d.rationale,
      noAlternative: 'test', refs: [`thread:${d.commentId}`],
    }));
    const checked = checkDecisions(sent, threadResolver(triageThreads(comments, drafts)), undefined, TRIAGE_LIMITS);
    if ('error' in checked) throw new Error(checked.error);
    return checked.items.map((i) => ({ ...i, state: 'accepted' }) as unknown as DecisionItem);
  }

  const otherDraft = (extra: object = {}) => ({ id: 'push', action: 'code.fix-ci', raisedBy: { kind: 'controller' }, summary: '', calls: [], requestedAt: 0, ...extra });

  function harness(prComments: PrComment[], accept: () => { ok: true } | { ok: false; reason: string } = () => ({ ok: true }), extraDrafts: object[] = []) {
    let step = {
      state: 'gate_pending_approval', gate: { draft: 'd', question: 'q', requestedAt: 0, raisedBy: 'code.triage-pr-comments' },
      artifacts: { draftedReplies: JSON.stringify(drafts) }, pr: { prUrl: PR, comments: prComments },
      drafts: extraDrafts,
    } as unknown as OrchestratedStep;
    const log: string[] = [];
    const accepts: PinnedCall[][] = [];
    const deps: TriageGateDeps = {
      stepId: 's1',
      getStep: () => step,
      mutateStep: (fn) => {
        step = fn(step);
        log.push(`mutate ${step.state} gate=${step.gate ? 'open' : 'cleared'} approved=${step.gateApproved ?? '-'} drafts=${step.drafts?.length ?? 0}`);
      },
      now: () => 5,
      newId: () => 'd1',
      resolveGate: (approved, feedback) => { log.push(`resolve ${approved}${feedback ? `: ${feedback}` : ''}`); },
      settleGate: () => { log.push('settle'); },
      acceptDraft: async (id, calls) => { log.push(`accept ${id}`); accepts.push(calls); return accept(); },
    };
    return { deps, log, accepts, step: () => step };
  }

  it('posts only the accepted replies as one draft and settles after the accept', async () => {
    const h = harness(comments);
    await approveTriageGate(h.deps, accepted());
    expect(h.log).toEqual(['mutate running gate=cleared approved=true drafts=1', 'accept d1', 'settle']);
    expect(h.step().drafts!.map((x) => x.id)).toEqual(['d1']);
    expect(h.step().lastDelivered).toMatchObject([{ kind: 'gate-resolved', approved: true }]);
    expect(h.accepts[0]!.map((c) => Object.values(c.files!)[0])).toEqual([JSON.stringify({ body: 'Deliberate: see the ADR.' })]);
  });

  it('hands the gate back, posting nothing and settling nothing, when a thread gained a comment after triage', async () => {
    const items = accepted();
    const h = harness([...comments, comment({ id: 'review:B', inReplyTo: 'review:A', createdAt: 9 })]);
    await approveTriageGate(h.deps, items);
    expect(h.log).toEqual(['resolve false: Threads changed since triage: review:A. Triage them again.']);
  });

  it('posts no reply whose decision the user has not accepted', async () => {
    for (const state of ['open', 'rejected', 'reopened']) {
      const h = harness(comments);
      await approveTriageGate(h.deps, accepted().map((i) => (i.authorId === 'c1' ? { ...i, state } as DecisionItem : i)));
      expect(h.log).toEqual(['resolve true']);
    }
  });

  it('approves the gate plainly, with its note, when no accepted handling is a reply', async () => {
    const h = harness(comments);
    await approveTriageGate(h.deps, accepted().filter((i) => i.authorId !== 'c1'), 'ship it');
    expect(h.log).toEqual(['resolve true: ship it']);
  });

  it('restores the gate unsettled and hands it back when the accept is refused, keeping an approved draft', async () => {
    const h = harness(comments, () => ({ ok: false, reason: 'could not write' }), [otherDraft({ approvedAt: 3 })]);
    await approveTriageGate(h.deps, accepted(), 'ship it');
    expect(h.step().gateFeedback).toBeUndefined();
    expect(h.step().drafts!.map((x) => x.id)).toEqual(['push']);
    expect(h.log.slice(1)).toEqual([
      'accept d1',
      'mutate gate_pending_approval gate=open approved=- drafts=1',
      'resolve false: Accepted replies not posted: could not write',
    ]);
  });
});
