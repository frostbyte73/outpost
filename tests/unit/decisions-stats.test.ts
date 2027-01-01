import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { createDecisionIntake } from '../../src/decisions/intake.js';
import { DecisionStore } from '../../src/decisions/store.js';
import type { ItemRow, SeqRow, StatsSource, VerdictRow } from '../../src/decisions/stats-source.js';
import { sequenceRows, singleDrafts, singleRow, summarize, type DraftStatsRow, type JobView } from '../../src/decisions/stats.js';

const S = 1000;

const seq = (o: Partial<SeqRow> & { id: string }): SeqRow => ({
  jobId: 'j', stepId: 's', draftKind: 'gate', draftRef: 'spec', createdAt: 0, resolvedAt: 900 * S, versionEvents: [{ version: 1, at: 0 }], ...o,
});
const item = (id: string, o: Partial<ItemRow> = {}): ItemRow => ({ id, sequenceId: 'q', authorId: id, state: 'accepted', ...o });
const verdict = (o: Partial<VerdictRow>): VerdictRow => ({ sequenceId: 'q', verdict: 'accept', by: 'user', at: 0, ...o });
const src = (o: Partial<StatsSource>): StatsSource => ({ sequences: [seq({ id: 'q' })], items: [item('a')], verdicts: [], authorMessages: [], ...o });

const jobs = new Map<string, JobView>([['j', { id: 'j', steps: [{ id: 's', controller: 'code.orchestrate-pr' }] }]]);
const one = (s: StatsSource) => sequenceRows(s, jobs, new Map())[0]!;

describe('sequenceRows', () => {
  it('counts author time once across overlapping spans and clips it to the resolution', () => {
    const r = one(src({
      sequences: [seq({ id: 'q', versionEvents: [{ version: 1, at: 0 }, { version: 2, at: 400 * S }, { version: 3, at: 1000 * S }] })],
      verdicts: [
        verdict({ itemId: 'a', verdict: 'reject', at: 100 * S, sentAt: 161 * S }),
        verdict({ itemId: 'a', verdict: 'ask', at: 300 * S, sentAt: 341 * S }),
        verdict({ itemId: 'a', verdict: 'reject', at: 800 * S, sentAt: 841 * S }),
      ],
    }));
    expect(r).toMatchObject({ outcome: 'resolved', resolved_s: 900, author_s: 239 + 59, your_s: 602, rejects: 2, asks: 1 });
  });

  it("ends an Ask's span at the author's answer, and gives a queued Reject no author time", () => {
    const r = one(src({
      items: [item('a'), item('b')],
      verdicts: [
        verdict({ itemId: 'a', verdict: 'ask', at: 10 * S, sentAt: 10 * S }),
        verdict({ itemId: 'b', verdict: 'reject', at: 20 * S }),
      ],
      authorMessages: [{ itemId: 'a', at: 70 * S }],
    }));
    expect(r).toMatchObject({ author_s: 60, your_s: 840 });
  });

  it('reads an undone Decline as not declined, and a resolved sequence with an open item as superseded', () => {
    const undone = one(src({ verdicts: [verdict({ verdict: 'decline', at: S }), verdict({ verdict: 'undo', at: 2 * S })] }));
    expect(undone.outcome).toBe('resolved');
    const superseded = one(src({ items: [item('a'), item('b', { state: 'open' })] }));
    expect(superseded).toMatchObject({ outcome: 'superseded', resolved_s: null });
    expect(summarize([superseded], 0)).toEqual([]);
  });

  it('counts a reopen on a resolved draft from the state the verdict found', () => {
    const r = one(src({
      items: [item('a'), item('b')],
      verdicts: [
        verdict({ itemId: 'a', priorState: 'reopened', priorReason: 'Changed without notice' }),
        verdict({ itemId: 'b', priorState: 'reopened', priorReason: 'Reopened: it depends on decision 1, which you rejected.' }),
      ],
    }));
    expect(r).toMatchObject({ outcome: 'resolved', changed_without_notice: 1, reopened: 1 });
  });

  it('reads a self-approval from its job event, and a pre-0019 write draft action from the dispatch that raised it', () => {
    const open = [item('a', { state: 'open' })];
    const self = sequenceRows(src({ sequences: [seq({ id: 'q', draftKind: 'author_draft', draftRef: 'author-draft' })], items: open }), jobs,
      new Map([['j', [{ kind: 'step_self_approved', at: 900 * S + 5, who: 'session', stepId: 's' }]]]))[0]!;
    expect(self).toMatchObject({ outcome: 'resolved', self_approved: true });
    const auto = one(src({
      sequences: [seq({ id: 'q', draftKind: 'plan', stepId: undefined, draftRef: 'plan:0' })],
      verdicts: [verdict({ itemId: 'a', by: 'session', note: 'auto: plan review pre-approved' })],
    }));
    expect(auto.self_approved).toBe(true);
    const steps = new Map([['j', { id: 'j', steps: [{ id: 's', controller: 'code.orchestrate-pr', dispatches: [{ id: 'x', action: 'code.fix-ci' }] }] }]]);
    const legacy = sequenceRows(src({ sequences: [seq({ id: 'q', draftKind: 'write_draft', draftRef: 'raiser:x' })], items: open }), steps, new Map())[0]!;
    expect(legacy.action).toBe('code.fix-ci');
  });
});

