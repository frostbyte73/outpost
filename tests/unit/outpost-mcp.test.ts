import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { createDecisionIntake } from '../../src/decisions/intake.js';
import { DecisionStore, type DraftKey } from '../../src/decisions/store.js';
import { createOutpostDispatch } from '../../src/work/outpost-mcp.js';

describe('submit_plan', () => {
  it('closes the open plan sequence when a resubmit sends no decisions, so the plan approves whole', async () => {
    const store = new DecisionStore(openScratchDb());
    const job = { id: 'j', orchestratorSessionId: 'o', steps: [] };
    const { outpostDispatch } = createOutpostDispatch({
      engine: { interactiveRefusal: () => undefined, onPlanReady: () => {} },
      manager: { acceptsWorkSubmission: () => true },
      jobQueue: { get: () => job, readEvents: () => [] },
      decisions: createDecisionIntake({ store }),
      noteRoundOutput: () => {},
    } as never);
    const submit = outpostDispatch({ credential: 'c' }).submit_plan!;
    const key: DraftKey = { jobId: 'j', draftKind: 'plan', draftRef: 'plan:0' };
    const decisions = [{ id: 'split', title: 'Split', choice: 'One PR', reasoning: 'r', background: 'b', refs: ['step:1'], noAlternative: 'none' }];

    await submit({ jobId: 'j', steps: [{ title: 'a' }], decisions });
    expect(store.current(key)?.resolvedAt).toBeUndefined();
    await submit({ jobId: 'j', steps: [{ title: 'b' }] });
    expect(store.current(key)?.resolvedAt).toBeDefined();
  });
});
