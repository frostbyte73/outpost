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
});