const row = (o: Partial<DraftStatsRow>): DraftStatsRow => ({
  ...one(src({})), action: 'code.spec', submitted_at: 10 * S, ...o,
});

describe('statsSource', () => {
  it("reads an Ask's sent time and the author's answer back from the store, scoped by job and age", () => {
    const store = new DecisionStore(openScratchDb());
    const saved = store.save({
      jobId: 'j', stepId: 's', draftKind: 'gate', draftRef: 'spec', action: 'code.spec',
      items: [{ authorId: 'a', position: 1, title: 't', choice: 'c', noAlternative: 'n', reasoning: 'r', refs: [], dependsOn: [] }],
    }, 0);
    const it0 = saved.items[0]!;
    const asked = store.decide({ itemId: it0.id, verdict: 'ask', version: it0.version, note: 'why?' }, 2 * S);
    if (!asked.ok) throw new Error(asked.reason);
    store.markSent(asked.verdict.id, 3 * S);
    store.appendMessage({ itemId: it0.id, role: 'author', text: 'because' }, 5 * S);
    store.resolve({ jobId: 'j', stepId: 's', draftKind: 'gate', draftRef: 'spec' }, 10 * S);
    const src = store.statsSource({ jobId: 'j' });
    expect(src.sequences[0]?.action).toBe('code.spec');
    expect(src.verdicts[0]).toMatchObject({ itemId: it0.id, authorId: 'a', verdict: 'ask', sentAt: 3 * S });
    expect(src.authorMessages).toEqual([{ itemId: it0.id, at: 5 * S }]);
    expect(store.statsSource({ jobId: 'other' }).sequences).toEqual([]);
    expect(store.statsSource({ sinceMs: 11 * S }).sequences).toEqual([]);
  });

  it("records a denied draft's Decline once, only on the sequence that draft was sent with, under the revising action", () => {
    const store = new DecisionStore(openScratchDb());
    const intake = createDecisionIntake({ store, decisionOf: () => undefined });
    const key = (raiser: string) => ({ jobId: 'j', stepId: 's', draftKind: 'write_draft' as const, draftRef: `raiser:${raiser}` });
    const items = [{ authorId: 'a', position: 1, title: 't', choice: 'c', noAlternative: 'n', reasoning: 'r', refs: [], dependsOn: [] }];
    store.save({ ...key('controller'), action: 'code.fix-ci', items }, 0);
    store.save({ ...key('controller'), action: 'code.merge-pr', items }, S);
    intake.decline(key('controller'), 'denied code.merge-pr: not yet', S);
    const onCard = store.save({ ...key('card'), action: 'code.merge-pr', items }, 0);
    store.recordVerdict({ sequenceId: onCard.id, verdict: 'decline', note: 'no', by: 'user' }, S);
    intake.decline(key('card'), 'denied code.merge-pr: no', 0);
    store.save({ ...key('redraft'), action: 'code.merge-pr', items }, 0);
    intake.decline(key('redraft'), 'denied code.merge-pr: the redraft', 5 * S);
    const [controller, card, redraft] = sequenceRows(store.statsSource({ jobId: 'j' }), jobs, new Map());
    expect(controller).toMatchObject({ outcome: 'declined', action: 'code.merge-pr' });
    expect(card!.verdicts.filter((v) => v.verdict === 'decline')).toHaveLength(1);
    expect(redraft!.outcome).toBe('superseded');
  });
});

