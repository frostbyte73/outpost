import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { DecisionStore, type DraftKey, type SavedItem } from '../../src/decisions/store.js';
import { createDecisionGuard, STAGE_APPROVE, type DraftAdapter, type DraftAdapters } from '../../src/decisions/drafts.js';

const item = (authorId: string): SavedItem => ({
  authorId, position: 1, title: authorId, choice: 'X', alternatives: [{ option: 'other', whyNot: 'worse' }],
  reasoning: 'because', refs: [{ ref: 'draft#x', hash: 'h' }], dependsOn: [], state: 'accepted',
});

describe('decision guard on a staged draft', () => {
  it('refuses a plain approve during a stage and between stages, and lets the last version through', () => {
    const store = new DecisionStore(openScratchDb());
    const live = { postedAt: 0, draftVersion: 1 };
    const adapter: DraftAdapter = {
      live: () => live, busy: () => undefined,
      approve: async () => ({ ok: true }), sendBack: async () => ({ ok: true }), decline: async () => ({ ok: true }),
    };
    const adapters: DraftAdapters = { author_draft: adapter, gate: adapter, plan: adapter, write_draft: adapter };
    const guard = createDecisionGuard({ store, jobQueue: {} as never }, adapters, { enforce: new Set(['author_draft']), inFlight: new Set() });
    const key: DraftKey = { jobId: 'j1', stepId: 's1', draftKind: 'author_draft', draftRef: 'author-draft' };
    const q = { kind: 'author_draft' as const, jobId: 'j1', stepId: 's1' };

    store.save({ ...key, draftVersion: 1, stage: true, items: [item('a')] }, 0);
    expect(guard(q)).toEqual({ refusal: STAGE_APPROVE });
    store.resolve(key);
    expect(guard(q)).toEqual({ refusal: STAGE_APPROVE });

    store.save({ ...key, draftVersion: 2, items: [item('b')] }, 10);
    live.draftVersion = 2;
    expect(guard(q)).toHaveProperty('done');
  });
});
