import { describe, it, expect } from 'vitest';
import { openScratchDb } from '../../src/db/store.js';
import { anyOf, canonical } from '../../src/decisions/check.js';
import { createDecisionIntake, planRefs, sequenceRefusal, type Refs, type Revised } from '../../src/decisions/intake.js';
import { mapResolver, mapUntouched } from '../../src/decisions/refs.js';
import { DecisionStore, type DraftKey } from '../../src/decisions/store.js';
import { answering } from '../../src/decisions/drafts.js';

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

  // Left standing, a sent Reject holds its decision and every dependent as "the author is revising" for good
  it('hands back a revise turn that ended without a redraft by undoing only its sent Rejects', () => {
    const store = new DecisionStore(openScratchDb());
    const intake = createDecisionIntake({ store, decisionOf: () => 'sequence' });
    const key: DraftKey = { jobId: 'j', draftKind: 'plan', draftRef: 'plan:0' };
    const decision = (id: string, dependsOn: string[] = []) => ({ id, title: id, choice: 'X', reasoning: 'r', refs: ['step:1'], noAlternative: 'only one', dependsOn });
    const taken = intake.take({
      action: 'meta.orchestrate', key, args: { decisions: [decision('a'), decision('b', ['a']), decision('c')] }, refs: () => planRefs([{ title: 's' }]),
    })!;
    const seq = intake.save(taken).sequence;
    const item = (id: string) => store.current(key)!.items.find((i) => i.authorId === id)!;
    expect(store.decide({ itemId: item('a').id, verdict: 'accept', version: seq.version }).ok).toBe(true);
    expect(store.decide({ itemId: item('a').id, verdict: 'reject', version: seq.version, note: 'no' }).ok).toBe(true);
    store.markSent(store.nextQueued(seq.id)!.id);
    expect(store.decide({ itemId: item('c').id, verdict: 'reject', version: seq.version, note: 'later' }).ok).toBe(true);
    expect(answering(store, store.current(key)!, item('b'))?.authorId).toBe('a');

    intake.handBack(key, 'decide it again');

    expect(item('a').state).toBe('reopened');
    expect(answering(store, store.current(key)!, item('b'))).toBeUndefined();
    expect(item('c').state).toBe('rejected');
    expect(store.nextQueued(seq.id)?.itemId).toBe(item('c').id);
  });

  // Left complete, the applier would approve the very payload the user asked to change
  it('reopens a fully accepted sequence after a Propose changes that got no redraft', () => {
    const store = new DecisionStore(openScratchDb());
    const intake = createDecisionIntake({ store, decisionOf: () => 'sequence' });
    const key: DraftKey = { jobId: 'j', draftKind: 'plan', draftRef: 'plan:0' };
    const decision = (id: string) => ({ id, title: id, choice: 'X', reasoning: 'r', refs: ['step:1'], noAlternative: 'only one' });
    const seq = intake.save(intake.take({
      action: 'meta.orchestrate', key, args: { decisions: [decision('a'), decision('b')] }, refs: () => planRefs([{ title: 's' }]),
    })!).sequence;
    for (const i of seq.items) expect(store.decide({ itemId: i.id, verdict: 'accept', version: seq.version }).ok).toBe(true);

    intake.handBack(key, 'decide it again');

    expect(store.current(key)!.items.map((i) => i.state)).toEqual(['reopened', 'reopened']);
  });

  // The planner restating a step the user edited is the user's own change, not one made without notice
  it('keeps an accepted decision on a step the user edited when the resubmit restates it, renumbered', () => {
    for (const edited of [true, false]) {
      const store = new DecisionStore(openScratchDb());
      const intake = createDecisionIntake({ store, decisionOf: () => 'sequence' });
      const key: DraftKey = { jobId: 'j', draftKind: 'plan', draftRef: 'plan:0' };
      const decision = (ref: string) => ({ id: 'd', title: 'd', choice: 'X', reasoning: 'r', refs: [ref], noAlternative: 'only one' });
      const seq = intake.save(intake.take({
        action: 'meta.orchestrate', key, args: { decisions: [decision('step:2')] }, refs: () => planRefs([{ title: 'a' }, { title: 'b' }]),
      })!).sequence;
      expect(store.decide({ itemId: seq.items[0]!.id, verdict: 'accept', version: seq.version }).ok).toBe(true);
      if (edited) store.rebase(seq.id, { rewrites: [{ authorId: 'd', refs: [{ ...seq.items[0]!.refs[0]!, ref: 'step:1', edited: true }] }], drops: [] });

      intake.save(intake.take({
        action: 'meta.orchestrate', key, args: { decisions: [decision('step:1')] }, refs: () => planRefs([{ title: 'b, as the user edited it' }]),
      })!);

      expect(store.current(key)!.items[0]).toMatchObject(edited ? { state: 'accepted' } : { state: 'reopened', stateReason: 'Changed without notice' });
    }
  });

  // A map: ref hashes the op that made its entity, then the entity itself once no op touches it; only a stored hash bridges the two
  describe('a resent map: decision', () => {
    const key: DraftKey = { jobId: 'j', stepId: 's', draftKind: 'author_draft', draftRef: 'author-draft' };
    const decision = (id: string, ref: string) => ({ id, title: id, choice: 'X', reasoning: 'r', refs: [ref], noAlternative: 'only one' });
    const d = decision('d', 'map:E');
    const k = decision('k', 'map:F');
    const mapRefs = (ops: unknown[], e: Record<string, unknown>): Refs => ({
      resolve: anyOf(mapResolver(ops, {}, undefined), (r) => (r === 'map:E' ? canonical(e) : r === 'map:F' ? canonical({ id: 'F' }) : undefined)),
      carried: { decisions: [], unchanged: mapUntouched(ops, {}) },
    });
    // Each submit revises the draft the last one landed, as submitAuthorDraft does
    const setup = () => {
      const store = new DecisionStore(openScratchDb());
      const intake = createDecisionIntake({ store, decisionOf: () => undefined });
      let session = 'sess-a';
      let draft: Revised | undefined;
      const land = () => { draft = { version: (draft?.version ?? 0) + 1, session }; };
      const retry = (next: string) => { session = next; draft = undefined; };
      const submit = (decisions: unknown[], ops: unknown[], e: Record<string, unknown>, stage = false) => {
        const taken = intake.take({ action: 'project.plan', key, args: { decisions, stage }, refs: () => mapRefs(ops, e), ...(draft ? { revised: draft } : {}) })!;
        land();
        return intake.save(taken, draft!.version, { session }).sequence;
      };
      const item = (id: string) => store.current(key)!.items.find((i) => i.authorId === id)!;
      const created = submit([d, k], [{ id: 'E', name: 'e' }, { id: 'F' }], { id: 'E', name: 'e' });
      store.acceptAll(created.id, 'test');
      return { submit, land, retry, item, createdHash: item('d').refs[0]!.hash };
    };

    it('stays accepted across a resend whose ops leave its entity alone', () => {
      const { submit, item, createdHash } = setup();

      submit([d, k], [{ id: 'F', name: 'f' }], { id: 'E', name: 'e' });

      expect(item('d').state).toBe('accepted');
      expect(item('d').refs[0]!.hash).toBe(createdHash);
    });

    it('reopens with the fresh passage when re-added after a drop that changed its entity', () => {
      const { submit, item } = setup();
      submit([k], [{ id: 'E', name: 'e2' }], { id: 'E', name: 'e2' });

      submit([d, k], [{ id: 'F', name: 'f' }], { id: 'E', name: 'e2' });

      expect(item('d').state).toBe('open');
      expect(item('d').refs[0]!.text).toBe(canonical({ id: 'E', name: 'e2' }));
    });

    it('reopens on a full resend after a stage save changed its entity', () => {
      const { submit, item } = setup();
      submit([k], [{ id: 'E', name: 'e2' }], { id: 'E', name: 'e2' }, true);

      submit([d, k], [{ id: 'F', name: 'f' }], { id: 'E', name: 'e2' });

      expect(item('d').state).toBe('reopened');
      expect(item('d').stateReason).toBe('Changed without notice');
    });

    it('reopens when a draft that changed its entity landed with no decisions', () => {
      const { submit, land, item } = setup();
      land();

      submit([d, k], [{ id: 'F', name: 'f' }], { id: 'E', name: 'e2' });

      expect(item('d').state).toBe('reopened');
    });

    // The new attempt's draft 1 matches the old attempt's last saved draftVersion, so only the session tells them apart
    it('reopens after a Retry whose draft changed its entity with no decisions', () => {
      const { submit, land, retry, item } = setup();
      retry('sess-b');
      land();

      submit([d, k], [{ id: 'F', name: 'f' }], { id: 'E', name: 'e2' });

      expect(item('d').state).toBe('reopened');
    });
  });
});
