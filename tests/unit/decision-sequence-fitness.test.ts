import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { ActionRegistry } from '../../src/actions/index.js';
import { openScratchDb } from '../../src/db/store.js';
import { createDecisionIntake, planRefs, sequenceRefusal } from '../../src/decisions/intake.js';
import { DecisionStore, type DraftKey } from '../../src/decisions/store.js';
import groups from '../../config/permission-groups.default.json' with { type: 'json' };

// The list scripts/fitness/decision-sequence.sh pins, read through the real registry and daemon.ts's decisionOf
const SEQUENCE_ACTIONS = [
  'project.plan', 'project.design', 'project.elaborate', 'design.mockups', 'meta.orchestrate',
  'code.spec', 'code.plan', 'code.post-pr-review', 'code.triage-pr-comments',
];

const registry = new ActionRegistry(join(import.meta.dirname, '../../actions'), { permissionGroups: groups });
registry.load();

describe('decision-sequence actions', () => {
  it.each(SEQUENCE_ACTIONS)('refuses a %s draft without decisions[], storing nothing', (action) => {
    const store = new DecisionStore(openScratchDb());
    const intake = createDecisionIntake({ store, decisionOf: (name) => registry.getAction(name)?.frontmatter.outpost.decision });
    const key: DraftKey = { jobId: 'j', stepId: 's', draftKind: 'author_draft', draftRef: 'author-draft' };
    for (const args of [{}, { decisions: [] }]) {
      expect(() => intake.take({ action, key, args, refs: () => planRefs([]) })).toThrow(sequenceRefusal(action));
    }
    expect(store.current(key)).toBeUndefined();
  });
});