describe('summarize', () => {
  it('takes medians per side, keeps self-approved out of them and needs 3 a side for a ratio', () => {
    const seqs = [100, 300, 200].map((s) => row({ resolved_s: s, your_s: s }));
    const singles = [40, 60].map((s) => row({ sequence: false, resolved_s: s, your_s: s }));
    const selfApproved = row({ self_approved: true, resolved_s: 1, your_s: 1 });
    const old = row({ submitted_at: 0, resolved_s: 9999, your_s: 9999 });
    const [s] = summarize([...seqs, ...singles, selfApproved, old], 5 * S);
    expect(s).toMatchObject({ sequences: 3, sequence_median_s: 200, single: 2, single_median_s: 50, ratio: null, self_approved: 1 });
    const [withThree] = summarize([...seqs, ...singles, row({ sequence: false, resolved_s: 100, your_s: 100 })], 0);
    expect(withThree).toMatchObject({ single_median_s: 60, ratio: 3.3 });
  });
});

describe('singleDrafts', () => {
  it('keeps full plan reviews and first-round write drafts the user decided, unless a sequence was saved as they were sent', () => {
    const step = { kind: 'step' as const };
    const job: JobView = {
      id: 'j', state: 'executing',
      steps: [{ id: 's', drafts: [
        { id: 'd1', action: 'code.merge-pr', raisedBy: step, requestedAt: 0, approvedAt: 30 * S },
        { id: 'd2', action: 'code.merge-pr', raisedBy: step, requestedAt: 1000 * S, approvedAt: 1030 * S },
        { id: 'd3', action: 'code.merge-pr', raisedBy: step, requestedAt: 0, approvedAt: 30 * S, approvedBy: 'preapproval' },
        { id: 'd4', action: 'code.merge-pr', raisedBy: step, requestedAt: 0, approvedAt: 30 * S, feedback: ['shorter'] },
      ] }],
    };
    const e = (kind: string, at: number, who = 'user', o: { stepId?: string; body?: string } = {}) => ({ kind, at: at * S, who, ...o });
    const amend = { body: 'amendment proposed' };
    const events = new Map([['j', [
      e('plan_posted', 0, 'orchestrator'), e('plan_rejected', 60), e('plan_posted', 100, 'orchestrator'), e('plan_approved', 200),
      e('plan_posted', 300, 'orchestrator'), e('plan_approved', 300, 'system'),
      e('plan_posted', 400, 'orchestrator'), e('plan_approved', 500),
      e('plan_posted', 600, 'orchestrator', { stepId: 'landing' }),
      e('plan_posted', 650, 'orchestrator', amend), e('plan_rejected', 660), e('plan_reconciled', 700),
      e('plan_posted', 800, 'orchestrator'), e('plan_reconciled', 810, 'user', { stepId: 'x', body: 'step edited manually' }), e('plan_rejected', 860),
    ]]]);
    const drafts = singleDrafts([job], events, [
      seq({ id: 'p', draftKind: 'plan', stepId: undefined, draftRef: 'plan:2', versionEvents: [{ version: 1, at: 400 * S + 3 }] }),
      seq({ id: 'w1', draftKind: 'write_draft', draftRef: 'raiser:step', resolvedAt: 30 * S, versionEvents: [{ version: 1, at: 2 }] }),
      seq({ id: 'w2', draftKind: 'write_draft', draftRef: 'raiser:step', resolvedAt: 1010 * S, versionEvents: [{ version: 1, at: 900 * S }] }),
    ]);
    expect(drafts.map((d) => [d.ref, d.outcome, d.submitted_at])).toEqual([
      ['plan', 'resolved', 0], ['plan', 'declined', 800 * S], ['d2', 'resolved', 1000 * S],
    ]);
    expect(singleRow(drafts[0]!)).toMatchObject({ rejects: 1, resolved_s: 200, author_s: 40, your_s: 160 });
  });
});
