import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { createDecisionIntake, planRefs, sequenceRefusal } from '../../src/decisions/intake.js';
import { DecisionStore, type DraftKey } from '../../src/decisions/store.js';

describe('decision intake', () => {
  it('refuses a sequence-declaring action or a stage without decisions, and stores nothing', () => {
    const store = new DecisionStore(openScratchDb());
    const intake = createDecisionIntake({ store, decisionOf: (a) => (a === 'seq.action' ? 'sequence' : undefined) });
    const key: DraftKey = { jobId: 'j', draftKind: 'plan', draftRef: 'plan:0' };
    const take = (action: string, args: Record<string, unknown>) => () => intake.take({ action, key, args, refs: () => planRefs([]) });

    expect(take('seq.action', {})).toThrow(sequenceRefusal('seq.action'));
    expect(take('seq.action', { decisions: [] })).toThrow(sequenceRefusal('seq.action'));
    expect(take('plain.action', { stage: true })).toThrow('stage: true needs decisions[]');
    expect(store.current(key)).toBeUndefined();
  });

  it('accepts a pre-approved plan\'s decisions by session and resolves it, so none waits on the user', () => {
    const store = new DecisionStore(openScratchDb());
    const intake = createDecisionIntake({ store, decisionOf: () => 'sequence' });
    const key: DraftKey = { jobId: 'j', draftKind: 'plan', draftRef: 'plan:0' };
    const decision = (id: string, ref: string) => ({ id, title: id, choice: 'X', reasoning: 'r', refs: [ref], noAlternative: 'only one' });
    const taken = intake.take({
      action: 'meta.orchestrate', key, args: { decisions: [decision('split', 'step:1'), decision('left-out', 'step:after-1')] },
      refs: () => planRefs([{ title: 'a' }]),
    })!;

    const { sequence } = intake.save(taken, undefined, { planTarget: { kind: 'initial', at: 5 }, auto: 'x' });

    expect(sequence.resolvedAt).toBeDefined();
    expect(sequence.planTarget).toEqual({ kind: 'initial', at: 5 });
    expect(sequence.items.map((i) => [i.state, i.decidedBy])).toEqual([['accepted', 'session'], ['accepted', 'session']]);
    expect(store.verdicts(sequence.id).map((v) => [v.verdict, v.by, v.note])).toEqual([['accept', 'session', 'auto: x'], ['accept', 'session', 'auto: x']]);
  });
});
